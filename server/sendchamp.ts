import crypto from 'node:crypto';
import { db } from './db.ts';
import { logger, metrics } from './observability.ts';

export const SENDCHAMP_DEFAULT_BASE_URL = 'https://api.sendchamp.com/api/v1';

const ALLOWED_SENDCHAMP_HOSTS = new Set(['api.sendchamp.com', 'sandbox-api.sendchamp.com']);

export type SendchampSmsRoute = 'dnd' | 'non_dnd' | 'international';
export type SendchampOtpChannel = 'sms' | 'whatsapp' | 'email' | 'voice';
export type SendchampDeliveryChannel =
  | 'sms'
  | 'email'
  | 'whatsapp_text'
  | 'whatsapp_template'
  | 'otp_create'
  | 'otp_confirm';

export interface SendchampConfig {
  configured: boolean;
  apiKey: string;
  baseUrl: string;
  smsSenderName: string;
  smsRoute: SendchampSmsRoute;
  emailFromAddress: string;
  emailFromName: string;
  whatsappSender: string;
  otpSender: string;
}

export interface SendchampDispatchContext {
  tenantId?: string | null;
  actorUserId?: string | null;
  relatedResourceType?: string | null;
  relatedResourceId?: string | null;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface SendchampResult<T = Record<string, unknown>> {
  ok: boolean;
  status: 'SENT' | 'DELIVERED' | 'FAILED' | 'SIMULATED_UNCONFIGURED';
  deliveryId: string;
  endpoint: string;
  httpStatus: number | null;
  providerReference: string | null;
  data: T | null;
  error: string | null;
}

export function resolveSendchampBaseUrl(rawUrl?: string): string {
  const candidate = (rawUrl || SENDCHAMP_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('SENDCHAMP_INVALID_BASE_URL: Base URL must be a valid HTTPS Sendchamp API endpoint.');
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_SENDCHAMP_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `SENDCHAMP_DISALLOWED_HOST: Only https://api.sendchamp.com/api/v1 or https://sandbox-api.sendchamp.com/api/v1 are permitted.`
    );
  }
  return candidate;
}

export function getSendchampConfig(env: NodeJS.ProcessEnv = process.env): SendchampConfig {
  const apiKey = (env.SENDCHAMP_PUBLIC_KEY || '').trim();
  const rawRoute = (env.SENDCHAMP_SMS_ROUTE || 'dnd').trim().toLowerCase();
  const smsRoute: SendchampSmsRoute =
    rawRoute === 'non_dnd' || rawRoute === 'international' ? rawRoute : 'dnd';
  const smsSenderName = (env.SENDCHAMP_SMS_SENDER_NAME || 'Sendchamp').trim().slice(0, 11) || 'Sendchamp';
  const baseUrl = resolveSendchampBaseUrl(env.SENDCHAMP_BASE_URL || SENDCHAMP_DEFAULT_BASE_URL);

  return {
    configured: apiKey.length >= 12,
    apiKey,
    baseUrl,
    smsSenderName,
    smsRoute,
    emailFromAddress: (env.SENDCHAMP_EMAIL_FROM_ADDRESS || 'noreply@solarperformance.io').trim(),
    emailFromName: (env.SENDCHAMP_EMAIL_FROM_NAME || 'Solar Performance Intelligence').trim(),
    whatsappSender: normalizeSendchampPhone(env.SENDCHAMP_WHATSAPP_SENDER || '') || '',
    otpSender: (env.SENDCHAMP_OTP_SENDER || smsSenderName || 'Sendchamp').trim().slice(0, 11),
  };
}

export function isSendchampConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return getSendchampConfig(env).configured;
}

export function getSendchampStatusSummary(env: NodeJS.ProcessEnv = process.env) {
  const cfg = getSendchampConfig(env);
  return {
    provider: 'sendchamp',
    configured: cfg.configured,
    base_url: cfg.baseUrl,
    endpoints: {
      sms: `${cfg.baseUrl}/sms/send`,
      email: `${cfg.baseUrl}/email/send`,
      whatsapp_text: `${cfg.baseUrl}/whatsapp/message/send`,
      whatsapp_template: `${cfg.baseUrl}/whatsapp/message/send`,
      otp_create: `${cfg.baseUrl}/verification/create`,
      otp_confirm: `${cfg.baseUrl}/verification/confirm`,
    },
    channels: {
      sms: {
        ready: cfg.configured,
        sender_name: cfg.smsSenderName,
        route: cfg.smsRoute,
      },
      email: {
        ready: cfg.configured && isValidEmail(cfg.emailFromAddress),
        from_address: cfg.emailFromAddress,
        from_name: cfg.emailFromName,
      },
      whatsapp: {
        ready: cfg.configured && Boolean(cfg.whatsappSender),
        sender_configured: Boolean(cfg.whatsappSender),
        sender_masked: cfg.whatsappSender
          ? `${cfg.whatsappSender.slice(0, 4)}****${cfg.whatsappSender.slice(-3)}`
          : null,
      },
      otp: {
        ready: cfg.configured,
        sender: cfg.otpSender,
      },
    },
  };
}

