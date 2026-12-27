import { groupsFromClaims, parseGroupList } from '@cbt/core';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import * as client from 'openid-client';
import type { Config } from './config';
import { now, type DB } from './db';
import { logger } from './log';

type OidcConfig = NonNullable<Config['oidc']>;

// Cached per provider settings, so changing them in the admin page takes effect at once.
let discovered: { key: string; config: Promise<client.Configuration> } | null = null;

export function discover(oidc: OidcConfig): Promise<client.Configuration> {
  const key = JSON.stringify([oidc.issuer, oidc.clientId, oidc.clientSecret]);
  if (discovered?.key !== key) {
    const config = discoverIssuer(oidc).catch((err) => {
      if (discovered?.key === key) discovered = null; // retry on the next attempt
      throw err;
    });
    discovered = { key, config };
  }
  return discovered.config;
}

/**
 * The provider's metadata. The issuer must match the provider's own exactly, and Authentik's
 * ends with a slash that is easy to leave off (or Microsoft's has none), so the other form is
 * tried when the first fails. Plain http is allowed only when the issuer is http, e.g. a
 * provider on the local network.
 */
async function discoverIssuer(oidc: OidcConfig): Promise<client.Configuration> {
  const options = oidc.issuer.startsWith('http://') ? { execute: [client.allowInsecureRequests] } : undefined;
  const find = (issuer: string) =>
    client.discovery(new URL(issuer), oidc.clientId, oidc.clientSecret, undefined, options);
  try {
    return await find(oidc.issuer);
  } catch (err) {
    const other = oidc.issuer.endsWith('/') ? oidc.issuer.replace(/\/+$/, '') : `${oidc.issuer}/`;
    try {
      return await find(other);
    } catch {
      throw err;
    }
  }
}

export const redirectUri = (config: Config) => `${config.appUrl}/api/auth/oidc/callback`;

/** Where the provider sends its logout tokens (OpenID Connect Back-Channel Logout). */
export const backchannelLogoutUri = (config: Config) => `${config.appUrl}/api/auth/oidc/backchannel-logout`;

/** Where the provider sends people back to after signing them out. */
export const postLogoutUri = (config: Config) => `${config.appUrl}/login`;

/** Only same-site paths are followed after sign-in; anything else means the home page. */
export function safeNext(next: string | null | undefined): string | null {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return null;
  // Control characters: browsers drop tabs and newlines, which could turn a path into "//host".
  for (let i = 0; i < next.length; i++) {
    const c = next.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return null;
  }
  return next.slice(0, 2000);
}

const STATE_TTL_MS = 10 * 60_000;

