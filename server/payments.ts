import crypto from 'node:crypto';
import { logger, metrics } from './observability.ts';

export type PaymentProviderId = 'paystack' | 'opay';
export type PaymentMode = 'test' | 'live';

export const PAYSTACK_BASE_URL = 'https://api.paystack.co';
export const OPAY_DEFAULT_TEST_BASE_URL = 'https://testapi.opaycheckout.com';
export const OPAY_DEFAULT_LIVE_BASE_URL = 'https://liveapi.opaycheckout.com';

const OPAY_ALLOWED_HOST_SUFFIXES = ['.opaycheckout.com', '.opayweb.com'];

export interface PaymentCallOptions {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface PaystackRuntimeConfig {
  provider: 'paystack';
  mode: PaymentMode;
  baseUrl: string;
  secretKey: string;
  publicKey: string;
  configured: boolean;
  keyModeMismatch: boolean;
}

export interface OpayRuntimeConfig {
  provider: 'opay';
  mode: PaymentMode;
  baseUrl: string;
  merchantId: string;
  publicKey: string;
  secretKey: string;
  configured: boolean;
}

export interface ProviderCheckoutInitResult {
  provider: PaymentProviderId;
  mode: PaymentMode;
  gatewayMode: 'live_api' | 'sandbox_unconfigured';
  ok: boolean;
  providerReference: string;
  checkoutUrl: string | null;
  accessCode?: string | null;
  orderNo?: string | null;
  httpStatus: number | null;
  error: string | null;
}

export interface ProviderVerificationResult {
  provider: PaymentProviderId;
  mode: PaymentMode;
  ok: boolean;
  status: 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'UNCONFIGURED';
  providerReference: string;
  amountMinor: number;
  currency: string;
  orderNo?: string | null;
  paidAt?: string | null;
  rawStatus: string;
  httpStatus: number | null;
  error: string | null;
}

export function resolvePaymentMode(env: NodeJS.ProcessEnv = process.env): PaymentMode {
  const raw = (env.PAYMENT_MODE || '').trim().toLowerCase();
  if (raw === 'live') return 'live';
  if (raw === 'test') return 'test';
  return env.NODE_ENV === 'production' ? 'live' : 'test';
}

export function resolveOpayBaseUrl(rawUrl: string | undefined, mode: PaymentMode): string {
  const fallback = mode === 'live' ? OPAY_DEFAULT_LIVE_BASE_URL : OPAY_DEFAULT_TEST_BASE_URL;
  const candidate = (rawUrl || fallback).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('OPAY_INVALID_BASE_URL: OPay base URL must be a valid HTTPS merchant endpoint.');
  }
  const hostname = parsed.hostname.toLowerCase();
  const allowed =
    parsed.protocol === 'https:' &&
    (OPAY_ALLOWED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
      hostname === 'opaycheckout.com' ||
      hostname === 'opayweb.com');

  if (!allowed) {
    throw new Error(
      'OPAY_DISALLOWED_HOST: OPay base URL must use HTTPS on an official OPay domain (*.opaycheckout.com or *.opayweb.com).'
    );
  }
  return candidate;
}

export function getPaystackConfig(env: NodeJS.ProcessEnv = process.env): PaystackRuntimeConfig {
  const mode = resolvePaymentMode(env);
  const secretKey =
    mode === 'live'
      ? (env.PAYSTACK_LIVE_SECRET_KEY || env.PAYSTACK_SECRET_KEY || '').trim()
      : (env.PAYSTACK_TEST_SECRET_KEY || env.PAYSTACK_SECRET_KEY || '').trim();
  const publicKey =
    mode === 'live'
      ? (env.PAYSTACK_LIVE_PUBLIC_KEY || env.PAYSTACK_PUBLIC_KEY || '').trim()
      : (env.PAYSTACK_TEST_PUBLIC_KEY || env.PAYSTACK_PUBLIC_KEY || '').trim();

  const keyModeMismatch =
    (mode === 'live' && secretKey.startsWith('sk_test_')) ||
    (mode === 'test' && secretKey.startsWith('sk_live_'));

  return {
    provider: 'paystack',
    mode,
    baseUrl: PAYSTACK_BASE_URL,
    secretKey,
    publicKey,
    configured: secretKey.length >= 16 && !keyModeMismatch,
    keyModeMismatch,
  };
}

