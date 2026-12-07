import crypto from 'node:crypto';
import net from 'node:net';
import * as webpush from 'web-push';
import { isProduction, isTestEnv } from './config.ts';
import { db } from './db.ts';
import { logger, metrics } from './observability.ts';
import { decryptSensitivePushField, encryptSensitivePushField } from './pwa.ts';

export interface VapidRuntimeConfig {
  configured: boolean;
  ephemeralDevKey: boolean;
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface BrowserPushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  origin?: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  category?: 'solar_alert' | 'lyra_safety' | 'case_update' | 'billing' | 'test';
  severity?: 'info' | 'warning' | 'critical';
  url?: string;
  tag?: string;
  icon?: string;
  badge?: string;
  data?: Record<string, unknown>;
}

export interface PushSenderFn {
  (
    subscription: webpush.PushSubscription,
    payload: string,
    options?: webpush.RequestOptions
  ): Promise<{ statusCode: number; body?: string }>;
}

export interface PushDispatchResult {
  subscriptionId: string;
  ok: boolean;
  status: 'DELIVERED' | 'EXPIRED_REVOKED' | 'FAILED' | 'UNCONFIGURED';
  httpStatus: number | null;
  error: string | null;
}

let cachedEphemeralVapid: { publicKey: string; privateKey: string } | null = null;
let pushWorkerTimer: NodeJS.Timeout | null = null;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) return true;

  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const octets = lower.split('.').map(Number);
    if (octets[0] === 10 || octets[0] === 127 || octets[0] === 0) return true;
    if (octets[0] === 169 && octets[1] === 254) return true;
    if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
    if (octets[0] === 192 && octets[1] === 168) return true;
    return false;
  }
  if (ipType === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

function decodeBase64Url(input: string): Buffer | null {
  const clean = input.trim();
  if (!clean || !/^[A-Za-z0-9_-]+={0,2}$/.test(clean)) return null;
  try {
    const padLen = (4 - (clean.length % 4)) % 4;
    const std = clean.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
    return Buffer.from(std, 'base64');
  } catch {
    return null;
  }
}

/**
 * Resolve VAPID keypair from server environment.
 * - Production requires explicit VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY so subscriptions persist across restarts.
 * - Non-production generates a real in-memory P-256 VAPID keypair via web-push if unset so browser PushManager works immediately.
 */
export function getVapidConfig(env: NodeJS.ProcessEnv = process.env): VapidRuntimeConfig {
  const envPublic = (env.VAPID_PUBLIC_KEY || '').trim();
  const envPrivate = (env.VAPID_PRIVATE_KEY || '').trim();
  const rawSubject = (env.VAPID_SUBJECT || 'mailto:alerts@solarperformance.io').trim();
  const subject = /^(mailto:|https:\/\/)/i.test(rawSubject) ? rawSubject : 'mailto:alerts@solarperformance.io';

  if (envPublic && envPrivate) {
    return {
      configured: true,
      ephemeralDevKey: false,
      publicKey: envPublic,
      privateKey: envPrivate,
      subject,
    };
  }

  if (isProduction(env)) {
    return {
      configured: false,
      ephemeralDevKey: false,
      publicKey: '',
      privateKey: '',
      subject,
    };
  }

  if (!cachedEphemeralVapid) {
    cachedEphemeralVapid = webpush.generateVAPIDKeys();
  }

  return {
    configured: true,
    ephemeralDevKey: true,
    publicKey: cachedEphemeralVapid.publicKey,
    privateKey: cachedEphemeralVapid.privateKey,
    subject,
  };
}

export function getPublicVapidMetadata(env: NodeJS.ProcessEnv = process.env) {
  const cfg = getVapidConfig(env);
  return {
    configured: cfg.configured,
    ephemeral_dev_key: cfg.ephemeralDevKey,
    public_key: cfg.configured ? cfg.publicKey : null,
    subject: cfg.subject,
  };
}

/**
 * Strict validation of a browser PushSubscription object.
 * Blocks placeholder keys (e.g. "BOp8-client-public-key" / "auth-secret") and blocks non-HTTPS / private endpoints.
 */
export function validateBrowserPushSubscription(input: {
  endpoint?: unknown;
  keys?: { p256dh?: unknown; auth?: unknown } | null;
}): { ok: true; endpoint: string; keys: { p256dh: string; auth: string } } | { ok: false; code: string; message: string } {
  const endpointRaw = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
  if (!endpointRaw) {
    return { ok: false, code: 'INVALID_PUSH_ENDPOINT', message: 'Push subscription endpoint URL is required.' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpointRaw);
  } catch {
    return { ok: false, code: 'INVALID_PUSH_ENDPOINT', message: 'Push endpoint must be a valid HTTPS URL.' };
  }

  if (parsedUrl.protocol !== 'https:' || isPrivateOrLocalHostname(parsedUrl.hostname)) {
    return {
      ok: false,
      code: 'DISALLOWED_PUSH_ENDPOINT',
      message: 'Push endpoint must use HTTPS on a public browser push service host.',
    };
  }

  const p256dh = typeof input.keys?.p256dh === 'string' ? input.keys.p256dh.trim() : '';
  const auth = typeof input.keys?.auth === 'string' ? input.keys.auth.trim() : '';

  const p256dhBytes = decodeBase64Url(p256dh);
  const authBytes = decodeBase64Url(auth);

  // Real browser P-256 ECDH public key is 65 bytes (uncompressed 0x04 || X || Y); Web Push auth secret is 16 bytes.
  if (!p256dhBytes || p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    return {
      ok: false,
      code: 'INVALID_PUSH_P256DH_KEY',
      message: 'Push subscription requires a valid 65-byte uncompressed P-256 browser public key (p256dh).',
    };
  }

  if (!authBytes || authBytes.length !== 16) {
    return {
      ok: false,
      code: 'INVALID_PUSH_AUTH_KEY',
      message: 'Push subscription requires a valid 16-byte browser auth secret.',
    };
  }

  return { ok: true, endpoint: endpointRaw, keys: { p256dh, auth } };
}

export function sanitizeNotificationUrl(rawUrl?: string): string {
  const trimmed = (rawUrl || '/').trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return '/';
  }
  return trimmed.slice(0, 240);
}

