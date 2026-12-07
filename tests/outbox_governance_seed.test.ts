import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-outbox-gov-test-'));
process.env.SQLITE_DB_PATH = path.join(tmpDir, 'test_outbox_gov.db');
process.env.SKIP_SERVER_LISTEN = 'true';
process.env.SUPPRESS_TEST_LOGS = 'true';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO_DATA = 'true';
process.env.ANDROID_TWA_PACKAGE_NAME = 'io.solarperformance.mobile';
process.env.ANDROID_TWA_SHA256_CERT_FINGERPRINTS = 'AA:BB:CC:DD:EE:FF:00:11';
process.env.IOS_APP_ID = 'TEAMID1234.io.solarperformance.mobile';

const { shouldSeedDemoData } = await import('../server/config.ts');
const { closeDatabase, db } = await import('../server/db.ts');
const {
  computeRegionalTax,
  createPrivacyErasureRequest,
  evaluateTrialEligibility,
  executePrivacyErasureRequest,
  exportUserDsarBundle,
  listGovernancePolicies,
  resolveCountryMessagingRoute,
  runDataRetentionPurge,
} = await import('../server/governance.ts');
const {
  consumeOutboxBatch,
  getOutboxStats,
  registerWebhookEndpoint,
  signOutboxWebhookPayload,
  validateOutboxWebhookUrl,
} = await import('../server/outboxConsumer.ts');
const { getDemoDataStatus, purgeDemoSeedData } = await import('../server/seed.ts');
const { provisionOrganisationIdempotent } = await import('../server/subscriptions.ts');
const { app } = await import('../server.ts');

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

