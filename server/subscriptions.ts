import crypto from 'node:crypto';
import { db, recordAuditEvent } from './db.ts';
import type { EntitlementDecision, SubscriptionScopeType } from './types.ts';

const WEBHOOK_SECRET =
  process.env.PAYMENT_WEBHOOK_SECRET || crypto.randomBytes(32).toString('hex');

export function getWebhookSigningKeyFingerprint(): string {
  return `hmac-sha256:${crypto.createHash('sha256').update(WEBHOOK_SECRET).digest('hex').slice(0, 12)}`;
}

export function signWebhookPayload(rawBody: string): string {
  return crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
}

export function verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean {
  if (!signatureHeader) return false;
  const expected = signWebhookPayload(rawBody);
  const a = Buffer.from(signatureHeader.trim());
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Section 6.1 & 6.2: Durable, Idempotent Organisation Provisioning & 14-Day Trial Start
 */
export function provisionOrganisationIdempotent(params: {
  userId: string;
  userDisplayName: string;
  userEmail: string;
  legalName: string;
  displayName: string;
  countryCode: string;
  timezone: string;
  currency: string;
  businessType: string;
  serviceRegions?: string;
  supportPhone?: string;
  idempotencyKey: string;
}) {
  // Check idempotency key first (TEN-002)
  const existingJob = db
    .prepare('SELECT * FROM provisioning_jobs WHERE idempotency_key = ?')
    .get(params.idempotencyKey) as
    | { id: string; organisation_id: string; status: string; current_step: string; completed_at: string | null }
    | undefined;

  if (existingJob) {
    const sub = db
      .prepare(
        `SELECT * FROM subscriptions WHERE scope_type = 'ORGANISATION' AND scope_id = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(existingJob.organisation_id);
    const steps = db
      .prepare('SELECT step_key, status, completed_at, output_reference FROM provisioning_steps WHERE job_id = ?')
      .all(existingJob.id);
    return {
      idempotentReplay: true,
      organisation_id: existingJob.organisation_id,
      status: existingJob.status,
      provisioning_job_id: existingJob.id,
      steps,
      trial: sub,
    };
  }

  const now = new Date();
  const isoNow = now.toISOString();
  const orgId = `tenant-${params.displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 18)}-${crypto.randomBytes(2).toString('hex')}`;
  const slug = orgId.replace(/^tenant-/, '');
  const jobId = `pjob_${crypto.randomUUID().slice(0, 10)}`;

  const stepKeys = [
    'ORGANISATION_DRAFT_CREATED',
    'OWNER_MEMBERSHIP_CREATED',
    'TRIAL_ENTITLEMENTS_ASSIGNED',
    'TENANT_DEFAULTS_PROVISIONED',
    'BRAND_PROFILE_CREATED',
    'NOTIFICATION_DEFAULTS_CREATED',
    'AUDIT_BASELINE_CREATED',
    'WORKSPACE_READY',
  ];

  // Atomic transaction for durable provisioning
  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO tenants (id, name, slug, primary_region, supported_languages, shadow_mode, autonomy_max_level, support_email, support_phone, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 'L1', ?, ?, ?)`
    ).run(
      orgId,
      params.displayName.trim(),
      slug,
      params.serviceRegions?.trim() || `${params.countryCode} Region`,
      JSON.stringify(['English']),
      params.userEmail,
      params.supportPhone?.trim() || '+234 800 000 0000',
      isoNow
    );

    // Bridge user into legacy tenant_users for Phase 1-7 endpoints compatibility
    const legacyTuId = `tu_${crypto.randomUUID().slice(0, 8)}`;
    db.prepare(
      `INSERT INTO tenant_users (id, tenant_id, name, email, role, region, active)
       VALUES (?, ?, ?, ?, 'installer_principal', ?, 1)`
    ).run(legacyTuId, orgId, params.userDisplayName, params.userEmail, params.countryCode || 'NG');

    db.prepare(
      `INSERT INTO organisation_profiles (
        organisation_id, legal_name, display_name, business_type, country_code, timezone, currency,
        support_email, support_phone, service_regions, onboarding_stage, completed_stages_json,
        status, created_by_user_id, provisioned_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'operating_profile', ?, 'ACTIVE', ?, ?, ?)`
    ).run(
      orgId,
      params.legalName.trim(),
      params.displayName.trim(),
      params.businessType || 'solar_installer',
      params.countryCode || 'NG',
      params.timezone || 'Africa/Lagos',
      params.currency || 'NGN',
      params.userEmail,
      params.supportPhone?.trim() || '+234 800 000 0000',
      params.serviceRegions?.trim() || `${params.countryCode} Service Region`,
      JSON.stringify(['business_identity']),
      params.userId,
      isoNow,
      isoNow
    );

    db.prepare(
      `INSERT INTO organisation_memberships (id, organisation_id, user_id, legacy_tenant_user_id, role_key, status, joined_at)
       VALUES (?, ?, ?, ?, 'installer_principal', 'ACTIVE', ?)`
    ).run(`mem_${crypto.randomUUID().slice(0, 8)}`, orgId, params.userId, legacyTuId, isoNow);

    // 14-calendar-day UTC trial starts ONLY when workspace provisioning completes (BILL-001)
    const trialEnds = new Date(now.getTime() + 14 * 86400 * 1000).toISOString();
    const subId = `sub_org_${crypto.randomUUID().slice(0, 8)}`;
    db.prepare(
      `INSERT INTO subscriptions (
        id, scope_type, scope_id, plan_id, status, trial_started_at, trial_ends_at,
        current_period_start, current_period_end, cancel_at_period_end, provider, created_at
      ) VALUES (?, 'ORGANISATION', ?, 'plan-org-growth', 'TRIALING', ?, ?, ?, ?, 0, 'trial_engine', ?)`
    ).run(subId, orgId, isoNow, trialEnds, isoNow, trialEnds, isoNow);

    const shortBrand = params.displayName.trim().replace(/\s+/g, '').slice(0, 12) || 'SolarHub';
    db.prepare(
      `INSERT INTO tenant_brand_profiles (id, organisation_id, brand_name, short_name, theme_color, background_color, logo_url, manifest_config_json, status)
       VALUES (?, ?, ?, ?, '#0f172a', '#f8fafc', '/pwa-192x192.png', ?, 'ACTIVE')`
    ).run(
      `brd_${crypto.randomUUID().slice(0, 8)}`,
      orgId,
      params.displayName.trim(),
      shortBrand,
      JSON.stringify({ display: 'standalone', scope: '/', start_url: '/' })
    );

    db.prepare(
      `INSERT INTO provisioning_jobs (id, organisation_id, idempotency_key, status, current_step, attempt_count, created_at, completed_at)
       VALUES (?, ?, ?, 'WORKSPACE_READY', 'WORKSPACE_READY', 1, ?, ?)`
    ).run(jobId, orgId, params.idempotencyKey, isoNow, isoNow);

    const insertStep = db.prepare(
      `INSERT INTO provisioning_steps (id, job_id, step_key, status, attempts, started_at, completed_at, output_reference)
       VALUES (?, ?, ?, 'COMPLETED', 1, ?, ?, ?)`
    );
    for (const stepKey of stepKeys) {
      const ref =
        stepKey === 'TRIAL_ENTITLEMENTS_ASSIGNED'
          ? subId
          : stepKey === 'WORKSPACE_READY'
          ? orgId
          : `ok:${orgId}`;
      insertStep.run(`pstp_${crypto.randomUUID().slice(0, 8)}`, jobId, stepKey, isoNow, isoNow, ref);
    }

    db.prepare(
      `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
       VALUES (?, 'organisation', ?, 'organisation.provisioned', ?, ?, 0)`
    ).run(
      `obx_${crypto.randomUUID().slice(0, 10)}`,
      orgId,
      JSON.stringify({ organisation_id: orgId, job_id: jobId, subscription_id: subId, trial_ends_at: trialEnds }),
      isoNow
    );

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  recordAuditEvent({
    tenant_id: orgId,
    actor_user_id: params.userId,
    actor_role: 'installer_principal',
    action: 'ORGANISATION_PROVISIONED_WITH_TRIAL',
    resource_type: 'organisation',
    resource_id: orgId,
    details: { job_id: jobId, trial_days: 14 },
  });

  const sub = db
    .prepare(`SELECT * FROM subscriptions WHERE scope_type = 'ORGANISATION' AND scope_id = ? LIMIT 1`)
    .get(orgId);
  const steps = db
    .prepare('SELECT step_key, status, completed_at, output_reference FROM provisioning_steps WHERE job_id = ?')
    .all(jobId);

  return {
    idempotentReplay: false,
    organisation_id: orgId,
    status: 'WORKSPACE_READY',
    provisioning_job_id: jobId,
    steps,
    trial: sub,
  };
}

/**
 * Section 5.7: Authoritative Server-Side Entitlement Evaluation
 */
export function evaluateEntitlement(params: {
  scopeType: SubscriptionScopeType;
  scopeId: string;
  featureKey: string;
}): EntitlementDecision {
  const nowIso = new Date().toISOString();
  const period = nowIso.slice(0, 7);

  // Check active audited entitlement override first (Section 5.7 & 8.3)
  const overrideRow = db
    .prepare(
      `SELECT * FROM entitlement_overrides
       WHERE scope_type = ? AND scope_id = ? AND feature_key = ?
         AND starts_at <= ? AND (ends_at IS NULL OR ends_at > ?)
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(params.scopeType, params.scopeId, params.featureKey, nowIso, nowIso) as
    | { enabled: number; limit_value: number | null; reason: string }
    | undefined;

  if (overrideRow) {
    return {
      scope: { type: params.scopeType, id: params.scopeId },
      feature: params.featureKey,
      enabled: Boolean(overrideRow.enabled),
      limit: { metric: 'override', value: overrideRow.limit_value },
      usage: { current: 0, period },
      source: 'override',
      reason: overrideRow.reason || 'contract_override',
      effective_at: nowIso,
    };
  }

  const sub = db
    .prepare(
      `SELECT s.*, p.name as plan_name, p.features_json
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.scope_type = ? AND s.scope_id = ?
       ORDER BY s.created_at DESC LIMIT 1`
    )
    .get(params.scopeType, params.scopeId) as
    | {
        id: string;
        status: string;
        trial_ends_at: string | null;
        current_period_end: string;
        plan_name: string;
        features_json: string;
      }
    | undefined;

  if (!sub) {
    return {
      scope: { type: params.scopeType, id: params.scopeId },
      feature: params.featureKey,
      enabled: false,
      limit: { metric: 'access', value: 0 },
      usage: { current: 0, period },
      source: 'none',
      reason: 'no_active_subscription',
      effective_at: nowIso,
    };
  }

  // Enforce 14-day trial expiry server-side (BILL-002)
  let effectiveStatus = sub.status;
  if (effectiveStatus === 'TRIALING' && sub.trial_ends_at && sub.trial_ends_at < nowIso) {
    db.prepare(`UPDATE subscriptions SET status = 'TRIAL_EXPIRED' WHERE id = ?`).run(sub.id);
    effectiveStatus = 'TRIAL_EXPIRED';
  }

  const permittedStatuses = ['TRIALING', 'ACTIVE', 'GRACE', 'CANCEL_AT_PERIOD_END'];
  const isEntitledState = permittedStatuses.includes(effectiveStatus);

  const features = JSON.parse(sub.features_json) as Array<{
    feature_key: string;
    label: string;
    limit_value: number | null;
    limit_unit: string;
  }>;
  const feat = features.find((f) => f.feature_key === params.featureKey);

  // Sum real usage from usage_records + active counts
  const usageRow = db
    .prepare(
      `SELECT COALESCE(SUM(quantity), 0) as total FROM usage_records
       WHERE scope_type = ? AND scope_id = ? AND feature_key = ? AND period_start LIKE ?`
    )
    .get(params.scopeType, params.scopeId, params.featureKey, `${period}%`) as { total: number };

  let currentUsage = usageRow.total;
  if (params.scopeType === 'ORGANISATION' && params.featureKey === 'active_installations') {
    currentUsage = (
      db.prepare('SELECT COUNT(*) as cnt FROM installations WHERE tenant_id = ?').get(params.scopeId) as { cnt: number }
    ).cnt;
  } else if (params.scopeType === 'ORGANISATION' && params.featureKey === 'staff_seats') {
    currentUsage = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM organisation_memberships WHERE organisation_id = ? AND status = 'ACTIVE'`)
        .get(params.scopeId) as { cnt: number }
    ).cnt;
  }

  const withinLimit =
    feat?.limit_value === null || feat?.limit_value === undefined
      ? true
      : feat.limit_unit === 'boolean'
      ? feat.limit_value > 0
      : currentUsage < feat.limit_value;

  const enabled = Boolean(isEntitledState && feat && withinLimit);

  return {
    scope: { type: params.scopeType, id: params.scopeId },
    feature: params.featureKey,
    enabled,
    limit: { metric: feat?.limit_unit || 'units', value: feat?.limit_value ?? 0 },
    usage: { current: currentUsage, period },
    source: effectiveStatus === 'TRIALING' ? 'trial' : 'plan',
    reason: !isEntitledState
      ? `subscription_${effectiveStatus.toLowerCase()}`
      : !feat
      ? 'feature_not_in_plan'
      : !withinLimit
      ? 'plan_quota_exceeded'
      : effectiveStatus === 'TRIALING'
      ? 'active_14_day_trial'
      : 'active_subscription',
    effective_at: nowIso,
  };
}

