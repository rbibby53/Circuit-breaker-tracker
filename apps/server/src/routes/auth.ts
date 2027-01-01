import {
  acceptInviteSchema,
  inAnyGroup,
  inGroup,
  parseGroupList,
  updateMeSchema,
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
  setupSchema,
  type AuthConfig,
  type SessionInfo,
  withParentGroups,
} from '@cbt/core';
import type { FastifyInstance } from 'fastify';
import { audit } from '../audit';
import type { Config } from '../config';
import { requireAuth } from '../context';
import { now, type DB } from '../db';
import { conflict, forbidden, gone, idParam, notFound, parse } from '../errors';
import { applyInvite, inviteInfo, usableInvite } from '../invites';
import { endSessionUrl, finishOidc, startOidc, verifyLogoutToken, type OidcClaims, type OidcState } from '../oidc';
import { hashPassword, verifyPassword } from '../passwords';
import { countUsers, findUserByLogin, getUser, type UserRow } from '../repo';
import { deviceName } from '../device';
import {
  clearSessionCookie,
  createSession,
  destroyProviderSessions,
  destroySession,
  destroySsoSessions,
  destroyUserSessions,
  sessionOf,
  type SessionRow,
} from '../sessions';
import { hashToken, hoursFromNow, isExpired, newToken } from '../tokens';
import { adminCount, createUser, meResponse, uniqueUsername } from '../users';
import { logger } from '../log';
import { emailStatus, resetMessage, selfServiceResetOn, sendMail } from '../mail';
import { startTotpChallenge } from './totp';

const strictLimit = { rateLimit: { max: 10, timeWindow: '1 minute' } };
/** "Forgot your password?" sends email, so it is held back harder than signing in. */
const forgotLimit = { rateLimit: { max: 5, timeWindow: '15 minutes' } };
/** One emailed reset per account per this long, so the form cannot flood someone's inbox. */
const FORGOT_GAP_MS = 5 * 60_000;
/** Where the identity provider posts its logout tokens. Exempt from the CSRF header: no browser is involved. */
export const BACKCHANNEL_LOGOUT_PATH = '/api/auth/oidc/backchannel-logout';

