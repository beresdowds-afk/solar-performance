import crypto from 'node:crypto';
import type express from 'express';
import { resolveRequiredSecret } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import {
  buildTransactionalEmailHtml,
  confirmOtpVerification,
  createOtpVerification,
  isSendchampConfigured,
  sendEmail,
  type SendchampDispatchContext,
  type SendchampOtpChannel,
} from './sendchamp.ts';
import type { AccountPurpose, PlatformUser, UserRole } from './types.ts';

function getMfaEncryptionKey(): Buffer {
  return crypto.createHash('sha256').update(resolveRequiredSecret('AUTH_SESSION_SECRET')).digest();
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(): string {
  const bytes = crypto.randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

function decodeBase32(secret: string): Buffer {
  const clean = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function computeTotpCode(base32Secret: string, stepOffset = 0): string {
  const key = decodeBase32(base32Secret);
  const counter = Math.floor(Date.now() / 1000 / 30) + stepOffset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1000000;
  return String(code).padStart(6, '0');
}

export function verifyTotpCode(base32Secret: string, submittedCode: string): boolean {
  const clean = submittedCode.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  for (const offset of [-1, 0, 1]) {
    const expected = computeTotpCode(base32Secret, offset);
    if (crypto.timingSafeEqual(Buffer.from(clean), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

export function encryptMfaSecret(secret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getMfaEncryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptMfaSecret(ciphertext: string): string {
  const [ivHex, tagHex, encHex] = ciphertext.split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', getMfaEncryptionKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
}

export function hasEnabledMfa(userId: string): boolean {
  const row = db
    .prepare(`SELECT id FROM user_mfa_methods WHERE user_id = ? AND status = 'ENABLED' LIMIT 1`)
    .get(userId);
  return Boolean(row);
}

export function hasActiveSupportElevation(actorUserId: string, targetOrgId: string): {
  active: boolean;
  elevationId?: string;
  expiresAt?: string;
} {
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT id, expires_at FROM support_elevations
       WHERE actor_user_id = ? AND target_organisation_id = ?
         AND revoked_at IS NULL AND starts_at <= ? AND expires_at > ?
       ORDER BY expires_at DESC LIMIT 1`
    )
    .get(actorUserId, targetOrgId, now, now) as { id: string; expires_at: string } | undefined;

  if (!row) return { active: false };
  return { active: true, elevationId: row.id, expiresAt: row.expires_at };
}

export function rotateUserSession(sessionId: string, mfaVerified?: boolean): { rawSessionToken: string; rawCsrfToken: string } {
  const rawSessionToken = crypto.randomBytes(32).toString('base64url');
  const rawCsrfToken = crypto.randomBytes(24).toString('base64url');
  const now = new Date().toISOString();
  if (typeof mfaVerified === 'boolean') {
    db.prepare(
      `UPDATE user_sessions SET session_hash = ?, csrf_token_hash = ?, mfa_verified = ?, last_seen_at = ? WHERE id = ?`
    ).run(sha256Hex(rawSessionToken), sha256Hex(rawCsrfToken), mfaVerified ? 1 : 0, now, sessionId);
  } else {
    db.prepare(
      `UPDATE user_sessions SET session_hash = ?, csrf_token_hash = ?, last_seen_at = ? WHERE id = ?`
    ).run(sha256Hex(rawSessionToken), sha256Hex(rawCsrfToken), now, sessionId);
  }
  return { rawSessionToken, rawCsrfToken };
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizePhoneE164(phone: string): string | null {
  const cleaned = phone.replace(/[\s()-]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) return cleaned;
  // Support Nigeria local 11-digit format e.g. 0803... -> +234803...
  if (/^0[789]\d{9}$/.test(cleaned)) return `+234${cleaned.slice(1)}`;
  return null;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const target = Buffer.from(hex, 'hex');
  if (derived.length !== target.length) return false;
  return crypto.timingSafeEqual(derived, target);
}

export function sha256Hex(val: string): string {
  return crypto.createHash('sha256').update(val).digest('hex');
}

export function hmacToken(val: string): string {
  return crypto.createHmac('sha256', resolveRequiredSecret('AUTH_SESSION_SECRET')).update(val).digest('hex');
}

export function validatePasswordStrength(password: string): string | null {
  if (password.length < 8) return 'Password must be at least 8 characters long.';
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/\d/.test(password)) {
    return 'Password must include uppercase, lowercase, and at least one number.';
  }
  return null;
}

export function parseCookies(req: express.Request): Record<string, string> {
  const raw = req.header('cookie') || '';
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function isRateLimitedChallenge(destination: string, channel: string): boolean {
  const windowCutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const row = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM verification_challenges
       WHERE destination = ? AND channel = ? AND created_at > ?`
    )
    .get(destination, channel, windowCutoff) as { cnt: number };
  return row.cnt >= 5;
}

export function issueVerificationChallenge(params: {
  userId: string;
  channel: 'email_verify' | 'phone_otp' | 'password_reset';
  destination: string;
}): { challengeId: string; code: string; expiresAt: string } {
  const code =
    params.channel === 'phone_otp'
      ? String(crypto.randomInt(100000, 999999))
      : crypto.randomBytes(18).toString('base64url');
  const challengeId = `chl_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

  db.prepare(
    `INSERT INTO verification_challenges (id, user_id, channel, destination, code_hash, attempts, max_attempts, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, 5, ?, ?)`
  ).run(challengeId, params.userId, params.channel, params.destination, hmacToken(code), expiresAt, now.toISOString());

  return { challengeId, code, expiresAt };
}

export function redeemVerificationChallenge(params: {
  channel: 'email_verify' | 'phone_otp' | 'password_reset';
  destination: string;
  code: string;
}): { ok: true; userId: string } | { ok: false; error: string } {
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT * FROM verification_challenges
       WHERE channel = ? AND destination = ? AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(params.channel, params.destination) as
    | {
        id: string;
        user_id: string;
        code_hash: string;
        attempts: number;
        max_attempts: number;
        expires_at: string;
      }
    | undefined;

  if (!row) {
    return { ok: false, error: 'No active verification challenge found for this destination.' };
  }

  if (row.expires_at < now) {
    return { ok: false, error: 'Verification code has expired. Request a fresh code.' };
  }

  if (row.attempts >= row.max_attempts) {
    return { ok: false, error: 'Maximum verification attempts exceeded. Request a new code.' };
  }

  const submittedHash = hmacToken(params.code.trim());
  const match =
    submittedHash.length === row.code_hash.length &&
    crypto.timingSafeEqual(Buffer.from(submittedHash), Buffer.from(row.code_hash));

  if (!match) {
    db.prepare('UPDATE verification_challenges SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    return { ok: false, error: 'Invalid verification code.' };
  }

  db.prepare('UPDATE verification_challenges SET consumed_at = ? WHERE id = ?').run(now, row.id);
  return { ok: true, userId: row.user_id };
}

export async function dispatchVerificationChallengeViaSendchamp(
  params: {
    challengeId: string;
    userId: string;
    channel: 'email_verify' | 'phone_otp' | 'password_reset';
    destination: string;
    code: string;
    displayName?: string;
    otpTransport?: SendchampOtpChannel;
  },
  ctx?: SendchampDispatchContext
): Promise<{
  delivered: boolean;
  transport: 'sendchamp_otp' | 'sendchamp_email' | 'sandbox_verification_inbox';
  providerReference: string | null;
  error: string | null;
}> {
  if (!isSendchampConfigured(ctx?.env)) {
    return {
      delivered: false,
      transport: 'sandbox_verification_inbox',
      providerReference: null,
      error: null,
    };
  }

  const dispatchCtx: SendchampDispatchContext = {
    ...ctx,
    actorUserId: params.userId,
    relatedResourceType: 'verification_challenge',
    relatedResourceId: params.challengeId,
  };

  if (params.channel === 'phone_otp') {
    const otpChannel: SendchampOtpChannel =
      params.otpTransport === 'whatsapp' || params.otpTransport === 'voice' ? params.otpTransport : 'sms';
    const res = await createOtpVerification(
      {
        channel: otpChannel,
        customerMobileNumber: params.destination,
        tokenType: 'numeric',
        tokenLength: 6,
        expirationMinutes: 10,
        metaData: { challenge_id: params.challengeId, user_id: params.userId },
      },
      dispatchCtx
    );

    if (res.ok && res.providerReference) {
      db.prepare(
        `INSERT OR REPLACE INTO verification_provider_refs (challenge_id, provider, provider_reference, delivery_channel, created_at)
         VALUES (?, 'sendchamp', ?, ?, ?)`
      ).run(params.challengeId, res.providerReference, otpChannel, new Date().toISOString());
    }

    return {
      delivered: res.ok,
      transport: 'sendchamp_otp',
      providerReference: res.providerReference,
      error: res.error,
    };
  }

  const isReset = params.channel === 'password_reset';
  const subject = isReset
    ? 'Reset your Solar Performance Intelligence password'
    : 'Verify your Solar Performance Intelligence email';
  const html = buildTransactionalEmailHtml({
    heading: isReset ? 'Password Reset Verification' : 'Verify Your Email Address',
    greeting: params.displayName ? `Hello ${params.displayName},` : undefined,
    bodyParagraphs: isReset
      ? [
          'We received a request to reset your Solar Performance Intelligence account password.',
          'Enter this single-use verification token within 10 minutes to complete your password reset:',
        ]
      : [
          'Thank you for registering with Solar Performance Intelligence.',
          'Enter this single-use verification token within 10 minutes to activate your account:',
        ],
    highlightCode: params.code,
  });

  const emailRes = await sendEmail(
    {
      to: { email: params.destination, name: params.displayName || params.destination },
      subject,
      body: html,
      bodyType: 'text/html',
    },
    dispatchCtx
  );

  return {
    delivered: emailRes.ok,
    transport: 'sendchamp_email',
    providerReference: emailRes.providerReference,
    error: emailRes.error,
  };
}

export async function redeemVerificationChallengeAsync(
  params: {
    channel: 'email_verify' | 'phone_otp' | 'password_reset';
    destination: string;
    code: string;
  },
  ctx?: SendchampDispatchContext
): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT * FROM verification_challenges
       WHERE channel = ? AND destination = ? AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(params.channel, params.destination) as
    | {
        id: string;
        user_id: string;
        code_hash: string;
        attempts: number;
        max_attempts: number;
        expires_at: string;
      }
    | undefined;

  if (!row) {
    return { ok: false, error: 'No active verification challenge found for this destination.' };
  }

  if (row.expires_at < now) {
    return { ok: false, error: 'Verification code has expired. Request a fresh code.' };
  }

  if (row.attempts >= row.max_attempts) {
    return { ok: false, error: 'Maximum verification attempts exceeded. Request a new code.' };
  }

  const providerRef = db
    .prepare(
      `SELECT provider, provider_reference FROM verification_provider_refs
       WHERE challenge_id = ? AND provider = 'sendchamp'`
    )
    .get(row.id) as { provider: string; provider_reference: string } | undefined;

  if (providerRef) {
    const confirmRes = await confirmOtpVerification(
      {
        verificationCode: params.code.trim(),
        verificationReference: providerRef.provider_reference,
      },
      {
        ...ctx,
        actorUserId: row.user_id,
        relatedResourceType: 'verification_challenge',
        relatedResourceId: row.id,
      }
    );

    if (!confirmRes.ok) {
      db.prepare('UPDATE verification_challenges SET attempts = attempts + 1 WHERE id = ?').run(row.id);
      return { ok: false, error: 'Invalid verification code.' };
    }

    db.prepare('UPDATE verification_challenges SET consumed_at = ? WHERE id = ?').run(now, row.id);
    return { ok: true, userId: row.user_id };
  }

  const submittedHash = hmacToken(params.code.trim());
  const match =
    submittedHash.length === row.code_hash.length &&
    crypto.timingSafeEqual(Buffer.from(submittedHash), Buffer.from(row.code_hash));

  if (!match) {
    db.prepare('UPDATE verification_challenges SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    return { ok: false, error: 'Invalid verification code.' };
  }

  db.prepare('UPDATE verification_challenges SET consumed_at = ? WHERE id = ?').run(now, row.id);
  return { ok: true, userId: row.user_id };
}

export function createUserSession(params: {
  userId: string;
  activeOrgId: string | null;
  deviceLabel: string;
  platform: string;
  browser: string;
  origin: string;
  mfaVerified?: boolean;
}): { rawSessionToken: string; rawCsrfToken: string; sessionId: string; deviceId: string; expiresAt: string } {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 7 * 86400 * 1000).toISOString();
  const deviceId = `dev_${crypto.randomUUID().slice(0, 10)}`;
  const sessionId = `ses_${crypto.randomUUID().slice(0, 10)}`;
  const rawSessionToken = crypto.randomBytes(32).toString('base64url');
  const rawCsrfToken = crypto.randomBytes(24).toString('base64url');

  db.prepare(
    `INSERT INTO user_devices (id, user_id, device_label, platform, browser, origin, last_seen_at, trusted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    deviceId,
    params.userId,
    params.deviceLabel.slice(0, 80),
    params.platform.slice(0, 40),
    params.browser.slice(0, 40),
    params.origin.slice(0, 120),
    now.toISOString(),
    now.toISOString()
  );

  db.prepare(
    `INSERT INTO user_sessions (id, user_id, session_hash, csrf_token_hash, device_id, active_org_id, mfa_verified, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId,
    params.userId,
    sha256Hex(rawSessionToken),
    sha256Hex(rawCsrfToken),
    deviceId,
    params.activeOrgId,
    params.mfaVerified ? 1 : 0,
    now.toISOString(),
    now.toISOString(),
    expiresAt
  );

  return { rawSessionToken, rawCsrfToken, sessionId, deviceId, expiresAt };
}

export function resolveCookieSession(req: express.Request): {
  sessionId: string;
  deviceId: string;
  user: PlatformUser;
  activeOrgId: string | null;
  csrfTokenHash: string;
  mfaVerified: boolean;
} | null {
  const cookies = parseCookies(req);
  const bearer = req.header('authorization')?.replace(/^Bearer\s+/i, '');
  const rawToken = cookies.sp_session || bearer;
  if (!rawToken) return null;

  const now = new Date().toISOString();
  const sess = db
    .prepare(
      `SELECT s.*, d.revoked_at as device_revoked_at
       FROM user_sessions s
       JOIN user_devices d ON d.id = s.device_id
       WHERE s.session_hash = ? AND s.revoked_at IS NULL AND d.revoked_at IS NULL AND s.expires_at > ?`
    )
    .get(sha256Hex(rawToken), now) as
    | {
        id: string;
        user_id: string;
        device_id: string;
        active_org_id: string | null;
        csrf_token_hash: string;
        mfa_verified: number;
      }
    | undefined;

  if (!sess) return null;

  const user = db
    .prepare(
      `SELECT * FROM platform_users WHERE id = ? AND status NOT IN ('DEACTIVATED', 'LOCKED', 'SUSPENDED')`
    )
    .get(sess.user_id) as PlatformUser | undefined;

  if (!user) return null;

  db.prepare('UPDATE user_sessions SET last_seen_at = ? WHERE id = ?').run(now, sess.id);
  db.prepare('UPDATE user_devices SET last_seen_at = ? WHERE id = ?').run(now, sess.device_id);

  return {
    sessionId: sess.id,
    deviceId: sess.device_id,
    user,
    activeOrgId: sess.active_org_id,
    csrfTokenHash: sess.csrf_token_hash,
    mfaVerified: Boolean(sess.mfa_verified),
  };
}

export function getUserProfileSummary(userId: string) {
  const user = db.prepare('SELECT * FROM platform_users WHERE id = ?').get(userId) as PlatformUser | undefined;
  if (!user) return null;

  const contacts = db
    .prepare(
      'SELECT id, contact_type, contact_value_normalized, is_primary, verification_status, verified_at FROM user_contacts WHERE user_id = ?'
    )
    .all(userId);

  const identities = db
    .prepare(
      'SELECT id, provider, email_normalized, phone_e164, credential_status, verified_at, created_at FROM user_identities WHERE user_id = ?'
    )
    .all(userId);

  const memberships = db
    .prepare(
      `SELECT m.*, t.name as organisation_name, op.onboarding_stage, op.completed_stages_json
       FROM organisation_memberships m
       JOIN tenants t ON t.id = m.organisation_id
       LEFT JOIN organisation_profiles op ON op.organisation_id = m.organisation_id
       WHERE m.user_id = ? AND m.status = 'ACTIVE'`
    )
    .all(userId);

  const grants = db
    .prepare(
      `SELECT g.*, i.site_name, i.city, t.name as organisation_name
       FROM installation_access_grants g
       JOIN installations i ON i.id = g.installation_id
       JOIN tenants t ON t.id = g.organisation_id
       WHERE g.user_id = ? AND g.status = 'ACTIVE'`
    )
    .all(userId)
    .map((g: Record<string, unknown>) => ({
      ...g,
      permission_set: JSON.parse(String(g.permission_set_json || '[]')),
    }));

  const consents = db
    .prepare('SELECT consent_type, policy_version, accepted_at, locale FROM user_consents WHERE user_id = ? AND withdrawn_at IS NULL')
    .all(userId);

  return {
    user,
    contacts,
    identities,
    memberships,
    installation_grants: grants,
    consents,
  };
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function ensureUserRoleCompatibility(role: string): UserRole {
  const valid: UserRole[] = [
    'platform_admin',
    'knowledge_curator',
    'installer_principal',
    'support_agent',
    'technician',
    'customer',
    'contributor',
  ];
  return valid.includes(role as UserRole) ? (role as UserRole) : 'support_agent';
}

export function logIdentityAudit(params: {
  orgId?: string | null;
  userId: string;
  role?: UserRole;
  action: string;
  resourceType: string;
  resourceId: string;
  details: Record<string, unknown>;
}) {
  const fallbackTenant =
    params.orgId ||
    ((db.prepare('SELECT id FROM tenants LIMIT 1').get() as { id: string } | undefined)?.id ?? 'tenant-helios-ng');
  recordAuditEvent({
    tenant_id: fallbackTenant,
    actor_user_id: params.userId,
    actor_role: params.role || 'customer',
    action: params.action,
    resource_type: params.resourceType,
    resource_id: params.resourceId,
    details: params.details,
  });
}

export function registerAccountFromRegistration(params: {
  displayName: string;
  purpose: AccountPurpose;
  method: 'email_password' | 'phone_otp';
  email?: string;
  phone?: string;
  password?: string;
  countryCode?: string;
  timezone?: string;
  locale?: string;
  acceptedTerms: boolean;
}) {
  const now = new Date().toISOString();
  const userId = `pusr_${crypto.randomUUID().slice(0, 10)}`;

  if (!params.acceptedTerms) {
    throw new Error('CONSENT_REQUIRED: Terms of service and privacy notice acceptance is required.');
  }

  let normalizedEmail: string | null = null;
  let normalizedPhone: string | null = null;
  let pwdHash: string | null = null;

  if (params.method === 'email_password') {
    if (!params.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(params.email.trim())) {
      throw new Error('INVALID_EMAIL: Enter a valid email address.');
    }
    normalizedEmail = normalizeEmail(params.email);
    const pwdErr = validatePasswordStrength(params.password || '');
    if (pwdErr) throw new Error(`WEAK_PASSWORD: ${pwdErr}`);
    pwdHash = hashPassword(params.password!);

    const existing = db
      .prepare(`SELECT id FROM user_contacts WHERE contact_type = 'email' AND contact_value_normalized = ?`)
      .get(normalizedEmail);
    if (existing) {
      throw new Error('IDENTITY_EXISTS: An account with this email already exists. Sign in or link your account.');
    }
  } else {
    normalizedPhone = normalizePhoneE164(params.phone || '');
    if (!normalizedPhone) {
      throw new Error('INVALID_PHONE: Enter a valid phone number in E.164 (e.g. +234803...) or local Nigerian format.');
    }
    const existing = db
      .prepare(`SELECT id FROM user_contacts WHERE contact_type = 'phone' AND contact_value_normalized = ?`)
      .get(normalizedPhone);
    if (existing) {
      throw new Error('IDENTITY_EXISTS: An account with this phone number already exists. Sign in with Phone OTP.');
    }
  }

  db.prepare(
    `INSERT INTO platform_users (id, display_name, status, account_purpose, country_code, locale, timezone, created_at, updated_at)
     VALUES (?, ?, 'CONTACT_VERIFICATION_PENDING', ?, ?, ?, ?, ?, ?)`
  ).run(
    userId,
    params.displayName.trim(),
    params.purpose,
    params.countryCode || 'NG',
    params.locale || 'en-NG',
    params.timezone || 'Africa/Lagos',
    now,
    now
  );

  if (normalizedEmail) {
    db.prepare(
      `INSERT INTO user_contacts (id, user_id, contact_type, contact_value_normalized, is_primary, verification_status)
       VALUES (?, ?, 'email', ?, 1, 'UNVERIFIED')`
    ).run(`cnt_${crypto.randomUUID().slice(0, 8)}`, userId, normalizedEmail);

    db.prepare(
      `INSERT INTO user_identities (id, user_id, provider, provider_subject, email_normalized, password_hash, credential_status, created_at)
       VALUES (?, ?, 'email_password', ?, ?, ?, 'ACTIVE', ?)`
    ).run(`idn_${crypto.randomUUID().slice(0, 8)}`, userId, normalizedEmail, normalizedEmail, pwdHash, now);
  }

  if (normalizedPhone) {
    db.prepare(
      `INSERT INTO user_contacts (id, user_id, contact_type, contact_value_normalized, is_primary, verification_status)
       VALUES (?, ?, 'phone', ?, 1, 'UNVERIFIED')`
    ).run(`cnt_${crypto.randomUUID().slice(0, 8)}`, userId, normalizedPhone);

    db.prepare(
      `INSERT INTO user_identities (id, user_id, provider, provider_subject, phone_e164, credential_status, created_at)
       VALUES (?, ?, 'phone_otp', ?, ?, 'ACTIVE', ?)`
    ).run(`idn_${crypto.randomUUID().slice(0, 8)}`, userId, normalizedPhone, normalizedPhone, now);
  }

  db.prepare(
    `INSERT INTO user_consents (id, user_id, consent_type, policy_version, accepted_at, source, locale)
     VALUES (?, ?, 'terms_and_privacy', 'v1.1-2026-11-20', ?, 'self_registration', ?)`
  ).run(`cns_${crypto.randomUUID().slice(0, 8)}`, userId, now, params.locale || 'en-NG');

  const challenge = normalizedEmail
    ? issueVerificationChallenge({ userId, channel: 'email_verify', destination: normalizedEmail })
    : issueVerificationChallenge({ userId, channel: 'phone_otp', destination: normalizedPhone! });

  logIdentityAudit({
    userId,
    action: 'USER_REGISTERED',
    resourceType: 'platform_user',
    resourceId: userId,
    details: { method: params.method, purpose: params.purpose },
  });

  return {
    userId,
    destination: normalizedEmail || normalizedPhone!,
    channel: normalizedEmail ? ('email_verify' as const) : ('phone_otp' as const),
    challenge,
  };
}
