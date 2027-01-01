import path from 'node:path';
import { ssoButtonLabel, ssoProviderName } from '@cbt/core';
import { normaliseBasePath, withBasePath } from './basePath';
import type { SettingsStore } from './settings';

// Replaced at build time by esbuild (see build.mjs); undefined when running from source.
declare const __APP_VERSION__: string | undefined;

/** What the server needs before it can open the database. Everything else is a setting. */
export interface StartupConfig {
  port: number;
  host: string;
  dataDir: string;
  webDist: string | null;
  /** The path prefix the app is served under, e.g. `/breakers`; '' at the root. */
  basePath: string;
  bootstrapAdmin: { username: string; password: string } | null;
  version: string;
  /** Import from a photo (optional): set by ANTHROPIC_API_KEY. Null = off, nothing is sent anywhere. */
  claude: ClaudeConfig | null;
  /** Kept for the settings store: environment variables pin settings. */
  env: NodeJS.ProcessEnv;
}

/** How to reach Claude (the Anthropic API), which reads pictures of circuit directories for the Import page. */
export interface ClaudeConfig {
  /** The API key, or a gateway's token for this app when baseUrl is set. */
  apiKey: string;
  /** A gateway that holds the real key and a budget; null = the Anthropic API itself. */
  baseUrl: string | null;
  model: string;
  timeoutSeconds: number;
  /** Pictures per day for the whole server; 0 = no limit. */
  dailyLimit: number;
}

/** Startup values plus live settings (changes in the admin page apply without a restart). */
export interface Config extends StartupConfig {
  settings: SettingsStore;
  readonly publicUrl: string | null;
  /** The public address including the base path (no trailing slash), for links and QR codes. */
  readonly appUrl: string | null;
  readonly cookieSecure: boolean;
  readonly sessionDays: number;
  readonly oidc: { issuer: string; clientId: string; clientSecret: string; label: string; provider: string } | null;
}

/** A value, treating blank as unset (Unraid and compose files often pass empty strings). */
function text(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t ? t : undefined;
}

/** A positive whole number, or the fallback when blank. Invalid values stop startup. */
function int(v: string | undefined, fallback: number, name: string): number {
  const t = text(v);
  if (t === undefined) return fallback;
  const n = Number(t);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive whole number (got "${t}").`);
  return n;
}

function loadClaude(env: NodeJS.ProcessEnv): ClaudeConfig | null {
  const apiKey = text(env.ANTHROPIC_API_KEY);
  if (!apiKey) return null;
  const baseUrl = text(env.ANTHROPIC_BASE_URL)?.replace(/\/+$/, '') ?? null;
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
    throw new Error(`ANTHROPIC_BASE_URL must start with http:// or https:// (got "${baseUrl}").`);
  }
  const limit = text(env.CLAUDE_DAILY_LIMIT);
  return {
    apiKey,
    baseUrl,
    model: text(env.CLAUDE_MODEL) ?? 'claude-haiku-5-5',
    timeoutSeconds: int(env.CLAUDE_TIMEOUT, 90, 'CLAUDE_TIMEOUT'),
    dailyLimit: limit === '0' ? 0 : int(limit, 100, 'CLAUDE_DAILY_LIMIT'),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): StartupConfig {
  const adminUser = text(env.ADMIN_USERNAME);
  const adminPassword = text(env.ADMIN_PASSWORD);
  return {
    port: int(env.PORT, 2757, 'PORT'),
    host: text(env.HOST) ?? '0.0.0.0',
    dataDir: path.resolve(text(env.DATA_DIR) ?? './data'),
    webDist: text(env.WEB_DIST) ? path.resolve(text(env.WEB_DIST)!) : null,
    basePath: normaliseBasePath(env.BASE_PATH),
    bootstrapAdmin: adminUser && adminPassword ? { username: adminUser, password: adminPassword } : null,
    version: text(env.APP_VERSION) ?? (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev'),
    claude: loadClaude(env),
    env,
  };
}

export function withSettings(startup: StartupConfig, settings: SettingsStore): Config {
  return {
    ...startup,
    settings,
    get publicUrl() {
      return settings.get('publicUrl') || null;
    },
    get appUrl() {
      const url = settings.get('publicUrl');
      return url ? withBasePath(url, startup.basePath) : null;
    },
    get cookieSecure() {
      const mode = settings.get('cookieSecure');
      return mode === 'always' || (mode === 'auto' && settings.get('publicUrl').startsWith('https://'));
    },
    get sessionDays() {
      return settings.get('sessionDays');
    },
    /** Single sign-on is on when the provider is filled in and there is an address to come back to. */
    get oidc() {
      const issuer = settings.get('oidcIssuer');
      const clientId = settings.get('oidcClientId');
      const clientSecret = settings.get('oidcClientSecret');
      if (!issuer || !clientId || !clientSecret || !settings.get('publicUrl')) return null;
      return {
        issuer,
        clientId,
        clientSecret,
        label: ssoButtonLabel(issuer, settings.get('oidcLabel')),
        provider: ssoProviderName(issuer),
      };
    },
  };
}
