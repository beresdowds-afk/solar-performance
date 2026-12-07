import crypto from 'node:crypto';
import { getBillingGraceDays, getTrialDurationDays, isAdminMfaRequired } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import { getGo54StatusSummary } from './go54Domains.ts';
import { getPaymentProvidersStatus } from './payments.ts';
import { getSendchampStatusSummary, type SendchampSmsRoute } from './sendchamp.ts';

// ---------------------------------------------------------------------------
// OD-01: Regional Payment Gateways & VAT / Sales Tax Engine
// ---------------------------------------------------------------------------

export interface RegionalTaxRule {
  country_code: string;
  tax_label: string;
  vat_rate_pct: number;
  default_currency: string;
  preferred_providers: Array<'paystack' | 'opay'>;
}

const REGIONAL_TAX_RULES: Record<string, RegionalTaxRule> = {
  NG: { country_code: 'NG', tax_label: 'Nigeria VAT (7.5%)', vat_rate_pct: 7.5, default_currency: 'NGN', preferred_providers: ['paystack', 'opay'] },
  GH: { country_code: 'GH', tax_label: 'Ghana VAT/NHIL (15%)', vat_rate_pct: 15.0, default_currency: 'GHS', preferred_providers: ['paystack'] },
  KE: { country_code: 'KE', tax_label: 'Kenya VAT (16%)', vat_rate_pct: 16.0, default_currency: 'KES', preferred_providers: ['paystack'] },
  ZA: { country_code: 'ZA', tax_label: 'South Africa VAT (15%)', vat_rate_pct: 15.0, default_currency: 'ZAR', preferred_providers: ['paystack'] },
  GB: { country_code: 'GB', tax_label: 'UK VAT (20%)', vat_rate_pct: 20.0, default_currency: 'GBP', preferred_providers: ['paystack'] },
  DE: { country_code: 'DE', tax_label: 'EU VAT (19%)', vat_rate_pct: 19.0, default_currency: 'EUR', preferred_providers: ['paystack'] },
  US: { country_code: 'US', tax_label: 'US B2B SaaS (0% default)', vat_rate_pct: 0.0, default_currency: 'USD', preferred_providers: ['paystack'] },
};

export function getRegionalTaxRule(countryCode?: string | null): RegionalTaxRule {
  const code = (countryCode || 'NG').trim().toUpperCase();
  return REGIONAL_TAX_RULES[code] || {
    country_code: code || 'INTL',
    tax_label: 'International Export (0% VAT)',
    vat_rate_pct: 0,
    default_currency: 'NGN',
    preferred_providers: ['paystack', 'opay'],
  };
}

export function computeRegionalTax(subtotalMinor: number, countryCode?: string | null, currency = 'NGN') {
  const rule = getRegionalTaxRule(countryCode);
  const cleanSubtotal = Math.max(0, Math.round(subtotalMinor));
  const taxMinor = Math.round((cleanSubtotal * rule.vat_rate_pct) / 100);
  return {
    country_code: rule.country_code,
    currency: currency.toUpperCase(),
    tax_label: rule.tax_label,
    vat_rate_pct: rule.vat_rate_pct,
    subtotal_minor: cleanSubtotal,
    tax_minor: taxMinor,
    total_minor: cleanSubtotal + taxMinor,
    preferred_providers: rule.preferred_providers,
  };
}

// ---------------------------------------------------------------------------
// OD-03: Repeat-Trial Anti-Abuse Policy Engine
// ---------------------------------------------------------------------------

const FREE_WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'proton.me',
  'protonmail.com',
  'aol.com',
  'mail.com',
]);

function hashTrialFingerprint(kind: string, rawValue: string): string {
  return crypto
    .createHash('sha256')
    .update(`sp_trial_v1:${kind}:${rawValue.trim().toLowerCase()}`, 'utf8')
    .digest('hex');
}

export interface TrialEligibilityResult {
  eligible: boolean;
  reason: string;
  matched_fingerprint_type: string | null;
  prior_organisation_id: string | null;
  trial_duration_days: number;
}