/**
 * Sendchamp expects international phone numbers as digits without a leading "+" (e.g. "2348055372961").
 */
export function normalizeSendchampPhone(phone: string): string | null {
  const cleaned = String(phone || '').replace(/[\s()-]/g, '');
  if (!cleaned) return null;
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return cleaned.slice(1);
  }
  if (/^0[789]\d{9}$/.test(cleaned)) {
    return `234${cleaned.slice(1)}`;
  }
  if (/^[1-9]\d{7,14}$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

export function isValidEmail(email: string): boolean {
  const trimmed = String(email || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed) && trimmed.length <= 254;
}

export function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function recordMessagingDelivery(params: {
  id: string;
  tenantId?: string | null;
  actorUserId?: string | null;
  channel: SendchampDeliveryChannel;
  endpoint: string;
  recipient: string;
  subjectOrTemplate?: string | null;
  status: 'SENT' | 'DELIVERED' | 'FAILED' | 'SIMULATED_UNCONFIGURED';
  providerReference?: string | null;
  httpStatus?: number | null;
  errorMessage?: string | null;
  relatedResourceType?: string | null;
  relatedResourceId?: string | null;
}): void {
  try {
    db.prepare(
      `INSERT INTO messaging_deliveries (
        id, tenant_id, actor_user_id, provider, channel, endpoint, recipient, subject_or_template,
        status, provider_reference, http_status, error_message, related_resource_type, related_resource_id, created_at
      ) VALUES (?, ?, ?, 'sendchamp', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.id,
      params.tenantId || null,
      params.actorUserId || null,
      params.channel,
      params.endpoint,
      params.recipient,
      params.subjectOrTemplate || null,
      params.status,
      params.providerReference || null,
      params.httpStatus ?? null,
      params.errorMessage ? params.errorMessage.slice(0, 500) : null,
      params.relatedResourceType || null,
      params.relatedResourceId || null,
      new Date().toISOString()
    );
  } catch (err) {
    logger.error('Failed to persist messaging_deliveries audit record', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function extractProviderReference(body: Record<string, unknown> | null): string | null {
  if (!body) return null;
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
  const candidates = [data.reference, data.id, data.business_id, data.uid, body.reference];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

async function postToSendchamp<T = Record<string, unknown>>(params: {
  channel: SendchampDeliveryChannel;
  endpoint: string;
  recipient: string;
  subjectOrTemplate?: string | null;
  payload: Record<string, unknown>;
  ctx?: SendchampDispatchContext;
}): Promise<SendchampResult<T>> {
  const deliveryId = `msgd_${crypto.randomUUID().slice(0, 12)}`;
  const cfg = getSendchampConfig(params.ctx?.env);

  if (!cfg.configured) {
    recordMessagingDelivery({
      id: deliveryId,
      tenantId: params.ctx?.tenantId,
      actorUserId: params.ctx?.actorUserId,
      channel: params.channel,
      endpoint: params.endpoint,
      recipient: params.recipient,
      subjectOrTemplate: params.subjectOrTemplate,
      status: 'SIMULATED_UNCONFIGURED',
      providerReference: `sim_${deliveryId}`,
      httpStatus: null,
      errorMessage: 'SENDCHAMP_PUBLIC_KEY is not configured on the server.',
      relatedResourceType: params.ctx?.relatedResourceType,
      relatedResourceId: params.ctx?.relatedResourceId,
    });
    return {
      ok: false,
      status: 'SIMULATED_UNCONFIGURED',
      deliveryId,
      endpoint: params.endpoint,
      httpStatus: null,
      providerReference: null,
      data: null,
      error: 'SENDCHAMP_NOT_CONFIGURED: Set SENDCHAMP_PUBLIC_KEY in server environment secrets to enable live Sendchamp delivery.',
    };
  }

  const fetchFn = params.ctx?.fetchImpl || globalThis.fetch;
  const url = `${cfg.baseUrl}${params.endpoint}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  metrics.increment('sendchamp_requests_total');

  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(params.payload),
      signal: controller.signal,
    });

    let parsedBody: Record<string, unknown> | null = null;
    try {
      parsedBody = (await response.json()) as Record<string, unknown>;
    } catch {
      parsedBody = null;
    }

    const providerStatus = String(parsedBody?.status || '').toLowerCase();
    const isSuccess = response.ok && providerStatus !== 'error' && providerStatus !== 'failed';
    const providerReference = extractProviderReference(parsedBody);
    const errorMessage = isSuccess
      ? null
      : String(parsedBody?.message || parsedBody?.error || `Sendchamp HTTP ${response.status}`);

    if (!isSuccess) {
      metrics.increment('sendchamp_failures_total');
    }

    recordMessagingDelivery({
      id: deliveryId,
      tenantId: params.ctx?.tenantId,
      actorUserId: params.ctx?.actorUserId,
      channel: params.channel,
      endpoint: params.endpoint,
      recipient: params.recipient,
      subjectOrTemplate: params.subjectOrTemplate,
      status: isSuccess ? 'SENT' : 'FAILED',
      providerReference,
      httpStatus: response.status,
      errorMessage,
      relatedResourceType: params.ctx?.relatedResourceType,
      relatedResourceId: params.ctx?.relatedResourceId,
    });

    logger.info('Sendchamp API call completed', {
      delivery_id: deliveryId,
      channel: params.channel,
      endpoint: params.endpoint,
      http_status: response.status,
      ok: isSuccess,
      provider_reference: providerReference,
    });

    return {
      ok: isSuccess,
      status: isSuccess ? 'SENT' : 'FAILED',
      deliveryId,
      endpoint: params.endpoint,
      httpStatus: response.status,
      providerReference,
      data: (parsedBody?.data as T) ?? (parsedBody as T),
      error: errorMessage,
    };
  } catch (err) {
    metrics.increment('sendchamp_failures_total');
    const errorMessage = err instanceof Error ? err.message : 'Sendchamp network request failed.';
    recordMessagingDelivery({
      id: deliveryId,
      tenantId: params.ctx?.tenantId,
      actorUserId: params.ctx?.actorUserId,
      channel: params.channel,
      endpoint: params.endpoint,
      recipient: params.recipient,
      subjectOrTemplate: params.subjectOrTemplate,
      status: 'FAILED',
      providerReference: null,
      httpStatus: null,
      errorMessage,
      relatedResourceType: params.ctx?.relatedResourceType,
      relatedResourceId: params.ctx?.relatedResourceId,
    });

    logger.warn('Sendchamp API call failed', {
      delivery_id: deliveryId,
      channel: params.channel,
      endpoint: params.endpoint,
      error: errorMessage,
    });

    return {
      ok: false,
      status: 'FAILED',
      deliveryId,
      endpoint: params.endpoint,
      httpStatus: null,
      providerReference: null,
      data: null,
      error: errorMessage,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 1. SMS: POST /sms/send
 */
export async function sendSms(
  params: {
    to: string | string[];
    message: string;
    senderName?: string;
    route?: SendchampSmsRoute;
  },
  ctx?: SendchampDispatchContext
): Promise<SendchampResult> {
  const cfg = getSendchampConfig(ctx?.env);
  const rawList = Array.isArray(params.to) ? params.to : [params.to];
  const normalizedList = rawList.map(normalizeSendchampPhone).filter((v): v is string => Boolean(v));

  if (normalizedList.length === 0) {
    throw new Error('INVALID_PHONE: Provide at least one valid international phone number for SMS delivery.');
  }
  const message = String(params.message || '').trim();
  if (!message || message.length > 1600) {
    throw new Error('INVALID_SMS_MESSAGE: Message must be between 1 and 1600 characters.');
  }

  return postToSendchamp({
    channel: 'sms',
    endpoint: '/sms/send',
    recipient: normalizedList.join(','),
    subjectOrTemplate: params.senderName || cfg.smsSenderName,
    payload: {
      to: normalizedList,
      message,
      sender_name: (params.senderName || cfg.smsSenderName).trim().slice(0, 11),
      route: params.route || cfg.smsRoute,
    },
    ctx,
  });
}

/**
 * 2. Email: POST /email/send
 */
export async function sendEmail(
  params: {
    to: Array<{ email: string; name?: string }> | { email: string; name?: string };
    subject: string;
    body: string;
    bodyType?: 'text/html' | 'text/plain';
    from?: { email: string; name?: string };
  },
  ctx?: SendchampDispatchContext
): Promise<SendchampResult> {
  const cfg = getSendchampConfig(ctx?.env);
  const list = Array.isArray(params.to) ? params.to : [params.to];
  const recipients = list
    .map((r) => ({
      email: String(r.email || '').trim().toLowerCase(),
      name: String(r.name || r.email || '').trim().slice(0, 120),
    }))
    .filter((r) => isValidEmail(r.email));

  if (recipients.length === 0) {
    throw new Error('INVALID_EMAIL: Provide at least one valid recipient email address.');
  }
  const subject = String(params.subject || '').trim();
  if (!subject || subject.length > 200) {
    throw new Error('INVALID_EMAIL_SUBJECT: Subject must be between 1 and 200 characters.');
  }
  const body = String(params.body || '').trim();
  if (!body) {
    throw new Error('INVALID_EMAIL_BODY: Email body cannot be empty.');
  }

  const fromEmail = params.from?.email?.trim() || cfg.emailFromAddress;
  const fromName = params.from?.name?.trim() || cfg.emailFromName;

  return postToSendchamp({
    channel: 'email',
    endpoint: '/email/send',
    recipient: recipients.map((r) => r.email).join(','),
    subjectOrTemplate: subject,
    payload: {
      subject,
      to: recipients,
      from: {
        email: fromEmail,
        name: fromName,
      },
      message_body: {
        type: params.bodyType || 'text/html',
        value: body,
      },
    },
    ctx,
  });
}

/**
 * 3. WhatsApp Text: POST /whatsapp/message/send (type: "text")
 */
export async function sendWhatsAppText(
  params: {
    recipient: string;
    message: string;
    sender?: string;
  },
  ctx?: SendchampDispatchContext
): Promise<SendchampResult> {
  const cfg = getSendchampConfig(ctx?.env);
  const recipient = normalizeSendchampPhone(params.recipient);
  const sender = normalizeSendchampPhone(params.sender || cfg.whatsappSender);
  const message = String(params.message || '').trim();

  if (!recipient) {
    throw new Error('INVALID_WHATSAPP_RECIPIENT: Provide a valid international WhatsApp phone number.');
  }
  if (!sender) {
    throw new Error(
      'WHATSAPP_SENDER_UNCONFIGURED: Configure SENDCHAMP_WHATSAPP_SENDER with your activated Sendchamp WhatsApp number.'
    );
  }
  if (!message || message.length > 4096) {
    throw new Error('INVALID_WHATSAPP_MESSAGE: WhatsApp message must be between 1 and 4096 characters.');
  }

  return postToSendchamp({
    channel: 'whatsapp_text',
    endpoint: '/whatsapp/message/send',
    recipient,
    subjectOrTemplate: 'whatsapp_text',
    payload: {
      sender,
      recipient,
      message,
      type: 'text',
    },
    ctx,
  });
}

/**
 * 4. WhatsApp Template: POST /whatsapp/message/send (type: "template")
 */
export async function sendWhatsAppTemplate(
  params: {
    recipient: string;
    templateCode: string;
    customData?: Record<string, unknown>;
    sender?: string;
  },
  ctx?: SendchampDispatchContext
): Promise<SendchampResult> {
  const cfg = getSendchampConfig(ctx?.env);
  const recipient = normalizeSendchampPhone(params.recipient);
  const sender = normalizeSendchampPhone(params.sender || cfg.whatsappSender);
  const templateCode = String(params.templateCode || '').trim();

  if (!recipient) {
    throw new Error('INVALID_WHATSAPP_RECIPIENT: Provide a valid international WhatsApp phone number.');
  }
  if (!sender) {
    throw new Error(
      'WHATSAPP_SENDER_UNCONFIGURED: Configure SENDCHAMP_WHATSAPP_SENDER with your activated Sendchamp WhatsApp number.'
    );
  }
  if (!templateCode || templateCode.length > 128) {
    throw new Error('INVALID_WHATSAPP_TEMPLATE: A valid Sendchamp WhatsApp template_code is required.');
  }

  return postToSendchamp({
    channel: 'whatsapp_template',
    endpoint: '/whatsapp/message/send',
    recipient,
    subjectOrTemplate: templateCode,
    payload: {
      sender,
      recipient,
      type: 'template',
      template_code: templateCode,
      custom_data: params.customData || {},
    },
    ctx,
  });
}

/**
 * 5. OTP Verification Create: POST /verification/create
 */
export async function createOtpVerification(
  params: {
    channel: SendchampOtpChannel;
    customerMobileNumber?: string;
    customerEmailAddress?: string;
    tokenType?: 'numeric' | 'alphanumeric';
    tokenLength?: number;
    expirationMinutes?: number;
    sender?: string;
    metaData?: Record<string, unknown>;
  },
  ctx?: SendchampDispatchContext
): Promise<SendchampResult<{ reference?: string; channel?: string; status?: string }>> {
  const cfg = getSendchampConfig(ctx?.env);
  const channel = params.channel;

  const mobile = params.customerMobileNumber ? normalizeSendchampPhone(params.customerMobileNumber) : null;
  const email = params.customerEmailAddress ? params.customerEmailAddress.trim().toLowerCase() : null;

  if (channel === 'email') {
    if (!email || !isValidEmail(email)) {
      throw new Error('INVALID_OTP_EMAIL: A valid customer_email_address is required for email OTP verification.');
    }
  } else if (!mobile) {
    throw new Error(`INVALID_OTP_PHONE: A valid customer_mobile_number is required for ${channel} OTP verification.`);
  }

  const tokenLength = Math.min(10, Math.max(4, Math.floor(params.tokenLength ?? 6)));
  const expirationMinutes = Math.min(60, Math.max(1, Math.floor(params.expirationMinutes ?? 10)));
  const sender =
    params.sender ||
    (channel === 'whatsapp' && cfg.whatsappSender ? cfg.whatsappSender : cfg.otpSender);

  const payload: Record<string, unknown> = {
    channel,
    token_type: params.tokenType || 'numeric',
    sender,
    token_length: tokenLength,
    expiration_time: expirationMinutes,
    meta_data: params.metaData || { platform: 'Solar Performance Intelligence' },
  };
  if (mobile) payload.customer_mobile_number = mobile;
  if (email) payload.customer_email_address = email;

  return postToSendchamp<{ reference?: string; channel?: string; status?: string }>({
    channel: 'otp_create',
    endpoint: '/verification/create',
    recipient: channel === 'email' ? email! : mobile!,
    subjectOrTemplate: `otp:${channel}`,
    payload,
    ctx,
  });
}

/**
 * 6. OTP Verification Confirm: POST /verification/confirm
 */
export async function confirmOtpVerification(
  params: {
    verificationCode: string;
    verificationReference: string;
  },
  ctx?: SendchampDispatchContext
): Promise<SendchampResult<{ status?: string; reference?: string }>> {
  const code = String(params.verificationCode || '').trim();
  const reference = String(params.verificationReference || '').trim();
  if (!code || !reference) {
    throw new Error('INVALID_OTP_CONFIRM: verification_code and verification_reference are required.');
  }

  return postToSendchamp<{ status?: string; reference?: string }>({
    channel: 'otp_confirm',
    endpoint: '/verification/confirm',
    recipient: reference,
    subjectOrTemplate: 'otp_confirm',
    payload: {
      verification_code: code,
      verification_reference: reference,
    },
    ctx,
  });
}

/**
 * Transactional HTML Email Helpers (all interpolated inputs escaped via escapeHtml)
 */
export function buildTransactionalEmailHtml(params: {
  heading: string;
  greeting?: string;
  bodyParagraphs: string[];
  highlightCode?: string;
  footerNote?: string;
}): string {
  const paragraphs = params.bodyParagraphs
    .map((p) => `<p style="margin:0 0 12px;color:#1e293b;line-height:1.55;">${escapeHtml(p)}</p>`)
    .join('');

  const codeBlock = params.highlightCode
    ? `<div style="margin:20px 0;padding:14px 18px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;font-family:monospace;font-size:20px;font-weight:700;letter-spacing:2px;color:#0f172a;text-align:center;">${escapeHtml(params.highlightCode)}</div>`
    : '';

  return [
    '<div style="font-family:Inter,system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;">',
    '<div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#d97706;margin-bottom:8px;">Solar Performance Intelligence · LYRA</div>',
    `<h2 style="margin:0 0 14px;font-size:20px;color:#0f172a;">${escapeHtml(params.heading)}</h2>`,
    params.greeting ? `<p style="margin:0 0 12px;color:#334155;">${escapeHtml(params.greeting)}</p>` : '',
    paragraphs,
    codeBlock,
    `<p style="margin:20px 0 0;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:12px;">${escapeHtml(
      params.footerNote || 'If you did not request this message, you can safely ignore it.'
    )}</p>`,
    '</div>',
  ].join('');
}

export function listMessagingDeliveries(options?: { tenantId?: string | null; limit?: number }) {
  const limit = Math.min(200, Math.max(1, options?.limit ?? 50));
  if (options?.tenantId) {
    return db
      .prepare(
        `SELECT * FROM messaging_deliveries
         WHERE tenant_id = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(options.tenantId, limit);
  }
  return db
    .prepare(
      `SELECT * FROM messaging_deliveries
       ORDER BY created_at DESC LIMIT ?`
    )
    .all(limit);
}