export function getOpayConfig(env: NodeJS.ProcessEnv = process.env): OpayRuntimeConfig {
  const mode = resolvePaymentMode(env);
  const merchantId =
    mode === 'live'
      ? (env.OPAY_LIVE_MERCHANT_ID || env.OPAY_MERCHANT_ID || '').trim()
      : (env.OPAY_TEST_MERCHANT_ID || env.OPAY_MERCHANT_ID || '').trim();
  const publicKey =
    mode === 'live'
      ? (env.OPAY_LIVE_PUBLIC_KEY || env.OPAY_PUBLIC_KEY || '').trim()
      : (env.OPAY_TEST_PUBLIC_KEY || env.OPAY_PUBLIC_KEY || '').trim();
  const secretKey =
    mode === 'live'
      ? (env.OPAY_LIVE_SECRET_KEY || env.OPAY_SECRET_KEY || '').trim()
      : (env.OPAY_TEST_SECRET_KEY || env.OPAY_SECRET_KEY || '').trim();
  const rawBaseUrl =
    mode === 'live'
      ? env.OPAY_LIVE_BASE_URL || env.OPAY_BASE_URL
      : env.OPAY_TEST_BASE_URL || env.OPAY_BASE_URL;

  const baseUrl = resolveOpayBaseUrl(rawBaseUrl, mode);

  return {
    provider: 'opay',
    mode,
    baseUrl,
    merchantId,
    publicKey,
    secretKey,
    configured: Boolean(merchantId && publicKey.length >= 10 && secretKey.length >= 10),
  };
}

export function getPaymentProvidersStatus(appBaseUrl: string, env: NodeJS.ProcessEnv = process.env) {
  const mode = resolvePaymentMode(env);
  const paystack = getPaystackConfig(env);
  const opay = getOpayConfig(env);
  const cleanAppUrl = appBaseUrl.replace(/\/+$/, '');

  return {
    mode,
    providers: {
      paystack: {
        id: 'paystack' as const,
        label: 'Paystack',
        configured: paystack.configured,
        key_mode_mismatch: paystack.keyModeMismatch,
        mode: paystack.mode,
        api_base_url: paystack.baseUrl,
        webhook_url: `${cleanAppUrl}/api/v1/webhooks/payments/paystack`,
        signature_scheme: 'HMAC-SHA512 (x-paystack-signature)',
        docs_url: 'https://paystack.com/docs/api/',
      },
      opay: {
        id: 'opay' as const,
        label: 'OPay',
        configured: opay.configured,
        mode: opay.mode,
        api_base_url: opay.baseUrl,
        merchant_id_masked: opay.merchantId
          ? `${opay.merchantId.slice(0, 4)}****${opay.merchantId.slice(-3)}`
          : null,
        webhook_url: `${cleanAppUrl}/api/v1/webhooks/payments/opay`,
        signature_scheme: 'HMAC-SHA512 (MerchantId + Authorization / callback sha512)',
        docs_url: 'https://documentation.opaycheckout.com/',
      },
    },
  };
}

/**
 * Deterministic recursive key-sorted JSON serializer for OPay HMAC-SHA512 request signing.
 */
export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonString(v)}`).join(',')}}`;
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const cleanA = aHex.trim().toLowerCase();
  const cleanB = bHex.trim().toLowerCase();
  if (!cleanA || cleanA.length !== cleanB.length) return false;
  return crypto.timingSafeEqual(Buffer.from(cleanA, 'utf8'), Buffer.from(cleanB, 'utf8'));
}

// ---------------------------------------------------------------------------
// PAYSTACK: https://api.paystack.co
// ---------------------------------------------------------------------------

export function signPaystackWebhook(rawBody: string, secretKey: string): string {
  return crypto.createHmac('sha512', secretKey).update(rawBody, 'utf8').digest('hex');
}

export function verifyPaystackWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const cfg = getPaystackConfig(env);
  if (!cfg.configured || !signatureHeader) return false;
  const expected = signPaystackWebhook(rawBody, cfg.secretKey);
  return timingSafeHexEqual(signatureHeader, expected);
}