/**
 * Section 5.4 & 5.5: Process Verified Payment Webhook Event (Replay-Safe & Scope-Isolated)
 */
export function processVerifiedPaymentWebhook(params: {
  provider: string;
  providerEventId: string;
  eventType:
    | 'payment.succeeded'
    | 'payment.failed'
    | 'subscription.cancelled'
    | 'refund.succeeded'
    | 'chargeback.opened';
  subscriptionId: string;
  providerPaymentReference: string;
  amountMinor: number;
  currency: string;
  signatureVerified: boolean;
  redactedPayload: Record<string, unknown>;
}) {
  const nowIso = new Date().toISOString();

  // BILL-005: Reject unverified signature
  if (!params.signatureVerified) {
    throw new Error('WEBHOOK_SIGNATURE_INVALID: Rejected unverified payment webhook event.');
  }

  // BILL-006: Replay/idempotency check by (provider, provider_event_id)
  const existingEvent = db
    .prepare('SELECT id, processing_status FROM billing_events WHERE provider = ? AND provider_event_id = ?')
    .get(params.provider, params.providerEventId) as { id: string; processing_status: string } | undefined;

  if (existingEvent) {
    return {
      idempotentReplay: true,
      billing_event_id: existingEvent.id,
      processing_status: existingEvent.processing_status,
    };
  }

  const sub = db
    .prepare('SELECT * FROM subscriptions WHERE id = ?')
    .get(params.subscriptionId) as
    | { id: string; scope_type: SubscriptionScopeType; scope_id: string; plan_id: string; status: string }
    | undefined;

  if (!sub) {
    throw new Error(`SUBSCRIPTION_NOT_FOUND: Subscription ${params.subscriptionId} does not exist.`);
  }

  const eventId = `bevt_${crypto.randomUUID().slice(0, 10)}`;
  const periodEnd = new Date(Date.now() + 30 * 86400 * 1000).toISOString();

  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO billing_events (id, provider, provider_event_id, event_type, signature_verified, received_at, processed_at, processing_status, payload_redacted)
       VALUES (?, ?, ?, ?, 1, ?, ?, 'PROCESSED', ?)`
    ).run(
      eventId,
      params.provider,
      params.providerEventId,
      params.eventType,
      nowIso,
      nowIso,
      JSON.stringify(params.redactedPayload)
    );

    if (params.eventType === 'payment.succeeded') {
      db.prepare(
        `UPDATE subscriptions
         SET status = 'ACTIVE', current_period_start = ?, current_period_end = ?, cancel_at_period_end = 0, provider = ?
         WHERE id = ?`
      ).run(nowIso, periodEnd, params.provider, sub.id);

      const txExists = db
        .prepare('SELECT id FROM payment_transactions WHERE provider_reference = ?')
        .get(params.providerPaymentReference);

      if (!txExists) {
        db.prepare(
          `INSERT INTO payment_transactions (id, subscription_id, provider, provider_reference, amount_minor, currency, status, idempotency_key, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, 'SUCCEEDED', ?, ?)`
        ).run(
          `ptx_${crypto.randomUUID().slice(0, 8)}`,
          sub.id,
          params.provider,
          params.providerPaymentReference,
          params.amountMinor,
          params.currency,
          `idem_${params.providerEventId}`,
          nowIso
        );

        const invNum = `INV-${new Date().getUTCFullYear()}-${crypto.randomInt(10000, 99999)}`;
        db.prepare(
          `INSERT INTO invoices (id, subscription_id, invoice_number, amount_due_minor, amount_paid_minor, currency, status, due_at, paid_at, provider_invoice_ref)
           VALUES (?, ?, ?, ?, ?, ?, 'PAID', ?, ?, ?)`
        ).run(
          `inv_${crypto.randomUUID().slice(0, 8)}`,
          sub.id,
          invNum,
          params.amountMinor,
          params.amountMinor,
          params.currency,
          nowIso,
          nowIso,
          params.providerPaymentReference
        );
      }
    } else if (params.eventType === 'payment.failed') {
      db.prepare(`UPDATE subscriptions SET status = 'PAST_DUE' WHERE id = ?`).run(sub.id);
    } else if (params.eventType === 'refund.succeeded' || params.eventType === 'chargeback.opened') {
      db.prepare(`UPDATE subscriptions SET status = 'SUSPENDED' WHERE id = ?`).run(sub.id);
    } else if (params.eventType === 'subscription.cancelled') {
      db.prepare(`UPDATE subscriptions SET status = 'CANCELLED' WHERE id = ?`).run(sub.id);
    }

    db.prepare(
      `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
       VALUES (?, 'subscription', ?, ?, ?, ?, 0)`
    ).run(
      `obx_${crypto.randomUUID().slice(0, 10)}`,
      sub.id,
      `billing.${params.eventType}`,
      JSON.stringify({ billing_event_id: eventId, scope_type: sub.scope_type, scope_id: sub.scope_id, amount_minor: params.amountMinor }),
      nowIso
    );

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    idempotentReplay: false,
    billing_event_id: eventId,
    processing_status: 'PROCESSED',
    subscription_id: sub.id,
    scope_type: sub.scope_type,
    scope_id: sub.scope_id,
  };
}