export function authRoutes(app: FastifyInstance, db: DB, config: Config): void {
  app.get('/api/auth/config', async (): Promise<AuthConfig> => ({
    needsSetup: countUsers(db) === 0,
    version: config.version,
    appName: config.settings.get('appName'),
    localLogin: config.settings.get('allowLocalLogin'),
    panelDefaults: {
      spaces: config.settings.get('defaultSpaces'),
      mainAmps: config.settings.get('defaultMainAmps'),
      voltage: config.settings.get('defaultVoltage'),
    },
    paperSize: config.settings.get('paperSize'),
    publicPanels: config.settings.get('publicPanels'),
    gravatar: config.settings.get('gravatar'),
    apiTokens: config.settings.get('allowApiTokens'),
    email: emailStatus(config).enabled,
    passwordResetEmail: selfServiceResetOn(config),
    photoImport: config.claude !== null,
    oidc: { enabled: !!config.oidc, label: config.oidc?.label ?? '', provider: config.oidc?.provider ?? '' },
  }));

  app.post('/api/setup', { config: strictLimit }, async (req, reply) => {
    const body = parse(setupSchema, req.body);
    if (countUsers(db) > 0) throw conflict('Setup has already been completed.');
    const passwordHash = await hashPassword(body.password);
    // Re-check inside a transaction: two setup requests could race across the await above.
    const admin = db.transaction(() => {
      if (countUsers(db) > 0) throw conflict('Setup has already been completed.');
      const r = db
        .prepare(
          'INSERT INTO users (username, display_name, password_hash, is_admin, created_at) VALUES (?, ?, ?, 1, ?)',
        )
        .run(body.username, body.displayName, passwordHash, now());
      return getUser(db, Number(r.lastInsertRowid))!;
    })();
    audit(db, null, {
      action: 'setup',
      entity: 'user',
      entityId: admin.id,
      summary: `Created first admin ${admin.username}`,
    });
    createSession(db, config, reply, admin.id, req.headers['user-agent'], 'first-run setup');
    return { ok: true };
  });

  app.post('/api/auth/login', { config: strictLimit }, async (req, reply) => {
    const { username, password } = parse(loginSchema, req.body);
    const user = findUserByLogin(db, username);
    const ok = await verifyPassword(user?.password_hash, password);
    // The reason goes on the request's log line; the person only sees the generic message.
    const refuse = (why: string, message: string) => {
      req.failure = `Sign-in refused for ${JSON.stringify(username)}: ${why}`;
      return forbidden(message);
    };
    if (!user) throw refuse('no such account', 'Wrong username or password.');
    if (!ok)
      throw refuse(user.password_hash ? 'wrong password' : 'account has no password', 'Wrong username or password.');
    if (user.disabled) throw refuse('account is disabled', 'This account is disabled.');
    // Admins can always use their password, so turning this off can never lock everyone out.
    if (!config.settings.get('allowLocalLogin') && !user.is_admin) {
      throw refuse(
        'password sign-in is turned off',
        'Password sign-in is turned off here. Use the single sign-on button.',
      );
    }
    // With two-step sign-in on, the session only starts once a code is checked.
    if (user.totp_enabled_at) {
      req.log.debug(`Password accepted for ${user.username}; waiting for their two-step code`);
      return { totpRequired: true, challenge: startTotpChallenge(db, user.id) };
    }
    createSession(db, config, reply, user.id, req.headers['user-agent'], 'password');
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    // With "Sign out of the provider too", a single sign-on session also ends at the provider:
    // the web app goes to `redirect`, and the provider sends the person back to the sign-in page.
    let redirect: string | null = null;
    if (req.auth) {
      const session = sessionOf(db, req);
      if (session?.sso_subject && config.oidc && config.settings.get('oidcSignOut')) {
        redirect = await endSessionUrl(config, session.sso_id_token);
      }
      destroySession(db, req.auth.sessionId);
      req.log.info(`Signed out: ${req.auth.realUser.username}${redirect ? `, and of ${config.oidc!.provider}` : ''}`);
    }
    clearSessionCookie(config, reply);
    return redirect ? { ok: true, redirect } : { ok: true };
  });

  app.get('/api/auth/me', async (req) => meResponse(db, requireAuth(req)));

  app.patch('/api/me', async (req) => {
    const auth = requireAuth(req);
    const body = parse(updateMeSchema, req.body);
    const me = auth.realUser;
    if (body.displayName !== undefined) {
      db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(body.displayName, me.id);
    }
    if (body.email !== undefined) {
      const email = body.email || null;
      const taken = email && db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, me.id);
      if (taken) throw conflict('Someone else already uses that email address.');
      db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, me.id);
    }
    return { ok: true };
  });

  // ---- Where you're signed in -------------------------------------------------------

  app.get('/api/me/sessions', async (req): Promise<SessionInfo[]> => {
    const auth = requireAuth(req);
    const rows = db
      .prepare('SELECT rowid, * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC')
      .all(auth.realUser.id, now()) as SessionRow[];
    return rows.map((r) => ({
      id: r.rowid,
      current: r.id === auth.sessionId,
      device: deviceName(r.user_agent),
      method: r.method,
      ip: r.ip,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      expiresAt: r.expires_at,
    }));
  });

  app.delete('/api/me/sessions/:id', async (req, reply) => {
    const auth = requireAuth(req);
    const rowid = idParam((req.params as { id: string }).id);
    const row = db
      .prepare('SELECT rowid, * FROM sessions WHERE rowid = ? AND user_id = ?')
      .get(rowid, auth.realUser.id) as SessionRow | undefined;
    if (!row) throw notFound('That sign-in has already ended.');
    destroySession(db, row.id);
    if (row.id === auth.sessionId) clearSessionCookie(config, reply);
    req.log.info(`Signed out: ${auth.realUser.username} ended their session on ${deviceName(row.user_agent)}`);
    return { ok: true };
  });

  app.post('/api/me/sessions/sign-out-others', async (req) => {
    const auth = requireAuth(req);
    const n = db
      .prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?')
      .run(auth.realUser.id, auth.sessionId).changes;
    req.log.info(`Signed out: ${auth.realUser.username} ended ${n} other session${n === 1 ? '' : 's'}`);
    return { ok: true, signedOut: n };
  });

  app.post('/api/me/password', { config: strictLimit }, async (req) => {
    const auth = requireAuth(req);
    const body = parse(changePasswordSchema, req.body);
    const me = auth.realUser;
    if (me.password_hash && !(await verifyPassword(me.password_hash, body.currentPassword ?? ''))) {
      throw forbidden('Your current password is wrong.');
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(body.newPassword), me.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(me.id, auth.sessionId);
    audit(db, auth, { action: 'user.password', entity: 'user', entityId: me.id, summary: 'Changed own password' });
    return { ok: true };
  });

  // ---- Invites (public) -------------------------------------------------------------

  app.get('/api/invites/:token', async (req) => {
    const { token } = req.params as { token: string };
    const { invite, access } = usableInvite(db, token);
    return inviteInfo(db, invite, access);
  });

  app.post('/api/invites/:token/accept', { config: strictLimit }, async (req, reply) => {
    const { token } = req.params as { token: string };
    const { invite, access } = usableInvite(db, token);
    if (
      req.auth &&
      !req.auth.readOnly &&
      (req.body === undefined || req.body === null || Object.keys(req.body as object).length === 0)
    ) {
      // Already signed in: add the access to this account.
      applyInvite(db, invite, access, req.auth.realUser.id, req.auth);
      return { ok: true };
    }
    if (!config.settings.get('allowLocalLogin')) {
      throw forbidden('Password accounts are turned off here. Accept the invite with single sign-on.');
    }
    const body = parse(acceptInviteSchema, req.body);
    const user = await createUser(db, body);
    applyInvite(db, invite, access, user.id, null);
    audit(db, null, {
      action: 'user.create',
      entity: 'user',
      entityId: user.id,
      summary: `${user.username} joined by invite`,
    });
    createSession(db, config, reply, user.id, req.headers['user-agent'], 'new account from an invite');
    return { ok: true };
  });

  // ---- Password reset links (public) ------------------------------------------------

  const usableReset = (token: string) => {
    const row = db.prepare('SELECT * FROM reset_tokens WHERE token_hash = ?').get(hashToken(token)) as
      { id: number; user_id: number; expires_at: string; used_at: string | null } | undefined;
    if (!row) throw notFound('This reset link is not valid.');
    if (row.used_at) throw gone('This reset link has already been used.');
    if (isExpired(row.expires_at)) throw gone('This reset link has expired.');
    const user = getUser(db, row.user_id);
    if (!user || user.disabled) throw gone('This account is not active.');
    return { row, user };
  };

  // ---- Forgot your password? (a reset link by email) --------------------------------

  app.post('/api/auth/forgot', { config: forgotLimit }, async (req) => {
    if (!selfServiceResetOn(config)) throw notFound('Password reset by email is not available here.');
    const { login } = parse(forgotPasswordSchema, req.body);
    const user = findUserByLogin(db, login);
    // The answer is the same whether or not anything is sent, so the form cannot be used to
    // find out who has an account. Why nothing was sent goes to the log for admins.
    const skip = (why: string) => {
      req.log.info(`Password reset by email not sent for ${JSON.stringify(login)}: ${why}`);
      return { ok: true };
    };
    if (!user) return skip('no such account');
    if (user.disabled) return skip('account is disabled');
    if (!user.email) return skip('account has no email address');
    if (!user.password_hash) return skip('account signs in with single sign-on only');
    if (!config.settings.get('allowLocalLogin') && !user.is_admin) return skip('password sign-in is turned off');
    const recent = db
      .prepare('SELECT 1 FROM reset_tokens WHERE user_id = ? AND created_by IS NULL AND created_at > ?')
      .get(user.id, new Date(Date.now() - FORGOT_GAP_MS).toISOString());
    if (recent) return skip('a link was emailed in the last few minutes');

    const { token, hash } = newToken();
    const expiresAt = hoursFromNow(config.settings.get('resetHours'));
    db.prepare(
      'INSERT INTO reset_tokens (token_hash, user_id, created_by, created_at, expires_at) VALUES (?, ?, NULL, ?, ?)',
    ).run(hash, user.id, now(), expiresAt);
    audit(db, null, {
      action: 'user.reset_email',
      entity: 'user',
      entityId: user.id,
      summary: `${user.username} asked for a password reset link by email`,
    });
    // Not awaited: a slow mail server must not make "has an account" answer slower than
    // "has none". sendMail logs a failure.
    const message = resetMessage(config, user.email, {
      url: `${config.appUrl}/reset/${token}`,
      expiresAt,
      displayName: user.display_name,
      username: user.username,
      requestedBy: null,
    });
    void sendMail(config, message, `a password reset link for ${user.username}`).catch(() => undefined);
    return { ok: true };
  });

  app.get('/api/reset/:token', async (req) => {
    const { user, row } = usableReset((req.params as { token: string }).token);
    return { username: user.username, displayName: user.display_name, expiresAt: row.expires_at };
  });

  app.post('/api/reset/:token', { config: strictLimit }, async (req, reply) => {
    const { user, row } = usableReset((req.params as { token: string }).token);
    const { password } = parse(resetPasswordSchema, req.body);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), user.id);
    db.prepare('UPDATE reset_tokens SET used_at = ? WHERE id = ?').run(now(), row.id);
    destroyUserSessions(db, user.id);
    audit(db, null, {
      action: 'user.reset',
      entity: 'user',
      entityId: user.id,
      summary: `${user.username} set a new password from a reset link`,
    });
    // A reset link does not get around two-step sign-in: they sign in with the new password and a code.
    if (user.totp_enabled_at) return { ok: true, signIn: true };
    createSession(db, config, reply, user.id, req.headers['user-agent'], 'password reset link');
    return { ok: true };
  });

  // ---- OIDC (Microsoft Entra ID, Authentik or any OIDC provider) --------------------

  app.get('/api/auth/oidc/start', async (req, reply) => {
    if (!config.oidc) throw notFound('Single sign-on is not configured.');
    const q = req.query as { invite?: string; link?: string; next?: string };
    let linkUserId: number | undefined;
    if (q.link) {
      const auth = requireAuth(req);
      if (auth.readOnly) throw forbidden('Exit view-as first.');
      linkUserId = auth.realUser.id;
    }
    try {
      const url = await startOidc(db, config, { inviteToken: q.invite, linkUserId, next: q.next });
      return reply.redirect(url);
    } catch (err) {
      // A browser is on this address, not the web app: send it back to a page that can say so.
      req.log.warn(`${config.oidc.provider} sign-in could not start: ${err instanceof Error ? err.message : err}`);
      const message = `Could not reach ${config.oidc.provider === 'single sign-on' ? 'the sign-in provider' : config.oidc.provider}. Try again in a minute.`;
      return reply.redirect(`${config.basePath}/login?error=${encodeURIComponent(message)}`);
    }
  });

  app.get('/api/auth/oidc/callback', async (req, reply) => {
    if (!config.oidc) throw notFound('Single sign-on is not configured.');
    // req.url is without the base path, which appUrl adds back, so this matches redirectUri().
    const callbackUrl = new URL(`${config.appUrl!}${req.url}`);
    try {
      const { claims, state, sso } = await finishOidc(db, config, callbackUrl);
      const result = await completeOidcLogin(db, claims, state, ssoRules(config));
      const provider = config.oidc.provider;
      // A re-check, or signing in again in a browser that already was: this replaces that
      // session rather than leaving two for one browser under "Where you're signed in".
      const before = sessionOf(db, req);
      if (before?.user_id === result.userId) destroySession(db, before.id);
      createSession(
        db,
        config,
        reply,
        result.userId,
        req.headers['user-agent'],
        state.linkUserId ? `${provider}, linking it to their account` : provider,
        sso,
      );
      const to = result.redirect === '/' && state.next ? state.next : result.redirect;
      return reply.redirect(`${config.basePath}${to}`);
    } catch (err) {
      req.log.warn(
        `${config.oidc.provider} sign-in failed from ${req.ip}: ${err instanceof Error ? err.message : String(err)}`,
      );
      const message = err instanceof Error ? err.message : 'Sign-in failed.';
      return reply.redirect(`${config.basePath}/login?error=${encodeURIComponent(message)}`);
    }
  });

  // The provider's server posts a signed logout token here when someone signs out of it, is
  // deactivated, or has their session ended there (OpenID Connect Back-Channel Logout 1.0).
  // The token arrives as a form field; this parser only reads that.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(String(body)))),
  );
  app.post(
    BACKCHANNEL_LOGOUT_PATH,
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req, reply) => {
      if (!config.oidc) throw notFound('Single sign-on is not configured.');
      const token = (req.body as { logout_token?: unknown } | null)?.logout_token;
      let logout;
      try {
        logout = await verifyLogoutToken(config, typeof token === 'string' ? token : '');
      } catch (err) {
        req.failure = `Logout token from ${req.ip} refused: ${err instanceof Error ? err.message : String(err)}`;
        return reply.code(400).send({ error: 'invalid_request', message: 'Invalid logout token.' });
      }
      const ended = destroyProviderSessions(db, logout);
      req.log.info(
        `${config.oidc.provider} ended ${ended} session${ended === 1 ? '' : 's'} here (back-channel logout for ${logout.subject ?? 'a session'})`,
      );
      return { ok: true };
    },
  );
}

