import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-payments-test-'));
process.env.SQLITE_DB_PATH = path.join(tmpDir, 'test_payments.db');
process.env.SKIP_SERVER_LISTEN = 'true';
process.env.SUPPRESS_TEST_LOGS = 'true';
process.env.NODE_ENV = 'test';
process.env.PAYMENT_MODE = 'test';
process.env.PAYSTACK_TEST_SECRET_KEY = 'sk_test_00000000000000000000000000000000';
process.env.PAYSTACK_TEST_PUBLIC_KEY = 'pk_test_00000000000000000000000000000000';
process.env.OPAY_TEST_MERCHANT_ID = '256620000000001';
process.env.OPAY_TEST_PUBLIC_KEY = 'OPAYPUB_test_00000000000000000000';
process.env.OPAY_TEST_SECRET_KEY = 'OPAYPRV_test_00000000000000000000';
process.env.OPAY_TEST_BASE_URL = 'https://testapi.opaycheckout.com';

const { closeDatabase, db } = await import('../server/db.ts');
const {
  OPAY_DEFAULT_LIVE_BASE_URL,
  OPAY_DEFAULT_TEST_BASE_URL,
  PAYSTACK_BASE_URL,
  canonicalJsonString,
  getOpayConfig,
  getPaymentProvidersStatus,
  getPaystackConfig,
  initializeOpayCashier,
  initializePaystackTransaction,
  queryOpayCashierStatus,
  resolveOpayBaseUrl,
  resolvePaymentMode,
  signOpayHmacSha512,
  signPaystackWebhook,
  verifyOpayCallbackSignature,
  verifyPaystackTransaction,
  verifyPaystackWebhookSignature,
} = await import('../server/payments.ts');
const { app } = await import('../server.ts');

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown> | null;
}

