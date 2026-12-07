import crypto from 'node:crypto';
import net from 'node:net';
import { isTestEnv } from './config.ts';
import { db } from './db.ts';
import { logger, metrics } from './observability.ts';
import { decryptSensitivePushField, encryptSensitivePushField } from './pwa.ts';
import { buildTransactionalEmailHtml, isSendchampConfigured, sendEmail } from './sendchamp.ts';
import { enqueueOrgAlertPushNotifications, enqueuePushNotification } from './webPush.ts';

export interface OutboxConsumerOptions {
  limit?: number;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface OutboxConsumerSummary {
  polled: number;
  published: number;
  retried: number;
  dead_lettered: number;
  deliveries: {
    webhooks_sent: number;
    webhooks_failed: number;
    emails_sent: number;
    push_queued: number;
  };
}

let outboxTimer: NodeJS.Timeout | null = null;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal') || lower.endsWith('.localhost')) {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const p = lower.split('.').map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    return false;
  }
  if (ipType === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

/**
 * Validates outbound webhook destination URL strictly against HTTPS + public host allowlist (blocks SSRF).
 */
export function validateOutboxWebhookUrl(rawUrl: string): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, message: 'Webhook target URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'Webhook URL must be a valid HTTPS URL.' };
  }
  if (parsed.protocol !== 'https:' || isPrivateOrLocalHostname(parsed.hostname)) {
    return {
      ok: false,
      message: 'Outbound webhooks require HTTPS on a public hostname (HTTP, localhost, and private IP addresses are blocked).',
    };
  }
  return { ok: true, url: parsed.toString() };
}

export function signOutboxWebhookPayload(rawPayload: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawPayload, 'utf8').digest('hex')}`;
}

export function registerWebhookEndpoint(params: {
  scopeType?: 'PLATFORM' | 'ORGANISATION';
  scopeId?: string;
  targetUrl: string;
  signingSecret?: string;
  eventFilters?: string[];
  createdBy: string;
}) {
  const check = validateOutboxWebhookUrl(params.targetUrl);
  if (!check.ok) {
    throw new Error(`INVALID_WEBHOOK_URL: ${check.message}`);
  }
  const secret = (params.signingSecret || crypto.randomBytes(24).toString('hex')).trim();
  if (secret.length < 16) {
    throw new Error('WEAK_WEBHOOK_SECRET: Signing secret must be at least 16 characters.');
  }
  const id = `whk_${crypto.randomUUID().slice(0, 8)}`;
  const filters = params.eventFilters?.length ? params.eventFilters : ['*'];
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO webhook_endpoints (
      id, scope_type, scope_id, target_url, signing_secret_encrypted, event_filters_json, active, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
  ).run(
    id,
    params.scopeType || 'PLATFORM',
    params.scopeId || 'platform',
    check.url,
    encryptSensitivePushField(secret),
    JSON.stringify(filters),
    params.createdBy,
    now
  );

  return {
    id,
    target_url: check.url,
    event_filters: filters,
    signing_secret_preview: `${secret.slice(0, 6)}...${secret.slice(-4)}`,
    created_at: now,
  };
}

function recordOutboxDelivery(params: {
  outboxEventId: string;
  channel: 'webhook' | 'sendchamp_email' | 'web_push';
  target: string;
  status: 'SENT' | 'QUEUED' | 'FAILED' | 'SKIPPED';
  httpStatus?: number | null;
  errorMessage?: string | null;
  attemptNumber: number;
}): void {
  try {
    db.prepare(
      `INSERT INTO outbox_deliveries (
        id, outbox_event_id, channel, target, status, http_status, error_message, attempt_number, dispatched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `odel_${crypto.randomUUID().slice(0, 10)}`,
      params.outboxEventId,
      params.channel,
      params.target.slice(0, 180),
      params.status,
      params.httpStatus ?? null,
      params.errorMessage ? params.errorMessage.slice(0, 300) : null,
      params.attemptNumber,
      new Date().toISOString()
    );
  } catch {
    // Non-fatal audit insert
  }
}