export function evaluateTrialEligibility(params: {
  userId: string;
  email: string;
  legalName: string;
  supportPhone?: string;
}): TrialEligibilityResult {
  const trialDays = getTrialDurationDays();
  const candidates: Array<{ type: string; hash: string }> = [];

  const normEmail = params.email.trim().toLowerCase();
  if (normEmail) {
    candidates.push({ type: 'email', hash: hashTrialFingerprint('email', normEmail) });
    const domain = normEmail.split('@')[1]?.trim().toLowerCase();
    if (domain && !FREE_WEBMAIL_DOMAINS.has(domain)) {
      candidates.push({ type: 'corporate_domain', hash: hashTrialFingerprint('corporate_domain', domain) });
    }
  }

  const normLegal = params.legalName.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normLegal.length >= 4) {
    candidates.push({ type: 'legal_entity', hash: hashTrialFingerprint('legal_entity', normLegal) });
  }

  const normPhone = (params.supportPhone || '').replace(/[^\d]/g, '');
  if (normPhone.length >= 10 && !/^2348000000000$|^08000000000$/.test(normPhone)) {
    candidates.push({ type: 'phone', hash: hashTrialFingerprint('phone', normPhone) });
  }

  for (const cand of candidates) {
    const existing = db
      .prepare(
        `SELECT organisation_id FROM trial_eligibility_claims WHERE fingerprint_type = ? AND fingerprint_hash = ? LIMIT 1`
      )
      .get(cand.type, cand.hash) as { organisation_id: string } | undefined;

    if (existing) {
      return {
        eligible: false,
        reason: `REPEAT_TRIAL_BLOCKED (OD-03): A free trial has already been claimed for this ${cand.type.replace('_', ' ')}. Upgrade to activate paid commercial features.`,
        matched_fingerprint_type: cand.type,
        prior_organisation_id: existing.organisation_id,
        trial_duration_days: 0,
      };
    }
  }

  return {
    eligible: true,
    reason: `Eligible for ${trialDays}-day UTC organisation trial.`,
    matched_fingerprint_type: null,
    prior_organisation_id: null,
    trial_duration_days: trialDays,
  };
}

export function recordTrialEligibilityClaims(params: {
  organisationId: string;
  userId: string;
  email: string;
  legalName: string;
  supportPhone?: string;
}): void {
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO trial_eligibility_claims (id, fingerprint_type, fingerprint_hash, organisation_id, user_id, claimed_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  const normEmail = params.email.trim().toLowerCase();
  if (normEmail) {
    insert.run(`tcl_${crypto.randomUUID().slice(0, 8)}`, 'email', hashTrialFingerprint('email', normEmail), params.organisationId, params.userId, now);
    const domain = normEmail.split('@')[1]?.trim().toLowerCase();
    if (domain && !FREE_WEBMAIL_DOMAINS.has(domain)) {
      insert.run(
        `tcl_${crypto.randomUUID().slice(0, 8)}`,
        'corporate_domain',
        hashTrialFingerprint('corporate_domain', domain),
        params.organisationId,
        params.userId,
        now
      );
    }
  }

  const normLegal = params.legalName.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normLegal.length >= 4) {
    insert.run(
      `tcl_${crypto.randomUUID().slice(0, 8)}`,
      'legal_entity',
      hashTrialFingerprint('legal_entity', normLegal),
      params.organisationId,
      params.userId,
      now
    );
  }

  const normPhone = (params.supportPhone || '').replace(/[^\d]/g, '');
  if (normPhone.length >= 10 && !/^2348000000000$|^08000000000$/.test(normPhone)) {
    insert.run(
      `tcl_${crypto.randomUUID().slice(0, 8)}`,
      'phone',
      hashTrialFingerprint('phone', normPhone),
      params.organisationId,
      params.userId,
      now
    );
  }
}

// ---------------------------------------------------------------------------
// OD-04: Country-by-Country SMS / WhatsApp Routing Matrix (Sendchamp)
// ---------------------------------------------------------------------------

export interface CountryMessagingRouting {
  country_code: string;
  dial_prefix: string;
  provider: 'sendchamp';
  sms_route: SendchampSmsRoute;
  whatsapp_enabled: boolean;
  sender_id_policy: string;
}

