import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import { isProduction } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import { logger } from './observability.ts';
import { ingestAdapterTelemetry } from './telemetryAdapters.ts';

const MAX_MQTT_PAYLOAD_BYTES = 64 * 1024;

export type MqttConnectionState = 'unconfigured' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';

interface MqttRuntimeState {
  connectionState: MqttConnectionState;
  configured: boolean;
  brokerUrlRedacted: string | null;
  clientId: string;
  subscribedTopics: Set<string>;
  messagesReceived: number;
  messagesIngested: number;
  messagesDeduplicated: number;
  messagesRejected: number;
  commandsPublished: number;
  lastConnectedAt: string | null;
  lastMessageAt: string | null;
  lastError: string | null;
}

const runtimeState: MqttRuntimeState = {
  connectionState: 'unconfigured',
  configured: false,
  brokerUrlRedacted: null,
  clientId: process.env.MQTT_CLIENT_ID?.trim() || 'solar-perf-intel-broker',
  subscribedTopics: new Set<string>(),
  messagesReceived: 0,
  messagesIngested: 0,
  messagesDeduplicated: 0,
  messagesRejected: 0,
  commandsPublished: 0,
  lastConnectedAt: null,
  lastMessageAt: null,
  lastError: null,
};

let activeClient: MqttClient | null = null;
let subscriptionSyncTimer: NodeJS.Timeout | null = null;

function isBlockedMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'metadata.google.internal' ||
    lower === 'metadata' ||
    lower === '169.254.169.254' ||
    lower.startsWith('169.254.') ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }
  return false;
}

export function validateMqttBrokerUrl(rawUrl: string): { ok: true; url: URL; redacted: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'MQTT_BROKER_URL is empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'MQTT_BROKER_URL is not a valid URL.' };
  }

  const allowedProtocols = isProduction() ? ['mqtts:', 'wss:'] : ['mqtts:', 'wss:', 'mqtt:', 'ws:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    return {
      ok: false,
      error: isProduction()
        ? `Plaintext MQTT protocol "${parsed.protocol}" is blocked in production; use mqtts:// or wss://.`
        : `Unsupported MQTT protocol "${parsed.protocol}". Use mqtts://, wss://, mqtt://, or ws://.`,
    };
  }

  if (!parsed.hostname || isBlockedMetadataHost(parsed.hostname)) {
    return { ok: false, error: `MQTT broker hostname "${parsed.hostname || 'unknown'}" is not allowed.` };
  }

  const redacted = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  return { ok: true, url: parsed, redacted };
}

export function validateMqttTopicName(topic: string): boolean {
  if (!topic || topic.length > 256) return false;
  if (topic.includes('#') || topic.includes('+') || /[\r\n\0]/.test(topic)) return false;
  return true;
}

export function isMqttBrokerConfigured(): boolean {
  const raw = process.env.MQTT_BROKER_URL?.trim();
  if (!raw) return false;
  return validateMqttBrokerUrl(raw).ok;
}

export function isMqttBrokerConnected(): boolean {
  return Boolean(activeClient && activeClient.connected && runtimeState.connectionState === 'connected');
}

