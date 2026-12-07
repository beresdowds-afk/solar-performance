import crypto from 'node:crypto';
import type express from 'express';

const PLACEHOLDER_SECRET_PATTERNS = [
  /^change_me/i,
  /^replace_me/i,
  /^example/i,
  /^default/i,
  /^test_secret$/i,
  /^dev[-_]/i,
];

const ephemeralFallbackSecrets = new Map<string, string>();
const warnedFallbackSecrets = new Set<string>();

export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production';
}

export function isTestEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT);
}

/**
 * Header-based persona switching (x-user-id / unauthenticated x-tenant-id) is strictly forbidden in production.
 * In development/test, it can also be disabled explicitly via ALLOW_DEV_PERSONA_HEADERS=false.
 */
export function allowPersonaHeaderFallback(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isProduction(env)) {
    return false;
  }
  return env.ALLOW_DEV_PERSONA_HEADERS !== 'false';
}

/**
 * Mandatory TOTP MFA on platform_admin routes and L2 remote commands.
 * Defaults to true in production; configurable in dev/test via ENFORCE_ADMIN_MFA=true|false.
 */
export function isAdminMfaRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ENFORCE_ADMIN_MFA === 'true') return true;
  if (env.ENFORCE_ADMIN_MFA === 'false') return isProduction(env);
  return isProduction(env);
}

/**
 * Time-bound, purpose-bound support elevation requirement (TEN-010) for platform_admin cross-tenant access.
 * Defaults to true for authenticated cookie/Bearer sessions and unconditionally true in production.
 */
export function isSupportElevationEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isProduction(env)) return true;
  return env.ENFORCE_SUPPORT_ELEVATION !== 'false';
}

export function getBillingGraceDays(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.BILLING_GRACE_DAYS || 7);
  if (!Number.isFinite(parsed) || parsed < 1) return 7;
  return Math.min(30, Math.floor(parsed));
}

/**
 * Demo fleet/installation/telemetry/case seeding is strictly OFF in NODE_ENV=production
 * unless explicitly enabled via SEED_DEMO_DATA=true. In dev/test it defaults to true unless SEED_DEMO_DATA=false.
 */
export function shouldSeedDemoData(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.SEED_DEMO_DATA || '').trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return !isProduction(env);
}

export function getTrialDurationDays(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.TRIAL_DURATION_DAYS || 14);
  if (!Number.isFinite(parsed) || parsed < 1) return 14;
  return Math.min(90, Math.floor(parsed));
}

export function getSqliteDbPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.SQLITE_DB_PATH?.trim();
  return raw ? raw : undefined;
}

export function getRedisUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.REDIS_URL?.trim();
  return raw ? raw : null;
}

export function getAppBaseUrl(req?: express.Request, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.APP_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured) && !configured.includes('MY_APP_URL')) {
    return configured.replace(/\/$/, '');
  }
  if (req) {
    const proto = req.header('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'http';
    const host = req.header('x-forwarded-host')?.split(',')[0]?.trim() || req.get('host') || 'localhost:3000';
    return `${proto}://${host}`.replace(/\/$/, '');
  }
  return 'http://localhost:3000';
}

function isWeakOrPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 32) return true;
  return PLACEHOLDER_SECRET_PATTERNS.some((re) => re.test(trimmed));
}

export function resolveRequiredSecret(
  varName: 'AUTH_SESSION_SECRET' | 'PUSH_ENCRYPTION_KEY' | 'PAYMENT_WEBHOOK_SECRET',
  env: NodeJS.ProcessEnv = process.env
): string {
  const raw = env[varName]?.trim() || '';
  if (raw && !isWeakOrPlaceholderSecret(raw)) {
    return raw;
  }

  if (isProduction(env)) {
    const reason = !raw
      ? 'is not set'
      : 'is shorter than 32 characters or still set to a placeholder value';
    throw new Error(
      `FATAL_CONFIG_ERROR: ${varName} ${reason}. Production refuses to start with ephemeral or weak cryptographic secrets.`
    );
  }

  let fallback = ephemeralFallbackSecrets.get(varName);
  if (!fallback) {
    fallback = crypto.randomBytes(32).toString('hex');
    ephemeralFallbackSecrets.set(varName, fallback);
    if (!warnedFallbackSecrets.has(varName) && !isTestEnv(env)) {
      warnedFallbackSecrets.add(varName);
      console.warn(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'warn',
          service: 'solar-performance-intelligence',
          event: 'EPHEMERAL_DEV_SECRET_GENERATED',
          secret_var: varName,
          note: 'Using ephemeral in-memory secret in non-production mode. Set a >=32-char secret before production deployment.',
        })
      );
    }
  }
  return fallback;
}

export function validateRuntimeConfiguration(env: NodeJS.ProcessEnv = process.env): {
  ok: boolean;
  mode: string;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const name of ['AUTH_SESSION_SECRET', 'PUSH_ENCRYPTION_KEY', 'PAYMENT_WEBHOOK_SECRET'] as const) {
    try {
      resolveRequiredSecret(name, env);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    warnings.push('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not configured; Google OIDC sign-in will return 503.');
  }

  if (!env.REDIS_URL) {
    warnings.push('REDIS_URL not configured; rate-limit buckets are persisted in SQLite (single-node).');
  }

  if (!env.SENDCHAMP_PUBLIC_KEY?.trim()) {
    warnings.push('SENDCHAMP_PUBLIC_KEY not configured; SMS, Email, WhatsApp, and OTP verification will run in local sandbox mode.');
  }

  const hasPaystack = Boolean(
    env.PAYSTACK_LIVE_SECRET_KEY?.trim() || env.PAYSTACK_TEST_SECRET_KEY?.trim() || env.PAYSTACK_SECRET_KEY?.trim()
  );
  const hasOpay = Boolean(
    (env.OPAY_LIVE_SECRET_KEY?.trim() || env.OPAY_TEST_SECRET_KEY?.trim() || env.OPAY_SECRET_KEY?.trim()) &&
      (env.OPAY_LIVE_MERCHANT_ID?.trim() || env.OPAY_TEST_MERCHANT_ID?.trim() || env.OPAY_MERCHANT_ID?.trim())
  );
  if (!hasPaystack && !hasOpay) {
    warnings.push('Neither Paystack nor OPay credentials are configured; checkouts will run in local sandbox mode.');
  }

  if (!env.VAPID_PUBLIC_KEY?.trim() || !env.VAPID_PRIVATE_KEY?.trim()) {
    warnings.push('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not configured; non-production will use an ephemeral VAPID keypair.');
  }

  if (!env.GO54_API_EMAIL?.trim() || !env.GO54_API_KEY?.trim()) {
    warnings.push('GO54_API_EMAIL / GO54_API_KEY not configured; custom domains will verify live DNS directly without GO54 registrar automation.');
  }

  return {
    ok: errors.length === 0,
    mode: env.NODE_ENV || 'development',
    errors,
    warnings,
  };
}
