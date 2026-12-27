import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config';
import { now, type DB } from './db';
import type { SsoSession } from './oidc';
import { getUser, type UserRow } from './repo';
import { daysFromNow, hashToken, isExpired, newToken } from './tokens';

export const SESSION_COOKIE = 'cbt_session';

export interface AuthState {
  sessionId: string;
  /** The person who signed in. */
  realUser: UserRow;
  /** The user whose permissions apply: the viewed user while viewing as someone. */
  user: UserRow;
  /** True while viewing as someone else, or for an API token; every write is refused. */
  readOnly: boolean;
  /** Set when a script signed in with an API token rather than a browser session. */
  apiToken?: { id: number; name: string };
  /**
   * A single sign-on session that is due its re-check with the provider. The web app goes back
   * through the provider when it next loads, so nothing being typed is interrupted.
   */
  ssoRecheck?: boolean;
}

/** Whether an admin is viewing as someone else. */
export const viewingAs = (auth: AuthState): boolean => auth.user.id !== auth.realUser.id;

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthState | null;
  }
}

export interface SessionRow {
  rowid: number;
  id: string;
  user_id: number;
  acting_as_user_id: number | null;
  created_at: string;
  expires_at: string;
  user_agent: string | null;
  last_seen_at: string | null;
  ip: string | null;
  method: string | null;
  /** Single sign-on sessions only: who the provider says this is, and its own session. */
  sso_issuer: string | null;
  sso_subject: string | null;
  sso_sid: string | null;
  /** When the provider last vouched for this sign-in. */
  sso_checked_at: string | null;
  sso_id_token: string | null;
}

/** Under BASE_PATH the session cookie is only sent to this app, not others on the same host. */
const cookiePath = (config: Config) => config.basePath || '/';

/**
 * Start a session. `how` says how they signed in, for the log: "password", "Authentik"…
 * `sso` is given for a single sign-on, so the provider can end the session and re-checks know
 * when it last vouched for it.
 */
export function createSession(
  db: DB,
  config: Config,
  reply: FastifyReply,
  userId: number,
  userAgent: string | undefined,
  how: string,
  sso?: SsoSession,
): void {
  const { token, hash } = newToken();
  const at = now();
  db.prepare(
    `INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent, last_seen_at, ip, method,
                           sso_issuer, sso_subject, sso_sid, sso_checked_at, sso_id_token)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    hash,
    userId,
    at,
    daysFromNow(config.sessionDays),
    userAgent?.slice(0, 300) ?? null,
    at,
    reply.request.ip,
    how,
    sso?.issuer ?? null,
    sso?.subject ?? null,
    sso?.sid ?? null,
    sso ? at : null,
    sso?.idToken ?? null,
  );
  reply.setCookie(SESSION_COOKIE, token, {
    path: cookiePath(config),
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: config.sessionDays * 86_400,
  });
  const user = db.prepare('SELECT username FROM users WHERE id = ?').get(userId) as { username: string } | undefined;
  reply.log.info(`Signed in: ${user?.username ?? `user ${userId}`} (${how}) from ${reply.request.ip}`);
}

export function clearSessionCookie(config: Config, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, {
    path: cookiePath(config),
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
  });
}

export function destroySession(db: DB, sessionId: string): void {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function destroyUserSessions(db: DB, userId: number): void {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

/** End someone's single sign-on sessions: the provider no longer lets them in. Returns how many. */
export function destroySsoSessions(db: DB, userId: number): number {
  return db.prepare('DELETE FROM sessions WHERE user_id = ? AND sso_subject IS NOT NULL').run(userId).changes;
}

/**
 * End the sessions a provider's logout token names: the one behind its session (sid) when it
 * names one, else every session of that person from that provider. Sessions that never learned
 * their sid go with the person. Returns how many ended.
 */
export function destroyProviderSessions(
  db: DB,
  logout: { issuer: string; subject: string | null; sid: string | null },
): number {
  if (logout.sid && logout.subject) {
    return db
      .prepare('DELETE FROM sessions WHERE sso_issuer = ? AND sso_subject = ? AND (sso_sid = ? OR sso_sid IS NULL)')
      .run(logout.issuer, logout.subject, logout.sid).changes;
  }
  if (logout.sid) {
    return db.prepare('DELETE FROM sessions WHERE sso_issuer = ? AND sso_sid = ?').run(logout.issuer, logout.sid)
      .changes;
  }
  return db.prepare('DELETE FROM sessions WHERE sso_issuer = ? AND sso_subject = ?').run(logout.issuer, logout.subject)
    .changes;
}

/** The session behind a request's cookie, if it is still there. */
export function sessionOf(db: DB, req: FastifyRequest): SessionRow | undefined {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return undefined;
  return db.prepare('SELECT rowid, * FROM sessions WHERE id = ?').get(hashToken(token)) as SessionRow | undefined;
}

const SEEN_INTERVAL_MS = 60_000;

/**
 * Resolve the session cookie into an AuthState, or null. `recheckHours` is how often a single
 * sign-on session must go back through the provider (0: never): past it the session is marked
 * due, and past twice it the session is over, so a tab left open cannot put the re-check off
 * for ever.
 */
export function loadAuth(db: DB, req: FastifyRequest, recheckHours = 0): AuthState | null {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return null;
  const id = hashToken(token);
  const s = db.prepare('SELECT rowid, * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  if (!s) return null;
  if (isExpired(s.expires_at)) {
    destroySession(db, id);
    return null;
  }
  const realUser = getUser(db, s.user_id);
  if (!realUser || realUser.disabled) return null;

  let ssoRecheck = false;
  if (recheckHours > 0 && s.sso_checked_at) {
    const hours = (Date.now() - Date.parse(s.sso_checked_at)) / 3_600_000;
    if (hours > 2 * recheckHours) {
      destroySession(db, id);
      req.log.info(`Signed out: ${realUser.username}'s single sign-on was not re-checked in time`);
      return null;
    }
    ssoRecheck = hours > recheckHours;
  }

  if (!realUser.last_seen_at || Date.now() - Date.parse(realUser.last_seen_at) > SEEN_INTERVAL_MS) {
    db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now(), realUser.id);
  }
  if (!s.last_seen_at || Date.now() - Date.parse(s.last_seen_at) > SEEN_INTERVAL_MS) {
    db.prepare('UPDATE sessions SET last_seen_at = ?, ip = ? WHERE id = ?').run(now(), req.ip, id);
  }

  let user = realUser;
  if (s.acting_as_user_id && realUser.is_admin) {
    const acting = getUser(db, s.acting_as_user_id);
    if (acting) user = acting;
  }
  return { sessionId: id, realUser, user, readOnly: user.id !== realUser.id, ...(ssoRecheck ? { ssoRecheck } : {}) };
}