export async function initializePaystackTransaction(
  params: {
    email: string;
    amountMinor: number;
    currency: string;
    reference: string;
    callbackUrl: string;
    metadata?: Record<string, unknown>;
  },
  opts?: PaymentCallOptions
): Promise<ProviderCheckoutInitResult> {
  const cfg = getPaystackConfig(opts?.env);
  if (!cfg.configured) {
    return {
      provider: 'paystack',
      mode: cfg.mode,
      gatewayMode: 'sandbox_unconfigured',
      ok: false,
      providerReference: params.reference,
      checkoutUrl: null,
      httpStatus: null,
      error: cfg.keyModeMismatch
        ? `PAYSTACK_KEY_MODE_MISMATCH: Secret key prefix does not match PAYMENT_MODE=${cfg.mode}.`
        : `PAYSTACK_NOT_CONFIGURED: Set PAYSTACK_${cfg.mode.toUpperCase()}_SECRET_KEY in server secrets.`,
    };
  }

  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  metrics.increment('payment_init_total');

  try {
    const res = await fetchFn(`${cfg.baseUrl}/transaction/initialize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.secretKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: params.email,
        amount: Math.round(params.amountMinor),
        currency: params.currency || 'NGN',
        reference: params.reference,
        callback_url: params.callbackUrl,
        metadata: params.metadata || {},
      }),
      signal: controller.signal,
    });

    const parsed = (await res.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: { authorization_url?: string; access_code?: string; reference?: string };
    } | null;

    const ok = Boolean(res.ok && parsed?.status && parsed?.data?.authorization_url);
    logger.info('Paystack transaction initialize completed', {
      provider: 'paystack',
      mode: cfg.mode,
      reference: params.reference,
      http_status: res.status,
      ok,
    });

    return {
      provider: 'paystack',
      mode: cfg.mode,
      gatewayMode: 'live_api',
      ok,
      providerReference: parsed?.data?.reference || params.reference,
      checkoutUrl: parsed?.data?.authorization_url || null,
      accessCode: parsed?.data?.access_code || null,
      httpStatus: res.status,
      error: ok ? null : parsed?.message || `Paystack HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      provider: 'paystack',
      mode: cfg.mode,
      gatewayMode: 'live_api',
      ok: false,
      providerReference: params.reference,
      checkoutUrl: null,
      httpStatus: null,
      error: err instanceof Error ? err.message : 'Paystack initialize network error.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function verifyPaystackTransaction(
  reference: string,
  opts?: PaymentCallOptions
): Promise<ProviderVerificationResult> {
  const cfg = getPaystackConfig(opts?.env);
  if (!cfg.configured) {
    return {
      provider: 'paystack',
      mode: cfg.mode,
      ok: false,
      status: 'UNCONFIGURED',
      providerReference: reference,
      amountMinor: 0,
      currency: 'NGN',
      rawStatus: 'unconfigured',
      httpStatus: null,
      error: `PAYSTACK_NOT_CONFIGURED: Set PAYSTACK_${cfg.mode.toUpperCase()}_SECRET_KEY in server secrets.`,
    };
  }

  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  metrics.increment('payment_verify_total');

  try {
    const res = await fetchFn(`${cfg.baseUrl}/transaction/verify/${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cfg.secretKey}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    const parsed = (await res.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: {
        status?: string;
        reference?: string;
        amount?: number;
        currency?: string;
        paid_at?: string;
      };
    } | null;

    const txStatus = String(parsed?.data?.status || '').toLowerCase();
    const mapped: ProviderVerificationResult['status'] =
      res.ok && parsed?.status && txStatus === 'success'
        ? 'SUCCEEDED'
        : ['failed', 'abandoned', 'reversed'].includes(txStatus)
        ? 'FAILED'
        : 'PENDING';

    return {
      provider: 'paystack',
      mode: cfg.mode,
      ok: res.ok && Boolean(parsed?.status),
      status: mapped,
      providerReference: parsed?.data?.reference || reference,
      amountMinor: Number(parsed?.data?.amount || 0),
      currency: String(parsed?.data?.currency || 'NGN').toUpperCase(),
      paidAt: parsed?.data?.paid_at || null,
      rawStatus: txStatus || 'unknown',
      httpStatus: res.status,
      error: res.ok && parsed?.status ? null : parsed?.message || `Paystack verify HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      provider: 'paystack',
      mode: cfg.mode,
      ok: false,
      status: 'FAILED',
      providerReference: reference,
      amountMinor: 0,
      currency: 'NGN',
      rawStatus: 'network_error',
      httpStatus: null,
      error: err instanceof Error ? err.message : 'Paystack verify network error.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// OPAY: Configurable Official Merchant Base URL (Test & Live)
// ---------------------------------------------------------------------------

export function signOpayHmacSha512(payloadOrRaw: Record<string, unknown> | string, secretKey: string): string {
  const serialized = typeof payloadOrRaw === 'string' ? payloadOrRaw : canonicalJsonString(payloadOrRaw);
  return crypto.createHmac('sha512', secretKey).update(serialized, 'utf8').digest('hex');
}

export function verifyOpayCallbackSignature(
  params: {
    rawBody: string;
    parsedBody: Record<string, unknown>;
    signatureHeader?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const cfg = getOpayConfig(env);
  if (!cfg.configured) return false;

  // Support both OPay's { payload, sha512 } callback envelope and header-based HMAC-SHA512 signatures
  if (typeof params.parsedBody.sha512 === 'string' && params.parsedBody.payload && typeof params.parsedBody.payload === 'object') {
    const payloadObj = params.parsedBody.payload as Record<string, unknown>;
    const sigFromEnvelope = params.parsedBody.sha512;
    const expectedCanonical = signOpayHmacSha512(payloadObj, cfg.secretKey);
    const expectedRawPayload = signOpayHmacSha512(JSON.stringify(payloadObj), cfg.secretKey);
    if (timingSafeHexEqual(sigFromEnvelope, expectedCanonical) || timingSafeHexEqual(sigFromEnvelope, expectedRawPayload)) {
      return true;
    }
  }

  const headerSig = (params.signatureHeader || '').replace(/^Bearer\s+/i, '').trim();
  if (headerSig) {
    const expectedRaw = signOpayHmacSha512(params.rawBody, cfg.secretKey);
    const expectedCanonical = signOpayHmacSha512(params.parsedBody, cfg.secretKey);
    return timingSafeHexEqual(headerSig, expectedRaw) || timingSafeHexEqual(headerSig, expectedCanonical);
  }

  return false;
}

export async function initializeOpayCashier(
  params: {
    reference: string;
    amountMinor: number;
    currency: string;
    country?: string;
    returnUrl: string;
    callbackUrl: string;
    cancelUrl?: string;
    productName: string;
    productDescription: string;
    userEmail?: string;
    userName?: string;
    userId?: string;
  },
  opts?: PaymentCallOptions
): Promise<ProviderCheckoutInitResult> {
  const cfg = getOpayConfig(opts?.env);
  if (!cfg.configured) {
    return {
      provider: 'opay',
      mode: cfg.mode,
      gatewayMode: 'sandbox_unconfigured',
      ok: false,
      providerReference: params.reference,
      checkoutUrl: null,
      httpStatus: null,
      error: `OPAY_NOT_CONFIGURED: Set OPAY_${cfg.mode.toUpperCase()}_MERCHANT_ID, OPAY_${cfg.mode.toUpperCase()}_PUBLIC_KEY, and OPAY_${cfg.mode.toUpperCase()}_SECRET_KEY in server secrets.`,
    };
  }

  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  metrics.increment('payment_init_total');

  const requestBody: Record<string, unknown> = {
    country: params.country || 'NG',
    reference: params.reference,
    amount: {
      total: Math.round(params.amountMinor),
      currency: params.currency || 'NGN',
    },
    returnUrl: params.returnUrl,
    callbackUrl: params.callbackUrl,
    cancelUrl: params.cancelUrl || params.returnUrl,
    expireAt: 30,
    product: {
      name: params.productName.slice(0, 120),
      description: params.productDescription.slice(0, 240),
    },
    userInfo: {
      userEmail: params.userEmail || '',
      userId: params.userId || '',
      userName: params.userName || '',
    },
  };

  try {
    const res = await fetchFn(`${cfg.baseUrl}/api/v1/international/cashier/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.publicKey}`,
        MerchantId: cfg.merchantId,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    const parsed = (await res.json().catch(() => null)) as {
      code?: string;
      message?: string;
      data?: { reference?: string; orderNo?: string; cashierUrl?: string; status?: string };
    } | null;

    const ok = Boolean(res.ok && parsed?.code === '00000' && parsed?.data?.cashierUrl);
    logger.info('OPay cashier create completed', {
      provider: 'opay',
      mode: cfg.mode,
      reference: params.reference,
      http_status: res.status,
      ok,
      opay_code: parsed?.code,
    });

    return {
      provider: 'opay',
      mode: cfg.mode,
      gatewayMode: 'live_api',
      ok,
      providerReference: parsed?.data?.reference || params.reference,
      checkoutUrl: parsed?.data?.cashierUrl || null,
      orderNo: parsed?.data?.orderNo || null,
      httpStatus: res.status,
      error: ok ? null : parsed?.message || `OPay HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      provider: 'opay',
      mode: cfg.mode,
      gatewayMode: 'live_api',
      ok: false,
      providerReference: params.reference,
      checkoutUrl: null,
      httpStatus: null,
      error: err instanceof Error ? err.message : 'OPay cashier create network error.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function queryOpayCashierStatus(
  params: { reference: string; country?: string },
  opts?: PaymentCallOptions
): Promise<ProviderVerificationResult> {
  const cfg = getOpayConfig(opts?.env);
  if (!cfg.configured) {
    return {
      provider: 'opay',
      mode: cfg.mode,
      ok: false,
      status: 'UNCONFIGURED',
      providerReference: params.reference,
      amountMinor: 0,
      currency: 'NGN',
      rawStatus: 'unconfigured',
      httpStatus: null,
      error: `OPAY_NOT_CONFIGURED: Set OPAY_${cfg.mode.toUpperCase()}_MERCHANT_ID and OPAY_${cfg.mode.toUpperCase()}_SECRET_KEY in server secrets.`,
    };
  }

  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  metrics.increment('payment_verify_total');

  const payload = {
    country: params.country || 'NG',
    reference: params.reference,
  };
  const bodyStr = canonicalJsonString(payload);
  const signature = signOpayHmacSha512(bodyStr, cfg.secretKey);

  try {
    const res = await fetchFn(`${cfg.baseUrl}/api/v1/international/cashier/status`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${signature}`,
        MerchantId: cfg.merchantId,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: bodyStr,
      signal: controller.signal,
    });

    const parsed = (await res.json().catch(() => null)) as {
      code?: string;
      message?: string;
      data?: {
        reference?: string;
        orderNo?: string;
        status?: string;
        amount?: { total?: number; currency?: string } | number;
      };
    } | null;

    const rawStatus = String(parsed?.data?.status || '').toUpperCase();
    const mapped: ProviderVerificationResult['status'] =
      res.ok && parsed?.code === '00000' && rawStatus === 'SUCCESS'
        ? 'SUCCEEDED'
        : ['FAIL', 'FAILED', 'CLOSE', 'CLOSED'].includes(rawStatus)
        ? 'FAILED'
        : 'PENDING';

    const amtField = parsed?.data?.amount;
    const amountMinor =
      typeof amtField === 'object' && amtField !== null ? Number(amtField.total || 0) : Number(amtField || 0);
    const currency =
      typeof amtField === 'object' && amtField !== null && amtField.currency
        ? String(amtField.currency).toUpperCase()
        : 'NGN';

    return {
      provider: 'opay',
      mode: cfg.mode,
      ok: res.ok && parsed?.code === '00000',
      status: mapped,
      providerReference: parsed?.data?.reference || params.reference,
      orderNo: parsed?.data?.orderNo || null,
      amountMinor,
      currency,
      rawStatus: rawStatus || 'UNKNOWN',
      httpStatus: res.status,
      error: res.ok && parsed?.code === '00000' ? null : parsed?.message || `OPay status HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      provider: 'opay',
      mode: cfg.mode,
      ok: false,
      status: 'FAILED',
      providerReference: params.reference,
      amountMinor: 0,
      currency: 'NGN',
      rawStatus: 'NETWORK_ERROR',
      httpStatus: null,
      error: err instanceof Error ? err.message : 'OPay status query network error.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function initializeProviderCheckout(
  params: {
    provider: PaymentProviderId;
    reference: string;
    amountMinor: number;
    currency: string;
    email: string;
    userName?: string;
    userId?: string;
    planName: string;
    subscriptionId: string;
    appBaseUrl: string;
  },
  opts?: PaymentCallOptions
): Promise<ProviderCheckoutInitResult> {
  const cleanBase = params.appBaseUrl.replace(/\/+$/, '');
  const returnUrl = `${cleanBase}/?tab=billing&payment_provider=${params.provider}&reference=${encodeURIComponent(params.reference)}`;

  if (params.provider === 'opay') {
    return initializeOpayCashier(
      {
        reference: params.reference,
        amountMinor: params.amountMinor,
        currency: params.currency,
        returnUrl,
        callbackUrl: `${cleanBase}/api/v1/webhooks/payments/opay`,
        cancelUrl: `${cleanBase}/?tab=billing&payment_status=cancelled`,
        productName: `Solar Performance Intelligence — ${params.planName}`,
        productDescription: `Subscription ${params.subscriptionId} (${params.planName})`,
        userEmail: params.email,
        userName: params.userName,
        userId: params.userId,
      },
      opts
    );
  }

  return initializePaystackTransaction(
    {
      email: params.email,
      amountMinor: params.amountMinor,
      currency: params.currency,
      reference: params.reference,
      callbackUrl: returnUrl,
      metadata: {
        subscription_id: params.subscriptionId,
        plan_name: params.planName,
        platform: 'Solar Performance Intelligence',
      },
    },
    opts
  );
}

export async function verifyProviderTransaction(
  provider: PaymentProviderId,
  reference: string,
  opts?: PaymentCallOptions
): Promise<ProviderVerificationResult> {
  if (provider === 'opay') {
    return queryOpayCashierStatus({ reference }, opts);
  }
  return verifyPaystackTransaction(reference, opts);
}