function resolveNotificationCopy(eventType: string, payload: Record<string, unknown>): {
  subject: string;
  heading: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  url: string;
} {
  switch (eventType) {
    case 'organisation.provisioned':
      return {
        subject: 'Your Solar Performance Intelligence Workspace is Ready',
        heading: 'Organisation Provisioning Completed',
        body: `Workspace ${String(payload.display_name || payload.organisation_id || '')} has been provisioned with LYRA diagnostics and operational controls.`,
        severity: 'info',
        url: '/?tab=billing',
      };
    case 'billing.payment.succeeded':
      return {
        subject: 'Subscription Payment Confirmed',
        heading: 'Payment Receipt & Active Subscription',
        body: `Your subscription payment (${String(payload.amount_minor ? Number(payload.amount_minor) / 100 : '')}) was verified and your plan entitlements are active.`,
        severity: 'info',
        url: '/?tab=billing',
      };
    case 'billing.payment.failed':
    case 'subscription.suspended_grace_expired':
      return {
        subject: 'Action Required: Subscription Renewal / Grace Period Notice',
        heading: 'Billing Renewal Attention Needed',
        body: `Subscription ${String(payload.subscription_id || '')} requires payment attention (${eventType}). Safety escalations remain uninterrupted.`,
        severity: 'warning',
        url: '/?tab=billing',
      };
    case 'subscription.trial_expired':
      return {
        subject: 'Your Free Trial Period Has Ended',
        heading: 'Trial Window Completed',
        body: 'Upgrade your plan via Paystack or OPay to continue commercial telemetry integrations and custom-domain features. Safety support remains available.',
        severity: 'warning',
        url: '/?tab=billing',
      };
    case 'billing.plan.changed':
    case 'subscription.plan_changed':
      return {
        subject: 'Subscription Plan Updated (Prorated)',
        heading: 'Plan Change Confirmation',
        body: `Your plan was updated from ${String(payload.previous_plan_id || 'previous')} to ${String(payload.next_plan_id || 'new plan')}.`,
        severity: 'info',
        url: '/?tab=billing',
      };
    case 'privacy.erasure_completed':
      return {
        subject: 'NDPA / GDPR Account Erasure Request Completed',
        heading: 'Personal Data Anonymisation Completed',
        body: 'Your account erasure request has been executed. Active sessions were revoked and personal identifiers anonymised.',
        severity: 'info',
        url: '/',
      };
    default:
      return {
        subject: `Platform Event: ${eventType}`,
        heading: `Solar Performance Intelligence Notification`,
        body: `Lifecycle event "${eventType}" processed cleanly.`,
        severity: 'info',
        url: '/',
      };
  }
}

function resolveRecipientsForOutboxEvent(
  event: { aggregate_type: string; aggregate_id: string },
  payload: Record<string, unknown>
): { orgId: string | null; userId: string | null; email: string | null } {
  const orgId =
    (typeof payload.organisation_id === 'string' && payload.organisation_id) ||
    (payload.scope_type === 'ORGANISATION' && typeof payload.scope_id === 'string' ? payload.scope_id : null) ||
    (event.aggregate_type === 'organisation' ? event.aggregate_id : null);

  const userId =
    (typeof payload.user_id === 'string' && payload.user_id) ||
    (payload.scope_type === 'CUSTOMER' && typeof payload.scope_id === 'string' ? payload.scope_id : null) ||
    null;

  let email: string | null = null;
  if (orgId) {
    const orgRow = db
      .prepare('SELECT support_email FROM tenants WHERE id = ?')
      .get(orgId) as { support_email?: string } | undefined;
    if (orgRow?.support_email) email = orgRow.support_email;
  }
  if (!email && userId) {
    const cRow = db
      .prepare(`SELECT contact_value_normalized FROM user_contacts WHERE user_id = ? AND contact_type = 'email' LIMIT 1`)
      .get(userId) as { contact_value_normalized?: string } | undefined;
    if (cRow?.contact_value_normalized) email = cRow.contact_value_normalized;
  }

  return { orgId, userId, email };
}