const COUNTRY_MESSAGING_MATRIX: CountryMessagingRouting[] = [
  { country_code: 'NG', dial_prefix: '234', provider: 'sendchamp', sms_route: 'dnd', whatsapp_enabled: true, sender_id_policy: 'NCC DND corporate sender registration required' },
  { country_code: 'GH', dial_prefix: '233', provider: 'sendchamp', sms_route: 'international', whatsapp_enabled: true, sender_id_policy: 'NCA Ghana alphanumeric sender ID' },
  { country_code: 'KE', dial_prefix: '254', provider: 'sendchamp', sms_route: 'international', whatsapp_enabled: true, sender_id_policy: 'Safaricom/Airtel approved sender ID' },
  { country_code: 'ZA', dial_prefix: '27', provider: 'sendchamp', sms_route: 'international', whatsapp_enabled: true, sender_id_policy: 'Shared numeric/short-code sender' },
  { country_code: 'UG', dial_prefix: '256', provider: 'sendchamp', sms_route: 'international', whatsapp_enabled: true, sender_id_policy: 'UCC alphanumeric sender ID' },
  { country_code: 'GB', dial_prefix: '44', provider: 'sendchamp', sms_route: 'international', whatsapp_enabled: true, sender_id_policy: 'UK alphanumeric sender ID' },
  { country_code: 'US', dial_prefix: '1', provider: 'sendchamp', sms_route: 'international', whatsapp_enabled: true, sender_id_policy: 'A2P 10DLC / Toll-free registered number' },
];

export function resolveCountryMessagingRoute(phoneOrCountry: string): CountryMessagingRouting {
  const clean = phoneOrCountry.trim().toUpperCase();
  const byIso = COUNTRY_MESSAGING_MATRIX.find((r) => r.country_code === clean);
  if (byIso) return byIso;

  const digits = clean.replace(/[^\d]/g, '');
  const byPrefix = COUNTRY_MESSAGING_MATRIX.find((r) => digits.startsWith(r.dial_prefix));
  if (byPrefix) return byPrefix;

  return {
    country_code: 'INTL',
    dial_prefix: '',
    provider: 'sendchamp',
    sms_route: 'international',
    whatsapp_enabled: true,
    sender_id_policy: 'International Sendchamp gateway + WhatsApp Business fallback',
  };
}

// ---------------------------------------------------------------------------
// OD-05: NDPA / GDPR Data Export (DSAR), Erasure & Retention Purge Pipelines
// ---------------------------------------------------------------------------

export function exportUserDsarBundle(userId: string) {
  const user = db.prepare('SELECT id, display_name, status, account_purpose, country_code, locale, timezone, created_at FROM platform_users WHERE id = ?').get(userId);
  const contacts = db.prepare('SELECT id, contact_type, contact_value_normalized, is_primary, verification_status, verified_at FROM user_contacts WHERE user_id = ?').all(userId);
  const identities = db.prepare('SELECT id, provider, email_normalized, phone_e164, credential_status, verified_at, created_at FROM user_identities WHERE user_id = ?').all(userId);
  const consents = db.prepare('SELECT id, consent_type, policy_version, accepted_at FROM user_consents WHERE user_id = ?').all(userId);
  const memberships = db.prepare('SELECT id, organisation_id, role_key, status, joined_at FROM organisation_memberships WHERE user_id = ?').all(userId);
  const grants = db.prepare('SELECT id, installation_id, organisation_id, relationship_type, status, created_at FROM installation_access_grants WHERE user_id = ?').all(userId);
  const devices = db.prepare('SELECT id, device_label, platform, browser, origin, last_seen_at, revoked_at FROM user_devices WHERE user_id = ?').all(userId);
  const subscriptions = db.prepare(`SELECT id, plan_id, status, current_period_start, current_period_end, created_at FROM subscriptions WHERE scope_type = 'CUSTOMER' AND scope_id = ?`).all(userId);
  const privacyRequests = db.prepare('SELECT id, request_type, jurisdiction, status, sla_due_at, requested_at, completed_at FROM privacy_requests WHERE user_id = ? ORDER BY requested_at DESC').all(userId);

  const now = new Date().toISOString();
  const reqId = `prv_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO privacy_requests (id, user_id, request_type, jurisdiction, status, reason, sla_due_at, requested_at, completed_at, processed_by, summary_json)
     VALUES (?, ?, 'DSAR_EXPORT', 'NDPA_GDPR', 'COMPLETED', 'Self-service data portability export', ?, ?, ?, ?, ?)`
  ).run(reqId, userId, now, now, now, userId, JSON.stringify({ contacts_count: contacts.length, devices_count: devices.length }));

  return {
    export_id: reqId,
    exported_at: now,
    compliance_frameworks: ['NDPA 2023 (Nigeria)', 'GDPR Art. 15 & Art. 20'],
    subject: user,
    contacts,
    identities,
    consents,
    organisation_memberships: memberships,
    installation_access_grants: grants,
    devices,
    customer_subscriptions: subscriptions,
    privacy_requests: privacyRequests,
  };
}

