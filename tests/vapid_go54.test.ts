import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as webpush from 'web-push';

const generatedVapid = webpush.generateVAPIDKeys();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-vapid-go54-test-'));
process.env.SQLITE_DB_PATH = path.join(tmpDir, 'test_vapid_go54.db');
process.env.SKIP_SERVER_LISTEN = 'true';
process.env.SUPPRESS_TEST_LOGS = 'true';
process.env.NODE_ENV = 'test';
process.env.VAPID_PUBLIC_KEY = generatedVapid.publicKey;
process.env.VAPID_PRIVATE_KEY = generatedVapid.privateKey;
process.env.VAPID_SUBJECT = 'mailto:alerts@solarperformance.io';
process.env.GO54_API_EMAIL = 'ops@heliosgrid.ng';
process.env.GO54_API_KEY = 'go54_test_secret_api_key_00000000';
process.env.GO54_CPANEL_HOST = 'https://cpanel.heliosgrid.ng:2083';
process.env.GO54_CPANEL_USER = 'heliosng';
process.env.GO54_CPANEL_API_TOKEN = 'CPANEL_TEST_TOKEN_000000000';
process.env.EDGE_CNAME_TARGET = 'edge.solarperformance.io';

const { closeDatabase, db } = await import('../server/db.ts');
const {
  buildGo54AuthToken,
  extractRegistrableZone,
  provisionGo54DnsRecords,
  provisionGo54EdgeTls,
  resolveGo54ApiBaseUrl,
  resolveGo54CpanelBaseUrl,
  syncGo54DomainNameservers,
  validateCustomDomainHostname,
  verifyLiveCustomDomainDns,
} = await import('../server/go54Domains.ts');
const {
  enqueuePushNotification,
  getPublicVapidMetadata,
  processPushNotificationQueue,
  saveEncryptedPushSubscription,
  sendWebPushToUser,
  validateBrowserPushSubscription,
} = await import('../server/webPush.ts');
const { app } = await import('../server.ts');

function createRealTestBrowserKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const p256dh = ecdh.getPublicKey().toString('base64url');
  const auth = crypto.randomBytes(16).toString('base64url');
  return { p256dh, auth };
}

let server: http.Server;
let baseUrl = '';