export function handleIncomingMqttMessage(
  topic: string,
  payloadInput: Buffer | string
): {
  ok: boolean;
  integration_id?: string;
  quality_flag?: string;
  alerts_raised?: string[];
  duplicate?: boolean;
  error?: string;
} {
  runtimeState.messagesReceived += 1;
  runtimeState.lastMessageAt = new Date().toISOString();

  const rawBuffer = Buffer.isBuffer(payloadInput) ? payloadInput : Buffer.from(String(payloadInput), 'utf8');
  if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_MQTT_PAYLOAD_BYTES) {
    runtimeState.messagesRejected += 1;
    runtimeState.lastError = `Payload size ${rawBuffer.byteLength} bytes exceeds bounds on topic ${topic}`;
    return { ok: false, error: 'MQTT_PAYLOAD_SIZE_INVALID' };
  }

  const integration = db
    .prepare(
      `SELECT id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl, credential_fingerprint, status
       FROM telemetry_integrations
       WHERE mqtt_topic_acl = ? AND status != 'paused'`
    )
    .get(topic) as
    | {
        id: string;
        tenant_id: string;
        installation_id: string;
        adapter_type: string;
        device_serial: string;
        mqtt_topic_acl: string;
        credential_fingerprint: string;
        status: string;
      }
    | undefined;

  if (!integration) {
    runtimeState.messagesRejected += 1;
    runtimeState.lastError = `Unregistered or paused MQTT topic "${topic}"`;
    logger.warn('MQTT_MESSAGE_TOPIC_UNMATCHED', { topic });
    return { ok: false, error: 'MQTT_TOPIC_UNMATCHED' };
  }

  let parsedPayload: Record<string, unknown>;
  try {
    const decoded = JSON.parse(rawBuffer.toString('utf8')) as unknown;
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('JSON root must be an object');
    }
    parsedPayload = decoded as Record<string, unknown>;
  } catch (err) {
    runtimeState.messagesRejected += 1;
    runtimeState.lastError = `Malformed JSON on topic "${topic}"`;
    recordAuditEvent({
      tenant_id: integration.tenant_id,
      actor_user_id: 'system-mqtt-broker',
      actor_role: 'platform_admin',
      action: 'MQTT_INGEST_MALFORMED_PAYLOAD',
      resource_type: 'telemetry_integration',
      resource_id: integration.id,
      details: { topic, error: err instanceof Error ? err.message : 'invalid_json' },
    });
    return { ok: false, error: 'MQTT_PAYLOAD_INVALID_JSON' };
  }

  try {
    const result = ingestAdapterTelemetry({
      tenantId: integration.tenant_id,
      actorUserId: 'system-mqtt-broker',
      actorRole: 'platform_admin',
      integrationId: integration.id,
      topic,
      credentialFingerprint: integration.credential_fingerprint,
      rawPayload: parsedPayload,
    });
    if (result.duplicate) {
      runtimeState.messagesDeduplicated += 1;
    } else {
      runtimeState.messagesIngested += 1;
    }
    runtimeState.lastError = null;
    return {
      ok: true,
      integration_id: integration.id,
      quality_flag: result.quality_flag,
      alerts_raised: result.alerts_raised,
      duplicate: result.duplicate,
    };
  } catch (err) {
    runtimeState.messagesRejected += 1;
    const message = err instanceof Error ? err.message : 'MQTT ingestion error';
    runtimeState.lastError = message;
    return { ok: false, error: message };
  }
}

export function getDesiredMqttTopics(): string[] {
  const rows = db
    .prepare(
      `SELECT mqtt_topic_acl
       FROM telemetry_integrations
       WHERE status != 'paused' AND mqtt_topic_acl IS NOT NULL AND TRIM(mqtt_topic_acl) != ''`
    )
    .all() as Array<{ mqtt_topic_acl: string }>;
  return rows.map((r) => r.mqtt_topic_acl.trim()).filter(validateMqttTopicName);
}

export function refreshMqttSubscriptions(): { desired: number; subscribed: string[] } {
  const desired = new Set(getDesiredMqttTopics());

  if (!activeClient || !activeClient.connected) {
    return { desired: desired.size, subscribed: Array.from(runtimeState.subscribedTopics) };
  }

  for (const topic of desired) {
    if (!runtimeState.subscribedTopics.has(topic)) {
      activeClient.subscribe(topic, { qos: 1 }, (err) => {
        if (err) {
          runtimeState.lastError = `Subscribe failed for ${topic}: ${err.message}`;
          logger.warn('MQTT_SUBSCRIBE_FAILED', { topic, error: err.message });
        } else {
          runtimeState.subscribedTopics.add(topic);
        }
      });
    }
  }

  for (const existing of Array.from(runtimeState.subscribedTopics)) {
    if (!desired.has(existing)) {
      activeClient.unsubscribe(existing, (err) => {
        if (!err) {
          runtimeState.subscribedTopics.delete(existing);
        }
      });
    }
  }

  return { desired: desired.size, subscribed: Array.from(runtimeState.subscribedTopics) };
}