function getActiveWebhookTargets(
  eventType: string,
  orgId: string | null,
  env: NodeJS.ProcessEnv
): Array<{ id: string; url: string; secret: string }> {
  const targets: Array<{ id: string; url: string; secret: string }> = [];

  // 1. Optional platform-wide env webhook fanout
  const envUrl = (env.OUTBOX_WEBHOOK_URL || '').trim();
  const envSecret = (env.OUTBOX_WEBHOOK_SECRET || '').trim();
  if (envUrl && envSecret) {
    const check = validateOutboxWebhookUrl(envUrl);
    if (check.ok) {
      targets.push({ id: 'env_outbox_webhook', url: check.url, secret: envSecret });
    }
  }

  // 2. Database-registered webhook endpoints (platform-wide + matching org)
  const rows = db
    .prepare(
      `SELECT id, scope_type, scope_id, target_url, signing_secret_encrypted, event_filters_json
       FROM webhook_endpoints
       WHERE active = 1 AND (scope_type = 'PLATFORM' OR (scope_type = 'ORGANISATION' AND scope_id = ?))`
    )
    .all(orgId || '__none__') as Array<{
    id: string;
    target_url: string;
    signing_secret_encrypted: string;
    event_filters_json: string;
  }>;

  for (const row of rows) {
    const check = validateOutboxWebhookUrl(row.target_url);
    if (!check.ok) continue;
    let filters: string[] = ['*'];
    try {
      filters = JSON.parse(row.event_filters_json) as string[];
    } catch {
      filters = ['*'];
    }
    const matches =
      filters.includes('*') ||
      filters.includes(eventType) ||
      filters.some((f) => f.endsWith('.*') && eventType.startsWith(f.slice(0, -1)));
    if (!matches) continue;

    try {
      const secret = decryptSensitivePushField(row.signing_secret_encrypted);
      targets.push({ id: row.id, url: check.url, secret });
    } catch {
      // Ignore unreadable secret
    }
  }

  return targets;
}

/**
 * Polls unpublished transactional outbox_events and dispatches them to:
 * 1. Signed external HTTPS webhooks (HMAC-SHA256)
 * 2. Sendchamp Transactional Email (/email/send) when configured
 * 3. VAPID Web Push notification queue for subscribed org/user devices
 *
 * Retries failed external webhook deliveries up to 5 attempts before marking dead-letter.
 */