before(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('VAPID Web Push & GO54 Custom Domain Live DNS / Edge TLS', () => {
  it('blocks placeholder push keys and private endpoints while accepting real P-256 browser PushSubscriptions', () => {
    // Legacy placeholder keys MUST be rejected
    const placeholder = validateBrowserPushSubscription({
      endpoint: 'https://fcm.googleapis.com/fcm/send/demo-device-endpoint',
      keys: { p256dh: 'BOp8-client-public-key', auth: 'auth-secret' },
    });
    assert.equal(placeholder.ok, false);

    // Private/loopback/HTTP endpoints MUST be rejected
    const realKeys = createRealTestBrowserKeys();
    const privateEp = validateBrowserPushSubscription({
      endpoint: 'https://169.254.169.254/latest/meta-data',
      keys: realKeys,
    });
    assert.equal(privateEp.ok, false);
    const httpEp = validateBrowserPushSubscription({
      endpoint: 'http://fcm.googleapis.com/fcm/send/abc',
      keys: realKeys,
    });
    assert.equal(httpEp.ok, false);

    // Valid real browser P-256 subscription passes
    const valid = validateBrowserPushSubscription({
      endpoint: 'https://fcm.googleapis.com/fcm/send/real-sub-001',
      keys: realKeys,
    });
    assert.equal(valid.ok, true);
  });

  it('delivers VAPID-signed notifications via queue worker and automatically revokes HTTP 410 expired subscriptions', async () => {
    const userRow = db.prepare('SELECT id FROM platform_users LIMIT 1').get() as { id: string };
    const keys1 = createRealTestBrowserKeys();
    const keys2 = createRealTestBrowserKeys();

    const sub1 = saveEncryptedPushSubscription({
      userId: userRow.id,
      deviceId: 'dev_push_test_1',
      origin: 'https://portal.heliosgrid.ng',
      endpoint: 'https://fcm.googleapis.com/fcm/send/active-device-001',
      keys: keys1,
    });
    const sub2 = saveEncryptedPushSubscription({
      userId: userRow.id,
      deviceId: 'dev_push_test_2',
      origin: 'https://portal.heliosgrid.ng',
      endpoint: 'https://fcm.googleapis.com/fcm/send/expired-device-002',
      keys: keys2,
    });

    // Deduplication check: re-saving same endpoint returns same id
    const dup = saveEncryptedPushSubscription({
      userId: userRow.id,
      deviceId: 'dev_push_test_1',
      origin: 'https://portal.heliosgrid.ng',
      endpoint: 'https://fcm.googleapis.com/fcm/send/active-device-001',
      keys: keys1,
    });
    assert.equal(dup.id, sub1.id);
    assert.equal(dup.deduplicated, true);

    const sentPayloads: Array<{ endpoint: string; vapidPublicKey?: string; payload: Record<string, unknown> }> = [];
    const mockSender = async (
      sub: webpush.PushSubscription,
      payloadStr: string,
      options?: webpush.RequestOptions
    ) => {
      if (sub.endpoint.includes('expired-device-002')) {
        const err = new Error('Subscription expired') as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      }
      sentPayloads.push({
        endpoint: sub.endpoint,
        vapidPublicKey: options?.vapidDetails?.publicKey,
        payload: JSON.parse(payloadStr) as Record<string, unknown>,
      });
      return { statusCode: 201 };
    };

    const queueId = enqueuePushNotification({
      userId: userRow.id,
      tenantId: 'tenant-helios-ng',
      notification: {
        title: 'Critical Solar Alert: MPPT String Asymmetry',
        body: 'MPPT2 dropped below 0.5A at open-circuit voltage.',
        severity: 'critical',
        category: 'solar_alert',
        url: '/?tab=telemetry',
      },
    });
    assert.ok(queueId.startsWith('pq_'));

    const summary = await processPushNotificationQueue({ senderFn: mockSender });
    assert.equal(summary.processed, 1);
    assert.equal(summary.delivered, 1);
    assert.equal(summary.revoked, 1);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].vapidPublicKey, generatedVapid.publicKey);
    assert.equal(sentPayloads[0].payload.severity, 'critical');

    // Verify expired subscription sub2 was automatically revoked in SQLite
    const sub2After = db.prepare('SELECT status FROM push_subscriptions WHERE id = ?').get(sub2.id) as { status: string };
    assert.equal(sub2After.status, 'revoked');

    // Direct test dispatch only hits the remaining active subscription
    const directRes = await sendWebPushToUser(
      {
        userId: userRow.id,
        notification: { title: 'Test', body: 'Direct check', category: 'test' },
      },
      { senderFn: mockSender }
    );
    assert.equal(directRes.attempted, 1);
    assert.equal(directRes.delivered, 1);
  });

  it('validates custom domain hostnames and enforces strict HTTPS host allowlists for GO54 API and cPanel', () => {
    assert.equal(validateCustomDomainHostname('portal.heliosgrid.ng').ok, true);
    assert.equal(validateCustomDomainHostname('127.0.0.1').ok, false);
    assert.equal(validateCustomDomainHostname('localhost').ok, false);
    assert.equal(validateCustomDomainHostname('solar.internal').ok, false);
    assert.equal(validateCustomDomainHostname('*.heliosgrid.ng').ok, false);

    assert.deepEqual(extractRegistrableZone('portal.eastforte.com.ng'), {
      zone: 'eastforte.com.ng',
      subdomainPrefix: 'portal',
    });
    assert.deepEqual(extractRegistrableZone('app.heliosgrid.ng'), {
      zone: 'heliosgrid.ng',
      subdomainPrefix: 'app',
    });

    assert.equal(
      resolveGo54ApiBaseUrl('https://www.whogohost.com/host/modules/addons/DomainsReseller/api/index.php'),
      'https://www.whogohost.com/host/modules/addons/DomainsReseller/api/index.php'
    );
    assert.throws(() => resolveGo54ApiBaseUrl('http://www.whogohost.com/api'), /GO54_DISALLOWED_HOST/);
    assert.throws(() => resolveGo54ApiBaseUrl('https://169.254.169.254/latest'), /GO54_DISALLOWED_HOST/);

    assert.equal(resolveGo54CpanelBaseUrl('https://cpanel.heliosgrid.ng:2083/'), 'https://cpanel.heliosgrid.ng:2083');
    assert.throws(() => resolveGo54CpanelBaseUrl('https://127.0.0.1:2083'), /GO54_DISALLOWED_CPANEL_HOST/);
    assert.throws(() => resolveGo54CpanelBaseUrl('http://cpanel.heliosgrid.ng:2083'), /GO54_DISALLOWED_CPANEL_HOST/);
  });

  it('verifies live DNS TXT (_solar-verify.<host>) and CNAME records authoritatively without trusting submitted tokens', async () => {
    const token = 'sp-verify-live1234567890abcdef';
    const matchingResolver = {
      resolveTxt: async (host: string) => {
        assert.equal(host, '_solar-verify.portal.eastforte.com.ng');
        return [[token]];
      },
      resolveCname: async () => ['edge.solarperformance.io.'],
      resolve4: async () => ['34.120.10.20'],
    };

    const okResult = await verifyLiveCustomDomainDns(
      { hostname: 'portal.eastforte.com.ng', expectedToken: token },
      { resolver: matchingResolver }
    );
    assert.equal(okResult.txtVerified, true);
    assert.equal(okResult.cnameVerified, true);
    assert.equal(okResult.error, null);

    // Mismatched / missing TXT fails verification
    const badResolver = {
      resolveTxt: async () => [['sp-verify-wrong-token']],
      resolveCname: async () => [],
      resolve4: async () => [],
    };
    const badResult = await verifyLiveCustomDomainDns(
      { hostname: 'portal.eastforte.com.ng', expectedToken: token },
      { resolver: badResolver }
    );
    assert.equal(badResult.txtVerified, false);
    assert.ok(badResult.error);
  });

  it('signs GO54 hourly HMAC-SHA256 requests, writes DNS zone records, and provisions Edge TLS via GO54 AutoSSL', async () => {
    const fixedNow = new Date('2026-12-07T14:22:00.000Z');
    const token = buildGo54AuthToken('ops@heliosgrid.ng', 'go54_test_secret_api_key_00000000', fixedNow);
    const expectedHmacHex = crypto
      .createHmac('sha256', 'ops@heliosgrid.ng:26-12-07 14')
      .update('go54_test_secret_api_key_00000000', 'utf8')
      .digest('hex');
    assert.equal(token, Buffer.from(expectedHmacHex, 'utf8').toString('base64'));

    const calls: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
    const futureExpirySec = Math.floor(Date.now() / 1000) + 90 * 86400;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, headers: (init?.headers || {}) as Record<string, string>, body: init?.body ? String(init.body) : undefined });

      if (url.includes('/nameservers')) {
        return new Response(JSON.stringify({ result: 'success' }), { status: 200 });
      }
      if (url.includes('ZoneEdit') && url.includes('add_zone_record')) {
        return new Response(JSON.stringify({ cpanelresult: { event: { result: 1 } } }), { status: 200 });
      }
      if (url.includes('start_autossl_check_for_one_user')) {
        return new Response(JSON.stringify({ status: 1, data: { pid: 4412 } }), { status: 200 });
      }
      if (url.includes('fetch_best_for_domain')) {
        return new Response(
          JSON.stringify({
            status: 1,
            data: {
              crt: {
                id: 'crt_go54_001',
                issuer: { organizationName: 'Sectigo Limited' },
                subject: { commonName: 'portal.eastforte.com.ng' },
                not_before: Math.floor(Date.now() / 1000) - 3600,
                not_after: futureExpirySec,
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const nsRes = await syncGo54DomainNameservers(
      { hostname: 'portal.eastforte.com.ng' },
      { fetchImpl: mockFetch, now: fixedNow }
    );
    assert.equal(nsRes.ok, true);
    assert.equal(nsRes.zone, 'eastforte.com.ng');
    assert.equal(calls[0].headers.username, 'ops@heliosgrid.ng');
    assert.equal(calls[0].headers.token, token);

    const dnsZoneRes = await provisionGo54DnsRecords(
      { hostname: 'portal.eastforte.com.ng', verificationToken: 'sp-verify-abc123' },
      { fetchImpl: mockFetch }
    );
    assert.equal(dnsZoneRes.ok, true);
    assert.equal(dnsZoneRes.recordsCreated.length, 2);

    // Seed a domain row and run AutoSSL TLS provisioning
    const domId = `dom_tls_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO tenant_domains (id, organisation_id, hostname, verification_status, verification_token, primary_domain, created_at)
       VALUES (?, 'tenant-helios-ng', 'portal.eastforte.com.ng', 'VERIFIED', 'sp-verify-abc123', 0, ?)`
    ).run(domId, new Date().toISOString());

    const tlsRes = await provisionGo54EdgeTls(
      {
        domainId: domId,
        organisationId: 'tenant-helios-ng',
        hostname: 'portal.eastforte.com.ng',
        dnsVerified: true,
      },
      { fetchImpl: mockFetch }
    );
    assert.equal(tlsRes.ok, true);
    assert.equal(tlsRes.tlsStatus, 'ACTIVE');
    assert.equal(tlsRes.issuer, 'Sectigo Limited');

    const storedCert = db
      .prepare('SELECT tls_status, tls_issuer, tls_order_ref FROM domain_tls_certificates WHERE domain_id = ?')
      .get(domId) as { tls_status: string; tls_issuer: string; tls_order_ref: string };
    assert.equal(storedCert.tls_status, 'ACTIVE');
    assert.equal(storedCert.tls_issuer, 'Sectigo Limited');
    assert.equal(storedCert.tls_order_ref, 'crt_go54_001');
  });

  it('exposes public VAPID key and GO54 status without leaking secrets and protects push/domain mutations with auth', async () => {
    const vapidRes = await fetch(`${baseUrl}/api/v1/push/vapid-public-key`);
    assert.equal(vapidRes.status, 200);
    const vapidText = await vapidRes.text();
    assert.ok(!vapidText.includes(generatedVapid.privateKey));
    const vapidParsed = JSON.parse(vapidText) as { data: ReturnType<typeof getPublicVapidMetadata> };
    assert.equal(vapidParsed.data.public_key, generatedVapid.publicKey);
    assert.equal(vapidParsed.data.configured, true);

    const go54Res = await fetch(`${baseUrl}/api/v1/domains/provider-status`);
    assert.equal(go54Res.status, 200);
    const go54Text = await go54Res.text();
    assert.ok(!go54Text.includes(process.env.GO54_API_KEY!));
    assert.ok(!go54Text.includes(process.env.GO54_CPANEL_API_TOKEN!));

    const unauthPushTest = await fetch(`${baseUrl}/api/v1/push/test`, { method: 'POST' });
    assert.equal(unauthPushTest.status, 401);

    const unauthDomVerify = await fetch(`${baseUrl}/api/v1/organisations/tenant-helios-ng/domains/dom_x/verify`, {
      method: 'POST',
    });
    assert.equal(unauthDomVerify.status, 401);
  });
});