export interface MqttPublishResult {
  ok: boolean;
  unconfigured?: boolean;
  topic: string;
  latencyMs: number;
  error?: string;
}

export async function publishMqttCommand(
  topic: string,
  payload: Record<string, unknown>,
  opts?: { qos?: 0 | 1 | 2; retain?: boolean; timeoutMs?: number }
): Promise<MqttPublishResult> {
  const startedAt = Date.now();
  if (!validateMqttTopicName(topic)) {
    return {
      ok: false,
      topic,
      latencyMs: Date.now() - startedAt,
      error: `Invalid MQTT command topic "${topic}".`,
    };
  }

  if (!isMqttBrokerConfigured()) {
    return {
      ok: false,
      unconfigured: true,
      topic,
      latencyMs: Date.now() - startedAt,
      error: 'MQTT_BROKER_URL is not configured in server environment.',
    };
  }

  if (!activeClient || !activeClient.connected) {
    return {
      ok: false,
      unconfigured: false,
      topic,
      latencyMs: Date.now() - startedAt,
      error: `MQTT broker client is currently "${runtimeState.connectionState}" and cannot publish to "${topic}".`,
    };
  }

  const serialized = JSON.stringify(payload);
  const qos = opts?.qos ?? 1;
  const retain = Boolean(opts?.retain);
  const timeoutMs = opts?.timeoutMs ?? 6000;

  return await new Promise<MqttPublishResult>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        topic,
        latencyMs: Date.now() - startedAt,
        error: `MQTT publish ACK timed out after ${timeoutMs}ms on topic "${topic}".`,
      });
    }, timeoutMs);

    activeClient!.publish(topic, serialized, { qos, retain }, (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        runtimeState.lastError = err.message;
        resolve({
          ok: false,
          topic,
          latencyMs: Date.now() - startedAt,
          error: err.message,
        });
        return;
      }
      runtimeState.commandsPublished += 1;
      resolve({
        ok: true,
        topic,
        latencyMs: Date.now() - startedAt,
      });
    });
  });
}

export function startMqttBrokerClient(): void {
  if (process.env.SKIP_SERVER_LISTEN === 'true') {
    return;
  }
  const rawUrl = process.env.MQTT_BROKER_URL?.trim();
  if (!rawUrl) {
    runtimeState.configured = false;
    runtimeState.connectionState = 'unconfigured';
    runtimeState.brokerUrlRedacted = null;
    return;
  }

  const validation = validateMqttBrokerUrl(rawUrl);
  if (!validation.ok) {
    runtimeState.configured = false;
    runtimeState.connectionState = 'error';
    runtimeState.lastError = validation.error;
    logger.error('MQTT_BROKER_URL_INVALID', { error: validation.error });
    return;
  }

  if (activeClient) {
    return;
  }

  runtimeState.configured = true;
  runtimeState.brokerUrlRedacted = validation.redacted;
  runtimeState.connectionState = 'connecting';
  runtimeState.lastError = null;

  const clientId = `${process.env.MQTT_CLIENT_ID?.trim() || 'solar-perf-intel'}-${process.pid}`;
  runtimeState.clientId = clientId;

  const options: IClientOptions = {
    clientId,
    clean: true,
    reconnectPeriod: 10000,
    connectTimeout: 10000,
    keepalive: 45,
    rejectUnauthorized: process.env.MQTT_TLS_REJECT_UNAUTHORIZED !== 'false',
    will: {
      topic: `solar-perf-intel/broker/${clientId}/status`,
      payload: Buffer.from(JSON.stringify({ status: 'offline', clientId, reason: 'unexpected_disconnect' })),
      qos: 1,
      retain: true,
    },
  };

  if (process.env.MQTT_USERNAME?.trim()) {
    options.username = process.env.MQTT_USERNAME.trim();
  }
  if (process.env.MQTT_PASSWORD) {
    options.password = process.env.MQTT_PASSWORD;
  }

  const client = mqtt.connect(validation.url.toString(), options);
  activeClient = client;

  client.on('connect', () => {
    runtimeState.connectionState = 'connected';
    runtimeState.lastConnectedAt = new Date().toISOString();
    runtimeState.lastError = null;
    runtimeState.subscribedTopics.clear();
    refreshMqttSubscriptions();
    logger.info('MQTT_BROKER_CONNECTED', { broker: validation.redacted, clientId });
  });

  client.on('reconnect', () => {
    runtimeState.connectionState = 'reconnecting';
  });

  client.on('close', () => {
    if (runtimeState.connectionState !== 'unconfigured') {
      runtimeState.connectionState = 'disconnected';
    }
  });

  client.on('error', (err) => {
    runtimeState.connectionState = 'error';
    runtimeState.lastError = err.message;
    logger.warn('MQTT_BROKER_ERROR', { broker: validation.redacted, error: err.message });
  });

  client.on('message', (topic, message) => {
    handleIncomingMqttMessage(topic, message);
  });

  if (!subscriptionSyncTimer) {
    subscriptionSyncTimer = setInterval(() => {
      refreshMqttSubscriptions();
    }, 30000);
    subscriptionSyncTimer.unref();
  }
}