export async function consumeOutboxBatch(opts?: OutboxConsumerOptions): Promise<OutboxConsumerSummary> {
  const env = opts?.env || process.env;
  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const limit = Math.min(Math.max(1, opts?.limit || 50), 200);

  const rows = db
    .prepare(
      `SELECT id, aggregate_type, aggregate_id, event_type, payload_json, correlation_id, created_at, attempts
       FROM outbox_events
       WHERE published_at IS NULL AND attempts < 5
       ORDER BY created_at ASC LIMIT ?`
    )
    .all(limit) as Array<{
    id: string;
    aggregate_type: string;
    aggregate_id: string;
    event_type: string;
    payload_json: string;
    correlation_id: string | null;
    created_at: string;
    attempts: number;
  }>;

  const summary: OutboxConsumerSummary = {
    polled: rows.length,
    published: 0,
    retried: 0,
    dead_lettered: 0,
    deliveries: {
      webhooks_sent: 0,
      webhooks_failed: 0,
      emails_sent: 0,
      push_queued: 0,
    },
  };

  for (const ev of rows) {
    const attemptNum = ev.attempts + 1;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(ev.payload_json) as Record<string, unknown>;
    } catch {
      payload = {};
    }

    const { orgId, userId, email } = resolveRecipientsForOutboxEvent(ev, payload);
    const copy = resolveNotificationCopy(ev.event_type, payload);
    const webhookTargets = getActiveWebhookTargets(ev.event_type, orgId, env);

    let webhookFailures = 0;

    // 1. Dispatch Signed External HTTPS Webhooks
    for (const target of webhookTargets) {
      const envelope = JSON.stringify({
        id: ev.id,
        event_type: ev.event_type,
        aggregate_type: ev.aggregate_type,
        aggregate_id: ev.aggregate_id,
        correlation_id: ev.correlation_id,
        occurred_at: ev.created_at,
        payload,
      });
      const signature = signOutboxWebhookPayload(envelope, target.secret);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await fetchFn(target.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-SolarIntel-Event': ev.event_type,
            'X-SolarIntel-Delivery': ev.id,
            'X-SolarIntel-Signature': signature,
          },
          body: envelope,
          signal: controller.signal,
        });
        if (res.ok) {
          summary.deliveries.webhooks_sent += 1;
          metrics.increment('outbox_webhook_sent_total');
          recordOutboxDelivery({
            outboxEventId: ev.id,
            channel: 'webhook',
            target: target.url,
            status: 'SENT',
            httpStatus: res.status,
            attemptNumber: attemptNum,
          });
        } else {
          webhookFailures += 1;
          summary.deliveries.webhooks_failed += 1;
          metrics.increment('outbox_webhook_failed_total');
          recordOutboxDelivery({
            outboxEventId: ev.id,
            channel: 'webhook',
            target: target.url,
            status: 'FAILED',
            httpStatus: res.status,
            errorMessage: `Webhook HTTP ${res.status}`,
            attemptNumber: attemptNum,
          });
        }
      } catch (err) {
        webhookFailures += 1;
        summary.deliveries.webhooks_failed += 1;
        metrics.increment('outbox_webhook_failed_total');
        recordOutboxDelivery({
          outboxEventId: ev.id,
          channel: 'webhook',
          target: target.url,
          status: 'FAILED',
          errorMessage: err instanceof Error ? err.message : 'Webhook network error',
          attemptNumber: attemptNum,
        });
      } finally {
        clearTimeout(timeout);
      }
    }

    // 2. Dispatch Transactional Email via Sendchamp (only on first attempt to avoid duplicate emails on webhook retry)
    if (attemptNum === 1 && email && isSendchampConfigured(env)) {
      try {
        const html = buildTransactionalEmailHtml({
          heading: copy.heading,
          bodyParagraphs: [copy.body],
          footerNote: `Event reference: ${ev.id}`,
        });
        const emailRes = await sendEmail(
          { to: { email }, subject: copy.subject, body: html },
          {
            tenantId: orgId,
            actorUserId: 'system-outbox-consumer',
            relatedResourceType: ev.aggregate_type,
            relatedResourceId: ev.aggregate_id,
            fetchImpl: fetchFn,
            env,
          }
        );
        if (emailRes.ok) {
          summary.deliveries.emails_sent += 1;
          recordOutboxDelivery({
            outboxEventId: ev.id,
            channel: 'sendchamp_email',
            target: email,
            status: 'SENT',
            httpStatus: emailRes.httpStatus,
            attemptNumber: attemptNum,
          });
        } else {
          recordOutboxDelivery({
            outboxEventId: ev.id,
            channel: 'sendchamp_email',
            target: email,
            status: 'FAILED',
            httpStatus: emailRes.httpStatus,
            errorMessage: emailRes.error,
            attemptNumber: attemptNum,
          });
        }
      } catch (err) {
        recordOutboxDelivery({
          outboxEventId: ev.id,
          channel: 'sendchamp_email',
          target: email,
          status: 'FAILED',
          errorMessage: err instanceof Error ? err.message : 'Sendchamp email dispatch failed',
          attemptNumber: attemptNum,
        });
      }
    }

    // 3. Enqueue VAPID Web Push notification on first attempt
    if (attemptNum === 1) {
      let queuedCount = 0;
      if (orgId) {
        queuedCount += enqueueOrgAlertPushNotifications({
          tenantId: orgId,
          title: copy.heading,
          body: copy.body,
          severity: copy.severity,
          category: ev.event_type.startsWith('billing.') || ev.event_type.startsWith('subscription.') ? 'case_update' : 'solar_alert',
          url: copy.url,
          data: { outbox_event_id: ev.id, event_type: ev.event_type },
        });
      } else if (userId) {
        enqueuePushNotification({
          userId,
          notification: {
            title: copy.heading,
            body: copy.body,
            severity: copy.severity,
            category: 'billing',
            url: copy.url,
            data: { outbox_event_id: ev.id, event_type: ev.event_type },
          },
        });
        queuedCount += 1;
      }

      if (queuedCount > 0) {
        summary.deliveries.push_queued += queuedCount;
        recordOutboxDelivery({
          outboxEventId: ev.id,
          channel: 'web_push',
          target: orgId ? `org:${orgId}` : `user:${userId}`,
          status: 'QUEUED',
          attemptNumber: attemptNum,
        });
      }
    }

    // 4. Finalize outbox event status: mark published if all external webhooks succeeded, otherwise increment attempts (dead-letter at 5)
    if (webhookFailures === 0) {
      db.prepare('UPDATE outbox_events SET published_at = ?, attempts = ? WHERE id = ?').run(
        new Date().toISOString(),
        attemptNum,
        ev.id
      );
      summary.published += 1;
      metrics.increment('outbox_events_published_total');
    } else {
      db.prepare('UPDATE outbox_events SET attempts = ? WHERE id = ?').run(attemptNum, ev.id);
      if (attemptNum >= 5) {
        summary.dead_lettered += 1;
        metrics.increment('outbox_events_dead_letter_total');
      } else {
        summary.retried += 1;
      }
    }
  }

  return summary;
}