/**
 * The email an SSO sign-in vouches for. Entra ID often leaves out the `email` claim and sends
 * the address as `preferred_username` (the sign-in name), so that is used when it is an email.
 */
export function ssoEmail(claims: Pick<OidcClaims, 'email' | 'preferredUsername'>): string | null {
  const isEmail = (v: string | null | undefined): v is string => !!v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
  const email = isEmail(claims.email)
    ? claims.email
    : isEmail(claims.preferredUsername)
      ? claims.preferredUsername
      : null;
  return email ? email.trim().toLowerCase() : null;
}

/**
 * What to call a new SSO account: the person's preferred name when the provider sends one (the
 * `nickname` claim), else their full name. Some providers put the sign-in name in `nickname`
 * (Authentik does by default); that is not a preferred name, so it is ignored.
 */
export function ssoDisplayName(claims: NameClaims): string | null {
  return ssoNickname(claims) ?? claims.name;
}

type NameClaims = Pick<OidcClaims, 'name' | 'nickname' | 'preferredUsername'>;

function ssoNickname(claims: NameClaims): string | null {
  const nickname = (claims.nickname ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 40);
  const isSignInName = nickname.toLowerCase() === (claims.preferredUsername ?? '').trim().toLowerCase();
  return nickname && !isSignInName ? nickname : null;
}

