import crypto from 'node:crypto';
import type express from 'express';
import { db, recordAuditEvent } from './db.ts';
import {
  createPkcePair,
  createUserSession,
  decryptMfaSecret,
  encryptMfaSecret,
  ensureUserRoleCompatibility,
  generateTotpSecret,
  getUserProfileSummary,
  hashPassword,
  isRateLimitedChallenge,
  issueVerificationChallenge,
  logIdentityAudit,
  normalizeEmail,
  normalizePhoneE164,
  redeemVerificationChallenge,
  registerAccountFromRegistration,
  resolveCookieSession,
  rotateUserSession,
  sha256Hex,
  validatePasswordStrength,
  verifyPassword,
  verifyTotpCode,
} from './identity.ts';
import { buildDynamicManifest, encryptSensitivePushField, resolvePwaConfigForHost } from './pwa.ts';
import {
  evaluateEntitlement,
  getWebhookSigningKeyFingerprint,
  processVerifiedPaymentWebhook,
  provisionOrganisationIdempotent,
  signWebhookPayload,
  verifyWebhookSignature,
} from './subscriptions.ts';
import type { AccountPurpose, SubscriptionScopeType, UserRole } from './types.ts';

// Non-production local verification transport preview (only populated when no external SMS/SMTP provider is configured)
const sandboxChallengeInbox = new Map<string, { channel: string; code: string; expiresAt: string }>();

function recordSandboxDelivery(destination: string, channel: string, code: string, expiresAt: string) {
  if (process.env.NODE_ENV !== 'production' && !process.env.SMS_PROVIDER_KEY) {
    sandboxChallengeInbox.set(`${channel}:${destination}`, { channel, code, expiresAt });
  }
}

// Sliding-window rate limiter for auth, OTP, invitation, and checkout endpoints (SEC-004)
const rateBuckets = new Map<string, number[]>();
function checkRateLimit(bucketKey: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  const timestamps = (rateBuckets.get(bucketKey) || []).filter((t) => t > cutoff);
  if (timestamps.length >= maxRequests) {
    rateBuckets.set(bucketKey, timestamps);
    return true;
  }
  timestamps.push(now);
  rateBuckets.set(bucketKey, timestamps);
  return false;
}