export function saveEncryptedPushSubscription(params: {
  userId: string;
  deviceId: string;
  origin: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
}): { id: string; origin: string; status: 'active'; deduplicated: boolean } {
  const now = new Date().toISOString();
  const cleanOrigin = params.origin.slice(0, 120);

  // Deduplicate if this user already registered the exact same endpoint
  const activeRows = db
    .prepare(`SELECT id, endpoint_encrypted FROM push_subscriptions WHERE user_id = ? AND status = 'active'`)
    .all(params.userId) as Array<{ id: string; endpoint_encrypted: string }>;

  for (const row of activeRows) {
    try {
      const existingEndpoint = decryptSensitivePushField(row.endpoint_encrypted);
      if (existingEndpoint === params.endpoint) {
        db.prepare(
          `UPDATE push_subscriptions SET key_material_encrypted = ?, device_id = ?, origin = ? WHERE id = ?`
        ).run(encryptSensitivePushField(JSON.stringify(params.keys)), params.deviceId, cleanOrigin, row.id);
        return { id: row.id, origin: cleanOrigin, status: 'active', deduplicated: true };
      }
    } catch {
      // Ignore unreadable legacy ciphertext
    }
  }

  const id = `psub_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO push_subscriptions (id, user_id, origin, device_id, endpoint_encrypted, key_material_encrypted, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
  ).run(
    id,
    params.userId,
    cleanOrigin,
    params.deviceId,
    encryptSensitivePushField(params.endpoint),
    encryptSensitivePushField(JSON.stringify(params.keys)),
    now
  );

  return { id, origin: cleanOrigin, status: 'active', deduplicated: false };
}

export async function sendWebPushToUser(
  params: {
    userId: string;
    tenantId?: string | null;
    queueId?: string | null;
    notification: PushNotificationPayload;
  },
  opts?: {
    env?: NodeJS.ProcessEnv;
    senderFn?: PushSenderFn;
  }
): Promise<{ attempted: number; delivered: number; revoked: number; failed: number; results: PushDispatchResult[] }> {
  const cfg = getVapidConfig(opts?.env);
  const rows = db
    .prepare(
      `SELECT id, endpoint_encrypted, key_material_encrypted
       FROM push_subscriptions
       WHERE user_id = ? AND status = 'active'
       ORDER BY created_at DESC`
    )
    .all(params.userId) as Array<{
    id: string;
    endpoint_encrypted: string;
    key_material_encrypted: string;
  }>;

  if (rows.length === 0) {
    return { attempted: 0, delivered: 0, revoked: 0, failed: 0, results: [] };
  }

  if (!cfg.configured) {
    const results: PushDispatchResult[] = rows.map((r) => ({
      subscriptionId: r.id,
      ok: false,
      status: 'UNCONFIGURED',
      httpStatus: null,
      error: 'VAPID_NOT_CONFIGURED: Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY on server.',
    }));
    return { attempted: rows.length, delivered: 0, revoked: 0, failed: rows.length, results };
  }

  const payloadString = JSON.stringify({
    title: params.notification.title.slice(0, 120),
    body: params.notification.body.slice(0, 320),
    category: params.notification.category || 'solar_alert',
    severity: params.notification.severity || 'info',
    url: sanitizeNotificationUrl(params.notification.url),
    tag: params.notification.tag || `sp-${params.notification.category || 'alert'}`,
    icon: params.notification.icon || '/pwa-192x192.png',
    badge: params.notification.badge || '/pwa-192x192.png',
    timestamp: Date.now(),
    data: params.notification.data || {},
  });

  const requestOptions: webpush.RequestOptions = {
    TTL: params.notification.severity === 'critical' ? 3600 : 86400,
    urgency: params.notification.severity === 'critical' ? 'high' : 'normal',
    vapidDetails: {
      subject: cfg.subject,
      publicKey: cfg.publicKey,
      privateKey: cfg.privateKey,
    },
  };

  const sender: PushSenderFn =
    opts?.senderFn ||
    ((sub, body, reqOpts) => webpush.sendNotification(sub, body, reqOpts));

  let delivered = 0;
  let revoked = 0;
  let failed = 0;
  const results: PushDispatchResult[] = [];

  for (const row of rows) {
    const nowIso = new Date().toISOString();
    try {
      const endpoint = decryptSensitivePushField(row.endpoint_encrypted);
      const keys = JSON.parse(decryptSensitivePushField(row.key_material_encrypted)) as {
        p256dh?: string;
        auth?: string;
      };

      const check = validateBrowserPushSubscription({ endpoint, keys });
      if (!check.ok) {
        db.prepare(`UPDATE push_subscriptions SET status = 'revoked', revoked_at = ? WHERE id = ?`).run(nowIso, row.id);
        revoked += 1;
        recordPushDelivery({
          queueId: params.queueId || null,
          subscriptionId: row.id,
          userId: params.userId,
          tenantId: params.tenantId || null,
          category: params.notification.category || 'solar_alert',
          title: params.notification.title,
          status: 'EXPIRED_REVOKED',
          httpStatus: null,
          errorMessage: `Revoked invalid subscription: ${check.code}`,
        });
        results.push({
          subscriptionId: row.id,
          ok: false,
          status: 'EXPIRED_REVOKED',
          httpStatus: null,
          error: check.message,
        });
        continue;
      }

      const sendRes = await sender(
        {
          endpoint: check.endpoint,
          keys: check.keys,
        },
        payloadString,
        requestOptions
      );

      delivered += 1;
      metrics.increment('web_push_delivered_total');
      recordPushDelivery({
        queueId: params.queueId || null,
        subscriptionId: row.id,
        userId: params.userId,
        tenantId: params.tenantId || null,
        category: params.notification.category || 'solar_alert',
        title: params.notification.title,
        status: 'DELIVERED',
        httpStatus: sendRes.statusCode,
        errorMessage: null,
      });
      results.push({
        subscriptionId: row.id,
        ok: true,
        status: 'DELIVERED',
        httpStatus: sendRes.statusCode,
        error: null,
      });
    } catch (err) {
      const statusCode =
        typeof err === 'object' && err !== null && 'statusCode' in err
          ? Number((err as { statusCode?: number }).statusCode)
          : null;
      const errMsg = err instanceof Error ? err.message : String(err);

      // Push service returns 404 or 410 when the browser subscription expired or was unsubscribed
      if (statusCode === 404 || statusCode === 410) {
        db.prepare(`UPDATE push_subscriptions SET status = 'revoked', revoked_at = ? WHERE id = ?`).run(nowIso, row.id);
        revoked += 1;
        metrics.increment('web_push_revoked_expired_total');
        recordPushDelivery({
          queueId: params.queueId || null,
          subscriptionId: row.id,
          userId: params.userId,
          tenantId: params.tenantId || null,
          category: params.notification.category || 'solar_alert',
          title: params.notification.title,
          status: 'EXPIRED_REVOKED',
          httpStatus: statusCode,
          errorMessage: errMsg.slice(0, 300),
        });
        results.push({
          subscriptionId: row.id,
          ok: false,
          status: 'EXPIRED_REVOKED',
          httpStatus: statusCode,
          error: errMsg,
        });
      } else {
        failed += 1;
        metrics.increment('web_push_failed_total');
        recordPushDelivery({
          queueId: params.queueId || null,
          subscriptionId: row.id,
          userId: params.userId,
          tenantId: params.tenantId || null,
          category: params.notification.category || 'solar_alert',
          title: params.notification.title,
          status: 'FAILED',
          httpStatus: statusCode,
          errorMessage: errMsg.slice(0, 300),
        });
        results.push({
          subscriptionId: row.id,
          ok: false,
          status: 'FAILED',
          httpStatus: statusCode,
          error: errMsg,
        });
      }
    }
  }

  return { attempted: rows.length, delivered, revoked, failed, results };
}

function recordPushDelivery(params: {
  queueId: string | null;
  subscriptionId: string;
  userId: string;
  tenantId: string | null;
  category: string;
  title: string;
  status: string;
  httpStatus: number | null;
  errorMessage: string | null;
}): void {
  try {
    db.prepare(
      `INSERT INTO push_deliveries (
        id, queue_id, subscription_id, user_id, tenant_id, category, title, status, http_status, error_message, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `pdel_${crypto.randomUUID().slice(0, 10)}`,
      params.queueId,
      params.subscriptionId,
      params.userId,
      params.tenantId,
      params.category,
      params.title.slice(0, 120),
      params.status,
      params.httpStatus,
      params.errorMessage,
      new Date().toISOString()
    );
  } catch {
    // Non-fatal audit logging failure
  }
}

