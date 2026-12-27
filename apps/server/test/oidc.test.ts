// Single sign-on, end to end, against a pretend provider on localhost: sign-in, going back to
// the page, the provider ending sessions (back-channel logout), the re-check, and sign-out.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '../src/db';
import { safeNext } from '../src/oidc';
import { Client, createLocation, setupAdmin, testApp } from './helpers';

const LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
const CLIENT_ID = 'breakers';

/** The provider's side: discovery, keys, the token endpoint, and the tokens it would send. */
class Provider {
  server!: http.Server;
  issuer = '';
  keys!: Awaited<ReturnType<typeof generateKeyPair>>;
  /** Who the next token is for. */
  person: Record<string, unknown> = {};
  nonce = '';
  up = true;

  async start() {
    this.keys = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(this.keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    this.server = http.createServer(async (req, res) => {
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (!this.up) return send(503, {});
      const url = new URL(req.url!, this.issuer);
      if (url.pathname === '/.well-known/openid-configuration') {
        return send(200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          userinfo_endpoint: `${this.issuer}/userinfo`,
          end_session_endpoint: `${this.issuer}/end-session`,
          backchannel_logout_supported: true,
          id_token_signing_alg_values_supported: ['RS256'],
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
        });
      }
      if (url.pathname === '/jwks') return send(200, { keys: [jwk] });
      if (url.pathname === '/token') {
        const idToken = await this.sign({ ...this.person, nonce: this.nonce, sid: 'sid-1' }, '5m');
        return send(200, { access_token: 'at', token_type: 'Bearer', id_token: idToken });
      }
      return send(404, {});
    });
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  sign(claims: Record<string, unknown>, expires?: string, key = this.keys.privateKey, alg = 'RS256') {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg, kid: 'k1' })
      .setIssuer((claims.iss as string) ?? this.issuer)
      .setAudience((claims.aud as string) ?? CLIENT_ID)
      .setIssuedAt();
    if (expires) jwt.setExpirationTime(expires);
    return jwt.sign(key);
  }

  logoutToken(changes: Record<string, unknown> = {}, key = this.keys.privateKey, alg = 'RS256') {
    const claims: Record<string, unknown> = { sub: 'sam', sid: 'sid-1', jti: 'j1', events: { [LOGOUT_EVENT]: {} } };
    for (const [k, v] of Object.entries(changes)) {
      if (v === undefined) delete claims[k];
      else claims[k] = v;
    }
    return this.sign(claims, undefined, key, alg);
  }

  stop() {
    return new Promise((done) => this.server.close(done));
  }
}

/** A browser: follows the sign-in round trip by hand and keeps the session cookie. */
class Browser {
  cookie: string | null = null;
  constructor(private app: FastifyInstance) {}