function createMockFetch(
  handler: (url: string, init?: RequestInit) => { status: number; json: unknown }
) {
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = init?.body ? String(init.body) : '';
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    captured.push({
      url,
      method: init?.method || 'GET',
      headers: (init?.headers || {}) as Record<string, string>,
      rawBody,
      body: parsed,
    });
    const out = handler(url, init);
    return new Response(JSON.stringify(out.json), {
      status: out.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  return { captured, fetchImpl };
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

describe('Paystack & OPay Payment Service Provider Integration', () => {
  it('separates test and live credentials and blocks mismatched Paystack key prefixes', () => {
    assert.equal(resolvePaymentMode({ PAYMENT_MODE: 'test', NODE_ENV: 'production' }), 'test');
    assert.equal(resolvePaymentMode({ PAYMENT_MODE: 'live', NODE_ENV: 'development' }), 'live');
    assert.equal(resolvePaymentMode({ NODE_ENV: 'production' }), 'live');
    assert.equal(resolvePaymentMode({ NODE_ENV: 'development' }), 'test');

    // Valid test credentials
    const pskTest = getPaystackConfig({
      PAYMENT_MODE: 'test',
      PAYSTACK_TEST_SECRET_KEY: 'sk_test_valid_key_1234567890',
      PAYSTACK_LIVE_SECRET_KEY: 'sk_live_should_not_be_picked_123456',
    });
    assert.equal(pskTest.mode, 'test');
    assert.equal(pskTest.baseUrl, PAYSTACK_BASE_URL);
    assert.equal(pskTest.secretKey, 'sk_test_valid_key_1234567890');
    assert.equal(pskTest.configured, true);
    assert.equal(pskTest.keyModeMismatch, false);

    // Mismatched live key used in test mode must be flagged and rejected
    const pskMismatch = getPaystackConfig({
      PAYMENT_MODE: 'test',
      PAYSTACK_TEST_SECRET_KEY: 'sk_live_accidental_live_key_999999',
    });
    assert.equal(pskMismatch.keyModeMismatch, true);
    assert.equal(pskMismatch.configured, false);

    // Mismatched test key used in live mode must be flagged and rejected
    const pskLiveMismatch = getPaystackConfig({
      PAYMENT_MODE: 'live',
      PAYSTACK_LIVE_SECRET_KEY: 'sk_test_accidental_test_key_999999',
    });
    assert.equal(pskLiveMismatch.keyModeMismatch, true);
    assert.equal(pskLiveMismatch.configured, false);

    // OPay resolves separate test vs live merchant endpoints and credentials
    const opayLive = getOpayConfig({
      PAYMENT_MODE: 'live',
      OPAY_LIVE_MERCHANT_ID: '256629999999999',
      OPAY_LIVE_PUBLIC_KEY: 'OPAYPUB_live_000000000000000',
      OPAY_LIVE_SECRET_KEY: 'OPAYPRV_live_000000000000000',
      OPAY_TEST_MERCHANT_ID: '256620000000001',
    });
    assert.equal(opayLive.mode, 'live');
    assert.equal(opayLive.merchantId, '256629999999999');
    assert.equal(opayLive.baseUrl, OPAY_DEFAULT_LIVE_BASE_URL);
    assert.equal(opayLive.configured, true);
  });

  it('enforces strict HTTPS official domain allowlist on configurable OPay merchant base URLs', () => {
    assert.equal(resolveOpayBaseUrl(undefined, 'test'), OPAY_DEFAULT_TEST_BASE_URL);
    assert.equal(resolveOpayBaseUrl(undefined, 'live'), OPAY_DEFAULT_LIVE_BASE_URL);
    assert.equal(
      resolveOpayBaseUrl('https://cashierapi.opaycheckout.com/', 'live'),
      'https://cashierapi.opaycheckout.com'
    );
    assert.equal(resolveOpayBaseUrl('https://api.opayweb.com', 'live'), 'https://api.opayweb.com');

    assert.throws(() => resolveOpayBaseUrl('http://testapi.opaycheckout.com', 'test'), /OPAY_DISALLOWED_HOST/);
    assert.throws(() => resolveOpayBaseUrl('https://169.254.169.254/latest', 'live'), /OPAY_DISALLOWED_HOST/);
    assert.throws(() => resolveOpayBaseUrl('https://evil-opaycheckout.com', 'live'), /OPAY_DISALLOWED_HOST/);
    assert.throws(() => resolveOpayBaseUrl('not-a-url', 'test'), /OPAY_INVALID_BASE_URL/);
  });

  it('calls Paystack https://api.paystack.co initialize and verify endpoints with Bearer secret auth', async () => {
    const testEnv: NodeJS.ProcessEnv = {
      PAYMENT_MODE: 'test',
      PAYSTACK_TEST_SECRET_KEY: 'sk_test_111111111111111111111111111',
    };

    const { captured, fetchImpl } = createMockFetch((url) => {
      if (url.endsWith('/transaction/initialize')) {
        return {
          status: 200,
          json: {
            status: true,
            message: 'Authorization URL created',
            data: {
              authorization_url: 'https://checkout.paystack.com/xyz123',
              access_code: 'acc_xyz123',
              reference: 'psk_ref_unit01',
            },
          },
        };
      }
      return {
        status: 200,
        json: {
          status: true,
          message: 'Verification successful',
          data: {
            status: 'success',
            reference: 'psk_ref_unit01',
            amount: 1500000,
            currency: 'NGN',
            paid_at: '2026-12-07T01:00:00.000Z',
          },
        },
      };
    });

    const initRes = await initializePaystackTransaction(
      {
        email: 'billing@helios.ng',
        amountMinor: 1500000,
        currency: 'NGN',
        reference: 'psk_ref_unit01',
        callbackUrl: 'https://app.example.com/?tab=billing',
        metadata: { subscription_id: 'sub_test_01' },
      },
      { fetchImpl, env: testEnv }
    );

    assert.equal(initRes.ok, true);
    assert.equal(initRes.gatewayMode, 'live_api');
    assert.equal(initRes.checkoutUrl, 'https://checkout.paystack.com/xyz123');
    assert.equal(captured[0].url, 'https://api.paystack.co/transaction/initialize');
    assert.equal(captured[0].method, 'POST');
    assert.equal(captured[0].headers.Authorization, `Bearer ${testEnv.PAYSTACK_TEST_SECRET_KEY}`);
    assert.equal(captured[0].body?.amount, 1500000);

    const verifyRes = await verifyPaystackTransaction('psk_ref_unit01', { fetchImpl, env: testEnv });
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.status, 'SUCCEEDED');
    assert.equal(verifyRes.amountMinor, 1500000);
    assert.equal(verifyRes.currency, 'NGN');
    assert.equal(captured[1].url, 'https://api.paystack.co/transaction/verify/psk_ref_unit01');
    assert.equal(captured[1].method, 'GET');
    assert.equal(captured[1].headers.Authorization, `Bearer ${testEnv.PAYSTACK_TEST_SECRET_KEY}`);
  });

  it('calls OPay cashier create (public key) and cashier status (HMAC-SHA512 signed) endpoints', async () => {
    const testEnv: NodeJS.ProcessEnv = {
      PAYMENT_MODE: 'test',
      OPAY_TEST_MERCHANT_ID: '256620000000099',
      OPAY_TEST_PUBLIC_KEY: 'OPAYPUB_test_999999999999',
      OPAY_TEST_SECRET_KEY: 'OPAYPRV_test_999999999999',
      OPAY_TEST_BASE_URL: 'https://testapi.opaycheckout.com',
    };

    const { captured, fetchImpl } = createMockFetch((url) => {
      if (url.endsWith('/api/v1/international/cashier/create')) {
        return {
          status: 200,
          json: {
            code: '00000',
            message: 'SUCCESSFUL',
            data: {
              reference: 'opay_ref_unit01',
              orderNo: '202612070001',
              cashierUrl: 'https://cashier.opaycheckout.com/pay/202612070001',
              status: 'INITIAL',
            },
          },
        };
      }
      return {
        status: 200,
        json: {
          code: '00000',
          message: 'SUCCESSFUL',
          data: {
            reference: 'opay_ref_unit01',
            orderNo: '202612070001',
            status: 'SUCCESS',
            amount: { total: 1500000, currency: 'NGN' },
          },
        },
      };
    });

    const createRes = await initializeOpayCashier(
      {
        reference: 'opay_ref_unit01',
        amountMinor: 1500000,
        currency: 'NGN',
        returnUrl: 'https://app.example.com/?tab=billing',
        callbackUrl: 'https://app.example.com/api/v1/webhooks/payments/opay',
        productName: 'Solar Performance Intelligence — Pro',
        productDescription: 'Monthly subscription',
        userEmail: 'billing@helios.ng',
      },
      { fetchImpl, env: testEnv }
    );

    assert.equal(createRes.ok, true);
    assert.equal(createRes.checkoutUrl, 'https://cashier.opaycheckout.com/pay/202612070001');
    assert.equal(createRes.orderNo, '202612070001');
    assert.equal(captured[0].url, 'https://testapi.opaycheckout.com/api/v1/international/cashier/create');
    assert.equal(captured[0].headers.MerchantId, '256620000000099');
    assert.equal(captured[0].headers.Authorization, `Bearer ${testEnv.OPAY_TEST_PUBLIC_KEY}`);

    const statusRes = await queryOpayCashierStatus({ reference: 'opay_ref_unit01' }, { fetchImpl, env: testEnv });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.status, 'SUCCEEDED');
    assert.equal(statusRes.amountMinor, 1500000);
    assert.equal(statusRes.currency, 'NGN');
    assert.equal(captured[1].url, 'https://testapi.opaycheckout.com/api/v1/international/cashier/status');
    assert.equal(captured[1].headers.MerchantId, '256620000000099');

    // Verify exact HMAC-SHA512 signature sent in Authorization header
    const expectedBody = canonicalJsonString({ country: 'NG', reference: 'opay_ref_unit01' });
    const expectedSig = signOpayHmacSha512(expectedBody, testEnv.OPAY_TEST_SECRET_KEY!);
    assert.equal(captured[1].rawBody, expectedBody);
    assert.equal(captured[1].headers.Authorization, `Bearer ${expectedSig}`);
  });

  it('verifies Paystack HMAC-SHA512 webhooks end-to-end, blocks forgery and amount tampering, and settles idempotently', async () => {
    const subRow = db.prepare('SELECT id FROM subscriptions LIMIT 1').get() as { id: string };
    const ref = `psk_e2e_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    db.prepare(`UPDATE subscriptions SET status = 'TRIAL_EXPIRED' WHERE id = ?`).run(subRow.id);
    db.prepare(
      `INSERT INTO payment_transactions (id, subscription_id, provider, provider_reference, amount_minor, currency, status, idempotency_key, occurred_at)
       VALUES (?, ?, 'paystack', ?, 2500000, 'NGN', 'PENDING', ?, ?)`
    ).run(`ptx_${crypto.randomUUID().slice(0, 8)}`, subRow.id, ref, `idem_${ref}`, now);

    const payload = {
      event: 'charge.success',
      data: {
        id: `evt_psk_${ref}`,
        reference: ref,
        amount: 2500000,
        currency: 'NGN',
        metadata: { subscription_id: subRow.id },
      },
    };
    const raw = JSON.stringify(payload);
    const validSig = signPaystackWebhook(raw, process.env.PAYSTACK_TEST_SECRET_KEY!);
    assert.equal(verifyPaystackWebhookSignature(raw, validSig), true);
    assert.equal(verifyPaystackWebhookSignature(raw, '0'.repeat(128)), false);

    // 1. Invalid signature -> 401
    const badSigRes = await fetch(`${baseUrl}/api/v1/webhooks/payments/paystack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-paystack-signature': 'deadbeef' },
      body: raw,
    });
    assert.equal(badSigRes.status, 401);

    // 2. Underpaid tampered amount even with valid signature -> 409
    const tamperedRaw = JSON.stringify({
      ...payload,
      data: { ...payload.data, amount: 100 },
    });
    const tamperedSig = signPaystackWebhook(tamperedRaw, process.env.PAYSTACK_TEST_SECRET_KEY!);
    const tamperRes = await fetch(`${baseUrl}/api/v1/webhooks/payments/paystack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-paystack-signature': tamperedSig },
      body: tamperedRaw,
    });
    assert.equal(tamperRes.status, 409);

    // 3. Valid webhook -> 200, activates subscription, marks tx SUCCEEDED, issues PAID invoice
    const okRes = await fetch(`${baseUrl}/api/v1/webhooks/payments/paystack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-paystack-signature': validSig },
      body: raw,
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { data: { idempotentReplay: boolean; processing_status: string } };
    assert.equal(okBody.data.idempotentReplay, false);
    assert.equal(okBody.data.processing_status, 'PROCESSED');

    const subAfterPsk = db.prepare('SELECT status, provider FROM subscriptions WHERE id = ?').get(subRow.id) as {
      status: string;
      provider: string;
    };
    assert.equal(subAfterPsk.status, 'ACTIVE');
    assert.equal(subAfterPsk.provider, 'paystack');

    const txAfter = db
      .prepare('SELECT status FROM payment_transactions WHERE provider_reference = ?')
      .get(ref) as { status: string };
    assert.equal(txAfter.status, 'SUCCEEDED');

    const invAfter = db
      .prepare('SELECT status, amount_paid_minor FROM invoices WHERE provider_invoice_ref = ?')
      .get(ref) as { status: string; amount_paid_minor: number } | undefined;
    assert.equal(invAfter?.status, 'PAID');
    assert.equal(invAfter?.amount_paid_minor, 2500000);

    // 4. Replay of same Paystack webhook -> idempotentReplay: true
    const replayRes = await fetch(`${baseUrl}/api/v1/webhooks/payments/paystack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-paystack-signature': validSig },
      body: raw,
    });
    assert.equal(replayRes.status, 200);
    const replayBody = (await replayRes.json()) as { data: { idempotentReplay: boolean } };
    assert.equal(replayBody.data.idempotentReplay, true);
  });

  it('verifies OPay HMAC-SHA512 callback webhooks end-to-end and activates subscriptions safely', async () => {
    const subRow = db.prepare('SELECT id FROM subscriptions LIMIT 1').get() as { id: string };
    const ref = `opay_e2e_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    db.prepare(`UPDATE subscriptions SET status = 'PAST_DUE' WHERE id = ?`).run(subRow.id);
    db.prepare(
      `INSERT INTO payment_transactions (id, subscription_id, provider, provider_reference, amount_minor, currency, status, idempotency_key, occurred_at)
       VALUES (?, ?, 'opay', ?, 1800000, 'NGN', 'PENDING', ?, ?)`
    ).run(`ptx_${crypto.randomUUID().slice(0, 8)}`, subRow.id, ref, `idem_${ref}`, now);

    const callbackPayload = {
      reference: ref,
      orderNo: `OPAY_ORD_${ref}`,
      status: 'SUCCESS',
      amount: { total: 1800000, currency: 'NGN' },
    };
    const validSha512 = signOpayHmacSha512(callbackPayload, process.env.OPAY_TEST_SECRET_KEY!);
    const envelope = { payload: callbackPayload, sha512: validSha512 };
    const raw = JSON.stringify(envelope);

    assert.equal(verifyOpayCallbackSignature({ rawBody: raw, parsedBody: envelope }), true);

    // 1. Forged sha512 -> 401
    const badRes = await fetch(`${baseUrl}/api/v1/webhooks/payments/opay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: callbackPayload, sha512: 'f'.repeat(128) }),
    });
    assert.equal(badRes.status, 401);

    // 2. Valid OPay callback -> 200, settles transaction & activates subscription
    const okRes = await fetch(`${baseUrl}/api/v1/webhooks/payments/opay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw,
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { data: { idempotentReplay: boolean; processing_status: string } };
    assert.equal(okBody.data.idempotentReplay, false);
    assert.equal(okBody.data.processing_status, 'PROCESSED');

    const subAfterOpay = db.prepare('SELECT status, provider FROM subscriptions WHERE id = ?').get(subRow.id) as {
      status: string;
      provider: string;
    };
    assert.equal(subAfterOpay.status, 'ACTIVE');
    assert.equal(subAfterOpay.provider, 'opay');

    const txAfter = db
      .prepare('SELECT status FROM payment_transactions WHERE provider_reference = ?')
      .get(ref) as { status: string };
    assert.equal(txAfter.status, 'SUCCEEDED');
  });

  it('exposes safe provider metadata on /api/v1/payments/providers without leaking secrets and requires auth for /verify', async () => {
    const provRes = await fetch(`${baseUrl}/api/v1/payments/providers`);
    assert.equal(provRes.status, 200);
    const rawText = await provRes.text();

    // Ensure zero secret material appears in the public provider status payload
    assert.ok(!rawText.includes(process.env.PAYSTACK_TEST_SECRET_KEY!));
    assert.ok(!rawText.includes(process.env.OPAY_TEST_SECRET_KEY!));

    const parsed = JSON.parse(rawText) as {
      data: ReturnType<typeof getPaymentProvidersStatus>;
    };
    assert.equal(parsed.data.mode, 'test');
    assert.equal(parsed.data.providers.paystack.api_base_url, 'https://api.paystack.co');
    assert.equal(parsed.data.providers.paystack.configured, true);
    assert.equal(parsed.data.providers.opay.api_base_url, 'https://testapi.opaycheckout.com');
    assert.equal(parsed.data.providers.opay.configured, true);
    assert.ok(parsed.data.providers.paystack.webhook_url.endsWith('/api/v1/webhooks/payments/paystack'));
    assert.ok(parsed.data.providers.opay.webhook_url.endsWith('/api/v1/webhooks/payments/opay'));

    // Unauthenticated call to verify endpoint must fail with 401
    const unauthVerify = await fetch(`${baseUrl}/api/v1/payments/paystack/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference: 'psk_ref_unauth' }),
    });
    assert.equal(unauthVerify.status, 401);
  });
});
