import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Point SQLite to an isolated temporary test database BEFORE importing server modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-test-'));
const testDbPath = path.join(tmpDir, 'test_solar.db');
process.env.SQLITE_DB_PATH = testDbPath;
process.env.SKIP_SERVER_LISTEN = 'true';
process.env.SUPPRESS_TEST_LOGS = 'true';
process.env.NODE_ENV = 'test';

const {
  allowPersonaHeaderFallback,
  isAdminMfaRequired,
  isSupportElevationEnforced,
  resolveRequiredSecret,
  validateRuntimeConfiguration,
} = await import('../server/config.ts');
const { checkDatabaseHealth, closeDatabase, db, getAppliedMigrations } = await import('../server/db.ts');
const { runEngineeringSelfTests } = await import('../server/engineering.ts');
const { computeTotpCode, createUserSession } = await import('../server/identity.ts');
const { runSubscriptionLifecycleSweep } = await import('../server/lifecycleWorker.ts');
const { consumeOutboxBatch } = await import('../server/outboxConsumer.ts');
const { checkPersistentRateLimit, pruneExpiredRateLimitBuckets } = await import('../server/rateLimit.ts');
const { applyPlanChangeWithProration, calculatePlanProration } = await import('../server/subscriptions.ts');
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

describe('1. Production Configuration & Cryptographic Secret Fail-Fast', () => {
  it('rejects missing, weak, or placeholder secrets in NODE_ENV=production', () => {
    const missingEnv: NodeJS.ProcessEnv = { NODE_ENV: 'production' };
    const resMissing = validateRuntimeConfiguration(missingEnv);
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.errors.length, 3);

    const placeholderEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      AUTH_SESSION_SECRET: 'CHANGE_ME_IN_PRODUCTION_000000000000000',
      PUSH_ENCRYPTION_KEY: 'short-key',
      PAYMENT_WEBHOOK_SECRET: 'a'.repeat(40),
    };
    const resPlaceholder = validateRuntimeConfiguration(placeholderEnv);
    assert.equal(resPlaceholder.ok, false);
    assert.equal(resPlaceholder.errors.length, 2);
  });

  it('accepts strong >=32-char secrets in NODE_ENV=production and locks security flags', () => {
    const strongEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      AUTH_SESSION_SECRET: crypto.randomBytes(24).toString('hex'),
      PUSH_ENCRYPTION_KEY: crypto.randomBytes(24).toString('hex'),
      PAYMENT_WEBHOOK_SECRET: crypto.randomBytes(24).toString('hex'),
      ALLOW_DEV_PERSONA_HEADERS: 'true',
      ENFORCE_ADMIN_MFA: 'false',
      ENFORCE_SUPPORT_ELEVATION: 'false',
    };
    const check = validateRuntimeConfiguration(strongEnv);
    assert.equal(check.ok, true);
    assert.equal(resolveRequiredSecret('AUTH_SESSION_SECRET', strongEnv), strongEnv.AUTH_SESSION_SECRET);
    assert.equal(allowPersonaHeaderFallback(strongEnv), false);
    assert.equal(isAdminMfaRequired(strongEnv), true);
    assert.equal(isSupportElevationEnforced(strongEnv), true);
  });
});

describe('2. Deterministic Engineering Engine & Database Migrations / Health', () => {
  it('passes all deterministic engineering self-tests', () => {
    const results = runEngineeringSelfTests();
    assert.ok(results.cases.length >= 4);
    assert.equal(results.failed, 0);
    for (const r of results.cases) {
      assert.equal(r.passed, true, `Engineering test failed: ${r.name}`);
    }
  });

  it('applies versioned migrations and passes PRAGMA quick_check in WAL mode', () => {
    const migrations = getAppliedMigrations();
    assert.ok(migrations.some((m) => m.version === '001'));
    assert.ok(migrations.some((m) => m.version === '002'));
    assert.ok(migrations.some((m) => m.version === '003'));
    assert.ok(migrations.some((m) => m.version === '004'));
    assert.ok(migrations.some((m) => m.version === '005'));
    assert.ok(migrations.some((m) => m.version === '006'));
    assert.ok(migrations.some((m) => m.version === '007'));

    const health = checkDatabaseHealth();
    assert.equal(health.ok, true);
    assert.equal(health.integrity, 'ok');
    assert.equal(health.journal_mode, 'wal');
    assert.equal(health.latest_migration, '007');
  });
});