export function stopMqttBrokerClient(): void {
  if (subscriptionSyncTimer) {
    clearInterval(subscriptionSyncTimer);
    subscriptionSyncTimer = null;
  }
  if (activeClient) {
    try {
      activeClient.end(true);
    } catch {
      // ignore disconnect errors during shutdown
    }
    activeClient = null;
  }
  runtimeState.subscribedTopics.clear();
  runtimeState.connectionState = runtimeState.configured ? 'disconnected' : 'unconfigured';
}

export function reconnectMqttBroker(): { started: boolean; status: ReturnType<typeof getMqttBrokerStatus> } {
  stopMqttBrokerClient();
  if (isMqttBrokerConfigured()) {
    const prevSkip = process.env.SKIP_SERVER_LISTEN;
    if (prevSkip !== 'true') {
      startMqttBrokerClient();
    }
    return { started: prevSkip !== 'true', status: getMqttBrokerStatus() };
  }
  return { started: false, status: getMqttBrokerStatus() };
}

export function getMqttBrokerStatus(): {
  configured: boolean;
  connection_state: MqttConnectionState;
  broker_url: string | null;
  client_id: string;
  desired_topic_count: number;
  subscribed_topic_count: number;
  subscribed_topics: string[];
  messages_received: number;
  messages_ingested: number;
  messages_deduplicated: number;
  messages_rejected: number;
  commands_published: number;
  last_connected_at: string | null;
  last_message_at: string | null;
  last_error: string | null;
} {
  const desired = getDesiredMqttTopics();
  return {
    configured: isMqttBrokerConfigured(),
    connection_state: isMqttBrokerConfigured() ? runtimeState.connectionState : 'unconfigured',
    broker_url: runtimeState.brokerUrlRedacted,
    client_id: runtimeState.clientId,
    desired_topic_count: desired.length,
    subscribed_topic_count: runtimeState.subscribedTopics.size,
    subscribed_topics: Array.from(runtimeState.subscribedTopics).slice(0, 50),
    messages_received: runtimeState.messagesReceived,
    messages_ingested: runtimeState.messagesIngested,
    messages_deduplicated: runtimeState.messagesDeduplicated,
    messages_rejected: runtimeState.messagesRejected,
    commands_published: runtimeState.commandsPublished,
    last_connected_at: runtimeState.lastConnectedAt,
    last_message_at: runtimeState.lastMessageAt,
    last_error: runtimeState.lastError,
  };
}