export function enqueuePushNotification(params: {
  userId: string;
  tenantId?: string | null;
  notification: PushNotificationPayload;
}): string {
  const id = `pq_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO push_notifications_queue (
      id, tenant_id, user_id, category, title, body, url, severity, payload_json, status, attempts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?)`
  ).run(
    id,
    params.tenantId || null,
    params.userId,
    params.notification.category || 'solar_alert',
    params.notification.title.slice(0, 120),
    params.notification.body.slice(0, 320),
    sanitizeNotificationUrl(params.notification.url),
    params.notification.severity || 'info',
    JSON.stringify(params.notification.data || {}),
    new Date().toISOString()
  );
  return id;
}

export function enqueueOrgAlertPushNotifications(params: {
  tenantId: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  category?: 'solar_alert' | 'lyra_safety' | 'case_update';
  url?: string;
  data?: Record<string, unknown>;
}): number {
  const members = db
    .prepare(
      `SELECT DISTINCT ps.user_id
       FROM push_subscriptions ps
       JOIN organisation_memberships om ON om.user_id = ps.user_id
       WHERE om.organisation_id = ? AND om.status = 'ACTIVE' AND ps.status = 'active'`
    )
    .all(params.tenantId) as Array<{ user_id: string }>;

  for (const m of members) {
    enqueuePushNotification({
      userId: m.user_id,
      tenantId: params.tenantId,
      notification: {
        title: params.title,
        body: params.body,
        severity: params.severity,
        category: params.category || 'solar_alert',
        url: params.url || '/',
        data: params.data,
      },
    });
  }
  return members.length;
}