/**
 * Keep the provider's full name and nickname, so people can be found by either. The display name
 * follows the provider only while it is still the name the provider gave: a name someone chose
 * here, or had before linking single sign-on, stays.
 */
function saveSsoNames(db: DB, userId: number, claims: NameClaims, opts: { linking?: boolean } = {}): void {
  const user = getUser(db, userId)!;
  const name = claims.name ?? user.sso_name;
  const nickname = ssoNickname(claims);
  // Accounts from before these were kept: the provider's name then was the full name.
  const given = user.sso_nickname ?? user.sso_name ?? name;
  const next = nickname ?? name;
  const rename = !opts.linking && next !== null && user.display_name === given;
  db.prepare('UPDATE users SET sso_name = ?, sso_nickname = ?, display_name = ? WHERE id = ?').run(
    name,
    nickname,
    rename ? next : user.display_name,
    userId,
  );
}

/** Give an account the SSO email when it has none yet and nobody else uses it. Never overwrites. */
function fillEmail(db: DB, userId: number, email: string | null): void {
  if (!email) return;
  db.prepare(
    'UPDATE users SET email = ? WHERE id = ? AND email IS NULL AND NOT EXISTS (SELECT 1 FROM users WHERE email = ?)',
  ).run(email, userId, email);
}

/** How single sign-on groups are used, from the settings. */
export interface SsoRules {
  provider: string;
  adminGroups: string[];
  allowedGroups: string[];
  createAccounts: boolean;
}