export function createPrivacyErasureRequest(params: {
  userId: string;
  reason?: string;
  jurisdiction?: string;
}) {
  const existing = db
    .prepare(`SELECT id, status, sla_due_at FROM privacy_requests WHERE user_id = ? AND request_type = 'ERASURE' AND status = 'PENDING' LIMIT 1`)
    .get(params.userId) as { id: string; status: string; sla_due_at: string } | undefined;

  if (existing) {
    return { alreadyPending: true, ...existing };
  }

  const now = new Date();
  const isoNow = now.toISOString();
  // NDPA / GDPR statutory 30-day response SLA
  const slaDueAt = new Date(now.getTime() + 30 * 86400 * 1000).toISOString();
  const id = `prv_${crypto.randomUUID().slice(0, 10)}`;

  db.prepare(
    `INSERT INTO privacy_requests (
      id, user_id, request_type, jurisdiction, status, reason, sla_due_at, requested_at, summary_json
    ) VALUES (?, ?, 'ERASURE', ?, 'PENDING', ?, ?, ?, '{}')`
  ).run(
    id,
    params.userId,
    (params.jurisdiction || 'NDPA_GDPR').slice(0, 32),
    (params.reason || 'User requested account erasure under NDPA/GDPR').slice(0, 300),
    slaDueAt,
    isoNow
  );

  return { alreadyPending: false, id, status: 'PENDING', sla_due_at: slaDueAt, requested_at: isoNow };
}

/**
 * Executes irreversible PII anonymisation while retaining immutable safety & financial audit ledgers
 * (NDPA Section 34 / GDPR Art. 17(3)(b) legal obligation exception for financial & electrical safety records).
 */