export function getOutboxStats() {
  const pending = (
    db.prepare(`SELECT COUNT(*) as c FROM outbox_events WHERE published_at IS NULL AND attempts < 5`).get() as { c: number }
  ).c;
  const deadLetter = (
    db.prepare(`SELECT COUNT(*) as c FROM outbox_events WHERE published_at IS NULL AND attempts >= 5`).get() as { c: number }
  ).c;
  const published = (
    db.prepare(`SELECT COUNT(*) as c FROM outbox_events WHERE published_at IS NOT NULL`).get() as { c: number }
  ).c;
  const endpoints = db
    .prepare(
      `SELECT id, scope_type, scope_id, target_url, event_filters_json, active, created_by, created_at
       FROM webhook_endpoints ORDER BY created_at DESC`
    )
    .all();
  const recentDeliveries = db
    .prepare(
      `SELECT d.*, e.event_type, e.aggregate_type, e.aggregate_id
       FROM outbox_deliveries d
       JOIN outbox_events e ON e.id = d.outbox_event_id
       ORDER BY d.dispatched_at DESC LIMIT 30`
    )
    .all();

  return {
    counts: { pending, dead_letter: deadLetter, published },
    webhook_endpoints: endpoints,
    recent_deliveries: recentDeliveries,
  };
}

export function startOutboxWorker(intervalMs = 15_000): void {
  if (outboxTimer || isTestEnv()) return;
  outboxTimer = setInterval(() => {
    consumeOutboxBatch().catch((err) => {
      logger.error('OUTBOX_CONSUMER_ERROR', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, intervalMs);
  outboxTimer.unref();
}

export function stopOutboxWorker(): void {
  if (outboxTimer) {
    clearInterval(outboxTimer);
    outboxTimer = null;
  }
}