const NO_GROUP_RULES: SsoRules = {
  provider: 'single sign-on',
  adminGroups: [],
  allowedGroups: [],
  createAccounts: false,
};

export function ssoRules(config: Config): SsoRules {
  const s = config.settings;
  return {
    provider: config.oidc?.provider ?? 'single sign-on',
    adminGroups: parseGroupList(s.get('oidcAdminGroups')),
    allowedGroups: parseGroupList(s.get('oidcAllowedGroups')),
    createAccounts: s.get('oidcCreateAccounts'),
  };
}

/** Whether these groups would give someone any access: an admin group or a group with access. */
function groupsGiveAccess(db: DB, groups: readonly string[], rules: SsoRules): boolean {
  if (inAnyGroup(groups, rules.adminGroups)) return true;
  const mapped = db.prepare('SELECT DISTINCT group_name FROM sso_group_grants').all() as { group_name: string }[];
  return mapped.some((m) => inGroup(groups, m.group_name));
}

/**
 * Record someone's groups from this sign-in (group access is worked out from them), and make
 * them an admin or not when admin groups are set. Admin rights given by hand are left alone,
 * and the last admin is never removed.
 */
export function applySsoGroups(db: DB, userId: number, groups: string[] | null, rules: SsoRules): void {
  const user = getUser(db, userId)!;
  const list = groups ?? [];
  const before = user.sso_groups;
  db.prepare('UPDATE users SET sso_groups = ?, sso_groups_at = ? WHERE id = ?').run(
    JSON.stringify(list),
    now(),
    userId,
  );
  if (before !== JSON.stringify(list)) {
    logger()?.info(`${user.username}'s groups from ${rules.provider}: ${list.length ? list.join(', ') : 'none'}`);
  }
  if (groups === null && (rules.adminGroups.length || rules.allowedGroups.length)) {
    logger()?.warn(
      `${rules.provider} sent no groups for ${user.username}. Check the groups claim setting and that the provider includes it.`,
    );
  }
  if (!rules.adminGroups.length) return;
  const isAdminByGroup = inAnyGroup(list, rules.adminGroups);
  if (isAdminByGroup && !user.is_admin) {
    db.prepare('UPDATE users SET is_admin = 1, admin_from_sso = 1 WHERE id = ?').run(userId);
    audit(db, null, {
      action: 'user.admin',
      entity: 'user',
      entityId: userId,
      summary: `${user.display_name} became an admin through their ${rules.provider} groups`,
    });
  } else if (!isAdminByGroup && user.is_admin && user.admin_from_sso) {
    if (adminCount(db) <= 1) {
      logger()?.warn(`${user.username} left the admin groups but is the only admin, so they stay an admin.`);
      return;
    }
    db.prepare('UPDATE users SET is_admin = 0, admin_from_sso = 0 WHERE id = ?').run(userId);
    audit(db, null, {
      action: 'user.admin',
      entity: 'user',
      entityId: userId,
      summary: `${user.display_name} is no longer an admin: not in an admin group in ${rules.provider}`,
    });
  }
}