export function executePrivacyErasureRequest(params: {
  requestId: string;
  actorUserId: string;
}) {
  const reqRow = db
    .prepare(`SELECT id, user_id, status FROM privacy_requests WHERE id = ? AND request_type = 'ERASURE'`)
    .get(params.requestId) as { id: string; user_id: string; status: string } | undefined;

  if (!reqRow) {
    throw new Error('PRIVACY_REQUEST_NOT_FOUND');
  }
  if (reqRow.status === 'COMPLETED') {
    return { idempotent: true, request_id: reqRow.id, status: 'COMPLETED' };
  }

  const now = new Date().toISOString();
  const anonToken = crypto.createHash('sha256').update(reqRow.user_id).digest('hex').slice(0, 10);
  const anonEmail = `erased-${anonToken}@anonymised.invalid`;

  db.exec('BEGIN IMMEDIATE');
  try {
    // 1. Revoke all sessions, devices, push subscriptions, and MFA secrets
    db.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).run(now, reqRow.user_id);
    db.prepare(`UPDATE user_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).run(now, reqRow.user_id);
    db.prepare(`UPDATE push_subscriptions SET status = 'revoked', revoked_at = ? WHERE user_id = ? AND status = 'active'`).run(now, reqRow.user_id);
    db.prepare(`DELETE FROM user_mfa_methods WHERE user_id = ?`).run(reqRow.user_id);
    db.prepare(`DELETE FROM verification_challenges WHERE user_id = ?`).run(reqRow.user_id);

    // 2. Anonymise user profile, contacts, and credentials (collision-proof per contact/identity row)
    db.prepare(
      `UPDATE platform_users SET display_name = ?, status = 'DEACTIVATED', deactivated_at = ?, updated_at = ? WHERE id = ?`
    ).run(`Anonymised User ${anonToken}`, now, now, reqRow.user_id);

    const userContacts = db
      .prepare('SELECT id, contact_type FROM user_contacts WHERE user_id = ?')
      .all(reqRow.user_id) as Array<{ id: string; contact_type: string }>;
    for (const c of userContacts) {
      const replacement =
        c.contact_type === 'email'
          ? `erased-${anonToken}-${c.id.slice(-4)}@anonymised.invalid`
          : `erased-${anonToken}-${c.id.slice(-4)}`;
      db.prepare(
        `UPDATE user_contacts SET contact_value_normalized = ?, verification_status = 'UNVERIFIED' WHERE id = ?`
      ).run(replacement, c.id);
    }

    db.prepare(
      `UPDATE user_identities SET email_normalized = ?, phone_e164 = NULL, password_hash = NULL, credential_status = 'REVOKED' WHERE user_id = ?`
    ).run(anonEmail, reqRow.user_id);

    db.prepare(`UPDATE organisation_memberships SET status = 'REVOKED' WHERE user_id = ?`).run(reqRow.user_id);
    db.prepare(`UPDATE installation_access_grants SET status = 'REVOKED', revoked_at = ? WHERE user_id = ?`).run(now, reqRow.user_id);

    const summary = {
      anonymised_at: now,
      retained_legal_ledgers: ['audit_events', 'diagnostic_runs', 'invoices', 'payment_transactions'],
      purged_pii: ['platform_users.display_name', 'user_contacts', 'user_identities', 'user_mfa_methods', 'verification_challenges'],
    };

    db.prepare(
      `UPDATE privacy_requests SET status = 'COMPLETED', completed_at = ?, processed_by = ?, summary_json = ? WHERE id = ?`
    ).run(now, params.actorUserId, JSON.stringify(summary), reqRow.id);

    // Emit outbox event for compliance audit trail
    db.prepare(
      `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
       VALUES (?, 'privacy_request', ?, 'privacy.erasure_completed', ?, ?, 0)`
    ).run(
      `obx_${crypto.randomUUID().slice(0, 10)}`,
      reqRow.id,
      JSON.stringify({ request_id: reqRow.id, user_id: reqRow.user_id, processed_by: params.actorUserId }),
      now
    );

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }

  return { idempotent: false, request_id: reqRow.id, status: 'COMPLETED', completed_at: now };
}

export function runDataRetentionPurge(
  triggerSource: 'scheduled' | 'admin_manual' = 'scheduled',
  env: NodeJS.ProcessEnv = process.env
) {
  const sessionDays = Math.max(7, Number(env.RETENTION_SESSION_DAYS || 30));
  const challengeDays = Math.max(1, Number(env.RETENTION_CHALLENGE_DAYS || 7));
  const pushLogDays = Math.max(7, Number(env.RETENTION_PUSH_LOG_DAYS || 90));

  const now = Date.now();
  const sessionCutoff = new Date(now - sessionDays * 86400 * 1000).toISOString();
  const challengeCutoff = new Date(now - challengeDays * 86400 * 1000).toISOString();
  const weatherCutoff = new Date(now - 7 * 86400 * 1000).toISOString();
  const pushCutoff = new Date(now - pushLogDays * 86400 * 1000).toISOString();

  const sessionsPurged = Number(
    db.prepare(`DELETE FROM user_sessions WHERE (revoked_at IS NOT NULL OR expires_at < ?) AND created_at < ?`).run(
      new Date(now).toISOString(),
      sessionCutoff
    ).changes
  );
  const challengesPurged = Number(
    db.prepare(`DELETE FROM verification_challenges WHERE expires_at < ? OR consumed_at < ?`).run(
      challengeCutoff,
      challengeCutoff
    ).changes
  );
  const weatherPurged = Number(
    db.prepare(`DELETE FROM weather_cache WHERE fetched_at < ?`).run(weatherCutoff).changes
  );
  const pushLogsPurged = Number(
    db.prepare(`DELETE FROM push_deliveries WHERE delivered_at < ?`).run(pushCutoff).changes
  );

  const runId = `ret_${crypto.randomUUID().slice(0, 10)}`;
  const executedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO retention_purge_runs (
      id, trigger_source, sessions_purged, challenges_purged, weather_cache_purged, push_logs_purged, executed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(runId, triggerSource, sessionsPurged, challengesPurged, weatherPurged, pushLogsPurged, executedAt);

  return {
    run_id: runId,
    trigger_source: triggerSource,
    sessions_purged: sessionsPurged,
    challenges_purged: challengesPurged,
    weather_cache_purged: weatherPurged,
    push_logs_purged: pushLogsPurged,
    executed_at: executedAt,
  };
}

// ---------------------------------------------------------------------------
// OD-08: Native Android TWA & iOS Universal Links / Capacitor Store Assets
// ---------------------------------------------------------------------------

export function buildAndroidAssetLinks(env: NodeJS.ProcessEnv = process.env) {
  const packageName = (env.ANDROID_TWA_PACKAGE_NAME || 'io.solarperformance.app').trim();
  const fingerprints = (env.ANDROID_TWA_SHA256_CERT_FINGERPRINTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

export function buildAppleAppSiteAssociation(env: NodeJS.ProcessEnv = process.env) {
  const appId = (env.IOS_APP_ID || '').trim();
  return {
    applinks: {
      apps: [],
      details: appId
        ? [
            {
              appID: appId,
              paths: ['/', '/?tab=*', '/api/v1/pwa/*'],
            },
          ]
        : [],
    },
    webcredentials: {
      apps: appId ? [appId] : [],
    },
  };
}

// ---------------------------------------------------------------------------
// Live OD-01..OD-08 Governance Policy Registry
// ---------------------------------------------------------------------------

export function seedGovernancePoliciesIfEmpty(): void {
  const count = (db.prepare('SELECT COUNT(*) as c FROM platform_governance_policies').get() as { c: number }).c;
  if (count >= 8) return;

  const now = new Date().toISOString();
  const upsert = db.prepare(
    `INSERT OR IGNORE INTO platform_governance_policies (policy_key, decision_id, title, status, config_json, updated_by, updated_at)
     VALUES (?, ?, ?, 'ENFORCED', ?, 'system', ?)`
  );

  const defaults: Array<{ key: string; id: string; title: string; config: Record<string, unknown> }> = [
    {
      key: 'regional_payments_tax',
      id: 'OD-01',
      title: 'Regional Payment Gateways (Paystack & OPay) & VAT Rules',
      config: {
        gateways: ['paystack', 'opay'],
        tax_rules: REGIONAL_TAX_RULES,
        tax_inclusive_display: false,
      },
    },
    {
      key: 'commercial_pricing_overage',
      id: 'OD-02',
      title: 'Plan Pricing, Annual Discount, Overage & Grace Period',
      config: {
        annual_discount_pct: 15,
        overage_mode: 'hard_limit_with_override',
        billing_grace_days: getBillingGraceDays(),
        safety_never_gated: true,
      },
    },
    {
      key: 'repeat_trial_anti_abuse',
      id: 'OD-03',
      title: 'Free Trial Duration & Repeat-Trial Anti-Abuse Fingerprinting',
      config: {
        trial_duration_days: getTrialDurationDays(),
        fingerprint_checks: ['email', 'corporate_domain', 'legal_entity', 'phone'],
        post_trial_behavior: 'commercial_gated_safety_unrestricted',
      },
    },
    {
      key: 'country_messaging_routing',
      id: 'OD-04',
      title: 'Country-by-Country SMS, Email, WhatsApp & OTP Routing (Sendchamp)',
      config: {
        primary_provider: 'sendchamp',
        routes: COUNTRY_MESSAGING_MATRIX,
      },
    },
    {
      key: 'ndpa_gdpr_privacy_retention',
      id: 'OD-05',
      title: 'NDPA 2023 & GDPR Data Portability, Erasure & Automated Retention Purge',
      config: {
        consent_policy_version: '2026-12-v1.2',
        erasure_sla_days: 30,
        session_retention_days: 30,
        challenge_retention_days: 7,
        push_log_retention_days: 90,
        immutable_legal_ledgers: ['audit_events', 'diagnostic_runs', 'invoices', 'payment_transactions'],
      },
    },
    {
      key: 'mandatory_admin_mfa',
      id: 'OD-06',
      title: 'Mandatory Admin TOTP MFA & Support Elevation Enforcement',
      config: {
        enforced_now: isAdminMfaRequired(),
        mandatory_in_production: true,
        covered_roles: ['platform_admin'],
        step_up_actions: ['l2_remote_commands', 'cross_tenant_support_elevation', 'demo_data_purge'],
      },
    },
    {
      key: 'custom_domain_dns_tls',
      id: 'OD-07',
      title: 'GO54 Live DNS TXT/CNAME Verification & Automated Edge AutoSSL TLS',
      config: {
        provider: 'go54',
        live_txt_prefix: '_solar-verify',
        autossl_enabled: true,
      },
    },
    {
      key: 'native_mobile_store_packaging',
      id: 'OD-08',
      title: 'PWA + Android TWA (Digital Asset Links) & iOS Capacitor Packaging',
      config: {
        android_assetlinks_endpoint: '/.well-known/assetlinks.json',
        ios_aasa_endpoint: '/.well-known/apple-app-site-association',
        capacitor_config: 'capacitor.config.json',
      },
    },
  ];

  for (const d of defaults) {
    upsert.run(d.key, d.id, d.title, JSON.stringify(d.config), now);
  }
}

export function listGovernancePolicies(appBaseUrl: string) {
  seedGovernancePoliciesIfEmpty();
  const rows = db
    .prepare('SELECT * FROM platform_governance_policies ORDER BY decision_id ASC')
    .all() as Array<{
    policy_key: string;
    decision_id: string;
    title: string;
    status: string;
    config_json: string;
    updated_by: string;
    updated_at: string;
  }>;

  return {
    policies: rows.map((r) => ({
      ...r,
      config: JSON.parse(r.config_json) as Record<string, unknown>,
    })),
    live_integrations: {
      payments: getPaymentProvidersStatus(appBaseUrl),
      messaging: getSendchampStatusSummary(),
      domains: getGo54StatusSummary(),
      admin_mfa_enforced: isAdminMfaRequired(),
    },
    privacy_requests: db
      .prepare('SELECT * FROM privacy_requests ORDER BY requested_at DESC LIMIT 25')
      .all(),
    retention_runs: db
      .prepare('SELECT * FROM retention_purge_runs ORDER BY executed_at DESC LIMIT 10')
      .all(),
    trial_claims_count: (
      db.prepare('SELECT COUNT(*) as c FROM trial_eligibility_claims').get() as { c: number }
    ).c,
  };
}

export function updateGovernancePolicy(params: {
  policyKey: string;
  configPatch: Record<string, unknown>;
  actorUserId: string;
  tenantId: string;
}) {
  seedGovernancePoliciesIfEmpty();
  const existing = db
    .prepare('SELECT * FROM platform_governance_policies WHERE policy_key = ?')
    .get(params.policyKey) as { policy_key: string; decision_id: string; config_json: string } | undefined;

  if (!existing) {
    throw new Error('POLICY_NOT_FOUND');
  }

  const merged = { ...(JSON.parse(existing.config_json) as Record<string, unknown>), ...params.configPatch };
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE platform_governance_policies SET config_json = ?, updated_by = ?, updated_at = ? WHERE policy_key = ?`
  ).run(JSON.stringify(merged), params.actorUserId, now, params.policyKey);

  recordAuditEvent({
    tenant_id: params.tenantId,
    actor_user_id: params.actorUserId,
    actor_role: 'platform_admin',
    action: 'GOVERNANCE_POLICY_UPDATED',
    resource_type: 'governance_policy',
    resource_id: params.policyKey,
    details: { decision_id: existing.decision_id, keys_updated: Object.keys(params.configPatch) },
  });

  return { policy_key: params.policyKey, decision_id: existing.decision_id, config: merged, updated_at: now };
}