  async go(method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) {
    const res = await this.app.inject({
      method,
      url,
      payload: payload as never,
      headers: {
        ...(method !== 'GET' ? { 'x-cbt-csrf': '1' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
    });
    const set = res.cookies.find((c) => c.name === 'cbt_session');
    if (set) this.cookie = set.value ? `cbt_session=${set.value}` : null;
    let body: any = null;
    try {
      body = res.json();
    } catch {
      /* a redirect */
    }
    return { status: res.statusCode, location: res.headers.location as string | undefined, body };
  }

  /** Start single sign-on, "sign in" at the provider as `person`, and come back. */
  async signIn(provider: Provider, person: Record<string, unknown>, query = '') {
    const start = await this.go('GET', `/api/auth/oidc/start${query}`);
    expect(start.status).toBe(302);
    const at = new URL(start.location!);
    expect(at.origin + at.pathname).toBe(`${provider.issuer}/authorize`);
    expect(at.searchParams.get('code_challenge_method')).toBe('S256');
    expect(at.searchParams.get('redirect_uri')).toBe('https://breakers.example.com/api/auth/oidc/callback');
    provider.person = person;
    provider.nonce = at.searchParams.get('nonce')!;
    return this.go('GET', `/api/auth/oidc/callback?code=c1&state=${at.searchParams.get('state')}`);
  }
}

const SAM = {
  sub: 'sam',
  name: 'Sam Field',
  preferred_username: 'sam',
  email: 'sam@example.com',
  groups: ['Electricians'],
};

let provider: Provider;
let app: FastifyInstance;
let db: DB;
let admin: Client;
let site: number;

async function start(env: Record<string, string> = {}) {
  ({ app, db } = await testApp({
    PUBLIC_URL: 'https://breakers.example.com',
    OIDC_ISSUER: provider.issuer,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: 'shh',
    ...env,
  }));
  admin = await setupAdmin(app);
  site = await createLocation(admin, null, 'company', 'Campus');
  expect(
    (await admin.post('/api/admin/sso-groups', { group: 'Electricians', locationId: site, role: 'editor' })).status,
  ).toBe(200);
}

const sessions = () =>
  db.prepare("SELECT sso_subject, sso_sid, sso_checked_at FROM sessions WHERE method = 'single sign-on'").all() as {
    sso_subject: string | null;
    sso_sid: string | null;
    sso_checked_at: string | null;
  }[];
const age = (hours: number) =>
  db
    .prepare('UPDATE sessions SET sso_checked_at = ? WHERE sso_subject IS NOT NULL')
    .run(new Date(Date.now() - hours * 3_600_000).toISOString());
const sendLogout = (token: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/oidc/backchannel-logout',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: `logout_token=${encodeURIComponent(token)}`,
  });

beforeEach(async () => {
  provider = new Provider();
  await provider.start();
});
afterEach(async () => {
  await app?.close();
  await provider.stop();
});

describe('single sign-on, end to end', () => {
  it('signs someone in from their groups and goes back to the page they opened', async () => {
    await start();
    const b = new Browser(app);
    const back = await b.signIn(provider, SAM, `?next=${encodeURIComponent(`/sites/${site}?tab=panels`)}`);
    expect(back.status).toBe(302);
    expect(back.location).toBe(`/sites/${site}?tab=panels`);
    const me = await b.go('GET', '/api/auth/me');
    expect(me.body).toMatchObject({ user: { displayName: 'Sam Field' }, ssoRecheck: false });
    expect(sessions()).toMatchObject([{ sso_subject: 'sam', sso_sid: 'sid-1' }]);
  });

  it('only goes back to pages of this app', async () => {
    expect(safeNext('/sites/3?x=1')).toBe('/sites/3?x=1');
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', '/\t/evil.example', '', null]) {
      expect(safeNext(bad)).toBeNull();
    }
    await start();
    const back = await new Browser(app).signIn(provider, SAM, `?next=${encodeURIComponent('//evil.example')}`);
    expect(back.location).toBe('/');
  });

  it('says so on the sign-in page when the provider cannot be reached', async () => {
    provider.up = false;
    await start({ OIDC_CLIENT_ID: 'unreached' }); // its own client, so discovery is not already cached
    const r = await new Browser(app).go('GET', '/api/auth/oidc/start');
    expect(r.status).toBe(302);
    expect(decodeURIComponent(r.location!)).toMatch(/^\/login\?error=Could not reach the sign-in provider/);
  });
});

describe('the provider ends sessions (back-channel logout)', () => {
  it('signs that person out, and only them', async () => {
    await start();
    const sam = new Browser(app);
    await sam.signIn(provider, SAM);
    const kim = new Browser(app);
    await kim.signIn(provider, {
      ...SAM,
      sub: 'kim',
      preferred_username: 'kim',
      name: 'Kim',
      email: 'kim@example.com',
    });

    const r = await sendLogout(await provider.logoutToken());
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect((await sam.go('GET', '/api/auth/me')).status).toBe(401);
    expect((await kim.go('GET', '/api/auth/me')).status).toBe(200);
    expect((await admin.get('/api/auth/me')).status).toBe(200); // a password session is not the provider's to end
  });

  it('ends one browser when the token names its session, all of them when it names the person', async () => {
    await start();
    const laptop = new Browser(app);
    await laptop.signIn(provider, SAM);
    const phone = new Browser(app);
    await phone.signIn(provider, SAM);
    db.prepare("UPDATE sessions SET sso_sid = 'sid-2' WHERE rowid = (SELECT MAX(rowid) FROM sessions)").run();

    expect((await sendLogout(await provider.logoutToken({ sid: 'sid-2' }))).statusCode).toBe(200);
    expect((await phone.go('GET', '/api/auth/me')).status).toBe(401);
    expect((await laptop.go('GET', '/api/auth/me')).status).toBe(200);

    expect((await sendLogout(await provider.logoutToken({ sid: undefined }))).statusCode).toBe(200);
    expect((await laptop.go('GET', '/api/auth/me')).status).toBe(401);
  });

  it('refuses tokens that are not the provider’s logout tokens', async () => {
    await start();
    const sam = new Browser(app);
    await sam.signIn(provider, SAM);
    const other = await generateKeyPair('RS256');
    const bad = [
      '',
      'not-a-token',
      await provider.logoutToken({}, other.privateKey), // signed by someone else
      await provider.logoutToken({}, new TextEncoder().encode('s'.repeat(40)) as never, 'HS256'), // a shared secret
      await provider.logoutToken({ aud: 'another-app' }),
      await provider.logoutToken({ iss: 'https://evil.example' }),
      await provider.logoutToken({ events: { 'something-else': {} } }),
      await provider.logoutToken({ events: undefined }),
      await provider.logoutToken({ nonce: 'n' }), // an ID token, replayed as a logout token
      await provider.logoutToken({ sub: undefined, sid: undefined }),
      await provider.sign({ sub: 'sam', events: { [LOGOUT_EVENT]: {} }, exp: 1 }), // long expired
    ];
    for (const token of bad) expect((await sendLogout(token)).statusCode, token).toBe(400);
    expect((await sam.go('GET', '/api/auth/me')).status).toBe(200);
  });
});

describe('re-checking single sign-on', () => {
  it('asks the web app to go back through the provider, and replaces the session when it has', async () => {
    await start();
    const b = new Browser(app);
    await b.signIn(provider, SAM);
    age(25);
    const me = await b.go('GET', '/api/auth/me');
    expect(me.status).toBe(200); // still signed in: nothing being typed is lost
    expect(me.body.ssoRecheck).toBe(true);
    expect((await admin.get('/api/auth/me')).body.ssoRecheck).toBe(false); // password sessions are never asked

    const back = await b.signIn(provider, { ...SAM, groups: ['Electricians', 'Supervisors'] }, '?next=%2Faccount');
    expect(back.location).toBe('/account');
    expect((await b.go('GET', '/api/auth/me')).body.ssoRecheck).toBe(false);
    expect(sessions()).toHaveLength(1); // the old session was replaced, not added to
    const groups = db.prepare("SELECT sso_groups FROM users WHERE username = 'sam'").get() as { sso_groups: string };
    expect(JSON.parse(groups.sso_groups)).toEqual(['Electricians', 'Supervisors']); // and groups are fresh
  });

  it('ends a session that was not re-checked in twice the time', async () => {
    await start();
    const b = new Browser(app);
    await b.signIn(provider, SAM);
    age(49);
    expect((await b.go('GET', '/api/auth/me')).status).toBe(401);
    expect(sessions()).toHaveLength(0);
  });

  it('can be turned off', async () => {
    await start({ OIDC_RECHECK_HOURS: '0' });
    const b = new Browser(app);
    await b.signIn(provider, SAM);
    age(24 * 20);
    expect((await b.go('GET', '/api/auth/me')).body.ssoRecheck).toBe(false);
  });

  it('ends what someone had open when they are no longer in an allowed group', async () => {
    await start({ OIDC_ALLOWED_GROUPS: 'Electricians' });
    const b = new Browser(app);
    await b.signIn(provider, SAM);
    const phone = new Browser(app);
    await phone.signIn(provider, SAM);
    age(25);
    const back = await b.signIn(provider, { ...SAM, groups: ['Retired'] });
    expect(decodeURIComponent(back.location!)).toMatch(/^\/login\?error=.*not in a group/);
    expect((await b.go('GET', '/api/auth/me')).status).toBe(401);
    expect((await phone.go('GET', '/api/auth/me')).status).toBe(401);
  });
});

describe('signing out', () => {
  it('only ends the session here by default', async () => {
    await start();
    const b = new Browser(app);
    await b.signIn(provider, SAM);
    expect((await b.go('POST', '/api/auth/logout', {})).body).toEqual({ ok: true });
    expect((await b.go('GET', '/api/auth/me')).status).toBe(401);
  });

  it('also signs out of the provider when that is turned on', async () => {
    await start({ OIDC_SIGN_OUT: 'true' });
    const b = new Browser(app);
    await b.signIn(provider, SAM);
    const out = await b.go('POST', '/api/auth/logout', {});
    const to = new URL(out.body.redirect);
    expect(to.origin + to.pathname).toBe(`${provider.issuer}/end-session`);
    expect(to.searchParams.get('post_logout_redirect_uri')).toBe('https://breakers.example.com/login');
    expect(to.searchParams.get('id_token_hint')).toMatch(/^ey/);
    expect((await b.go('GET', '/api/auth/me')).status).toBe(401);
    // a password session has no provider to sign out of
    expect((await admin.post('/api/auth/logout')).body).toEqual({ ok: true });
  });

  it('tells the settings page what the provider supports', async () => {
    await start();
    expect((await admin.post('/api/admin/sso-check')).body).toEqual({
      ok: true,
      issuer: provider.issuer,
      signOut: true,
      backchannelLogout: true,
    });
    expect((await admin.get('/api/admin/settings')).body).toMatchObject({
      backchannelLogoutUri: 'https://breakers.example.com/api/auth/oidc/backchannel-logout',
      postLogoutUri: 'https://breakers.example.com/login',
    });
  });
});