/**
 * Decide what an SSO sign-in means: an existing linked account, linking to the signed-in
 * user, a new account created from an invite, or (when groups give access) a new account
 * from groups. Identities are matched by issuer and subject, never by email.
 */
export async function completeOidcLogin(
  db: DB,
  claims: OidcClaims,
  state: OidcState,
  rules: SsoRules = NO_GROUP_RULES,
): Promise<{ userId: number; redirect: string }> {
  // Nested groups sent as paths count for every group above them.
  claims = { ...claims, groups: claims.groups && withParentGroups(claims.groups) };
  const linked = db
    .prepare('SELECT user_id FROM user_identities WHERE issuer = ? AND subject = ?')
    .get(claims.issuer, claims.subject) as { user_id: number } | undefined;
  const email = ssoEmail(claims);
  const groups = claims.groups ?? [];
  const provider = rules.provider === 'single sign-on' ? 'single sign-on' : rules.provider;

  if (rules.allowedGroups.length && !inAnyGroup(groups, rules.allowedGroups)) {
    // Someone taken out of the allowed groups: what they still had open with single sign-on ends too.
    if (linked) {
      const ended = destroySsoSessions(db, linked.user_id);
      if (ended)
        logger()?.info(`Ended ${ended} single sign-on session${ended === 1 ? '' : 's'}: no longer in an allowed group`);
    }
    throw new Error(`Your ${provider} account is not in a group that may use this app. Ask an admin to add you.`);
  }

  if (state.linkUserId) {
    if (linked && linked.user_id !== state.linkUserId) {
      throw new Error(`That ${provider} account is already linked to another user.`);
    }
    if (!linked) {
      db.prepare(
        'INSERT INTO user_identities (user_id, provider, issuer, subject, email, linked_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(state.linkUserId, 'oidc', claims.issuer, claims.subject, email, now());
      audit(db, null, {
        action: 'user.link',
        entity: 'user',
        entityId: state.linkUserId,
        summary: 'Linked a single sign-on account',
      });
    }
    fillEmail(db, state.linkUserId, email);
    saveSsoNames(db, state.linkUserId, claims, { linking: !linked });
    applySsoGroups(db, state.linkUserId, claims.groups, rules);
    return { userId: state.linkUserId, redirect: '/account?linked=1' };
  }

  let user: UserRow | undefined = linked ? getUser(db, linked.user_id) : undefined;
  if (user?.disabled) throw new Error('This account is disabled.');

  if (state.inviteToken) {
    const { invite, access } = usableInvite(db, state.inviteToken);
    if (!user) user = await createSsoUser(db, claims, email, (name) => `${name} joined by invite with single sign-on`);
    saveSsoNames(db, user.id, claims);
    applyInvite(db, invite, access, user.id, null);
    applySsoGroups(db, user.id, claims.groups, rules);
    return { userId: user.id, redirect: '/' };
  }

  if (!user) {
    if (rules.createAccounts && groupsGiveAccess(db, groups, rules)) {
      user = await createSsoUser(db, claims, email, (name) => `${name} joined with their ${provider} groups`);
    } else {
      throw new Error('No account is linked to that sign-in yet. Ask for an invite link.');
    }
  }
  // People who signed in before their email was picked up get it now.
  fillEmail(db, user.id, email);
  saveSsoNames(db, user.id, claims);
  applySsoGroups(db, user.id, claims.groups, rules);
  return { userId: user.id, redirect: '/' };
}

/** A new account for an SSO identity, linked to it. */
async function createSsoUser(
  db: DB,
  claims: OidcClaims,
  email: string | null,
  summary: (username: string) => string,
): Promise<UserRow> {
  const base = claims.preferredUsername ?? claims.email ?? `sso-${claims.subject.slice(0, 8)}`;
  const user = await createUser(db, {
    username: uniqueUsername(db, base),
    displayName: ssoDisplayName(claims) ?? claims.preferredUsername ?? claims.email ?? 'New user',
    email: null,
  });
  fillEmail(db, user.id, email);
  db.prepare(
    'INSERT INTO user_identities (user_id, provider, issuer, subject, email, linked_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(user.id, 'oidc', claims.issuer, claims.subject, email, now());
  audit(db, null, {
    action: 'user.create',
    entity: 'user',
    entityId: user.id,
    summary: summary(user.username),
  });
  return user;
}