/** Build the provider's authorization URL and remember the PKCE verifier for the callback. */
export async function startOidc(
  db: DB,
  config: Config,
  opts: { inviteToken?: string; linkUserId?: number; next?: string | null },
): Promise<string> {
  const oidc = config.oidc!;
  const cfg = await discover(oidc);
  const codeVerifier = client.randomPKCECodeVerifier();
  const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
  const state = client.randomState();
  const nonce = client.randomNonce();
  db.prepare('DELETE FROM oidc_states WHERE created_at < ?').run(new Date(Date.now() - STATE_TTL_MS).toISOString());
  db.prepare(
    'INSERT INTO oidc_states (state, code_verifier, nonce, invite_token, link_user_id, next, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(state, codeVerifier, nonce, opts.inviteToken ?? null, opts.linkUserId ?? null, safeNext(opts.next), now());
  return client
    .buildAuthorizationUrl(cfg, {
      redirect_uri: redirectUri(config),
      scope: scopes(config),
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      nonce,
    })
    .toString();
}

/** The scopes to ask for, always including `openid`. */
function scopes(config: Config): string {
  const list = config.settings
    .get('oidcScopes')
    .split(/[\s,]+/)
    .filter(Boolean);
  return [...new Set(['openid', ...list])].join(' ');
}

/** Whether anything uses groups, so they are worth an extra request when the token has none. */
export function groupsInUse(db: DB, config: Config): boolean {
  return (
    parseGroupList(config.settings.get('oidcAdminGroups')).length > 0 ||
    parseGroupList(config.settings.get('oidcAllowedGroups')).length > 0 ||
    !!db.prepare('SELECT 1 FROM sso_group_grants LIMIT 1').get()
  );
}

export interface OidcClaims {
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
  preferredUsername: string | null;
  /** The `nickname` claim: what the person likes to be called, when the provider sends one. */
  nickname?: string | null;
  /** The groups claim, or null when the provider sent none. */
  groups: string[] | null;
}

export interface OidcState {
  inviteToken: string | null;
  linkUserId: number | null;
  /** The page to go back to, when sign-in started from one. */
  next?: string | null;
}

/** What a session keeps about the single sign-on behind it. */
export interface SsoSession {
  issuer: string;
  subject: string;
  /** The provider's own session, when its ID token names one. */
  sid: string | null;
  idToken: string | null;
}

/** Exchange the authorization code and return the verified identity claims. */
export async function finishOidc(
  db: DB,
  config: Config,
  callbackUrl: URL,
): Promise<{ claims: OidcClaims; state: OidcState; sso: SsoSession }> {
  const oidc = config.oidc!;
  const cfg = await discover(oidc);
  const stateParam = callbackUrl.searchParams.get('state') ?? '';
  const row = db.prepare('SELECT * FROM oidc_states WHERE state = ?').get(stateParam) as
    | {
        code_verifier: string;
        nonce: string;
        invite_token: string | null;
        link_user_id: number | null;
        next: string | null;
        created_at: string;
      }
    | undefined;
  db.prepare('DELETE FROM oidc_states WHERE state = ?').run(stateParam);
  if (!row || Date.now() - Date.parse(row.created_at) > STATE_TTL_MS) {
    throw new Error('Sign-in took too long or was started elsewhere. Please try again.');
  }
  const tokens = await client.authorizationCodeGrant(cfg, callbackUrl, {
    pkceCodeVerifier: row.code_verifier,
    expectedState: stateParam,
    expectedNonce: row.nonce,
    idTokenExpected: true,
  });
  const c = tokens.claims();
  if (!c) throw new Error('The identity provider did not return an ID token.');
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const claim = config.settings.get('oidcGroupsClaim');
  let groups = groupsFromClaims(c, claim);
  // Some providers only put groups in the user info, not the ID token.
  if (groups === null && groupsInUse(db, config)) {
    try {
      groups = groupsFromClaims(await client.fetchUserInfo(cfg, tokens.access_token, c.sub), claim);
    } catch (err) {
      logger()?.warn(
        `Could not read groups from the provider's user info: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  return {
    claims: {
      issuer: c.iss,
      subject: c.sub,
      email: str(c.email),
      name: str(c.name),
      preferredUsername: str(c.preferred_username),
      nickname: str(c.nickname),
      groups,
    },
    state: { inviteToken: row.invite_token, linkUserId: row.link_user_id, next: safeNext(row.next) },
    sso: { issuer: c.iss, subject: c.sub, sid: str(c.sid), idToken: tokens.id_token ?? null },
  };
}

/**
 * The provider's sign-out page for this session (RP-initiated logout), or null when the provider
 * has none. The ID token tells the provider whose session to end without asking.
 */
export async function endSessionUrl(config: Config, idToken: string | null): Promise<string | null> {
  try {
    const cfg = await discover(config.oidc!);
    if (!cfg.serverMetadata().end_session_endpoint) return null;
    return client
      .buildEndSessionUrl(cfg, {
        post_logout_redirect_uri: postLogoutUri(config),
        ...(idToken ? { id_token_hint: idToken } : {}),
      })
      .toString();
  } catch (err) {
    logger()?.warn(`Could not build the provider's sign-out address: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/** What the provider can do beyond signing people in, for the settings page. */
export async function providerSupport(
  oidc: OidcConfig,
): Promise<{ issuer: string; signOut: boolean; backchannelLogout: boolean }> {
  const meta = (await discover(oidc)).serverMetadata();
  return {
    issuer: meta.issuer,
    signOut: !!meta.end_session_endpoint,
    backchannelLogout: meta.backchannel_logout_supported === true,
  };
}

// ---- Back-channel logout ---------------------------------------------------------------

const BACKCHANNEL_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

/** The provider's signing keys, fetched once per address and refreshed by jose when a key is new. */
let remoteKeys: { uri: string; keys: JWTVerifyGetKey } | null = null;

export interface LogoutToken {
  issuer: string;
  subject: string | null;
  sid: string | null;
}

/**
 * Check a logout token the way an ID token is checked (OpenID Connect Back-Channel Logout 1.0,
 * section 2.6): signed by the provider's keys, issued by it, meant for this client, and carrying
 * the logout event. `keys` is for tests; otherwise the provider's published keys are used.
 */
export async function verifyLogoutToken(config: Config, token: string, keys?: JWTVerifyGetKey): Promise<LogoutToken> {
  const oidc = config.oidc!;
  const meta = (await discover(oidc)).serverMetadata();
  if (!keys) {
    if (!meta.jwks_uri) throw new Error('the provider publishes no signing keys');
    if (remoteKeys?.uri !== meta.jwks_uri) {
      remoteKeys = { uri: meta.jwks_uri, keys: createRemoteJWKSet(new URL(meta.jwks_uri)) };
    }
    keys = remoteKeys.keys;
  }
  // Public-key signatures only: a token "signed" with none, or with a shared secret, is never accepted.
  const algorithms = (meta.id_token_signing_alg_values_supported ?? ['RS256']).filter(
    (a) => a !== 'none' && !a.startsWith('HS'),
  );
  const { payload } = await jwtVerify(token, keys, {
    issuer: meta.issuer,
    audience: oidc.clientId,
    algorithms,
    clockTolerance: 120,
  });
  const p = payload as JWTPayload & { events?: unknown; nonce?: unknown; sid?: unknown };
  const events = p.events;
  if (!events || typeof events !== 'object' || !(BACKCHANNEL_EVENT in events)) throw new Error('not a logout event');
  if (p.nonce !== undefined) throw new Error('carries a nonce, so it is not a logout token');
  const subject = typeof p.sub === 'string' && p.sub ? p.sub : null;
  const sid = typeof p.sid === 'string' && p.sid ? p.sid : null;
  if (!subject && !sid) throw new Error('names neither a person (sub) nor a session (sid)');
  return { issuer: meta.issuer, subject, sid };
}
