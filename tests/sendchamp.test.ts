import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-sendchamp-test-'));
process.env.SQLITE_DB_PATH = path.join(tmpDir, 'test_sendchamp.db');
process.env.SKIP_SERVER_LISTEN = 'true';
process.env.SUPPRESS_TEST_LOGS = 'true';
process.env.NODE_ENV = 'test';

const { closeDatabase, db } = await import('../server/db.ts');
const {
  dispatchVerificationChallengeViaSendchamp,
  issueVerificationChallenge,
  redeemVerificationChallengeAsync,
} = await import('../server/identity.ts');
const {
  buildTransactionalEmailHtml,
  confirmOtpVerification,
  createOtpVerification,
  listMessagingDeliveries,
  normalizeSendchampPhone,
  resolveSendchampBaseUrl,
  sendEmail,
  sendSms,
  sendWhatsAppTemplate,
  sendWhatsAppText,
} = await import('../server/sendchamp.ts');
const { app } = await import('../server.ts');

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function createMockSendchampFetch(responseOverride?: (url: string, body: Record<string, unknown>) => { status: number; json: unknown }) {
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = (init?.headers || {}) as Record<string, string>;
    captured.push({ url, method: init?.method || 'GET', headers, body });

    const override = responseOverride?.(url, body) ?? {
      status: 200,
      json: { status: 'success', code: 200, data: { reference: `SC-REF-${captured.length}`, status: 'sent' } },
    };

    return new Response(JSON.stringify(override.json), {
      status: override.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  return { captured, fetchImpl };
}

const TEST_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  SENDCHAMP_PUBLIC_KEY: 'sendchamp_live_test_key_0000000000000000',
  SENDCHAMP_BASE_URL: 'https://api.sendchamp.com/api/v1',
  SENDCHAMP_SMS_SENDER_NAME: 'LYRASolar',
  SENDCHAMP_SMS_ROUTE: 'dnd',
  SENDCHAMP_EMAIL_FROM_ADDRESS: 'alerts@solarperformance.io',
  SENDCHAMP_EMAIL_FROM_NAME: 'Solar Performance Intelligence',
  SENDCHAMP_WHATSAPP_SENDER: '+2348055372961',
  SENDCHAMP_OTP_SENDER: 'LYRASolar',
};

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

describe('Sendchamp API v1 Multi-Channel Integration', () => {
  it('enforces strict Sendchamp HTTPS host allowlist and normalizes phone numbers', () => {
    assert.equal(resolveSendchampBaseUrl('https://api.sendchamp.com/api/v1/'), 'https://api.sendchamp.com/api/v1');
    assert.equal(
      resolveSendchampBaseUrl('https://sandbox-api.sendchamp.com/api/v1'),
      'https://sandbox-api.sendchamp.com/api/v1'
    );
    assert.throws(() => resolveSendchampBaseUrl('http://api.sendchamp.com/api/v1'), /SENDCHAMP_DISALLOWED_HOST/);
    assert.throws(() => resolveSendchampBaseUrl('https://169.254.169.254/latest'), /SENDCHAMP_DISALLOWED_HOST/);

    assert.equal(normalizeSendchampPhone('+234 803 551 0192'), '2348035510192');
    assert.equal(normalizeSendchampPhone('08035510192'), '2348035510192');
    assert.equal(normalizeSendchampPhone('not-a-phone'), null);
  });

  it('calls exact Sendchamp v1 endpoints for SMS, Email, WhatsApp text, WhatsApp template, and OTP create/confirm', async () => {
    const { captured, fetchImpl } = createMockSendchampFetch();
    const ctx = { tenantId: 'tenant-helios-ng', actorUserId: 'usr-helios-admin', fetchImpl, env: TEST_ENV };

    // 1. SMS -> POST /sms/send
    const smsRes = await sendSms({ to: '+2348035510192', message: 'Inverter voltage alert cleared.' }, ctx);
    assert.equal(smsRes.ok, true);
    assert.equal(captured[0].url, 'https://api.sendchamp.com/api/v1/sms/send');
    assert.equal(captured[0].headers.Authorization, `Bearer ${TEST_ENV.SENDCHAMP_PUBLIC_KEY}`);
    assert.deepEqual(captured[0].body.to, ['2348035510192']);
    assert.equal(captured[0].body.sender_name, 'LYRASolar');
    assert.equal(captured[0].body.route, 'dnd');

    // 2. Email -> POST /email/send (with HTML XSS escaping)
    const html = buildTransactionalEmailHtml({
      heading: 'Case <script>alert(1)</script>',
      bodyParagraphs: ['Your solar diagnostic report is ready.'],
      highlightCode: '123456',
    });
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;'));

    const emailRes = await sendEmail(
      { to: { email: 'folake@example.ng', name: 'Folake' }, subject: 'Diagnostic Update', body: html },
      ctx
    );
    assert.equal(emailRes.ok, true);
    assert.equal(captured[1].url, 'https://api.sendchamp.com/api/v1/email/send');
    assert.equal(captured[1].body.subject, 'Diagnostic Update');
    assert.deepEqual(captured[1].body.from, {
      email: 'alerts@solarperformance.io',
      name: 'Solar Performance Intelligence',
    });

    // 3. WhatsApp text -> POST /whatsapp/message/send (type: text)
    const waTextRes = await sendWhatsAppText({ recipient: '08035510192', message: 'LYRA safe steps ready.' }, ctx);
    assert.equal(waTextRes.ok, true);
    assert.equal(captured[2].url, 'https://api.sendchamp.com/api/v1/whatsapp/message/send');
    assert.equal(captured[2].body.type, 'text');
    assert.equal(captured[2].body.sender, '2348055372961');
    assert.equal(captured[2].body.recipient, '2348035510192');

    // 4. WhatsApp template -> POST /whatsapp/message/send (type: template)
    const waTplRes = await sendWhatsAppTemplate(
      {
        recipient: '+2348035510192',
        templateCode: 'lyra_case_resolved_v1',
        customData: { Body: { '1': 'Folake', '2': 'Lekki Residence' } },
      },
      ctx
    );
    assert.equal(waTplRes.ok, true);
    assert.equal(captured[3].url, 'https://api.sendchamp.com/api/v1/whatsapp/message/send');
    assert.equal(captured[3].body.type, 'template');
    assert.equal(captured[3].body.template_code, 'lyra_case_resolved_v1');

    // 5. OTP create -> POST /verification/create
    const otpCreateRes = await createOtpVerification(
      { channel: 'sms', customerMobileNumber: '+2348035510192', tokenLength: 6, expirationMinutes: 10 },
      ctx
    );
    assert.equal(otpCreateRes.ok, true);
    assert.equal(captured[4].url, 'https://api.sendchamp.com/api/v1/verification/create');
    assert.equal(captured[4].body.channel, 'sms');
    assert.equal(captured[4].body.customer_mobile_number, '2348035510192');
    assert.equal(captured[4].body.token_length, 6);

    // 6. OTP confirm -> POST /verification/confirm
    const otpConfirmRes = await confirmOtpVerification(
      { verificationCode: '482910', verificationReference: otpCreateRes.providerReference! },
      ctx
    );
    assert.equal(otpConfirmRes.ok, true);
    assert.equal(captured[5].url, 'https://api.sendchamp.com/api/v1/verification/confirm');
    assert.equal(captured[5].body.verification_code, '482910');
    assert.equal(captured[5].body.verification_reference, otpCreateRes.providerReference);

    // Verify all 6 deliveries are recorded in messaging_deliveries audit table
    const logs = listMessagingDeliveries({ tenantId: 'tenant-helios-ng', limit: 20 }) as Array<{ endpoint: string; status: string }>;
    assert.ok(logs.length >= 6);
    assert.ok(logs.some((l) => l.endpoint === '/sms/send' && l.status === 'SENT'));
    assert.ok(logs.some((l) => l.endpoint === '/email/send' && l.status === 'SENT'));
    assert.ok(logs.some((l) => l.endpoint === '/whatsapp/message/send' && l.status === 'SENT'));
    assert.ok(logs.some((l) => l.endpoint === '/verification/create' && l.status === 'SENT'));
    assert.ok(logs.some((l) => l.endpoint === '/verification/confirm' && l.status === 'SENT'));
  });

  it('dispatches and redeems phone OTP challenges end-to-end via Sendchamp verification reference', async () => {
    const { captured, fetchImpl } = createMockSendchampFetch((url, body) => {
      if (url.endsWith('/verification/create')) {
        return { status: 200, json: { status: 'success', data: { reference: 'VER-SENDCHAMP-9911' } } };
      }
      if (url.endsWith('/verification/confirm')) {
        const ok = body.verification_reference === 'VER-SENDCHAMP-9911' && body.verification_code === '654321';
        return {
          status: ok ? 200 : 400,
          json: ok ? { status: 'success', data: { status: 'verified' } } : { status: 'error', message: 'Invalid token' },
        };
      }
      return { status: 200, json: { status: 'success', data: {} } };
    });

    const userRow = db.prepare('SELECT id FROM platform_users LIMIT 1').get() as { id: string };
    const phone = `+234809${Math.floor(1000000 + Math.random() * 8999999)}`;
    const challenge = issueVerificationChallenge({ userId: userRow.id, channel: 'phone_otp', destination: phone });

    const dispatch = await dispatchVerificationChallengeViaSendchamp(
      {
        challengeId: challenge.challengeId,
        userId: userRow.id,
        channel: 'phone_otp',
        destination: phone,
        code: challenge.code,
        otpTransport: 'whatsapp',
      },
      { fetchImpl, env: TEST_ENV }
    );
    assert.equal(dispatch.delivered, true);
    assert.equal(dispatch.transport, 'sendchamp_otp');
    assert.equal(dispatch.providerReference, 'VER-SENDCHAMP-9911');
    assert.equal(captured[0].body.channel, 'whatsapp');

    // Wrong code fails via /verification/confirm and increments attempt count
    const badRedeem = await redeemVerificationChallengeAsync(
      { channel: 'phone_otp', destination: phone, code: '000000' },
      { fetchImpl, env: TEST_ENV }
    );
    assert.equal(badRedeem.ok, false);

    // Valid code succeeds via /verification/confirm and marks challenge consumed
    const okRedeem = await redeemVerificationChallengeAsync(
      { channel: 'phone_otp', destination: phone, code: '654321' },
      { fetchImpl, env: TEST_ENV }
    );
    assert.equal(okRedeem.ok, true);
    if (okRedeem.ok) {
      assert.equal(okRedeem.userId, userRow.id);
    }

    // Replaying the same code fails because challenge is consumed
    const replayRedeem = await redeemVerificationChallengeAsync(
      { channel: 'phone_otp', destination: phone, code: '654321' },
      { fetchImpl, env: TEST_ENV }
    );
    assert.equal(replayRedeem.ok, false);
  });

  it('exposes Sendchamp capability metadata on /api/v1/auth/providers and enforces auth on /api/v1/messaging/send', async () => {
    const provRes = await fetch(`${baseUrl}/api/v1/auth/providers`);
    assert.equal(provRes.status, 200);
    const provBody = (await provRes.json()) as {
      sendchamp_configured: boolean;
      sendchamp_channels: { sms: unknown; email: unknown; whatsapp: unknown; otp: unknown };
    };
    assert.equal(typeof provBody.sendchamp_configured, 'boolean');
    assert.ok(provBody.sendchamp_channels.sms);
    assert.ok(provBody.sendchamp_channels.email);
    assert.ok(provBody.sendchamp_channels.whatsapp);
    assert.ok(provBody.sendchamp_channels.otp);

    const unauthSend = await fetch(`${baseUrl}/api/v1/messaging/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'sms', to: '+2348035510192', message: 'Unauthorized test' }),
    });
    assert.equal(unauthSend.status, 401);
  });
});
