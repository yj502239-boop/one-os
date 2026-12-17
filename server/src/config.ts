import crypto from 'node:crypto';
import path from 'node:path';

const env = process.env.NODE_ENV || 'development';

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === 'true' || value === '1';
}

const port = Number(process.env.PORT || 4000);

export const config = {
  env,
  isProd: env === 'production',
  port,
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres@127.0.0.1:5432/oneos',
  sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(48).toString('hex'),
  sessionSecretGenerated: !process.env.SESSION_SECRET,
  sessionTtlHours: Number(process.env.SESSION_TTL_HOURS || 12),
  mfaChallengeTtlMinutes: 10,
  cookieName: 'oneos_session',
  cookieSecure: bool(process.env.COOKIE_SECURE, env === 'production'),
  rlEnforce: bool(process.env.RLS_ENFORCE, true),
  migrateOnStart: bool(process.env.MIGRATE_ON_START, true),
  storageDir: path.join(__dirname, '..', '..', 'storage'),
  publicDir: path.join(__dirname, '..', 'public'),
  appName: 'ONE OS',
  tagline: 'One Platform. Every Business. Complete Control.',
  // Optional self-hosted / free AI endpoint (OpenAI-compatible). The built-in
  // analytics assistant works fully without any external service.
  aiProviderUrl: process.env.AI_PROVIDER_URL || '',
  aiApiKey: process.env.AI_API_KEY || '',
  aiModel: process.env.AI_MODEL || '',
  platformOwnerEmail: process.env.PLATFORM_OWNER_EMAIL || 'owner@oneos.local',
  platformOwnerPassword: process.env.PLATFORM_OWNER_PASSWORD || '',
};

if (config.isProd && config.sessionSecretGenerated) {
  // eslint-disable-next-line no-console
  console.warn('[ONE OS] SESSION_SECRET is not set; using an ephemeral secret. Sessions will not survive a restart.');
}