export async function processPushNotificationQueue(opts?: {
  limit?: number;
  env?: NodeJS.ProcessEnv;
  senderFn?: PushSenderFn;
}): Promise<{ processed: number; delivered: number; failed: number; revoked: number }> {
  const limit = Math.min(Math.max(1, opts?.limit || 25), 100);
  const pending = db
    .prepare(
      `SELECT * FROM push_notifications_queue
       WHERE status = 'PENDING' AND attempts < 3
       ORDER BY created_at ASC LIMIT ?`
    )
    .all(limit) as Array<{
    id: string;
    tenant_id: string | null;
    user_id: string;
    category: PushNotificationPayload['category'];
    title: string;
    body: string;
    url: string;
    severity: PushNotificationPayload['severity'];
    payload_json: string;
    attempts: number;
  }>;

  let processed = 0;
  let totalDelivered = 0;
  let totalFailed = 0;
  let totalRevoked = 0;

  for (const item of pending) {
    let parsedData: Record<string, unknown> = {};
    try {
      parsedData = JSON.parse(item.payload_json) as Record<string, unknown>;
    } catch {
      parsedData = {};
    }

    const res = await sendWebPushToUser(
      {
        userId: item.user_id,
        tenantId: item.tenant_id,
        queueId: item.id,
        notification: {
          title: item.title,
          body: item.body,
          category: item.category,
          severity: item.severity,
          url: item.url,
          data: parsedData,
        },
      },
      opts
    );

    const nowIso = new Date().toISOString();
    const nextAttempts = item.attempts + 1;
    const finalStatus =
      res.attempted === 0
        ? 'NO_ACTIVE_SUBSCRIPTIONS'
        : res.delivered > 0
        ? 'SENT'
        : nextAttempts >= 3
        ? 'FAILED'
        : 'PENDING';

    db.prepare(
      `UPDATE push_notifications_queue
       SET status = ?, attempts = ?, last_error = ?, processed_at = ?
       WHERE id = ?`
    ).run(
      finalStatus,
      nextAttempts,
      res.results.find((r) => r.error)?.error?.slice(0, 280) || null,
      nowIso,
      item.id
    );

    processed += 1;
    totalDelivered += res.delivered;
    totalFailed += res.failed;
    totalRevoked += res.revoked;
  }

  return { processed, delivered: totalDelivered, failed: totalFailed, revoked: totalRevoked };
}