describe('1. Transactional Outbox Consumer (Signed Webhooks, Sendchamp Email, Push, Retries & Dead-Letter)', () => {
  it('blocks insecure HTTP, localhost, and private IP webhook URLs to prevent SSRF', () => {
    assert.equal(validateOutboxWebhookUrl('http://events.example.com/hook').ok, false);
    assert.equal(validateOutboxWebhookUrl('https://localhost/hook').ok, false);
    assert.equal(validateOutboxWebhookUrl('https://127.0.0.1/hook').ok, false);
    assert.equal(validateOutboxWebhookUrl('https://169.254.169.254/latest/meta-data').ok, false);
    assert.equal(validateOutboxWebhookUrl('https://10.0.0.5/internal').ok, false);
    assert.equal(validateOutboxWebhookUrl('https://192.168.1.10/hook').ok, false);
    assert.equal(validateOutboxWebhookUrl('https://hooks.partner-solar.example/events').ok, true);
  });

  it('dispatches pending outbox events to HMAC-SHA256 signed HTTPS webhooks and Sendchamp email, and dead-letters after 5 failures', async () => {
    const secret = 'whsec_test_signing_secret_0123456789';
    const ep = registerWebhookEndpoint({
      scopeType: 'PLATFORM',
      targetUrl: 'https://hooks.partner-solar.example/outbox',
      signingSecret: secret,
      eventFilters: ['billing.*'],
      createdBy: 'usr-helios-admin',
    });
    assert.ok(ep.id.startsWith('whk_'));

    const obxOkId = `obx_test_ok_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
       VALUES (?, 'subscription', 'sub-org-helios', 'billing.payment.succeeded', ?, ?, 0)`
    ).run(
      obxOkId,
      JSON.stringify({ scope_type: 'ORGANISATION', scope_id: 'tenant-helios-ng', amount_minor: 12500000 }),
      new Date().toISOString()
    );

    const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? String(init.body) : '';
      captured.push({ url, headers: (init?.headers || {}) as Record<string, string>, body });
      return new Response(JSON.stringify({ status: 'success', data: { id: 'sc_em_001' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const batch = await consumeOutboxBatch({
      fetchImpl: mockFetch,
      env: {
        ...process.env,
        SENDCHAMP_PUBLIC_KEY: 'sendchamp_test_key_1234567890',
        SENDCHAMP_EMAIL_FROM: 'noreply@solarperformance.io',
      },
    });

    assert.ok(batch.published >= 1);
    assert.ok(batch.deliveries.webhooks_sent >= 1);
    assert.ok(batch.deliveries.emails_sent >= 1);

    const webhookCall = captured.find((c) => c.url === 'https://hooks.partner-solar.example/outbox');
    assert.ok(webhookCall, 'Expected outbound signed webhook HTTP POST');
    assert.equal(webhookCall.headers['X-SolarIntel-Event'], 'billing.payment.succeeded');
    assert.equal(webhookCall.headers['X-SolarIntel-Signature'], signOutboxWebhookPayload(webhookCall.body, secret));

    const emailCall = captured.find((c) => c.url.endsWith('/email/send'));
    assert.ok(emailCall, 'Expected Sendchamp /email/send transactional notification');

    // Now test retry and dead-letter after 5 consecutive webhook failures
    const obxFailId = `obx_test_fail_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, created_at, attempts)
       VALUES (?, 'subscription', 'sub-org-helios', 'billing.payment.failed', ?, ?, 0)`
    ).run(
      obxFailId,
      JSON.stringify({ scope_type: 'ORGANISATION', scope_id: 'tenant-helios-ng', subscription_id: 'sub-org-helios' }),
      new Date().toISOString()
    );

    const failingFetch = (async () => new Response('upstream error', { status: 503 })) as typeof fetch;
    for (let i = 1; i <= 5; i++) {
      const res = await consumeOutboxBatch({ fetchImpl: failingFetch, env: { ...process.env, SENDCHAMP_PUBLIC_KEY: '' } });
      if (i < 5) {
        assert.ok(res.retried >= 1);
      } else {
        assert.ok(res.dead_lettered >= 1);
      }
    }

    const stats = getOutboxStats();
    assert.ok(stats.counts.dead_letter >= 1);
    assert.ok(stats.recent_deliveries.length >= 2);

    // Disable test webhook endpoint so later tests aren't affected
    db.prepare('UPDATE webhook_endpoints SET active = 0 WHERE id = ?').run(ep.id);
  });
});

describe('2. OD-01..OD-08 Governance Engines (VAT, Repeat-Trial Anti-Abuse, Country SMS, NDPA/GDPR, TWA/AASA)', () => {
  it('computes OD-01 regional VAT and OD-04 country-specific SMS/WhatsApp routes', async () => {
    const ng = computeRegionalTax(1000000, 'NG', 'NGN');
    assert.equal(ng.vat_rate_pct, 7.5);
    assert.equal(ng.tax_minor, 75000);
    assert.equal(ng.total_minor, 1075000);
    assert.deepEqual(ng.preferred_providers, ['paystack', 'opay']);

    const gh = computeRegionalTax(1000000, 'GH', 'GHS');
    assert.equal(gh.vat_rate_pct, 15);
    assert.equal(gh.total_minor, 1150000);

    const us = computeRegionalTax(1000000, 'US', 'USD');
    assert.equal(us.tax_minor, 0);

    assert.equal(resolveCountryMessagingRoute('+2348035510192').sms_route, 'dnd');
    assert.equal(resolveCountryMessagingRoute('+233201234567').sms_route, 'international');

    // Public API check
    const res = await fetch(`${baseUrl}/api/v1/governance/regional-pricing?country=NG&phone=%2B2348035510192`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      data: { tax_rule: { vat_rate_pct: number }; messaging_route: { sms_route: string }; plans_with_tax: unknown[] };
    };
    assert.equal(body.data.tax_rule.vat_rate_pct, 7.5);
    assert.equal(body.data.messaging_route.sms_route, 'dnd');
    assert.ok(body.data.plans_with_tax.length >= 5);
  });

  it('enforces OD-03 repeat-trial anti-abuse on corporate domains/legal names while allowing distinct webmail signups', () => {
    const first = provisionOrganisationIdempotent({
      userId: 'usr-helios-principal',
      userDisplayName: 'Adaeze Eze',
      userEmail: 'adaeze@voltcraft-solar.ng',
      legalName: 'VoltCraft Solar Systems Limited',
      displayName: 'VoltCraft Solar',
      countryCode: 'NG',
      timezone: 'Africa/Lagos',
      currency: 'NGN',
      businessType: 'solar_installer',
      supportPhone: '+2348091112233',
      idempotencyKey: `idem_od03_1_${crypto.randomUUID()}`,
    });
    assert.equal((first.trial as { status: string }).status, 'TRIALING');
    assert.equal(first.trial_eligibility?.eligible, true);

    // Second org under same corporate domain must be blocked from getting another free trial
    const repeat = provisionOrganisationIdempotent({
      userId: 'usr-helios-agent',
      userDisplayName: 'Chukwuemeka Obi',
      userEmail: 'ops@voltcraft-solar.ng',
      legalName: 'VoltCraft Energy Branch Two',
      displayName: 'VoltCraft Branch Two',
      countryCode: 'NG',
      timezone: 'Africa/Lagos',
      currency: 'NGN',
      businessType: 'solar_installer',
      supportPhone: '+2348094445566',
      idempotencyKey: `idem_od03_2_${crypto.randomUUID()}`,
    });
    assert.equal((repeat.trial as { status: string }).status, 'TRIAL_EXPIRED');
    assert.equal(repeat.trial_eligibility?.eligible, false);
    assert.equal(repeat.trial_eligibility?.matched_fingerprint_type, 'corporate_domain');

    // Separate gmail user with unique business name remains eligible
    const gmailCheck = evaluateTrialEligibility({
      userId: 'usr-fresh',
      email: 'fresh.installer.unique@gmail.com',
      legalName: 'Katsina Microgrid Works Ltd',
      supportPhone: '+2348027778899',
    });
    assert.equal(gmailCheck.eligible, true);
  });

  it('executes OD-05 NDPA/GDPR DSAR export, PII anonymisation erasure (preserving ledgers), and retention purge', () => {
    const uid = `usr_privacy_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const oldDate = new Date(Date.now() - 45 * 86400 * 1000).toISOString();

    db.prepare(
      `INSERT INTO platform_users (id, display_name, status, account_purpose, country_code, locale, timezone, created_at, updated_at)
       VALUES (?, 'Ngozi Privacy Test', 'ACTIVE', 'customer', 'NG', 'en-NG', 'Africa/Lagos', ?, ?)`
    ).run(uid, now, now);
    db.prepare(
      `INSERT INTO user_contacts (id, user_id, contact_type, contact_value_normalized, is_primary, verification_status, verified_at)
       VALUES (?, ?, 'email', 'ngozi.privacy@example.ng', 1, 'VERIFIED', ?)`
    ).run(`cnt_${uid}`, uid, now);
    db.prepare(
      `INSERT INTO user_identities (id, user_id, provider, provider_subject, email_normalized, credential_status, created_at)
       VALUES (?, ?, 'email_password', 'ngozi.privacy@example.ng', 'ngozi.privacy@example.ng', 'ACTIVE', ?)`
    ).run(`idn_${uid}`, uid, now);
    db.prepare(
      `INSERT INTO user_sessions (id, user_id, session_hash, csrf_token_hash, device_id, created_at, last_seen_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, 'dev_1', ?, ?, ?, ?)`
    ).run(`sess_old_${uid}`, uid, `h_${uid}`, `c_${uid}`, oldDate, oldDate, oldDate, oldDate);

    // 1. DSAR Export
    const dsar = exportUserDsarBundle(uid);
    assert.equal((dsar.subject as { id: string }).id, uid);
    assert.equal(dsar.contacts.length, 1);
    assert.ok(dsar.compliance_frameworks.some((f) => f.includes('NDPA')));

    // 2. Request & Execute Erasure
    const req = createPrivacyErasureRequest({ userId: uid, reason: 'NDPA Section 34 deletion' });
    assert.equal(req.alreadyPending, false);
    const execRes = executePrivacyErasureRequest({ requestId: req.id, actorUserId: 'usr-helios-admin' });
    assert.equal(execRes.status, 'COMPLETED');

    const userAfter = db.prepare('SELECT display_name, status FROM platform_users WHERE id = ?').get(uid) as {
      display_name: string;
      status: string;
    };
    assert.equal(userAfter.status, 'DEACTIVATED');
    assert.ok(userAfter.display_name.startsWith('Anonymised User'));

    const contactAfter = db.prepare('SELECT contact_value_normalized FROM user_contacts WHERE user_id = ?').get(uid) as {
      contact_value_normalized: string;
    };
    assert.ok(contactAfter.contact_value_normalized.endsWith('@anonymised.invalid'));

    // 3. Automated Retention Purge deletes expired >30d sessions
    const purge = runDataRetentionPurge('admin_manual');
    assert.ok(purge.sessions_purged >= 1);
  });

  it('serves OD-08 Android TWA Digital Asset Links, iOS AASA, and all 8 enforced governance policies', async () => {
    const assetRes = await fetch(`${baseUrl}/.well-known/assetlinks.json`);
    assert.equal(assetRes.status, 200);
    const assetLinks = (await assetRes.json()) as Array<{ target: { package_name: string; sha256_cert_fingerprints: string[] } }>;
    assert.equal(assetLinks[0].target.package_name, 'io.solarperformance.mobile');
    assert.deepEqual(assetLinks[0].target.sha256_cert_fingerprints, ['AA:BB:CC:DD:EE:FF:00:11']);

    const aasaRes = await fetch(`${baseUrl}/.well-known/apple-app-site-association`);
    assert.equal(aasaRes.status, 200);
    const aasa = (await aasaRes.json()) as { applinks: { details: Array<{ appID: string }> } };
    assert.equal(aasa.applinks.details[0].appID, 'TEAMID1234.io.solarperformance.mobile');

    const gov = listGovernancePolicies(baseUrl);
    assert.equal(gov.policies.length, 8);
    assert.ok(gov.policies.every((p) => p.status === 'ENFORCED'));
  });
});

describe('3. Demo Fleet & Installation Seed Data Separation & Clean Production Purge', () => {
  it('disables demo seeding by default in production and allows clean purge preserving plans & governance', () => {
    assert.equal(shouldSeedDemoData({ NODE_ENV: 'production' }), false);
    assert.equal(shouldSeedDemoData({ NODE_ENV: 'production', SEED_DEMO_DATA: 'true' }), true);
    assert.equal(shouldSeedDemoData({ NODE_ENV: 'development' }), true);
    assert.equal(shouldSeedDemoData({ NODE_ENV: 'development', SEED_DEMO_DATA: 'false' }), false);

    const beforeStatus = getDemoDataStatus();
    assert.equal(beforeStatus.demo_data_present, true);
    assert.ok(beforeStatus.counts.demo_tenants >= 2);
    assert.ok(beforeStatus.counts.demo_installations >= 1);

    const purge = purgeDemoSeedData('usr-helios-admin');
    assert.equal(purge.ok, true);
    assert.equal(purge.status.demo_data_present, false);
    assert.equal(purge.status.counts.demo_tenants, 0);
    assert.equal(purge.status.counts.demo_installations, 0);
    // Essential production catalog & governance policies must remain intact!
    assert.ok(purge.status.counts.production_plans >= 5);
    const policiesCount = (
      db.prepare('SELECT COUNT(*) as c FROM platform_governance_policies').get() as { c: number }
    ).c;
    assert.equal(policiesCount, 8);
  });
});