function getClientIp(req: express.Request): string {
  const fwd = req.header('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function setSessionCookie(res: express.Response, req: express.Request, rawToken: string) {
  const isHttps = req.secure || req.header('x-forwarded-proto') === 'https';
  const parts = [
    `sp_session=${encodeURIComponent(rawToken)}`,
    'HttpOnly',
    'Path=/',
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
    `Max-Age=${7 * 86400}`,
  ];
  if (isHttps) {
    parts.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res: express.Response, req?: express.Request) {
  const isHttps = Boolean(req && (req.secure || req.header('x-forwarded-proto') === 'https'));
  const parts = [
    'sp_session=',
    'HttpOnly',
    'Path=/',
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isHttps) {
    parts.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function verifySubscriptionOwnership(
  sub: { id: string; scope_type: string; scope_id: string },
  userId: string,
  requireAdminRoleForOrg: boolean
): boolean {
  if (sub.scope_type === 'CUSTOMER') {
    return sub.scope_id === userId;
  }
  const membership = db
    .prepare(
      `SELECT role_key FROM organisation_memberships
       WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`
    )
    .get(sub.scope_id, userId) as { role_key: string } | undefined;
  if (!membership) {
    const platformAdmin = db
      .prepare(
        `SELECT id FROM organisation_memberships
         WHERE user_id = ? AND role_key = 'platform_admin' AND status = 'ACTIVE' LIMIT 1`
      )
      .get(userId);
    return Boolean(platformAdmin);
  }
  if (!requireAdminRoleForOrg) return true;
  return ['installer_principal', 'platform_admin'].includes(membership.role_key);
}

function requireOrgMembership(
  orgId: string,
  userId: string,
  allowedRoles?: UserRole[]
): { role_key: UserRole } | null {
  const membership = db
    .prepare(
      `SELECT role_key FROM organisation_memberships
       WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`
    )
    .get(orgId, userId) as { role_key: UserRole } | undefined;
  if (membership) {
    if (!allowedRoles || allowedRoles.includes(membership.role_key)) {
      return membership;
    }
    return null;
  }
  const platformAdmin = db
    .prepare(
      `SELECT role_key FROM organisation_memberships
       WHERE user_id = ? AND role_key = 'platform_admin' AND status = 'ACTIVE' LIMIT 1`
    )
    .get(userId) as { role_key: UserRole } | undefined;
  if (platformAdmin && (!allowedRoles || allowedRoles.includes('platform_admin'))) {
    return platformAdmin;
  }
  return null;
}

function requireV1Session(req: express.Request, res: express.Response, options?: { skipCsrf?: boolean }) {
  const sess = resolveCookieSession(req);
  if (!sess) {
    res.status(401).json({
      error: {
        code: 'AUTHENTICATION_REQUIRED',
        message: 'Sign in with a verified account session to perform this action.',
      },
    });
    return null;
  }

  // Enforce X-CSRF-Token on cookie-authenticated state-changing calls
  const usesCookie = Boolean(req.header('cookie')?.includes('sp_session='));
  const usesBearer = Boolean(req.header('authorization')?.startsWith('Bearer '));
  if (usesCookie && !usesBearer && !options?.skipCsrf && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    const csrf = req.header('x-csrf-token') || '';
    if (!csrf || sha256Hex(csrf) !== sess.csrfTokenHash) {
      res.status(403).json({
        error: {
          code: 'CSRF_TOKEN_INVALID',
          message: 'Missing or invalid X-CSRF-Token for cookie-authenticated write.',
        },
      });
      return null;
    }
  }

  return sess;
}

export function registerV1Routes(app: express.Express): void {
  // 0. Provider capabilities & development sandbox verification inbox (never leaks secrets)
  app.get('/api/v1/auth/providers', (_req, res) => {
    const googleConfigured = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
    res.json({
      google_oidc_configured: googleConfigured,
      email_password_enabled: true,
      phone_otp_enabled: true,
      sandbox_verification_inbox_enabled: process.env.NODE_ENV !== 'production' && !process.env.SMS_PROVIDER_KEY,
      webhook_signing_fingerprint: getWebhookSigningKeyFingerprint(),
    });
  });

  app.get('/api/v1/auth/sandbox-inbox', (req, res) => {
    if (process.env.NODE_ENV === 'production' || process.env.SMS_PROVIDER_KEY) {
      res.status(404).json({ error: { code: 'NOT_AVAILABLE', message: 'Not available in production.' } });
      return;
    }
    const destination = String(req.query.destination || '').trim();
    const channel = String(req.query.channel || '').trim();
    if (!destination || !channel) {
      res.json({ item: null });
      return;
    }
    const normalizedDest = channel === 'phone_otp' ? normalizePhoneE164(destination) || destination : normalizeEmail(destination);
    const entry = sandboxChallengeInbox.get(`${channel}:${normalizedDest}`) || null;
    res.json({ item: entry });
  });

  // 1. Self-Registration (Email+Password or Phone OTP)
  app.post('/api/v1/auth/register', (req, res) => {
    if (checkRateLimit(`reg:${getClientIp(req)}`, 20, 15 * 60 * 1000)) {
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many registration attempts. Please try again later.' } });
      return;
    }
    try {
      const { display_name, purpose, method, email, phone, password, country_code, timezone, locale, accepted_terms } =
        req.body as {
          display_name: string;
          purpose: AccountPurpose;
          method: 'email_password' | 'phone_otp';
          email?: string;
          phone?: string;
          password?: string;
          country_code?: string;
          timezone?: string;
          locale?: string;
          accepted_terms: boolean;
        };

      if (!display_name?.trim()) {
        res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Display name is required.' } });
        return;
      }

      const result = registerAccountFromRegistration({
        displayName: display_name,
        purpose: purpose || 'customer',
        method: method || 'email_password',
        email,
        phone,
        password,
        countryCode: country_code,
        timezone,
        locale,
        acceptedTerms: Boolean(accepted_terms),
      });

      recordSandboxDelivery(result.destination, result.channel, result.challenge.code, result.challenge.expiresAt);

      res.status(201).json({
        data: {
          user_id: result.userId,
          status: 'CONTACT_VERIFICATION_PENDING',
          verification_channel: result.channel,
          destination: result.destination,
          expires_at: result.challenge.expiresAt,
          delivery_transport:
            process.env.NODE_ENV !== 'production' && !process.env.SMS_PROVIDER_KEY
              ? 'sandbox_verification_inbox'
              : 'provider_dispatched',
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Registration failed.';
      const status = msg.startsWith('IDENTITY_EXISTS') ? 409 : 400;
      res.status(status).json({ error: { code: msg.split(':')[0], message: msg } });
    }
  });

  // 2. Email Verification Redemption (ID-003)
  app.post('/api/v1/auth/email/verify', (req, res) => {
    const { email, token, device_label, platform, browser } = req.body as {
      email: string;
      token: string;
      device_label?: string;
      platform?: string;
      browser?: string;
    };
    const normEmail = normalizeEmail(email || '');
    const redeemed = redeemVerificationChallenge({ channel: 'email_verify', destination: normEmail, code: token || '' });
    if (!redeemed.ok) {
      res.status(400).json({ error: { code: 'INVALID_VERIFICATION_TOKEN', message: redeemed.error } });
      return;
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE user_contacts SET verification_status = 'VERIFIED', verified_at = ?
       WHERE user_id = ? AND contact_type = 'email' AND contact_value_normalized = ?`
    ).run(now, redeemed.userId, normEmail);
    db.prepare(
      `UPDATE user_identities SET verified_at = ? WHERE user_id = ? AND email_normalized = ?`
    ).run(now, redeemed.userId, normEmail);
    db.prepare(`UPDATE platform_users SET status = 'ACTIVE', updated_at = ? WHERE id = ?`).run(now, redeemed.userId);

    const firstMembership = db
      .prepare(`SELECT organisation_id FROM organisation_memberships WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1`)
      .get(redeemed.userId) as { organisation_id: string } | undefined;

    const session = createUserSession({
      userId: redeemed.userId,
      activeOrgId: firstMembership?.organisation_id || null,
      deviceLabel: device_label || 'Web Browser',
      platform: platform || 'web',
      browser: browser || 'Chromium',
      origin: `${req.protocol}://${req.get('host')}`,
    });
    setSessionCookie(res, req, session.rawSessionToken);

    logIdentityAudit({
      userId: redeemed.userId,
      action: 'EMAIL_VERIFIED',
      resourceType: 'user_contact',
      resourceId: normEmail,
      details: { device_id: session.deviceId },
    });

    res.json({
      data: {
        verified: true,
        csrf_token: session.rawCsrfToken,
        profile: getUserProfileSummary(redeemed.userId),
      },
    });
  });

  // 3. Email + Password Sign-In
  app.post('/api/v1/auth/login', (req, res) => {
    const { email, password, device_label, platform, browser } = req.body as {
      email: string;
      password: string;
      device_label?: string;
      platform?: string;
      browser?: string;
    };

    const normEmail = normalizeEmail(email || '');
    if (checkRateLimit(`login:${getClientIp(req)}:${normEmail}`, 15, 15 * 60 * 1000)) {
      res.status(429).json({
        error: { code: 'RATE_LIMITED', message: 'Too many sign-in attempts. Wait 15 minutes before retrying.' },
      });
      return;
    }

    const ident = db
      .prepare(
        `SELECT ui.*, pu.status as user_status
         FROM user_identities ui
         JOIN platform_users pu ON pu.id = ui.user_id
         WHERE ui.provider = 'email_password' AND ui.email_normalized = ?`
      )
      .get(normEmail) as
      | { id: string; user_id: string; password_hash: string | null; verified_at: string | null; user_status: string }
      | undefined;

    if (!ident || !ident.password_hash || !verifyPassword(password || '', ident.password_hash)) {
      res.status(401).json({
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
      });
      return;
    }

    if (['SUSPENDED', 'LOCKED', 'DEACTIVATED'].includes(ident.user_status)) {
      res.status(403).json({
        error: {
          code: 'ACCOUNT_LOCKED_OR_SUSPENDED',
          message: 'This account is suspended or locked. Contact platform support.',
        },
      });
      return;
    }

    const contact = db
      .prepare(
        `SELECT verification_status FROM user_contacts WHERE user_id = ? AND contact_type = 'email' AND contact_value_normalized = ?`
      )
      .get(ident.user_id, normEmail) as { verification_status: string } | undefined;

    if (!contact || contact.verification_status !== 'VERIFIED') {
      res.status(403).json({
        error: {
          code: 'EMAIL_VERIFICATION_REQUIRED',
          message: 'Please verify your email address before signing in.',
        },
      });
      return;
    }

    const firstMembership = db
      .prepare(`SELECT organisation_id FROM organisation_memberships WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1`)
      .get(ident.user_id) as { organisation_id: string } | undefined;

    const session = createUserSession({
      userId: ident.user_id,
      activeOrgId: firstMembership?.organisation_id || null,
      deviceLabel: device_label || 'Web Browser',
      platform: platform || 'web',
      browser: browser || 'Browser',
      origin: `${req.protocol}://${req.get('host')}`,
    });
    setSessionCookie(res, req, session.rawSessionToken);

    logIdentityAudit({
      userId: ident.user_id,
      action: 'LOGIN_EMAIL_PASSWORD',
      resourceType: 'user_session',
      resourceId: session.sessionId,
      details: { device_id: session.deviceId },
    });

    res.json({
      data: {
        csrf_token: session.rawCsrfToken,
        session_token: session.rawSessionToken,
        profile: getUserProfileSummary(ident.user_id),
      },
    });
  });

  // 4. Phone Number OTP Request (ID-004 & ID-006 Anti-Enumeration)
  app.post('/api/v1/auth/phone/otp/request', (req, res) => {
    const { phone } = req.body as { phone: string };
    const normPhone = normalizePhoneE164(phone || '');
    if (!normPhone) {
      res.status(400).json({ error: { code: 'INVALID_PHONE', message: 'Enter a valid E.164 or Nigerian phone number.' } });
      return;
    }

    if (isRateLimitedChallenge(normPhone, 'phone_otp')) {
      res.status(429).json({
        error: { code: 'RATE_LIMITED', message: 'Too many OTP requests. Please wait 15 minutes before retrying.' },
      });
      return;
    }

    const contact = db
      .prepare(`SELECT user_id FROM user_contacts WHERE contact_type = 'phone' AND contact_value_normalized = ?`)
      .get(normPhone) as { user_id: string } | undefined;

    if (contact) {
      const challenge = issueVerificationChallenge({
        userId: contact.user_id,
        channel: 'phone_otp',
        destination: normPhone,
      });
      recordSandboxDelivery(normPhone, 'phone_otp', challenge.code, challenge.expiresAt);
    }

    // Uniform response regardless of account existence (ID-006)
    res.json({
      data: {
        ok: true,
        message: 'If this phone number is eligible, a 6-digit verification OTP has been dispatched.',
        destination: normPhone,
      },
    });
  });

  // 5. Phone Number OTP Verify (Sign-In + Phone Verification Only — never marks email verified!)
  app.post('/api/v1/auth/phone/otp/verify', (req, res) => {
    const { phone, code, device_label, platform, browser } = req.body as {
      phone: string;
      code: string;
      device_label?: string;
      platform?: string;
      browser?: string;
    };

    const normPhone = normalizePhoneE164(phone || '');
    if (!normPhone) {
      res.status(400).json({ error: { code: 'INVALID_PHONE', message: 'Invalid phone number format.' } });
      return;
    }

    const redeemed = redeemVerificationChallenge({ channel: 'phone_otp', destination: normPhone, code: code || '' });
    if (!redeemed.ok) {
      res.status(400).json({ error: { code: 'INVALID_OTP', message: redeemed.error } });
      return;
    }

    const userRow = db.prepare('SELECT status FROM platform_users WHERE id = ?').get(redeemed.userId) as
      | { status: string }
      | undefined;
    if (!userRow || ['SUSPENDED', 'LOCKED', 'DEACTIVATED'].includes(userRow.status)) {
      res.status(403).json({
        error: { code: 'ACCOUNT_LOCKED_OR_SUSPENDED', message: 'This account is suspended or locked.' },
      });
      return;
    }

    const now = new Date().toISOString();
    // Update ONLY phone verification status (Section 2.2)
    db.prepare(
      `UPDATE user_contacts SET verification_status = 'VERIFIED', verified_at = ?
       WHERE user_id = ? AND contact_type = 'phone' AND contact_value_normalized = ?`
    ).run(now, redeemed.userId, normPhone);
    db.prepare(
      `UPDATE user_identities SET verified_at = ? WHERE user_id = ? AND phone_e164 = ?`
    ).run(now, redeemed.userId, normPhone);
    db.prepare(`UPDATE platform_users SET status = 'ACTIVE', updated_at = ? WHERE id = ?`).run(now, redeemed.userId);

    const firstMembership = db
      .prepare(`SELECT organisation_id FROM organisation_memberships WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1`)
      .get(redeemed.userId) as { organisation_id: string } | undefined;

    const session = createUserSession({
      userId: redeemed.userId,
      activeOrgId: firstMembership?.organisation_id || null,
      deviceLabel: device_label || 'Mobile Browser',
      platform: platform || 'web',
      browser: browser || 'Browser',
      origin: `${req.protocol}://${req.get('host')}`,
    });
    setSessionCookie(res, req, session.rawSessionToken);

    logIdentityAudit({
      userId: redeemed.userId,
      action: 'PHONE_OTP_VERIFIED_SIGNIN',
      resourceType: 'user_contact',
      resourceId: normPhone,
      details: { device_id: session.deviceId },
    });

    res.json({
      data: {
        verified: true,
        csrf_token: session.rawCsrfToken,
        session_token: session.rawSessionToken,
        profile: getUserProfileSummary(redeemed.userId),
      },
    });
  });

  // 6. Google OIDC Authorization Code + PKCE (ID-001 & ID-002)
  app.get('/api/v1/auth/oidc/google/start', (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      res.status(503).json({
        error: {
          code: 'OIDC_PROVIDER_NOT_CONFIGURED',
          message:
            'Google OIDC requires GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET configured in server secrets. Use Email or Phone OTP in this environment.',
        },
      });
      return;
    }

    const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    const redirectUri = `${baseUrl.replace(/\/$/, '')}/api/v1/auth/oidc/google/callback`;
    const state = crypto.randomBytes(24).toString('base64url');
    const nonce = crypto.randomBytes(24).toString('base64url');
    const pkce = createPkcePair();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

    db.prepare(
      `INSERT INTO oidc_transactions (state, nonce, code_verifier, redirect_uri, purpose, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'signin', ?, ?)`
    ).run(state, nonce, pkce.verifier, redirectUri, now.toISOString(), expiresAt);

    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    res.json({ data: { authorization_url: authUrl.toString(), state } });
  });

  app.get('/api/v1/auth/oidc/google/callback', async (req, res) => {
    const state = String(req.query.state || '');
    const code = String(req.query.code || '');
    const now = new Date().toISOString();

    if (!state || !code) {
      res.status(400).json({ error: { code: 'OIDC_INVALID_CALLBACK', message: 'Missing OIDC state or code.' } });
      return;
    }

    const tx = db
      .prepare(`SELECT * FROM oidc_transactions WHERE state = ? AND consumed_at IS NULL AND expires_at > ?`)
      .get(state, now) as
      | { state: string; nonce: string; code_verifier: string; redirect_uri: string }
      | undefined;

    if (!tx) {
      res.status(400).json({ error: { code: 'OIDC_STATE_TAMPERED', message: 'Invalid, expired, or replayed OIDC state.' } });
      return;
    }
    db.prepare('UPDATE oidc_transactions SET consumed_at = ? WHERE state = ?').run(now, state);

    const clientId = process.env.GOOGLE_CLIENT_ID || '';
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET || '';
    try {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: tx.redirect_uri,
          grant_type: 'authorization_code',
          code_verifier: tx.code_verifier,
        }),
      });
      const tokenData = (await tokenRes.json()) as { id_token?: string; error?: string };
      if (!tokenRes.ok || !tokenData.id_token) {
        res.status(401).json({ error: { code: 'OIDC_EXCHANGE_FAILED', message: tokenData.error || 'Token exchange failed.' } });
        return;
      }

      const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenData.id_token)}`);
      const claims = (await infoRes.json()) as {
        aud?: string;
        iss?: string;
        sub?: string;
        email?: string;
        email_verified?: string | boolean;
        name?: string;
        nonce?: string;
      };

      const validIss = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
      if (!infoRes.ok || claims.aud !== clientId || !validIss || claims.nonce !== tx.nonce || !claims.sub) {
        res.status(401).json({ error: { code: 'OIDC_CLAIM_VALIDATION_FAILED', message: 'ID token claims failed verification.' } });
        return;
      }

      // Resolve by provider_subject ONLY — never auto-merge solely on email (ID-005 / Section 3.2)
      const existingIdentity = db
        .prepare(`SELECT user_id FROM user_identities WHERE provider = 'google_oidc' AND provider_subject = ?`)
        .get(claims.sub) as { user_id: string } | undefined;

      let userId = existingIdentity?.user_id;
      if (!userId) {
        const normEmail = claims.email ? normalizeEmail(claims.email) : null;
        if (normEmail) {
          const emailCollision = db
            .prepare(`SELECT user_id FROM user_contacts WHERE contact_type = 'email' AND contact_value_normalized = ?`)
            .get(normEmail) as { user_id: string } | undefined;
          if (emailCollision) {
            res.status(409).json({
              error: {
                code: 'ACCOUNT_LINK_REQUIRED',
                message: 'An account already exists with this email. Sign in with your verified credential to link Google SSO.',
              },
            });
            return;
          }
        }

        userId = `pusr_${crypto.randomUUID().slice(0, 10)}`;
        db.prepare(
          `INSERT INTO platform_users (id, display_name, status, account_purpose, country_code, locale, timezone, created_at, updated_at)
           VALUES (?, ?, 'ACTIVE', 'customer', 'NG', 'en-NG', 'Africa/Lagos', ?, ?)`
        ).run(userId, claims.name || normEmail || 'Google User', now, now);

        db.prepare(
          `INSERT INTO user_identities (id, user_id, provider, provider_subject, email_normalized, credential_status, verified_at, created_at)
           VALUES (?, ?, 'google_oidc', ?, ?, 'ACTIVE', ?, ?)`
        ).run(`idn_${crypto.randomUUID().slice(0, 8)}`, userId, claims.sub, normEmail, now, now);

        if (normEmail && (claims.email_verified === true || claims.email_verified === 'true')) {
          db.prepare(
            `INSERT INTO user_contacts (id, user_id, contact_type, contact_value_normalized, is_primary, verification_status, verified_at)
             VALUES (?, ?, 'email', ?, 1, 'VERIFIED', ?)`
          ).run(`cnt_${crypto.randomUUID().slice(0, 8)}`, userId, normEmail, now);
        }
      }

      const session = createUserSession({
        userId,
        activeOrgId: null,
        deviceLabel: 'Google OIDC Browser',
        platform: 'web',
        browser: 'Browser',
        origin: `${req.protocol}://${req.get('host')}`,
      });
      setSessionCookie(res, req, session.rawSessionToken);
      res.redirect('/?auth=google_ok');
    } catch {
      res.status(502).json({ error: { code: 'OIDC_UPSTREAM_ERROR', message: 'Failed communicating with Google OIDC.' } });
    }
  });

  // 7. Link New Sign-In Method (ID-005 — Requires Authenticated Session + Fresh Proof)
  app.post('/api/v1/auth/identities/link', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const { type, email, password, phone, otp_code } = req.body as {
      type: 'email_password' | 'phone_otp';
      email?: string;
      password?: string;
      phone?: string;
      otp_code?: string;
    };

    const now = new Date().toISOString();
    if (type === 'phone_otp') {
      const normPhone = normalizePhoneE164(phone || '');
      if (!normPhone) {
        res.status(400).json({ error: { code: 'INVALID_PHONE', message: 'Valid E.164 phone number is required.' } });
        return;
      }
      const collision = db
        .prepare(`SELECT user_id FROM user_contacts WHERE contact_type = 'phone' AND contact_value_normalized = ?`)
        .get(normPhone) as { user_id: string } | undefined;
      if (collision && collision.user_id !== sess.user.id) {
        res.status(409).json({
          error: {
            code: 'IDENTITY_COLLISION_BLOCKED',
            message: 'This phone number is already linked to another user. Automatic account merge is blocked.',
          },
        });
        return;
      }

      if (!otp_code) {
        const challenge = issueVerificationChallenge({ userId: sess.user.id, channel: 'phone_otp', destination: normPhone });
        recordSandboxDelivery(normPhone, 'phone_otp', challenge.code, challenge.expiresAt);
        res.json({ data: { challenge_sent: true, destination: normPhone, expires_at: challenge.expiresAt } });
        return;
      }

      const redeemed = redeemVerificationChallenge({ channel: 'phone_otp', destination: normPhone, code: otp_code });
      if (!redeemed.ok || redeemed.userId !== sess.user.id) {
        res.status(400).json({ error: { code: 'INVALID_OTP', message: 'Invalid or expired OTP.' } });
        return;
      }

      db.prepare(
        `INSERT OR REPLACE INTO user_contacts (id, user_id, contact_type, contact_value_normalized, is_primary, verification_status, verified_at)
         VALUES (?, ?, 'phone', ?, 0, 'VERIFIED', ?)`
      ).run(`cnt_${crypto.randomUUID().slice(0, 8)}`, sess.user.id, normPhone, now);
      db.prepare(
        `INSERT OR IGNORE INTO user_identities (id, user_id, provider, provider_subject, phone_e164, credential_status, verified_at, created_at)
         VALUES (?, ?, 'phone_otp', ?, ?, 'ACTIVE', ?, ?)`
      ).run(`idn_${crypto.randomUUID().slice(0, 8)}`, sess.user.id, normPhone, normPhone, now, now);

      logIdentityAudit({
        userId: sess.user.id,
        action: 'IDENTITY_LINKED_PHONE',
        resourceType: 'user_identity',
        resourceId: normPhone,
        details: { method: 'phone_otp' },
      });

      res.json({ data: { linked: true, profile: getUserProfileSummary(sess.user.id) } });
      return;
    }

    if (type === 'email_password') {
      const normEmail = normalizeEmail(email || '');
      const pwdErr = validatePasswordStrength(password || '');
      if (!normEmail || pwdErr) {
        res.status(400).json({ error: { code: 'INVALID_EMAIL_OR_PASSWORD', message: pwdErr || 'Valid email required.' } });
        return;
      }
      const collision = db
        .prepare(`SELECT user_id FROM user_contacts WHERE contact_type = 'email' AND contact_value_normalized = ?`)
        .get(normEmail) as { user_id: string } | undefined;
      if (collision && collision.user_id !== sess.user.id) {
        res.status(409).json({
          error: {
            code: 'IDENTITY_COLLISION_BLOCKED',
            message: 'Email belongs to another user. Recovery/support review required.',
          },
        });
        return;
      }

      db.prepare(
        `INSERT OR IGNORE INTO user_contacts (id, user_id, contact_type, contact_value_normalized, is_primary, verification_status)
         VALUES (?, ?, 'email', ?, 0, 'UNVERIFIED')`
      ).run(`cnt_${crypto.randomUUID().slice(0, 8)}`, sess.user.id, normEmail);
      db.prepare(
        `INSERT OR IGNORE INTO user_identities (id, user_id, provider, provider_subject, email_normalized, password_hash, credential_status, created_at)
         VALUES (?, ?, 'email_password', ?, ?, ?, 'ACTIVE', ?)`
      ).run(`idn_${crypto.randomUUID().slice(0, 8)}`, sess.user.id, normEmail, normEmail, hashPassword(password!), now);

      const chl = issueVerificationChallenge({ userId: sess.user.id, channel: 'email_verify', destination: normEmail });
      recordSandboxDelivery(normEmail, 'email_verify', chl.code, chl.expiresAt);
      res.json({ data: { linked_pending_verification: true, destination: normEmail, expires_at: chl.expiresAt } });
      return;
    }

    res.status(400).json({ error: { code: 'UNSUPPORTED_LINK_TYPE', message: 'Unsupported credential link type.' } });
  });

  // 8. Forgot & Reset Password (ID-006 Uniform Response)
  app.post('/api/v1/auth/password/forgot', (req, res) => {
    const normEmail = normalizeEmail(String((req.body as { email?: string }).email || ''));
    if (normEmail) {
      const contact = db
        .prepare(`SELECT user_id FROM user_contacts WHERE contact_type = 'email' AND contact_value_normalized = ? AND verification_status = 'VERIFIED'`)
        .get(normEmail) as { user_id: string } | undefined;
      if (contact && !isRateLimitedChallenge(normEmail, 'password_reset')) {
        const chl = issueVerificationChallenge({ userId: contact.user_id, channel: 'password_reset', destination: normEmail });
        recordSandboxDelivery(normEmail, 'password_reset', chl.code, chl.expiresAt);
      }
    }
    res.json({
      data: {
        ok: true,
        message: 'If a verified account matches this email, a single-use password reset token has been sent.',
      },
    });
  });

  app.post('/api/v1/auth/password/reset', (req, res) => {
    const { email, token, new_password } = req.body as { email: string; token: string; new_password: string };
    const normEmail = normalizeEmail(email || '');
    const pwdErr = validatePasswordStrength(new_password || '');
    if (pwdErr) {
      res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: pwdErr } });
      return;
    }
    const redeemed = redeemVerificationChallenge({ channel: 'password_reset', destination: normEmail, code: token || '' });
    if (!redeemed.ok) {
      res.status(400).json({ error: { code: 'INVALID_RESET_TOKEN', message: redeemed.error } });
      return;
    }

    const now = new Date().toISOString();
    db.prepare(`UPDATE user_identities SET password_hash = ? WHERE user_id = ? AND provider = 'email_password'`).run(
      hashPassword(new_password),
      redeemed.userId
    );
    // Revoke active sessions on password reset (Section 3.3 / 9.2)
    db.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).run(now, redeemed.userId);

    logIdentityAudit({
      userId: redeemed.userId,
      action: 'PASSWORD_RESET_COMPLETED',
      resourceType: 'platform_user',
      resourceId: redeemed.userId,
      details: { revoked_prior_sessions: true },
    });

    res.json({ data: { ok: true, message: 'Password updated and prior sessions revoked. Please sign in.' } });
  });

  // 9. Session Inspection, MFA (ID-008) & Logout (PWA-007)
  app.get('/api/v1/auth/me', (req, res) => {
    const sess = resolveCookieSession(req);
    if (!sess) {
      res.json({ data: { authenticated: false, profile: null } });
      return;
    }
    const mfaMethod = db
      .prepare(`SELECT status, method, enrolled_at FROM user_mfa_methods WHERE user_id = ? AND status = 'ENABLED' LIMIT 1`)
      .get(sess.user.id) as { status: string; method: string; enrolled_at: string } | undefined;

    res.json({
      data: {
        authenticated: true,
        session_id: sess.sessionId,
        device_id: sess.deviceId,
        active_org_id: sess.activeOrgId,
        mfa_verified: sess.mfaVerified,
        mfa_status: mfaMethod ? 'ENABLED' : 'DISABLED',
        profile: getUserProfileSummary(sess.user.id),
      },
    });
  });

  app.post('/api/v1/auth/mfa/enroll', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const secret = generateTotpSecret();
    const recoveryCodes = Array.from({ length: 6 }, () => crypto.randomBytes(4).toString('hex').toUpperCase());
    const recoveryHashes = recoveryCodes.map((c) => sha256Hex(c));
    const mfaId = `mfa_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    db.prepare(`DELETE FROM user_mfa_methods WHERE user_id = ? AND status = 'ENROLMENT_PENDING'`).run(sess.user.id);
    db.prepare(
      `INSERT INTO user_mfa_methods (id, user_id, method, secret_encrypted, recovery_codes_hash_json, status, created_at)
       VALUES (?, ?, 'totp', ?, ?, 'ENROLMENT_PENDING', ?)`
    ).run(mfaId, sess.user.id, encryptMfaSecret(secret), JSON.stringify(recoveryHashes), now);

    const otpauthUri = `otpauth://totp/SolarPerformanceIntelligence:${encodeURIComponent(
      sess.user.display_name
    )}?secret=${secret}&issuer=SolarPerformanceIntelligence`;

    res.status(201).json({
      data: {
        mfa_id: mfaId,
        method: 'totp',
        secret_base32: secret,
        otpauth_uri: otpauthUri,
        recovery_codes: recoveryCodes,
        status: 'ENROLMENT_PENDING',
      },
    });
  });

  app.post('/api/v1/auth/mfa/verify', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const { code } = req.body as { code?: string };
    const cleanCode = String(code || '').trim();
    if (!cleanCode) {
      res.status(400).json({ error: { code: 'MFA_CODE_REQUIRED', message: 'Enter a 6-digit TOTP code or recovery code.' } });
      return;
    }

    const mfaRow = db
      .prepare(`SELECT * FROM user_mfa_methods WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(sess.user.id) as
      | { id: string; secret_encrypted: string; recovery_codes_hash_json: string; status: string }
      | undefined;

    if (!mfaRow) {
      res.status(404).json({ error: { code: 'MFA_NOT_ENROLLED', message: 'No MFA method enrolled for this account.' } });
      return;
    }

    let valid = false;
    const secret = decryptMfaSecret(mfaRow.secret_encrypted);
    if (verifyTotpCode(secret, cleanCode)) {
      valid = true;
    } else {
      const hashes = JSON.parse(mfaRow.recovery_codes_hash_json || '[]') as string[];
      const submittedHash = sha256Hex(cleanCode.toUpperCase());
      const idx = hashes.indexOf(submittedHash);
      if (idx !== -1) {
        valid = true;
        hashes.splice(idx, 1);
        db.prepare('UPDATE user_mfa_methods SET recovery_codes_hash_json = ? WHERE id = ?').run(
          JSON.stringify(hashes),
          mfaRow.id
        );
      }
    }

    if (!valid) {
      res.status(401).json({ error: { code: 'MFA_CODE_INVALID', message: 'Invalid TOTP or recovery code.' } });
      return;
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE user_mfa_methods SET status = 'ENABLED', enrolled_at = COALESCE(enrolled_at, ?), last_used_at = ? WHERE id = ?`
    ).run(now, now, mfaRow.id);

    // Rotate session identifier upon MFA elevation (Section 3.3)
    const rotated = rotateUserSession(sess.sessionId, true);
    setSessionCookie(res, req, rotated.rawSessionToken);

    logIdentityAudit({
      userId: sess.user.id,
      action: 'MFA_VERIFIED_AND_SESSION_ROTATED',
      resourceType: 'user_mfa_method',
      resourceId: mfaRow.id,
      details: { method: 'totp' },
    });

    res.json({
      data: {
        mfa_verified: true,
        status: 'ENABLED',
        csrf_token: rotated.rawCsrfToken,
        session_token: rotated.rawSessionToken,
      },
    });
  });

  app.post('/api/v1/auth/logout', (req, res) => {
    const sess = resolveCookieSession(req);
    if (sess) {
      const now = new Date().toISOString();
      db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE id = ?').run(now, sess.sessionId);
      logIdentityAudit({
        userId: sess.user.id,
        action: 'SESSION_LOGOUT',
        resourceType: 'user_session',
        resourceId: sess.sessionId,
        details: {},
      });
    }
    clearSessionCookie(res, req);
    res.json({ data: { ok: true } });
  });

  // 10. Organisations, Durable Provisioning & Progressive Onboarding (TEN-001..010)
  app.get('/api/v1/organisations', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const orgs = db
      .prepare(
        `SELECT m.id as membership_id, m.role_key, m.status as membership_status, m.joined_at,
                op.*, s.id as subscription_id, s.status as subscription_status, s.trial_started_at, s.trial_ends_at,
                p.name as plan_name, p.plan_key
         FROM organisation_memberships m
         JOIN organisation_profiles op ON op.organisation_id = m.organisation_id
         LEFT JOIN subscriptions s ON s.scope_type = 'ORGANISATION' AND s.scope_id = m.organisation_id
         LEFT JOIN plans p ON p.id = s.plan_id
         WHERE m.user_id = ? AND m.status = 'ACTIVE'
         ORDER BY m.joined_at DESC`
      )
      .all(sess.user.id)
      .map((row: Record<string, unknown>) => ({
        ...row,
        completed_stages: JSON.parse(String(row.completed_stages_json || '[]')),
      }));

    res.json({ data: { organisations: orgs } });
  });

  app.post('/api/v1/organisations', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const verifiedContact = db
      .prepare(`SELECT contact_value_normalized FROM user_contacts WHERE user_id = ? AND verification_status = 'VERIFIED' LIMIT 1`)
      .get(sess.user.id) as { contact_value_normalized: string } | undefined;

    if (!verifiedContact) {
      res.status(403).json({
        error: {
          code: 'CONTACT_VERIFICATION_REQUIRED',
          message: 'Verify an email or phone number before provisioning an organisation workspace.',
        },
      });
      return;
    }

    const { legal_name, display_name, country_code, timezone, currency, business_type, service_regions, support_phone } =
      req.body as {
        legal_name: string;
        display_name: string;
        country_code?: string;
        timezone?: string;
        currency?: string;
        business_type?: string;
        service_regions?: string;
        support_phone?: string;
      };

    if (!legal_name?.trim() || !display_name?.trim()) {
      res.status(400).json({ error: { code: 'INVALID_ORG_DATA', message: 'Legal name and display name are required.' } });
      return;
    }

    const idempotencyKey =
      req.header('idempotency-key') || `idem_org_${sess.user.id}_${sha256Hex(legal_name.trim().toLowerCase()).slice(0, 12)}`;

    const emailContact = db
      .prepare(`SELECT contact_value_normalized FROM user_contacts WHERE user_id = ? AND contact_type = 'email' LIMIT 1`)
      .get(sess.user.id) as { contact_value_normalized: string } | undefined;

    const provisioned = provisionOrganisationIdempotent({
      userId: sess.user.id,
      userDisplayName: sess.user.display_name,
      userEmail: emailContact?.contact_value_normalized || verifiedContact.contact_value_normalized,
      legalName: legal_name,
      displayName: display_name,
      countryCode: country_code || sess.user.country_code || 'NG',
      timezone: timezone || sess.user.timezone || 'Africa/Lagos',
      currency: currency || 'NGN',
      businessType: business_type || 'solar_installer',
      serviceRegions: service_regions,
      supportPhone: support_phone,
      idempotencyKey,
    });

    db.prepare('UPDATE user_sessions SET active_org_id = ? WHERE id = ?').run(provisioned.organisation_id, sess.sessionId);

    res.status(202).json({
      data: {
        organisation_id: provisioned.organisation_id,
        status: provisioned.status,
        provisioning_job_id: provisioned.provisioning_job_id,
        idempotent_replay: provisioned.idempotentReplay,
        steps: provisioned.steps,
        trial: provisioned.trial,
      },
    });
  });

  app.get('/api/v1/organisations/:orgId', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const mem = requireOrgMembership(req.params.orgId, sess.user.id);
    if (!mem) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Active membership in this organisation is required.' } });
      return;
    }
    const profile = db.prepare('SELECT * FROM organisation_profiles WHERE organisation_id = ?').get(req.params.orgId);
    const tenant = db.prepare('SELECT id, name, slug, primary_region, shadow_mode, autonomy_max_level, support_email, support_phone FROM tenants WHERE id = ?').get(req.params.orgId);
    if (!profile && !tenant) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Organisation not found.' } });
      return;
    }
    res.json({ data: { organisation: tenant, profile, role_key: mem.role_key } });
  });

  app.patch('/api/v1/organisations/:orgId', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const mem = requireOrgMembership(req.params.orgId, sess.user.id, ['installer_principal', 'platform_admin']);
    if (!mem) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Organisation owner or admin role required.' } });
      return;
    }
    const { display_name, service_regions, support_email, support_phone, timezone, currency } = req.body as {
      display_name?: string;
      service_regions?: string;
      support_email?: string;
      support_phone?: string;
      timezone?: string;
      currency?: string;
    };
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE organisation_profiles
       SET display_name = COALESCE(?, display_name),
           service_regions = COALESCE(?, service_regions),
           support_email = COALESCE(?, support_email),
           support_phone = COALESCE(?, support_phone),
           timezone = COALESCE(?, timezone),
           currency = COALESCE(?, currency),
           updated_at = ?
       WHERE organisation_id = ?`
    ).run(
      display_name?.trim() || null,
      service_regions?.trim() || null,
      support_email?.trim() || null,
      support_phone?.trim() || null,
      timezone?.trim() || null,
      currency?.trim() || null,
      now,
      req.params.orgId
    );
    if (display_name?.trim() || support_email?.trim() || support_phone?.trim()) {
      db.prepare(
        `UPDATE tenants SET name = COALESCE(?, name), support_email = COALESCE(?, support_email), support_phone = COALESCE(?, support_phone) WHERE id = ?`
      ).run(display_name?.trim() || null, support_email?.trim() || null, support_phone?.trim() || null, req.params.orgId);
    }
    logIdentityAudit({
      orgId: req.params.orgId,
      userId: sess.user.id,
      role: mem.role_key,
      action: 'ORGANISATION_PROFILE_UPDATED',
      resourceType: 'organisation',
      resourceId: req.params.orgId,
      details: { display_name, service_regions, timezone, currency },
    });
    res.json({ data: { ok: true, organisation_id: req.params.orgId } });
  });

  app.get('/api/v1/organisations/:orgId/provisioning', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const membership = db
      .prepare(`SELECT role_key FROM organisation_memberships WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`)
      .get(req.params.orgId, sess.user.id) as { role_key: string } | undefined;

    if (!membership || !['installer_principal', 'platform_admin'].includes(membership.role_key)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Authorised organisation owner membership required.' } });
      return;
    }

    const job = db
      .prepare('SELECT * FROM provisioning_jobs WHERE organisation_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(req.params.orgId) as { id: string } | undefined;
    const steps = job ? db.prepare('SELECT * FROM provisioning_steps WHERE job_id = ?').all(job.id) : [];
    const profile = db.prepare('SELECT * FROM organisation_profiles WHERE organisation_id = ?').get(req.params.orgId);

    res.json({ data: { job, steps, profile } });
  });

  app.patch('/api/v1/organisations/:orgId/onboarding', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const membership = db
      .prepare(`SELECT role_key FROM organisation_memberships WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`)
      .get(req.params.orgId, sess.user.id) as { role_key: string } | undefined;

    if (!membership || !['installer_principal', 'platform_admin'].includes(membership.role_key)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Principal or Admin role required to update onboarding.' } });
      return;
    }

    const { stage, service_regions, support_email, support_phone, timezone, currency, brand_name, short_name, theme_color } =
      req.body as {
        stage: string;
        service_regions?: string;
        support_email?: string;
        support_phone?: string;
        timezone?: string;
        currency?: string;
        brand_name?: string;
        short_name?: string;
        theme_color?: string;
      };

    const existing = db
      .prepare('SELECT * FROM organisation_profiles WHERE organisation_id = ?')
      .get(req.params.orgId) as { completed_stages_json: string; support_email: string; support_phone: string; service_regions: string; timezone: string; currency: string } | undefined;

    if (!existing) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Organisation profile not found.' } });
      return;
    }

    const stages = new Set<string>(JSON.parse(existing.completed_stages_json || '[]') as string[]);
    if (stage) stages.add(stage);
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE organisation_profiles
       SET onboarding_stage = ?, completed_stages_json = ?, service_regions = ?, support_email = ?, support_phone = ?, timezone = ?, currency = ?, updated_at = ?
       WHERE organisation_id = ?`
    ).run(
      stage || 'operating_profile',
      JSON.stringify(Array.from(stages)),
      service_regions?.trim() || existing.service_regions,
      support_email?.trim() || existing.support_email,
      support_phone?.trim() || existing.support_phone,
      timezone?.trim() || existing.timezone,
      currency?.trim() || existing.currency,
      now,
      req.params.orgId
    );

    if (brand_name || short_name || theme_color) {
      const safeColor = /^#[0-9a-fA-F]{6}$/.test(theme_color || '') ? theme_color! : '#0f172a';
      const cleanShort = (short_name || brand_name || 'SolarHub').replace(/\s+/g, '').slice(0, 12);
      db.prepare(
        `UPDATE tenant_brand_profiles SET brand_name = COALESCE(?, brand_name), short_name = ?, theme_color = ? WHERE organisation_id = ?`
      ).run(brand_name?.trim() || null, cleanShort, safeColor, req.params.orgId);
    }

    res.json({ data: { ok: true, completed_stages: Array.from(stages) } });
  });

  // 11. Invitations & Acceptance (TEN-004)
  app.post('/api/v1/organisations/:orgId/invitations', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const membership = db
      .prepare(`SELECT role_key FROM organisation_memberships WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`)
      .get(req.params.orgId, sess.user.id) as { role_key: string } | undefined;

    if (!membership || !['installer_principal', 'platform_admin'].includes(membership.role_key)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only organisation owners/admins may invite members.' } });
      return;
    }

    const { destination, role_key } = req.body as { destination: string; role_key: UserRole };
    if (!destination?.trim()) {
      res.status(400).json({ error: { code: 'INVALID_DESTINATION', message: 'Email or phone is required.' } });
      return;
    }
    const assignedRole = ensureUserRoleCompatibility(role_key);
    if (assignedRole === 'platform_admin' || assignedRole === 'knowledge_curator') {
      res.status(403).json({ error: { code: 'PRIVILEGE_ESCALATION_BLOCKED', message: 'Cannot invite platform roles from tenant scope.' } });
      return;
    }

    const rawToken = `inv_${crypto.randomBytes(16).toString('base64url')}`;
    const invId = `oi_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 7 * 86400 * 1000).toISOString();
    const normDest = destination.includes('@') ? normalizeEmail(destination) : normalizePhoneE164(destination) || destination.trim();

    db.prepare(
      `INSERT INTO organisation_invitations (id, organisation_id, destination_normalized, role_key, token_hash, status, expires_at, invited_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)`
    ).run(invId, req.params.orgId, normDest, assignedRole, sha256Hex(rawToken), expiresAt, sess.user.id, now.toISOString());

    logIdentityAudit({
      orgId: req.params.orgId,
      userId: sess.user.id,
      role: membership.role_key as UserRole,
      action: 'ORGANISATION_INVITATION_CREATED',
      resourceType: 'organisation_invitation',
      resourceId: invId,
      details: { role_key: assignedRole, destination: normDest },
    });

    res.status(201).json({ data: { invitation_id: invId, token: rawToken, expires_at: expiresAt, role_key: assignedRole } });
  });

  app.post('/api/v1/invitations/:token/accept', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const inv = db
      .prepare('SELECT * FROM organisation_invitations WHERE token_hash = ?')
      .get(sha256Hex(req.params.token)) as
      | { id: string; organisation_id: string; destination_normalized: string; role_key: UserRole; status: string; expires_at: string }
      | undefined;

    const now = new Date().toISOString();
    if (!inv || inv.status !== 'PENDING' || inv.expires_at < now) {
      res.status(400).json({ error: { code: 'INVITATION_INVALID_OR_EXPIRED', message: 'Invitation is invalid, expired, or already used.' } });
      return;
    }

    // Verify user holds verified matching destination
    const matchingContact = db
      .prepare(
        `SELECT id FROM user_contacts WHERE user_id = ? AND contact_value_normalized = ? AND verification_status = 'VERIFIED'`
      )
      .get(sess.user.id, inv.destination_normalized);

    if (!matchingContact) {
      res.status(403).json({
        error: {
          code: 'INVITATION_IDENTITY_MISMATCH',
          message: `Verify ${inv.destination_normalized} on your account before accepting this invitation.`,
        },
      });
      return;
    }

    db.prepare(`UPDATE organisation_invitations SET status = 'ACCEPTED', accepted_by = ? WHERE id = ?`).run(sess.user.id, inv.id);
    db.prepare(
      `INSERT OR IGNORE INTO organisation_memberships (id, organisation_id, user_id, role_key, status, invited_by, joined_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)`
    ).run(`mem_${crypto.randomUUID().slice(0, 8)}`, inv.organisation_id, sess.user.id, inv.role_key, sess.user.id, now);

    res.json({ data: { accepted: true, organisation_id: inv.organisation_id, role_key: inv.role_key } });
  });

  app.delete('/api/v1/organisations/:orgId/invitations/:invId', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const mem = requireOrgMembership(req.params.orgId, sess.user.id, ['installer_principal', 'platform_admin']);
    if (!mem) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Organisation owner or admin role required.' } });
      return;
    }
    const result = db
      .prepare(`UPDATE organisation_invitations SET status = 'REVOKED' WHERE id = ? AND organisation_id = ? AND status = 'PENDING'`)
      .run(req.params.invId, req.params.orgId);
    if (result.changes === 0) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Pending invitation not found.' } });
      return;
    }
    logIdentityAudit({
      orgId: req.params.orgId,
      userId: sess.user.id,
      role: mem.role_key,
      action: 'ORGANISATION_INVITATION_REVOKED',
      resourceType: 'organisation_invitation',
      resourceId: req.params.invId,
      details: {},
    });
    res.json({ data: { ok: true, status: 'REVOKED' } });
  });

  // 12. Customer Installation Claims & Explicit Access Grants (Section 2.4 / TEN-009)
  app.post('/api/v1/installations/claim', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const { installation_id, relationship_type } = req.body as {
      installation_id: string;
      relationship_type: 'owner' | 'co_owner' | 'tenant_occupant' | 'facility_manager';
    };

    const inst = db.prepare('SELECT id, tenant_id, site_name FROM installations WHERE id = ?').get(installation_id) as
      | { id: string; tenant_id: string; site_name: string }
      | undefined;

    if (!inst) {
      res.status(404).json({ error: { code: 'INSTALLATION_NOT_FOUND', message: 'No installation matches that ID.' } });
      return;
    }

    const grantId = `grnt_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    // Requires explicit installer approval (PENDING_APPROVAL) — never auto-grants private site data!
    db.prepare(
      `INSERT INTO installation_access_grants (
        id, installation_id, organisation_id, user_id, relationship_type, permission_set_json, status, starts_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?)`
    ).run(
      grantId,
      inst.id,
      inst.tenant_id,
      sess.user.id,
      relationship_type || 'owner',
      JSON.stringify(['view_telemetry', 'run_lyra_l0_l1', 'submit_case']),
      now,
      now
    );

    res.status(201).json({
      data: {
        grant_id: grantId,
        status: 'PENDING_APPROVAL',
        message: `Claim submitted for ${inst.site_name}. Installer Principal verification is required before site telemetry is unlocked.`,
      },
    });
  });

  app.get('/api/v1/installations/:installationId/access-grants', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const inst = db.prepare('SELECT tenant_id FROM installations WHERE id = ?').get(req.params.installationId) as
      | { tenant_id: string }
      | undefined;
    if (!inst) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Installation not found.' } });
      return;
    }

    const membership = db
      .prepare(`SELECT role_key FROM organisation_memberships WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`)
      .get(inst.tenant_id, sess.user.id);
    if (!membership) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Tenant membership required.' } });
      return;
    }

    const grants = db
      .prepare(
        `SELECT g.*, pu.display_name as user_name
         FROM installation_access_grants g
         JOIN platform_users pu ON pu.id = g.user_id
         WHERE g.installation_id = ?
         ORDER BY g.created_at DESC`
      )
      .all(req.params.installationId);
    res.json({ data: { grants } });
  });

  app.post('/api/v1/installations/:installationId/access-grants', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const { grant_id, action } = req.body as { grant_id: string; action: 'approve' | 'revoke' };
    const grant = db
      .prepare('SELECT * FROM installation_access_grants WHERE id = ? AND installation_id = ?')
      .get(grant_id, req.params.installationId) as { id: string; organisation_id: string } | undefined;

    if (!grant) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Grant record not found.' } });
      return;
    }

    const membership = db
      .prepare(`SELECT role_key FROM organisation_memberships WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`)
      .get(grant.organisation_id, sess.user.id) as { role_key: string } | undefined;

    if (!membership || !['installer_principal', 'platform_admin'].includes(membership.role_key)) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Only Installer Principal may approve or revoke customer grants.' } });
      return;
    }

    const now = new Date().toISOString();
    if (action === 'approve') {
      db.prepare(`UPDATE installation_access_grants SET status = 'ACTIVE', granted_by = ?, starts_at = ? WHERE id = ?`).run(
        sess.user.id,
        now,
        grant.id
      );
    } else {
      db.prepare(`UPDATE installation_access_grants SET status = 'REVOKED', revoked_at = ? WHERE id = ?`).run(now, grant.id);
    }

    logIdentityAudit({
      orgId: grant.organisation_id,
      userId: sess.user.id,
      role: membership.role_key as UserRole,
      action: action === 'approve' ? 'INSTALLATION_GRANT_APPROVED' : 'INSTALLATION_GRANT_REVOKED',
      resourceType: 'installation_access_grant',
      resourceId: grant.id,
      details: { installation_id: req.params.installationId },
    });

    res.json({ data: { ok: true, status: action === 'approve' ? 'ACTIVE' : 'REVOKED' } });
  });

  app.delete('/api/v1/installations/:installationId/access-grants/:grantId', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const grant = db
      .prepare('SELECT id, organisation_id, user_id FROM installation_access_grants WHERE id = ? AND installation_id = ?')
      .get(req.params.grantId, req.params.installationId) as
      | { id: string; organisation_id: string; user_id: string }
      | undefined;

    if (!grant) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Access grant not found.' } });
      return;
    }

    const mem = requireOrgMembership(grant.organisation_id, sess.user.id, ['installer_principal', 'platform_admin']);
    if (!mem && grant.user_id !== sess.user.id) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Not authorised to revoke this access grant.' } });
      return;
    }

    const now = new Date().toISOString();
    db.prepare(`UPDATE installation_access_grants SET status = 'REVOKED', revoked_at = ? WHERE id = ?`).run(now, grant.id);
    logIdentityAudit({
      orgId: grant.organisation_id,
      userId: sess.user.id,
      role: mem?.role_key || 'customer',
      action: 'INSTALLATION_GRANT_REVOKED',
      resourceType: 'installation_access_grant',
      resourceId: grant.id,
      details: { installation_id: req.params.installationId, target_user_id: grant.user_id },
    });

    res.json({ data: { ok: true, status: 'REVOKED' } });
  });

  // 13. Plans, Separate Scoped Subscriptions, Checkout, Webhooks & Entitlements (BILL-001..012)
  app.get('/api/v1/plans', (req, res) => {
    const scope = String(req.query.scope || '').toUpperCase();
    const rows = scope
      ? db.prepare('SELECT * FROM plans WHERE scope_type = ? AND active = 1 ORDER BY price_minor ASC').all(scope)
      : db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY scope_type DESC, price_minor ASC').all();

    const plans = rows.map((p: Record<string, unknown>) => ({
      ...p,
      active: Boolean(p.active),
      features: JSON.parse(String(p.features_json || '[]')),
    }));

    res.json({
      data: {
        plans,
        commercial_policy: {
          organisation_trial_days: 14,
          customer_free_trial_assumed: false,
          note: 'Organisation and customer direct subscriptions are separate commercial scopes.',
        },
      },
    });
  });

  app.get('/api/v1/subscriptions/current', (req, res) => {
    const sess = resolveCookieSession(req);
    let requestedOrgId: string | null = null;
    let targetUserId: string | null = null;

    if (sess) {
      targetUserId = sess.user.id;
      const candidateOrg = req.header('x-tenant-id') || sess.activeOrgId || null;
      if (candidateOrg && requireOrgMembership(candidateOrg, sess.user.id)) {
        requestedOrgId = candidateOrg;
      } else {
        const firstMem = db
          .prepare(`SELECT organisation_id FROM organisation_memberships WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1`)
          .get(sess.user.id) as { organisation_id: string } | undefined;
        requestedOrgId = firstMem?.organisation_id || null;
      }
    } else {
      // Workspace persona preview fallback (verified against tenant_users membership)
      const headerOrg = String(req.header('x-tenant-id') || 'tenant-helios-ng');
      const headerUser = String(req.header('x-user-id') || '');
      if (headerUser) {
        const tu = db.prepare('SELECT id, tenant_id, role FROM tenant_users WHERE id = ? AND active = 1').get(headerUser) as
          | { id: string; tenant_id: string; role: UserRole }
          | undefined;
        if (!tu) {
          res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Invalid workspace actor.' } });
          return;
        }
        const canAccessOrg = tu.tenant_id === headerOrg || ['platform_admin', 'knowledge_curator'].includes(tu.role);
        if (!canAccessOrg) {
          res.status(403).json({ error: { code: 'FORBIDDEN_TENANT_SCOPE', message: 'Cross-tenant subscription access denied.' } });
          return;
        }
        requestedOrgId = tu.role === 'customer' ? null : headerOrg;
        targetUserId = tu.id;
      } else {
        requestedOrgId = 'tenant-helios-ng';
        targetUserId = 'usr-helios-cust';
      }
    }

    const orgSub = requestedOrgId
      ? (db
          .prepare(
            `SELECT s.*, p.name as plan_name, p.plan_key, p.price_minor, p.currency, p.billing_period, p.features_json
             FROM subscriptions s
             JOIN plans p ON p.id = s.plan_id
             WHERE s.scope_type = 'ORGANISATION' AND s.scope_id = ?
             ORDER BY s.created_at DESC LIMIT 1`
          )
          .get(requestedOrgId) as Record<string, unknown> | undefined)
      : undefined;

    const custSub = targetUserId
      ? (db
          .prepare(
            `SELECT s.*, p.name as plan_name, p.plan_key, p.price_minor, p.currency, p.billing_period, p.features_json
             FROM subscriptions s
             JOIN plans p ON p.id = s.plan_id
             WHERE s.scope_type = 'CUSTOMER' AND s.scope_id = ?
             ORDER BY s.created_at DESC LIMIT 1`
          )
          .get(targetUserId) as Record<string, unknown> | undefined)
      : undefined;

    const subIds = [orgSub?.id, custSub?.id].filter(Boolean) as string[];
    const invoices = subIds.length
      ? db
          .prepare(`SELECT * FROM invoices WHERE subscription_id IN (${subIds.map(() => '?').join(',')}) ORDER BY due_at DESC`)
          .all(...subIds)
      : [];

    // Filter billing_events strictly to caller's authorized subscriptions (no cross-tenant leakage!)
    const allRecentEvents = db
      .prepare('SELECT id, provider, provider_event_id, event_type, signature_verified, received_at, processing_status, payload_redacted FROM billing_events ORDER BY received_at DESC LIMIT 40')
      .all() as Array<Record<string, unknown>>;

    const subIdSet = new Set(subIds);
    const scopedBillingEvents = allRecentEvents
      .filter((ev) => {
        try {
          const parsed = JSON.parse(String(ev.payload_redacted || '{}')) as { subscription_id?: string };
          return parsed.subscription_id && subIdSet.has(parsed.subscription_id);
        } catch {
          return false;
        }
      })
      .slice(0, 12)
      .map(({ payload_redacted: _ignored, ...safe }) => safe);

    res.json({
      data: {
        organisation_subscription: orgSub
          ? { ...orgSub, cancel_at_period_end: Boolean(orgSub.cancel_at_period_end), features: JSON.parse(String(orgSub.features_json)) }
          : null,
        customer_subscription: custSub
          ? { ...custSub, cancel_at_period_end: Boolean(custSub.cancel_at_period_end), features: JSON.parse(String(custSub.features_json)) }
          : null,
        invoices,
        billing_events: scopedBillingEvents,
      },
    });
  });

  app.get('/api/v1/subscriptions/:id', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const sub = db
      .prepare(
        `SELECT s.*, p.name as plan_name, p.plan_key, p.price_minor, p.currency, p.billing_period, p.features_json
         FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.id = ?`
      )
      .get(req.params.id) as { id: string; scope_type: string; scope_id: string; cancel_at_period_end: number; features_json: string } | undefined;

    if (!sub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found.' } });
      return;
    }
    if (!verifySubscriptionOwnership(sub, sess.user.id, false)) {
      res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Not authorised to view this subscription.' } });
      return;
    }
    res.json({
      data: {
        ...sub,
        cancel_at_period_end: Boolean(sub.cancel_at_period_end),
        features: JSON.parse(sub.features_json || '[]'),
      },
    });
  });

  app.get('/api/v1/subscriptions/:id/invoices', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const sub = db.prepare('SELECT id, scope_type, scope_id FROM subscriptions WHERE id = ?').get(req.params.id) as
      | { id: string; scope_type: string; scope_id: string }
      | undefined;
    if (!sub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found.' } });
      return;
    }
    if (!verifySubscriptionOwnership(sub, sess.user.id, false)) {
      res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Not authorised to view invoices for this subscription.' } });
      return;
    }
    const invoices = db.prepare('SELECT * FROM invoices WHERE subscription_id = ? ORDER BY due_at DESC').all(sub.id);
    res.json({ data: { invoices } });
  });

  app.post('/api/v1/subscriptions/:id/change-plan', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const sub = db
      .prepare('SELECT id, scope_type, scope_id, plan_id, status FROM subscriptions WHERE id = ?')
      .get(req.params.id) as { id: string; scope_type: string; scope_id: string; plan_id: string; status: string } | undefined;
    if (!sub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found.' } });
      return;
    }
    if (!verifySubscriptionOwnership(sub, sess.user.id, true)) {
      res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Authorised subscriber owner required to change plan.' } });
      return;
    }
    const { plan_id } = req.body as { plan_id?: string };
    const nextPlan = db
      .prepare('SELECT id, name, price_minor, currency FROM plans WHERE id = ? AND scope_type = ? AND active = 1')
      .get(plan_id || '', sub.scope_type) as { id: string; name: string; price_minor: number; currency: string } | undefined;
    if (!nextPlan) {
      res.status(400).json({ error: { code: 'INVALID_PLAN_SCOPE', message: 'Target plan must be active and match subscription scope.' } });
      return;
    }
    db.prepare('UPDATE subscriptions SET plan_id = ? WHERE id = ?').run(nextPlan.id, sub.id);
    logIdentityAudit({
      orgId: sub.scope_type === 'ORGANISATION' ? sub.scope_id : null,
      userId: sess.user.id,
      action: 'SUBSCRIPTION_PLAN_CHANGED',
      resourceType: 'subscription',
      resourceId: sub.id,
      details: { previous_plan_id: sub.plan_id, next_plan_id: nextPlan.id, proration_policy: 'next_cycle_server_calculated' },
    });
    res.json({ data: { ok: true, subscription_id: sub.id, plan_id: nextPlan.id, plan_name: nextPlan.name } });
  });

  app.post('/api/v1/subscriptions/checkout', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    if (checkRateLimit(`chk:${sess.user.id}`, 15, 15 * 60 * 1000)) {
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many checkout attempts. Try again shortly.' } });
      return;
    }

    const { scope_type, scope_id, plan_id } = req.body as {
      scope_type: SubscriptionScopeType;
      scope_id: string;
      plan_id: string;
    };

    const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND scope_type = ? AND active = 1').get(plan_id, scope_type) as
      | { id: string; price_minor: number; currency: string; name: string }
      | undefined;

    if (!plan) {
      res.status(400).json({ error: { code: 'INVALID_PLAN_SCOPE', message: 'Selected plan does not match the billing scope.' } });
      return;
    }

    // Strict authorisation per scope (BILL-003)
    if (scope_type === 'CUSTOMER' && scope_id !== sess.user.id) {
      res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Cannot initiate customer checkout for another user.' } });
      return;
    }
    if (scope_type === 'ORGANISATION') {
      const membership = db
        .prepare(`SELECT role_key FROM organisation_memberships WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`)
        .get(scope_id, sess.user.id) as { role_key: string } | undefined;
      if (!membership || !['installer_principal', 'platform_admin'].includes(membership.role_key)) {
        res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Organisation Principal role required for billing.' } });
        return;
      }
    }

    const now = new Date();
    const isoNow = now.toISOString();
    const idempotencyKey = req.header('idempotency-key') || `chk_${crypto.randomUUID().slice(0, 12)}`;

    const existingTx = db
      .prepare('SELECT * FROM payment_transactions WHERE idempotency_key = ?')
      .get(idempotencyKey) as { subscription_id: string; provider_reference: string; amount_minor: number; currency: string } | undefined;

    if (existingTx) {
      res.status(200).json({
        data: {
          idempotent_replay: true,
          subscription_id: existingTx.subscription_id,
          provider_reference: existingTx.provider_reference,
          status: 'PENDING_WEBHOOK_CONFIRMATION',
          amount_minor: existingTx.amount_minor,
          currency: existingTx.currency,
        },
      });
      return;
    }

    // Create or find subscription record WITHOUT activating paid entitlements yet (BILL-004!)
    let sub = db
      .prepare('SELECT id FROM subscriptions WHERE scope_type = ? AND scope_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(scope_type, scope_id) as { id: string } | undefined;

    const periodEnd = new Date(now.getTime() + 30 * 86400 * 1000).toISOString();
    if (!sub) {
      const newSubId = `sub_${crypto.randomUUID().slice(0, 10)}`;
      db.prepare(
        `INSERT INTO subscriptions (
          id, scope_type, scope_id, plan_id, status, current_period_start, current_period_end, cancel_at_period_end, provider, created_at
        ) VALUES (?, ?, ?, ?, 'TRIAL_EXPIRED', ?, ?, 0, 'paystack_adapter', ?)`
      ).run(newSubId, scope_type, scope_id, plan.id, isoNow, periodEnd, isoNow);
      sub = { id: newSubId };
    } else {
      db.prepare('UPDATE subscriptions SET plan_id = ? WHERE id = ?').run(plan.id, sub.id);
    }

    const providerRef = `pay_ref_${crypto.randomUUID().slice(0, 12)}`;
    db.prepare(
      `INSERT INTO payment_transactions (id, subscription_id, provider, provider_reference, amount_minor, currency, status, idempotency_key, occurred_at)
       VALUES (?, ?, 'paystack_adapter', ?, ?, ?, 'PENDING', ?, ?)`
    ).run(`ptx_${crypto.randomUUID().slice(0, 8)}`, sub.id, providerRef, plan.price_minor, plan.currency, idempotencyKey, isoNow);

    res.status(201).json({
      data: {
        subscription_id: sub.id,
        provider_reference: providerRef,
        status: 'PENDING_WEBHOOK_CONFIRMATION',
        amount_minor: plan.price_minor,
        currency: plan.currency,
        plan_name: plan.name,
        message: 'Checkout created. Entitlements remain unchanged until a signed provider webhook confirms payment.',
      },
    });
  });

  // Payment Webhook Receiver (BILL-004, BILL-005, BILL-006)
  app.post('/api/v1/webhooks/payments/:provider', (req, res) => {
    const sigHeader = req.header('x-webhook-signature') || '';
    const rawBody = (req as unknown as { rawBody?: string }).rawBody || JSON.stringify(req.body);
    const verified = verifyWebhookSignature(rawBody, sigHeader);

    if (!verified) {
      res.status(401).json({
        error: {
          code: 'WEBHOOK_SIGNATURE_INVALID',
          message: 'Webhook rejected: HMAC-SHA256 signature verification failed.',
        },
      });
      return;
    }

    const { provider_event_id, event_type, subscription_id, provider_payment_reference, amount_minor, currency } =
      req.body as {
        provider_event_id: string;
        event_type: 'payment.succeeded' | 'payment.failed' | 'subscription.cancelled' | 'refund.succeeded' | 'chargeback.opened';
        subscription_id: string;
        provider_payment_reference: string;
        amount_minor: number;
        currency: string;
      };

    try {
      const result = processVerifiedPaymentWebhook({
        provider: req.params.provider,
        providerEventId: provider_event_id,
        eventType: event_type,
        subscriptionId: subscription_id,
        providerPaymentReference: provider_payment_reference,
        amountMinor: Number(amount_minor || 0),
        currency: currency || 'NGN',
        signatureVerified: true,
        redactedPayload: { event_type, subscription_id, amount_minor, currency },
      });
      res.json({ data: result });
    } catch (err) {
      res.status(400).json({ error: { code: 'WEBHOOK_PROCESSING_ERROR', message: err instanceof Error ? err.message : 'Failed' } });
    }
  });

  // Sandbox Signed Webhook Dispatcher (non-production helper that signs server-side without exposing secret)
  app.post('/api/v1/subscriptions/sandbox-settle', (req, res) => {
    if (process.env.NODE_ENV === 'production') {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not available in production.' } });
      return;
    }
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const { subscription_id, provider_reference, amount_minor, currency, event_type } = req.body as {
      subscription_id: string;
      provider_reference: string;
      amount_minor: number;
      currency: string;
      event_type?: 'payment.succeeded' | 'payment.failed';
    };

    const targetSub = db.prepare('SELECT id, scope_type, scope_id FROM subscriptions WHERE id = ?').get(subscription_id) as
      | { id: string; scope_type: string; scope_id: string }
      | undefined;
    if (!targetSub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found.' } });
      return;
    }
    if (!verifySubscriptionOwnership(targetSub, sess.user.id, true)) {
      res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Not authorised to settle this subscription.' } });
      return;
    }

    const payload = {
      provider_event_id: `evt_sandbox_${crypto.randomUUID().slice(0, 10)}`,
      event_type: event_type || 'payment.succeeded',
      subscription_id,
      provider_payment_reference: provider_reference || `ref_${crypto.randomUUID().slice(0, 8)}`,
      amount_minor: Number(amount_minor || 0),
      currency: currency || 'NGN',
    };
    const raw = JSON.stringify(payload);
    const sig = signWebhookPayload(raw);
    const verified = verifyWebhookSignature(raw, sig);

    const result = processVerifiedPaymentWebhook({
      provider: 'paystack_adapter',
      providerEventId: payload.provider_event_id,
      eventType: payload.event_type,
      subscriptionId: payload.subscription_id,
      providerPaymentReference: payload.provider_payment_reference,
      amountMinor: payload.amount_minor,
      currency: payload.currency,
      signatureVerified: verified,
      redactedPayload: payload,
    });
    res.json({ data: result });
  });

  app.post('/api/v1/subscriptions/:id/cancel', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const sub = db
      .prepare('SELECT id, scope_type, scope_id, current_period_end FROM subscriptions WHERE id = ?')
      .get(req.params.id) as
      | { id: string; scope_type: string; scope_id: string; current_period_end: string }
      | undefined;

    if (!sub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found.' } });
      return;
    }
    if (!verifySubscriptionOwnership(sub, sess.user.id, true)) {
      res.status(403).json({
        error: { code: 'FORBIDDEN_SCOPE', message: 'Only the subscriber owner or organisation principal can cancel renewal.' },
      });
      return;
    }

    db.prepare(`UPDATE subscriptions SET cancel_at_period_end = 1, status = 'CANCEL_AT_PERIOD_END' WHERE id = ?`).run(sub.id);
    logIdentityAudit({
      orgId: sub.scope_type === 'ORGANISATION' ? sub.scope_id : null,
      userId: sess.user.id,
      action: 'SUBSCRIPTION_CANCEL_AT_PERIOD_END',
      resourceType: 'subscription',
      resourceId: sub.id,
      details: { effective_at: sub.current_period_end },
    });
    res.json({ data: { ok: true, status: 'CANCEL_AT_PERIOD_END', effective_at: sub.current_period_end } });
  });

  app.get('/api/v1/entitlements/current', (req, res) => {
    const sess = resolveCookieSession(req);
    const scopeType = (String(req.query.scope || 'ORGANISATION').toUpperCase() === 'CUSTOMER'
      ? 'CUSTOMER'
      : 'ORGANISATION') as SubscriptionScopeType;
    let scopeId = '';

    if (sess) {
      if (scopeType === 'CUSTOMER') {
        scopeId = sess.user.id;
      } else {
        const candidateOrg = req.header('x-tenant-id') || sess.activeOrgId || '';
        if (!candidateOrg || !requireOrgMembership(candidateOrg, sess.user.id)) {
          res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Organisation membership required to check org entitlements.' } });
          return;
        }
        scopeId = candidateOrg;
      }
    } else {
      const headerOrg = String(req.header('x-tenant-id') || 'tenant-helios-ng');
      const headerUser = String(req.header('x-user-id') || '');
      if (headerUser) {
        const tu = db.prepare('SELECT id, tenant_id, role FROM tenant_users WHERE id = ? AND active = 1').get(headerUser) as
          | { id: string; tenant_id: string; role: UserRole }
          | undefined;
        if (!tu) {
          res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Invalid workspace actor.' } });
          return;
        }
        if (scopeType === 'ORGANISATION' && tu.tenant_id !== headerOrg && !['platform_admin', 'knowledge_curator'].includes(tu.role)) {
          res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Cross-tenant entitlement query denied.' } });
          return;
        }
        scopeId = scopeType === 'CUSTOMER' ? tu.id : headerOrg;
      } else {
        scopeId = scopeType === 'CUSTOMER' ? 'usr-helios-cust' : 'tenant-helios-ng';
      }
    }

    const feature = String(req.query.feature || (scopeType === 'CUSTOMER' ? 'customer_lyra' : 'advanced_telemetry'));
    const decision = evaluateEntitlement({ scopeType, scopeId, featureKey: feature });
    res.json({ data: decision });
  });

  app.get('/api/v1/usage/current', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const scopeType = (String(req.query.scope || 'ORGANISATION').toUpperCase() === 'CUSTOMER'
      ? 'CUSTOMER'
      : 'ORGANISATION') as SubscriptionScopeType;
    const scopeId =
      scopeType === 'CUSTOMER' ? sess.user.id : String(req.header('x-tenant-id') || sess.activeOrgId || '');

    if (scopeType === 'ORGANISATION' && (!scopeId || !requireOrgMembership(scopeId, sess.user.id))) {
      res.status(403).json({ error: { code: 'FORBIDDEN_SCOPE', message: 'Active organisation membership required.' } });
      return;
    }

    const feature = req.query.feature ? String(req.query.feature) : null;
    const records = feature
      ? db
          .prepare('SELECT * FROM usage_records WHERE scope_type = ? AND scope_id = ? AND feature_key = ? ORDER BY period_start DESC LIMIT 50')
          .all(scopeType, scopeId, feature)
      : db
          .prepare('SELECT * FROM usage_records WHERE scope_type = ? AND scope_id = ? ORDER BY period_start DESC LIMIT 50')
          .all(scopeType, scopeId);
    res.json({ data: { scope: { type: scopeType, id: scopeId }, records } });
  });

  // 14. PWA Branding, Origin Manifest, Custom Domains, Devices & Encrypted Push (PWA-001..012)
  app.get('/api/v1/pwa/config', (req, res) => {
    const host = String(req.query.host || req.header('host') || 'localhost');
    const previewOrg = req.query.org ? String(req.query.org) : null;
    const config = resolvePwaConfigForHost(host, previewOrg);
    res.json({ data: config });
  });

  app.get('/api/v1/pwa/manifest.webmanifest', (req, res) => {
    const host = String(req.query.host || req.header('host') || 'localhost');
    const previewOrg = req.query.org ? String(req.query.org) : null;
    const config = resolvePwaConfigForHost(host, previewOrg);
    const manifest = buildDynamicManifest(config);
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(JSON.stringify(manifest, null, 2));
  });

  app.get('/api/v1/organisations/:orgId/domains', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const mem = requireOrgMembership(req.params.orgId, sess.user.id);
    if (!mem) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Organisation membership required to view custom domains.' } });
      return;
    }
    const domains = db.prepare('SELECT * FROM tenant_domains WHERE organisation_id = ? ORDER BY created_at DESC').all(req.params.orgId);
    const brand = db.prepare('SELECT * FROM tenant_brand_profiles WHERE organisation_id = ?').get(req.params.orgId);
    res.json({ data: { domains, brand } });
  });

  app.post('/api/v1/organisations/:orgId/domains', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const mem = requireOrgMembership(req.params.orgId, sess.user.id, ['installer_principal', 'platform_admin']);
    if (!mem) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Organisation Principal role required to manage custom domains.' } });
      return;
    }

    const entitlement = evaluateEntitlement({
      scopeType: 'ORGANISATION',
      scopeId: req.params.orgId,
      featureKey: 'whitelabel_pwa',
    });
    if (!entitlement.enabled) {
      res.status(402).json({
        error: {
          code: 'SUBSCRIPTION_ENTITLEMENT_REQUIRED',
          message: `White-label PWA custom domains are not active (${entitlement.reason}). Upgrade to Growth or Enterprise.`,
        },
      });
      return;
    }

    const hostname = String((req.body as { hostname?: string }).hostname || '').trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname)) {
      res.status(400).json({ error: { code: 'INVALID_HOSTNAME', message: 'Provide a valid domain hostname.' } });
      return;
    }

    const id = `dom_${crypto.randomUUID().slice(0, 8)}`;
    const verificationToken = `sp-verify-${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO tenant_domains (id, organisation_id, hostname, verification_status, verification_token, primary_domain, created_at)
       VALUES (?, ?, ?, 'PENDING', ?, 0, ?)`
    ).run(id, req.params.orgId, hostname, verificationToken, now);

    logIdentityAudit({
      orgId: req.params.orgId,
      userId: sess.user.id,
      role: mem.role_key,
      action: 'CUSTOM_DOMAIN_ADDED',
      resourceType: 'tenant_domain',
      resourceId: id,
      details: { hostname },
    });

    res.status(201).json({
      data: {
        id,
        hostname,
        verification_status: 'PENDING',
        txt_record_name: `_solar-verify.${hostname}`,
        txt_record_value: verificationToken,
      },
    });
  });

  app.post('/api/v1/organisations/:orgId/domains/:domainId/verify', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const mem = requireOrgMembership(req.params.orgId, sess.user.id, ['installer_principal', 'platform_admin']);
    if (!mem) {
      res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Organisation Principal role required to verify domains.' } });
      return;
    }

    const dom = db
      .prepare('SELECT * FROM tenant_domains WHERE id = ? AND organisation_id = ?')
      .get(req.params.domainId, req.params.orgId) as { id: string; hostname: string; verification_token: string } | undefined;

    if (!dom) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Domain record not found.' } });
      return;
    }

    const { challenge_token } = req.body as { challenge_token?: string };
    const submitted = Buffer.from(String(challenge_token || ''));
    const expected = Buffer.from(dom.verification_token);
    if (submitted.length !== expected.length || !crypto.timingSafeEqual(submitted, expected)) {
      res.status(400).json({
        error: {
          code: 'DNS_CHALLENGE_MISMATCH',
          message: 'Verification token does not match the provisioned DNS TXT challenge.',
        },
      });
      return;
    }

    const now = new Date().toISOString();
    db.prepare(`UPDATE tenant_domains SET verification_status = 'VERIFIED', verified_at = ? WHERE id = ?`).run(now, dom.id);
    logIdentityAudit({
      orgId: req.params.orgId,
      userId: sess.user.id,
      role: mem.role_key,
      action: 'CUSTOM_DOMAIN_VERIFIED',
      resourceType: 'tenant_domain',
      resourceId: dom.id,
      details: { hostname: dom.hostname },
    });
    res.json({ data: { ok: true, verification_status: 'VERIFIED' } });
  });

  app.post('/api/v1/pwa/install-events', (req, res) => {
    const sess = resolveCookieSession(req);
    const { event_type, browser, platform } = req.body as { event_type: string; browser: string; platform: string };
    const id = `pwa_${crypto.randomUUID().slice(0, 8)}`;
    db.prepare(
      `INSERT INTO pwa_install_events (id, user_id, origin, device_id, browser, platform, event_type, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      sess?.user.id || 'anonymous',
      `${req.protocol}://${req.get('host')}`,
      sess?.deviceId || 'browser',
      String(browser || 'unknown').slice(0, 40),
      String(platform || 'web').slice(0, 40),
      String(event_type || 'prompt_accepted').slice(0, 40),
      new Date().toISOString()
    );
    res.status(201).json({ data: { recorded: true, id } });
  });

  app.get('/api/v1/devices', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const devices = db
      .prepare('SELECT * FROM user_devices WHERE user_id = ? ORDER BY last_seen_at DESC')
      .all(sess.user.id);
    const pushSubs = db
      .prepare(
        `SELECT id, origin, device_id, status, created_at, revoked_at FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC`
      )
      .all(sess.user.id);

    res.json({ data: { devices, push_subscriptions: pushSubs } });
  });

  app.post('/api/v1/devices/register', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    if (checkRateLimit(`devreg:${sess.user.id}`, 10, 15 * 60 * 1000)) {
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many device registration requests.' } });
      return;
    }
    const { device_label, platform, browser, origin } = req.body as {
      device_label?: string;
      platform?: string;
      browser?: string;
      origin?: string;
    };
    const deviceId = `dev_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO user_devices (id, user_id, device_label, platform, browser, origin, last_seen_at, trusted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      deviceId,
      sess.user.id,
      String(device_label || 'Registered Browser').slice(0, 80),
      String(platform || 'web').slice(0, 40),
      String(browser || 'Browser').slice(0, 40),
      String(origin || `${req.protocol}://${req.get('host')}`).slice(0, 120),
      now,
      now
    );
    res.status(201).json({ data: { id: deviceId, status: 'ACTIVE', registered_at: now } });
  });

  app.post('/api/v1/devices/:id/revoke', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const now = new Date().toISOString();
    const device = db
      .prepare('SELECT id FROM user_devices WHERE id = ? AND user_id = ?')
      .get(req.params.id, sess.user.id);

    if (!device) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Device not found for authenticated user.' } });
      return;
    }

    db.prepare('UPDATE user_devices SET revoked_at = ? WHERE id = ?').run(now, req.params.id);
    db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE device_id = ?').run(now, req.params.id);
    db.prepare(`UPDATE push_subscriptions SET status = 'revoked', revoked_at = ? WHERE device_id = ?`).run(now, req.params.id);

    logIdentityAudit({
      userId: sess.user.id,
      action: 'DEVICE_AND_PUSH_REVOKED',
      resourceType: 'user_device',
      resourceId: req.params.id,
      details: {},
    });

    res.json({ data: { ok: true, revoked_device_id: req.params.id } });
  });

  app.post('/api/v1/push-subscriptions', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;

    const { endpoint, keys, origin } = req.body as {
      endpoint: string;
      keys?: { p256dh?: string; auth?: string };
      origin?: string;
    };

    if (!endpoint?.trim()) {
      res.status(400).json({ error: { code: 'INVALID_PUSH_ENDPOINT', message: 'Push subscription endpoint is required.' } });
      return;
    }

    const id = `psub_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const targetOrigin = (origin || `${req.protocol}://${req.get('host')}`).slice(0, 120);

    db.prepare(
      `INSERT INTO push_subscriptions (id, user_id, origin, device_id, endpoint_encrypted, key_material_encrypted, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
    ).run(
      id,
      sess.user.id,
      targetOrigin,
      sess.deviceId,
      encryptSensitivePushField(endpoint.trim()),
      encryptSensitivePushField(JSON.stringify(keys || {})),
      now
    );

    res.status(201).json({ data: { id, origin: targetOrigin, status: 'active' } });
  });

  app.delete('/api/v1/push-subscriptions/:id', (req, res) => {
    const sess = requireV1Session(req, res);
    if (!sess) return;
    const now = new Date().toISOString();
    db.prepare(`UPDATE push_subscriptions SET status = 'revoked', revoked_at = ? WHERE id = ? AND user_id = ?`).run(
      now,
      req.params.id,
      sess.user.id
    );
    res.json({ data: { ok: true } });
  });
}