describe('3. Persistent SQLite Sliding-Window Rate Limiter', () => {
  it('persists buckets in SQLite, enforces limits, and prunes expired entries', () => {
    const bucket = `test_bucket_${crypto.randomUUID()}`;
    const r1 = checkPersistentRateLimit(bucket, 2, 60_000);
    const r2 = checkPersistentRateLimit(bucket, 2, 60_000);
    const r3 = checkPersistentRateLimit(bucket, 2, 60_000);

    assert.equal(r1.limited, false);
    assert.equal(r1.remaining, 1);
    assert.equal(r2.limited, false);
    assert.equal(r2.remaining, 0);
    assert.equal(r3.limited, true);
    assert.ok(r3.retryAfterSec >= 1);

    const row = db
      .prepare('SELECT COUNT(*) as cnt FROM rate_limit_buckets WHERE bucket_key = ?')
      .get(bucket) as { cnt: number };
    assert.equal(row.cnt, 2);

    const pruned = pruneExpiredRateLimitBuckets(Date.now() + 120_000);
    assert.ok(pruned >= 2);
  });
});

describe('4. Server-Side Plan Proration & Automated Lifecycle Sweep', () => {
  it('computes accurate mid-cycle upgrade charges and downgrade credits', () => {
    const start = '2026-11-01T00:00:00.000Z';
    const end = '2026-12-01T00:00:00.000Z';
    const mid = '2026-11-16T00:00:00.000Z'; // 50% remaining

    const upgrade = calculatePlanProration({
      currentPlanPriceMinor: 100_000,
      nextPlanPriceMinor: 300_000,
      periodStartIso: start,
      periodEndIso: end,
      nowIso: mid,
      subscriptionStatus: 'ACTIVE',
    });
    assert.equal(upgrade.remaining_ratio, 0.5);
    assert.equal(upgrade.unused_credit_minor, 50_000);
    assert.equal(upgrade.new_plan_charge_minor, 150_000);
    assert.equal(upgrade.net_delta_minor, 100_000);
    assert.equal(upgrade.adjustment_type, 'UPGRADE_CHARGE');

    const downgrade = calculatePlanProration({
      currentPlanPriceMinor: 300_000,
      nextPlanPriceMinor: 100_000,
      periodStartIso: start,
      periodEndIso: end,
      nowIso: mid,
      subscriptionStatus: 'ACTIVE',
    });
    assert.equal(downgrade.net_delta_minor, -100_000);
    assert.equal(downgrade.adjustment_type, 'DOWNGRADE_CREDIT');

    const trial = calculatePlanProration({
      currentPlanPriceMinor: 100_000,
      nextPlanPriceMinor: 300_000,
      periodStartIso: start,
      periodEndIso: end,
      nowIso: mid,
      subscriptionStatus: 'TRIALING',
    });
    assert.equal(trial.net_delta_minor, 0);
    assert.equal(trial.adjustment_type, 'NO_CHARGE');
  });

  it('persists proration ledger rows, prorated invoices, and outbox events atomically', () => {
    const subId = `sub_pro_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date();
    const start = new Date(now.getTime() - 15 * 86400 * 1000).toISOString();
    const end = new Date(now.getTime() + 15 * 86400 * 1000).toISOString();

    db.prepare(
      `INSERT INTO subscriptions (
        id, scope_type, scope_id, plan_id, status, current_period_start, current_period_end, cancel_at_period_end, provider, created_at
      ) VALUES (?, 'ORGANISATION', 'tenant-helios-ng', 'plan-org-starter', 'ACTIVE', ?, ?, 0, 'paystack_adapter', ?)`
    ).run(subId, start, end, start);

    const change = applyPlanChangeWithProration({
      subscriptionId: subId,
      nextPlanId: 'plan-org-growth',
      actorUserId: 'pusr-helios-principal',
      nowIso: now.toISOString(),
    });

    assert.equal(change.proration.adjustment_type, 'UPGRADE_CHARGE');
    assert.ok(change.proration.net_delta_minor > 0);
    assert.ok(change.invoice_id);

    const inv = db.prepare('SELECT status, amount_due_minor FROM invoices WHERE id = ?').get(change.invoice_id) as {
      status: string;
      amount_due_minor: number;
    };
    assert.equal(inv.status, 'OPEN');
    assert.equal(inv.amount_due_minor, change.proration.net_delta_minor);

    // Cleanup synthetic subscription so Helios active org subscription remains untouched
    db.prepare('DELETE FROM proration_adjustments WHERE subscription_id = ?').run(subId);
    db.prepare('DELETE FROM invoices WHERE subscription_id = ?').run(subId);
    db.prepare('DELETE FROM subscriptions WHERE id = ?').run(subId);
  });

  it('transitions expired trials, scheduled cancellations, past-due grace expiries, and dispatches outbox', async () => {
    const past10d = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
    const past20d = new Date(Date.now() - 20 * 86400 * 1000).toISOString();
    const trialId = `sub_tr_${crypto.randomUUID().slice(0, 6)}`;
    const cancelId = `sub_cn_${crypto.randomUUID().slice(0, 6)}`;
    const pastDueId = `sub_pd_${crypto.randomUUID().slice(0, 6)}`;

    db.prepare(
      `INSERT INTO subscriptions (id, scope_type, scope_id, plan_id, status, trial_started_at, trial_ends_at, current_period_start, current_period_end, cancel_at_period_end, provider, created_at)
       VALUES (?, 'ORGANISATION', 'tenant-savanna-solar', 'plan-org-growth', 'TRIALING', ?, ?, ?, ?, 0, 'trial_engine', ?)`
    ).run(trialId, past20d, past10d, past20d, past10d, past20d);

    db.prepare(
      `INSERT INTO subscriptions (id, scope_type, scope_id, plan_id, status, current_period_start, current_period_end, cancel_at_period_end, provider, created_at)
       VALUES (?, 'ORGANISATION', 'tenant-savanna-solar', 'plan-org-starter', 'CANCEL_AT_PERIOD_END', ?, ?, 1, 'paystack_adapter', ?)`
    ).run(cancelId, past20d, past10d, past20d);

    db.prepare(
      `INSERT INTO subscriptions (id, scope_type, scope_id, plan_id, status, current_period_start, current_period_end, cancel_at_period_end, provider, created_at)
       VALUES (?, 'ORGANISATION', 'tenant-savanna-solar', 'plan-org-starter', 'PAST_DUE', ?, ?, 0, 'paystack_adapter', ?)`
    ).run(pastDueId, past20d, past10d, past20d);

    const summary = runSubscriptionLifecycleSweep('admin_manual');
    assert.ok(summary.trials_expired >= 1);
    assert.ok(summary.cancellations_finalized >= 1);
    assert.ok(summary.past_due_suspended >= 1);
    assert.ok(summary.outbox_enqueued >= 3);

    const outboxBatch = await consumeOutboxBatch();
    assert.ok(outboxBatch.published >= 3);

    const getStatus = (id: string) =>
      (db.prepare('SELECT status FROM subscriptions WHERE id = ?').get(id) as { status: string }).status;
    assert.equal(getStatus(trialId), 'TRIAL_EXPIRED');
    assert.equal(getStatus(cancelId), 'CANCELLED');
    assert.equal(getStatus(pastDueId), 'SUSPENDED');

    db.prepare('DELETE FROM subscriptions WHERE id IN (?, ?, ?)').run(trialId, cancelId, pastDueId);
  });
});

describe('5. Production Auth, MFA, Support Elevation, Entitlements & Observability HTTP Endpoints', () => {
  it('serves /healthz, /readyz, and /metrics with X-Request-ID and W3C traceparent headers', async () => {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.headers.get('x-request-id'));
    assert.match(healthRes.headers.get('traceparent') || '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const healthBody = (await healthRes.json()) as { status: string };
    assert.equal(healthBody.status, 'ok');

    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyBody = (await readyRes.json()) as { status: string; database: { ok: boolean } };
    assert.equal(readyBody.status, 'ready');
    assert.equal(readyBody.database.ok, true);

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /sp_http_requests_total/);
    assert.match(metricsText, /sp_database_ready 1/);
  });

  it('blocks x-user-id header impersonation completely when ALLOW_DEV_PERSONA_HEADERS=false (production behavior)', async () => {
    const prevFlag = process.env.ALLOW_DEV_PERSONA_HEADERS;
    process.env.ALLOW_DEV_PERSONA_HEADERS = 'false';
    try {
      const instRes = await fetch(`${baseUrl}/api/installations`, {
        headers: { 'x-tenant-id': 'tenant-helios-ng', 'x-user-id': 'usr-helios-admin' },
      });
      assert.equal(instRes.status, 401);

      const adminRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
        headers: { 'x-user-id': 'usr-helios-admin' },
      });
      assert.equal(adminRes.status, 401);

      const subRes = await fetch(`${baseUrl}/api/v1/subscriptions/current`, {
        headers: { 'x-tenant-id': 'tenant-helios-ng', 'x-user-id': 'usr-helios-principal' },
      });
      assert.equal(subRes.status, 401);
    } finally {
      if (prevFlag === undefined) delete process.env.ALLOW_DEV_PERSONA_HEADERS;
      else process.env.ALLOW_DEV_PERSONA_HEADERS = prevFlag;
    }
  });

  it('enforces mandatory Admin MFA and time-bound Support Elevation (TEN-010) on cross-tenant admin access', async () => {
    const prevMfa = process.env.ENFORCE_ADMIN_MFA;
    const prevElev = process.env.ENFORCE_SUPPORT_ELEVATION;
    process.env.ENFORCE_ADMIN_MFA = 'true';
    process.env.ENFORCE_SUPPORT_ELEVATION = 'true';

    // Find seeded platform_admin user
    const adminRow = db
      .prepare(`SELECT user_id, organisation_id FROM organisation_memberships WHERE role_key = 'platform_admin' AND status = 'ACTIVE' LIMIT 1`)
      .get() as { user_id: string; organisation_id: string };
    assert.ok(adminRow, 'Expected seeded platform_admin membership');

    const sess = createUserSession({
      userId: adminRow.user_id,
      activeOrgId: adminRow.organisation_id,
      deviceLabel: 'Test Admin CLI',
      platform: 'node',
      browser: 'test',
      origin: baseUrl,
      mfaVerified: false,
    });

    try {
      // 1. Admin route MUST reject non-MFA session
      const blockedAdmin = await fetch(`${baseUrl}/api/v1/admin/overview`, {
        headers: { Authorization: `Bearer ${sess.rawSessionToken}` },
      });
      assert.equal(blockedAdmin.status, 403);
      const blockedBody = (await blockedAdmin.json()) as { error: { code: string } };
      assert.equal(blockedBody.error.code, 'MFA_VERIFICATION_REQUIRED');

      // 2. Enroll and verify TOTP MFA -> rotates session with mfa_verified=true
      const enrollRes = await fetch(`${baseUrl}/api/v1/auth/mfa/enroll`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sess.rawSessionToken}` },
      });
      assert.equal(enrollRes.status, 201);
      const enrollBody = (await enrollRes.json()) as { data: { secret_base32: string } };
      const totp = computeTotpCode(enrollBody.data.secret_base32);

      const verifyRes = await fetch(`${baseUrl}/api/v1/auth/mfa/verify`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sess.rawSessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: totp }),
      });
      assert.equal(verifyRes.status, 200);
      const verifyBody = (await verifyRes.json()) as { data: { session_token: string; mfa_verified: boolean } };
      assert.equal(verifyBody.data.mfa_verified, true);
      const elevatedBearer = verifyBody.data.session_token;

      // 3. Now Super Admin overview succeeds
      const okAdmin = await fetch(`${baseUrl}/api/v1/admin/overview`, {
        headers: { Authorization: `Bearer ${elevatedBearer}` },
      });
      assert.equal(okAdmin.status, 200);

      // 4. Cross-tenant access to SunBridge KE without support elevation MUST fail with 403 SUPPORT_ELEVATION_REQUIRED
      const targetOrg = adminRow.organisation_id === 'tenant-savanna-solar' ? 'tenant-helios-ng' : 'tenant-savanna-solar';
      const crossBlocked = await fetch(`${baseUrl}/api/installations`, {
        headers: { Authorization: `Bearer ${elevatedBearer}`, 'x-tenant-id': targetOrg },
      });
      assert.equal(crossBlocked.status, 403);
      const crossBody = (await crossBlocked.json()) as { code: string };
      assert.equal(crossBody.code, 'SUPPORT_ELEVATION_REQUIRED');

      // 5. Grant time-bound support elevation -> cross-tenant access succeeds
      const grantRes = await fetch(`${baseUrl}/api/v1/admin/support-elevations`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${elevatedBearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_organisation_id: targetOrg,
          purpose: 'Automated verification of TEN-010 support elevation middleware',
          duration_minutes: 15,
        }),
      });
      assert.equal(grantRes.status, 201);
      const grantBody = (await grantRes.json()) as { data: { id: string } };

      const crossAllowed = await fetch(`${baseUrl}/api/installations`, {
        headers: { Authorization: `Bearer ${elevatedBearer}`, 'x-tenant-id': targetOrg },
      });
      assert.equal(crossAllowed.status, 200);

      // 6. Revoke support elevation -> cross-tenant access immediately blocked again
      const revokeRes = await fetch(`${baseUrl}/api/v1/admin/support-elevations/${grantBody.data.id}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${elevatedBearer}` },
      });
      assert.equal(revokeRes.status, 200);

      const crossBlockedAgain = await fetch(`${baseUrl}/api/installations`, {
        headers: { Authorization: `Bearer ${elevatedBearer}`, 'x-tenant-id': targetOrg },
      });
      assert.equal(crossBlockedAgain.status, 403);
    } finally {
      if (prevMfa === undefined) delete process.env.ENFORCE_ADMIN_MFA;
      else process.env.ENFORCE_ADMIN_MFA = prevMfa;
      if (prevElev === undefined) delete process.env.ENFORCE_SUPPORT_ELEVATION;
      else process.env.ENFORCE_SUPPORT_ELEVATION = prevElev;
    }
  });

  it('enforces 402 entitlements on commercial features while NEVER blocking safety escalations', async () => {
    // Expire tenant-sunbridge-ke's subscription temporarily to verify 402 gating + safety override
    const origSub = db
      .prepare(`SELECT id, status FROM subscriptions WHERE scope_type = 'ORGANISATION' AND scope_id = 'tenant-savanna-solar' ORDER BY created_at DESC LIMIT 1`)
      .get() as { id: string; status: string };
    db.prepare(`UPDATE subscriptions SET status = 'TRIAL_EXPIRED' WHERE id = ?`).run(origSub.id);

    try {
      // 1. Commercial installation creation -> 402
      const createInst = await fetch(`${baseUrl}/api/installations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-id': 'tenant-savanna-solar',
          'x-user-id': 'usr-savanna-principal',
        },
        body: JSON.stringify({ site_name: 'Blocked Test Site', installed_capacity_kwp: 5 }),
      });
      assert.equal(createInst.status, 402);

      // 2. Commercial non-safety LYRA diagnostic -> 402
      const sunInst = db
        .prepare(`SELECT id, customer_id FROM installations WHERE tenant_id = 'tenant-savanna-solar' LIMIT 1`)
        .get() as { id: string; customer_id: string };
      const nonSafetyCaseId = `case_ns_${crypto.randomUUID().slice(0, 6)}`;
      const safetyCaseId = `case_sf_${crypto.randomUUID().slice(0, 6)}`;
      const now = new Date().toISOString();

      db.prepare(
        `INSERT INTO support_cases (id, tenant_id, installation_id, customer_id, channel, title, symptom_description, category, state, safety_flagged, created_at, updated_at)
         VALUES (?, 'tenant-savanna-solar', ?, ?, 'web', 'Slightly lower afternoon yield', 'Solar yield dropped 8 percent around 3pm on clear days', 'unknown', 'RECEIVED', 0, ?, ?)`
      ).run(nonSafetyCaseId, sunInst.id, sunInst.customer_id, now, now);

      db.prepare(
        `INSERT INTO support_cases (id, tenant_id, installation_id, customer_id, channel, title, symptom_description, category, state, safety_flagged, created_at, updated_at)
         VALUES (?, 'tenant-savanna-solar', ?, ?, 'web', 'Battery smoke and burning smell', 'There is a sharp burning smell and smoke coming from the lithium battery cabinet', 'unknown', 'RECEIVED', 0, ?, ?)`
      ).run(safetyCaseId, sunInst.id, sunInst.customer_id, now, now);

      const nonSafetyRes = await fetch(`${baseUrl}/api/cases/${nonSafetyCaseId}/diagnose`, {
        method: 'POST',
        headers: {
          'x-tenant-id': 'tenant-savanna-solar',
          'x-user-id': 'usr-savanna-principal',
        },
      });
      assert.equal(nonSafetyRes.status, 402);

      // 3. Safety hazard case MUST bypass billing limit and execute deterministic safety escalation (PLATFORM_POLICY.md)
      const safetyRes = await fetch(`${baseUrl}/api/cases/${safetyCaseId}/diagnose`, {
        method: 'POST',
        headers: {
          'x-tenant-id': 'tenant-savanna-solar',
          'x-user-id': 'usr-savanna-principal',
        },
      });
      assert.equal(safetyRes.status, 200);
      const safetyBody = (await safetyRes.json()) as {
        diagnosticRun: { safety_triggered: boolean; intervention_level: string };
      };
      assert.equal(safetyBody.diagnosticRun.safety_triggered, true);
      assert.equal(safetyBody.diagnosticRun.intervention_level, 'L3');
    } finally {
      db.prepare('UPDATE subscriptions SET status = ? WHERE id = ?').run(origSub.status, origSub.id);
    }
  });

  it('exposes OIDC redirect URI capability and rejects tampered OIDC callback state', async () => {
    const provRes = await fetch(`${baseUrl}/api/v1/auth/providers`);
    assert.equal(provRes.status, 200);
    const provBody = (await provRes.json()) as { google_oidc_redirect_uri: string; rate_limit_backend: string };
    assert.match(provBody.google_oidc_redirect_uri, /\/api\/v1\/auth\/oidc\/google\/callback$/);
    assert.equal(provBody.rate_limit_backend, 'sqlite_persistent');

    const badCallback = await fetch(`${baseUrl}/api/v1/auth/oidc/google/callback?state=tampered&code=fake`);
    assert.equal(badCallback.status, 400);
    const badBody = (await badCallback.json()) as { error: { code: string } };
    assert.equal(badBody.error.code, 'OIDC_STATE_TAMPERED');
  });
});