export function getWebPushHealthStats(env: NodeJS.ProcessEnv = process.env) {
  const meta = getPublicVapidMetadata(env);
  const activeSubs = (
    db.prepare(`SELECT COUNT(*) as c FROM push_subscriptions WHERE status = 'active'`).get() as { c: number }
  ).c;
  const pendingQueue = (
    db.prepare(`SELECT COUNT(*) as c FROM push_notifications_queue WHERE status = 'PENDING'`).get() as { c: number }
  ).c;
  const delivered24h = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM push_deliveries WHERE status = 'DELIVERED' AND delivered_at >= ?`
      )
      .get(new Date(Date.now() - 86400 * 1000).toISOString()) as { c: number }
  ).c;

  return {
    ...meta,
    active_subscriptions: activeSubs,
    pending_queue: pendingQueue,
    delivered_24h: delivered24h,
  };
}

export function startPushWorker(intervalMs = 30_000): void {
  if (pushWorkerTimer || isTestEnv()) return;
  pushWorkerTimer = setInterval(() => {
    processPushNotificationQueue().catch((err) => {
      logger.error('WEB_PUSH_WORKER_ERROR', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, intervalMs);
  pushWorkerTimer.unref();
}

export function stopPushWorker(): void {
  if (pushWorkerTimer) {
    clearInterval(pushWorkerTimer);
    pushWorkerTimer = null;
  }
}
