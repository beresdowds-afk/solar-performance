import { db, recordAuditEvent } from './db.ts';
import {
  checkAdapterCircuitAllowed,
  pollExtendedManufacturerCloud,
  recordAdapterPollFailure,
  recordAdapterPollSuccess,
} from './manufacturers/adapterFramework.ts';
import { inferManufacturerIdFromAdapterType, validateManufacturerCloudHost } from './manufacturers/registry.ts';
import { logger } from './observability.ts';
import { decryptSensitivePushField, encryptSensitivePushField } from './pwa.ts';
import { ingestAdapterTelemetry } from './telemetryAdapters.ts';
import { validateMqttTopicName } from './mqttBrokerClient.ts';
import type { UserRole } from './types.ts';

export type CloudVendorAdapter =
  | 'deye_cloud'
  | 'victron_vrm'
  | 'solis_cloud'
  | 'growatt_cloud'
  | 'huawei_fusionsolar'
  | 'sungrow_isolarcloud';

const CLOUD_POLLABLE_ADAPTERS: CloudVendorAdapter[] = [
  'deye_cloud',
  'victron_vrm',
  'solis_cloud',
  'growatt_cloud',
  'huawei_fusionsolar',
  'sungrow_isolarcloud',
];

export interface IntegrationTransportConfigRow {
  integration_id: string;
  cloud_base_url: string | null;
  vendor_site_id: string | null;
  vendor_device_sn: string | null;
  modbus_unit_id: number;
  mqtt_command_topic: string | null;
  credentials_encrypted: string | null;
  poll_enabled: number;
  last_polled_at: string | null;
  next_poll_at: string | null;
  last_poll_status: string | null;
  last_poll_error: string | null;
  consecutive_failures: number;
  updated_at: string;
}

export interface VendorCredentialsPayload {
  accessToken?: string;
  appId?: string;
  appSecret?: string;
  email?: string;
  passwordSha256?: string;
}

export interface RedactedTransportConfig {
  integration_id: string;
  cloud_base_url: string | null;
  vendor_site_id: string | null;
  vendor_device_sn: string | null;
  modbus_unit_id: number;
  mqtt_command_topic: string | null;
  has_custom_credentials: boolean;
  poll_enabled: boolean;
  last_polled_at: string | null;
  next_poll_at: string | null;
  last_poll_status: string | null;
  last_poll_error: string | null;
  consecutive_failures: number;
  updated_at: string | null;
}

export interface PollIntegrationResult {
  integration_id: string;
  adapter_type: string;
  device_serial: string;
  status: 'INGESTED' | 'UNCONFIGURED' | 'SKIPPED_NOT_DUE' | 'ERROR';
  quality_flag?: string;
  alerts_raised?: string[];
  normalized_pv_kw?: number | null;
  latency_ms: number;
  next_poll_at?: string;
  error?: string;
}

type FetchFn = typeof fetch;

const DEFAULT_DEYE_CLOUD_BASE_URL = 'https://eu1-developer.deyecloud.com';
const DEFAULT_VICTRON_VRM_BASE_URL = 'https://vrmapi.victronenergy.com';

const deyeTokenCache = new Map<string, { token: string; expiresAtMs: number }>();

let pollerTimer: NodeJS.Timeout | null = null;
let lastPollTickAt: string | null = null;
let totalPollsSucceeded = 0;
let totalPollsFailed = 0;

function isPrivateOrLiteralHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower || lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true;
  }
  // Reject raw IPv4 or IPv6 literals for cloud APIs (official vendor domains required)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(lower) || lower.includes(':')) {
    return true;
  }
  return false;
}

export function validateVendorCloudUrl(
  adapterType: CloudVendorAdapter,
  rawUrl: string
): { ok: true; baseUrl: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, error: 'Cloud API base URL cannot be empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Cloud API base URL is not a valid URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Inverter cloud API base URL must use HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Inverter cloud API base URL must not embed credentials.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLiteralHost(host)) {
    return { ok: false, error: `Host "${host}" is blocked for inverter cloud API requests.` };
  }

  if (adapterType === 'deye_cloud') {
    if (host !== 'deyecloud.com' && !host.endsWith('.deyecloud.com')) {
      return {
        ok: false,
        error: `Host "${host}" is not on the Deye Cloud allowlist (*.deyecloud.com).`,
      };
    }
  } else if (adapterType === 'victron_vrm') {
    if (host !== 'victronenergy.com' && !host.endsWith('.victronenergy.com')) {
      return {
        ok: false,
        error: `Host "${host}" is not on the Victron VRM allowlist (*.victronenergy.com).`,
      };
    }
  }

  return { ok: true, baseUrl: `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}` };
}

export function getIntegrationTransportConfigRow(integrationId: string): IntegrationTransportConfigRow | null {
  const row = db
    .prepare('SELECT * FROM integration_transport_configs WHERE integration_id = ?')
    .get(integrationId) as IntegrationTransportConfigRow | undefined;
  return row || null;
}

export function getRedactedTransportConfig(integrationId: string): RedactedTransportConfig {
  const row = getIntegrationTransportConfigRow(integrationId);
  if (!row) {
    return {
      integration_id: integrationId,
      cloud_base_url: null,
      vendor_site_id: null,
      vendor_device_sn: null,
      modbus_unit_id: 1,
      mqtt_command_topic: null,
      has_custom_credentials: false,
      poll_enabled: true,
      last_polled_at: null,
      next_poll_at: null,
      last_poll_status: null,
      last_poll_error: null,
      consecutive_failures: 0,
      updated_at: null,
    };
  }
  return {
    integration_id: row.integration_id,
    cloud_base_url: row.cloud_base_url,
    vendor_site_id: row.vendor_site_id,
    vendor_device_sn: row.vendor_device_sn,
    modbus_unit_id: row.modbus_unit_id,
    mqtt_command_topic: row.mqtt_command_topic,
    has_custom_credentials: Boolean(row.credentials_encrypted),
    poll_enabled: Boolean(row.poll_enabled),
    last_polled_at: row.last_polled_at,
    next_poll_at: row.next_poll_at,
    last_poll_status: row.last_poll_status,
    last_poll_error: row.last_poll_error,
    consecutive_failures: row.consecutive_failures,
    updated_at: row.updated_at,
  };
}

export function decryptIntegrationCredentials(row: IntegrationTransportConfigRow | null): VendorCredentialsPayload {
  if (!row?.credentials_encrypted) return {};
  try {
    const raw = decryptSensitivePushField(row.credentials_encrypted);
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as VendorCredentialsPayload;
    }
    return {};
  } catch {
    return {};
  }
}

export function upsertIntegrationTransportConfig(params: {
  integrationId: string;
  tenantId: string;
  adapterType: string;
  actorUserId: string;
  actorRole: UserRole;
  cloudBaseUrl?: string | null;
  vendorSiteId?: string | null;
  vendorDeviceSn?: string | null;
  modbusUnitId?: number;
  mqttCommandTopic?: string | null;
  pollEnabled?: boolean;
  credentials?: VendorCredentialsPayload | null;
}): RedactedTransportConfig {
  const existing = getIntegrationTransportConfigRow(params.integrationId);

  let validatedBaseUrl: string | null = existing?.cloud_base_url || null;
  if (params.cloudBaseUrl !== undefined) {
    if (!params.cloudBaseUrl || !params.cloudBaseUrl.trim()) {
      validatedBaseUrl = null;
    } else if (CLOUD_POLLABLE_ADAPTERS.includes(params.adapterType as CloudVendorAdapter)) {
      const mfrId = inferManufacturerIdFromAdapterType(params.adapterType);
      const check = validateManufacturerCloudHost(mfrId, params.cloudBaseUrl);
      if (!check.ok) {
        throw new Error(`INVALID_CLOUD_URL: ${check.error}`);
      }
      validatedBaseUrl = check.baseUrl;
    } else {
      throw new Error(
        `INVALID_CLOUD_URL: cloud_base_url is only applicable to official cloud adapters (${CLOUD_POLLABLE_ADAPTERS.join(', ')}).`
      );
    }
  }

  let modbusUnitId = existing?.modbus_unit_id ?? 1;
  if (params.modbusUnitId !== undefined) {
    const unit = Number(params.modbusUnitId);
    if (!Number.isInteger(unit) || unit < 1 || unit > 247) {
      throw new Error('INVALID_MODBUS_UNIT_ID: modbus_unit_id must be an integer between 1 and 247.');
    }
    modbusUnitId = unit;
  }

  let mqttCommandTopic = existing?.mqtt_command_topic ?? null;
  if (params.mqttCommandTopic !== undefined) {
    const cleaned = params.mqttCommandTopic?.trim() || '';
    if (!cleaned) {
      mqttCommandTopic = null;
    } else {
      const expectedPrefix = `tenants/${params.tenantId}/`;
      if (!validateMqttTopicName(cleaned) || !cleaned.startsWith(expectedPrefix)) {
        throw new Error(
          `INVALID_MQTT_COMMAND_TOPIC: Topic must be a valid non-wildcard MQTT topic starting with "${expectedPrefix}".`
        );
      }
      mqttCommandTopic = cleaned;
    }
  }

  let encryptedCreds = existing?.credentials_encrypted ?? null;
  if (params.credentials !== undefined) {
    if (params.credentials === null) {
      encryptedCreds = null;
    } else {
      const merged = {
        ...decryptIntegrationCredentials(existing),
        ...Object.fromEntries(
          Object.entries(params.credentials).filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
        ),
      };
      encryptedCreds = Object.keys(merged).length > 0 ? encryptSensitivePushField(JSON.stringify(merged)) : null;
    }
  }

  const vendorSiteId =
    params.vendorSiteId !== undefined ? params.vendorSiteId?.trim() || null : existing?.vendor_site_id ?? null;
  const vendorDeviceSn =
    params.vendorDeviceSn !== undefined ? params.vendorDeviceSn?.trim() || null : existing?.vendor_device_sn ?? null;
  const pollEnabled = params.pollEnabled !== undefined ? (params.pollEnabled ? 1 : 0) : existing?.poll_enabled ?? 1;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO integration_transport_configs (
      integration_id, cloud_base_url, vendor_site_id, vendor_device_sn, modbus_unit_id, mqtt_command_topic,
      credentials_encrypted, poll_enabled, last_polled_at, next_poll_at, last_poll_status, last_poll_error,
      consecutive_failures, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(integration_id) DO UPDATE SET
      cloud_base_url = excluded.cloud_base_url,
      vendor_site_id = excluded.vendor_site_id,
      vendor_device_sn = excluded.vendor_device_sn,
      modbus_unit_id = excluded.modbus_unit_id,
      mqtt_command_topic = excluded.mqtt_command_topic,
      credentials_encrypted = excluded.credentials_encrypted,
      poll_enabled = excluded.poll_enabled,
      updated_at = excluded.updated_at`
  ).run(
    params.integrationId,
    validatedBaseUrl,
    vendorSiteId,
    vendorDeviceSn,
    modbusUnitId,
    mqttCommandTopic,
    encryptedCreds,
    pollEnabled,
    existing?.last_polled_at ?? null,
    existing?.next_poll_at ?? null,
    existing?.last_poll_status ?? null,
    existing?.last_poll_error ?? null,
    existing?.consecutive_failures ?? 0,
    now
  );

  recordAuditEvent({
    tenant_id: params.tenantId,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: 'TELEMETRY_TRANSPORT_CONFIG_UPDATED',
    resource_type: 'telemetry_integration',
    resource_id: params.integrationId,
    details: {
      adapter_type: params.adapterType,
      cloud_base_url: validatedBaseUrl,
      vendor_site_id: vendorSiteId,
      modbus_unit_id: modbusUnitId,
      mqtt_command_topic: mqttCommandTopic,
      poll_enabled: Boolean(pollEnabled),
      credentials_updated: params.credentials !== undefined,
    },
  });

  return getRedactedTransportConfig(params.integrationId);
}

export function resolveDeyeCloudConfig(configRow: IntegrationTransportConfigRow | null): {
  configured: boolean;
  baseUrl: string;
  accessToken: string | null;
  appId: string | null;
  appSecret: string | null;
  email: string | null;
  passwordSha256: string | null;
} {
  const creds = decryptIntegrationCredentials(configRow);
  const rawBase = configRow?.cloud_base_url || process.env.DEYE_CLOUD_BASE_URL?.trim() || DEFAULT_DEYE_CLOUD_BASE_URL;
  const urlCheck = validateVendorCloudUrl('deye_cloud', rawBase);
  const baseUrl = urlCheck.ok ? urlCheck.baseUrl : DEFAULT_DEYE_CLOUD_BASE_URL;

  const accessToken = creds.accessToken?.trim() || null;
  const appId = creds.appId?.trim() || process.env.DEYE_CLOUD_APP_ID?.trim() || null;
  const appSecret = creds.appSecret?.trim() || process.env.DEYE_CLOUD_APP_SECRET?.trim() || null;
  const email = creds.email?.trim() || process.env.DEYE_CLOUD_EMAIL?.trim() || null;
  const passwordSha256 = creds.passwordSha256?.trim() || process.env.DEYE_CLOUD_PASSWORD_SHA256?.trim() || null;

  const configured = Boolean(accessToken || (appId && appSecret && email && passwordSha256));
  return { configured, baseUrl, accessToken, appId, appSecret, email, passwordSha256 };
}

export function resolveVictronVrmConfig(configRow: IntegrationTransportConfigRow | null): {
  configured: boolean;
  baseUrl: string;
  accessToken: string | null;
  siteId: string | null;
} {
  const creds = decryptIntegrationCredentials(configRow);
  const rawBase = configRow?.cloud_base_url || process.env.VICTRON_VRM_BASE_URL?.trim() || DEFAULT_VICTRON_VRM_BASE_URL;
  const urlCheck = validateVendorCloudUrl('victron_vrm', rawBase);
  const baseUrl = urlCheck.ok ? urlCheck.baseUrl : DEFAULT_VICTRON_VRM_BASE_URL;

  const accessToken = creds.accessToken?.trim() || process.env.VICTRON_VRM_ACCESS_TOKEN?.trim() || null;
  const siteId = configRow?.vendor_site_id?.trim() || null;
  return { configured: Boolean(accessToken), baseUrl, accessToken, siteId };
}

async function fetchWithTimeout(
  fetchImpl: FetchFn,
  url: string,
  init: RequestInit,
  timeoutMs = 10000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function acquireDeyeAccessToken(
  cfg: ReturnType<typeof resolveDeyeCloudConfig>,
  fetchImpl: FetchFn = fetch
): Promise<string> {
  if (cfg.accessToken) return cfg.accessToken;
  if (!cfg.appId || !cfg.appSecret || !cfg.email || !cfg.passwordSha256) {
    throw new Error('DEYE_CREDENTIALS_INCOMPLETE');
  }

  const cacheKey = `${cfg.baseUrl}:${cfg.appId}:${cfg.email}`;
  const cached = deyeTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return cached.token;
  }

  const tokenUrl = `${cfg.baseUrl}/v1.0/account/token?appId=${encodeURIComponent(cfg.appId)}`;
  const resp = await fetchWithTimeout(fetchImpl, tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      appSecret: cfg.appSecret,
      email: cfg.email,
      password: cfg.passwordSha256,
    }),
  });

  const data = (await resp.json().catch(() => ({}))) as {
    accessToken?: string;
    expiresIn?: number;
    msg?: string;
    code?: string | number;
  };
  if (!resp.ok || !data.accessToken) {
    throw new Error(`Deye Cloud token request failed (HTTP ${resp.status}): ${data.msg || 'missing accessToken'}`);
  }

  const ttlSec = Math.max(300, Number(data.expiresIn || 3600));
  deyeTokenCache.set(cacheKey, {
    token: data.accessToken,
    expiresAtMs: Date.now() + ttlSec * 1000,
  });
  return data.accessToken;
}

function mapDeyeDataListToRawPayload(
  deviceEntry: {
    collectionTime?: number;
    dataList?: Array<{ key?: string; value?: string | number; name?: string }>;
  }
): Record<string, unknown> {
  const byKey = new Map<string, string | number>();
  for (const item of deviceEntry.dataList || []) {
    const k = String(item.key || item.name || '').trim();
    if (k && item.value !== undefined && item.value !== null && item.value !== '') {
      byKey.set(k.toLowerCase(), item.value);
    }
  }

  const num = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const v = byKey.get(key.toLowerCase());
      if (v !== undefined) {
        const parsed = Number(v);
        if (!Number.isNaN(parsed)) return parsed;
      }
    }
    return undefined;
  };

  const str = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const v = byKey.get(key.toLowerCase());
      if (v !== undefined && String(v).trim() && String(v).trim() !== '0') {
        return String(v).trim();
      }
    }
    return undefined;
  };

  const tsMs =
    deviceEntry.collectionTime && deviceEntry.collectionTime > 1_000_000_000
      ? deviceEntry.collectionTime > 10_000_000_000
        ? deviceEntry.collectionTime
        : deviceEntry.collectionTime * 1000
      : Date.now();

  const pv1 = num('pv1power', 'dc_power_pv1', 'pv1_power') ?? 0;
  const pv2 = num('pv2power', 'dc_power_pv2', 'pv2_power') ?? 0;
  const totalPv = num('totalpvpower', 'pvpower', 'pv_power');

  return {
    timestamp: new Date(tsMs).toISOString(),
    pv1PowerW: totalPv !== undefined && pv1 === 0 && pv2 === 0 ? totalPv : pv1,
    pv2PowerW: totalPv !== undefined && pv1 === 0 && pv2 === 0 ? 0 : pv2,
    loadPowerW: num('totalloadpower', 'loadpower', 'upsloadpower', 'consumptionpower') ?? 0,
    socPct: num('soc', 'batterysoc', 'bms_soc'),
    batteryPowerW: num('batterypower', 'bms_power'),
    gridPowerW: num('totalgridpower', 'gridpower'),
    radiatorTempC: num('radiatortemp', 'invertertemp', 'heatsinktemp'),
    ambientTempC: num('ambienttemp', 'envtemp'),
    mppt1VoltageV: num('pv1voltage', 'mppt1voltage'),
    mppt1CurrentA: num('pv1current', 'mppt1current'),
    mppt2VoltageV: num('pv2voltage', 'mppt2voltage'),
    mppt2CurrentA: num('pv2current', 'mppt2current'),
    faultCode: str('faultcode', 'warningcode', 'errorcode') ?? null,
  };
}

export async function fetchDeyeCloudTelemetry(params: {
  deviceSerial: string;
  configRow: IntegrationTransportConfigRow | null;
  fetchImpl?: FetchFn;
}): Promise<{ ok: true; rawPayload: Record<string, unknown>; endpoint: string } | { ok: false; unconfigured?: boolean; error: string }> {
  const cfg = resolveDeyeCloudConfig(params.configRow);
  if (!cfg.configured) {
    return {
      ok: false,
      unconfigured: true,
      error: 'Deye Cloud credentials (DEYE_CLOUD_APP_ID/SECRET/EMAIL/PASSWORD_SHA256 or per-device accessToken) are not configured.',
    };
  }

  const fetchImpl = params.fetchImpl || fetch;
  const serial = params.configRow?.vendor_device_sn?.trim() || params.deviceSerial;
  const endpoint = `${cfg.baseUrl}/v1.0/device/latest`;

  try {
    const token = await acquireDeyeAccessToken(cfg, fetchImpl);
    const resp = await fetchWithTimeout(fetchImpl, endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceList: [serial] }),
    });

    const data = (await resp.json().catch(() => ({}))) as {
      success?: boolean;
      msg?: string;
      deviceDataList?: Array<{
        deviceSn?: string;
        collectionTime?: number;
        dataList?: Array<{ key?: string; value?: string | number; name?: string }>;
      }>;
    };

    if (!resp.ok || data.success === false) {
      return {
        ok: false,
        error: `Deye Cloud /v1.0/device/latest failed (HTTP ${resp.status}): ${data.msg || 'upstream error'}`,
      };
    }

    const entry = data.deviceDataList?.find((d) => !d.deviceSn || d.deviceSn === serial) || data.deviceDataList?.[0];
    if (!entry) {
      return { ok: false, error: `Deye Cloud returned no device data for serial "${serial}".` };
    }

    return { ok: true, rawPayload: mapDeyeDataListToRawPayload(entry), endpoint };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Deye Cloud network error' };
  }
}

function mapVictronDiagnosticsToRawPayload(
  records: Array<{
    code?: string;
    description?: string;
    rawValue?: number | string;
    formattedValue?: string;
    timestamp?: number;
  }>
): Record<string, unknown> {
  let latestTs = 0;
  let pvYieldW: number | undefined;
  let acConsumptionW: number | undefined;
  let bmsSoc: number | undefined;
  let batteryPowerW: number | undefined;
  let gridPowerW: number | undefined;
  let vebusTempC: number | undefined;
  let mppt1V: number | undefined;
  let mppt1A: number | undefined;
  let fault: string | null = null;

  for (const rec of records) {
    if (rec.timestamp && rec.timestamp > latestTs) {
      latestTs = rec.timestamp;
    }
    const code = String(rec.code || '').toLowerCase();
    const desc = String(rec.description || '').toLowerCase();
    const val = Number(rec.rawValue);
    const isNum = !Number.isNaN(val);

    if (isNum && (code === 'pv' || code === 'pdc' || desc.includes('pv - dc-coupled') || desc.includes('solar yield') || desc === 'pv power')) {
      pvYieldW = (pvYieldW ?? 0) + val;
    } else if (isNum && (code === 'ac/consumption' || code === 'ac_consumption' || desc.includes('ac consumption'))) {
      acConsumptionW = val;
    } else if (isNum && (code === 'bs' || code === 'soc' || desc.includes('state of charge'))) {
      bmsSoc = val;
    } else if (isNum && (code === 'pb' || code === 'dc/battery/power' || desc.includes('battery power'))) {
      batteryPowerW = val;
    } else if (isNum && (code === 'pg' || code === 'ac/grid' || desc.includes('grid power'))) {
      gridPowerW = val;
    } else if (isNum && (code === 'bt' || code === 'vebus_temp' || desc.includes('ve.bus temperature') || desc.includes('inverter temperature'))) {
      vebusTempC = val;
    } else if (isNum && (code === 'vpv' || desc.includes('pv voltage'))) {
      mppt1V = val;
    } else if (isNum && (code === 'ipv' || desc.includes('pv current'))) {
      mppt1A = val;
    } else if ((code.includes('alarm') || code.includes('fault') || desc.includes('ve.bus error')) && rec.rawValue && String(rec.rawValue) !== '0') {
      fault = String(rec.formattedValue || rec.rawValue);
    }
  }

  const tsMs = latestTs > 1_000_000_000 ? (latestTs > 10_000_000_000 ? latestTs : latestTs * 1000) : Date.now();

  return {
    timestamp: new Date(tsMs).toISOString(),
    pv_yield_w: pvYieldW ?? 0,
    ac_consumption_w: acConsumptionW ?? 0,
    bms_soc: bmsSoc,
    battery_power_w: batteryPowerW,
    grid_power_w: gridPowerW,
    vebus_temp_c: vebusTempC,
    mppt1_v: mppt1V,
    mppt1_a: mppt1A,
    vebus_fault: fault,
  };
}

export async function fetchVictronVrmTelemetry(params: {
  deviceSerial: string;
  configRow: IntegrationTransportConfigRow | null;
  fetchImpl?: FetchFn;
}): Promise<{ ok: true; rawPayload: Record<string, unknown>; endpoint: string } | { ok: false; unconfigured?: boolean; error: string }> {
  const cfg = resolveVictronVrmConfig(params.configRow);
  const siteId = cfg.siteId || (/^\d+$/.test(params.deviceSerial) ? params.deviceSerial : null);

  if (!cfg.configured || !cfg.accessToken) {
    return {
      ok: false,
      unconfigured: true,
      error: 'Victron VRM access token (VICTRON_VRM_ACCESS_TOKEN or per-device accessToken) is not configured.',
    };
  }
  if (!siteId) {
    return {
      ok: false,
      unconfigured: true,
      error: 'Victron VRM vendor_site_id (numeric idSite) is required in transport configuration.',
    };
  }

  const fetchImpl = params.fetchImpl || fetch;
  const endpoint = `${cfg.baseUrl}/v2/installations/${encodeURIComponent(siteId)}/diagnostics?count=100`;

  try {
    const resp = await fetchWithTimeout(fetchImpl, endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Authorization': `Token ${cfg.accessToken}`,
      },
    });

    const data = (await resp.json().catch(() => ({}))) as {
      success?: boolean;
      records?: Array<{
        code?: string;
        description?: string;
        rawValue?: number | string;
        formattedValue?: string;
        timestamp?: number;
      }>;
      error_code?: string;
    };

    if (!resp.ok || data.success === false || !Array.isArray(data.records)) {
      return {
        ok: false,
        error: `Victron VRM diagnostics failed (HTTP ${resp.status}): ${data.error_code || 'invalid response'}`,
      };
    }

    return {
      ok: true,
      rawPayload: mapVictronDiagnosticsToRawPayload(data.records),
      endpoint,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Victron VRM network error' };
  }
}

function recordPollOutcome(params: {
  integrationId: string;
  pollingIntervalSec: number;
  status: 'OK' | 'ERROR' | 'UNCONFIGURED';
  errorMessage: string | null;
  nowMs: number;
  previousFailures: number;
}): string {
  const nextFailures = params.status === 'OK' ? 0 : params.previousFailures + 1;
  // Backoff on repeated errors up to 30 minutes while keeping normal polling_interval_sec on success
  const baseIntervalSec = Math.max(15, params.pollingIntervalSec || 60);
  const effectiveDelaySec =
    params.status === 'OK'
      ? baseIntervalSec
      : Math.min(1800, baseIntervalSec * Math.pow(2, Math.min(4, nextFailures - 1)));
  const nowIso = new Date(params.nowMs).toISOString();
  const nextPollIso = new Date(params.nowMs + effectiveDelaySec * 1000).toISOString();

  db.prepare(
    `INSERT INTO integration_transport_configs (
      integration_id, modbus_unit_id, poll_enabled, last_polled_at, next_poll_at,
      last_poll_status, last_poll_error, consecutive_failures, updated_at
    ) VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(integration_id) DO UPDATE SET
      last_polled_at = excluded.last_polled_at,
      next_poll_at = excluded.next_poll_at,
      last_poll_status = excluded.last_poll_status,
      last_poll_error = excluded.last_poll_error,
      consecutive_failures = excluded.consecutive_failures,
      updated_at = excluded.updated_at`
  ).run(params.integrationId, nowIso, nextPollIso, params.status, params.errorMessage, nextFailures, nowIso);

  return nextPollIso;
}

export async function pollSingleIntegration(
  integrationId: string,
  opts?: { fetchImpl?: FetchFn; nowMs?: number; force?: boolean; actorUserId?: string; actorRole?: UserRole }
): Promise<PollIntegrationResult> {
  const startedAt = Date.now();
  const nowMs = opts?.nowMs ?? Date.now();

  const integration = db
    .prepare(
      `SELECT id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl,
              credential_fingerprint, polling_interval_sec, status
       FROM telemetry_integrations
       WHERE id = ?`
    )
    .get(integrationId) as
    | {
        id: string;
        tenant_id: string;
        installation_id: string;
        adapter_type: string;
        device_serial: string;
        mqtt_topic_acl: string;
        credential_fingerprint: string;
        polling_interval_sec: number;
        status: string;
      }
    | undefined;

  if (!integration) {
    throw new Error('Telemetry integration not found.');
  }

  if (!CLOUD_POLLABLE_ADAPTERS.includes(integration.adapter_type as CloudVendorAdapter)) {
    return {
      integration_id: integration.id,
      adapter_type: integration.adapter_type,
      device_serial: integration.device_serial,
      status: 'SKIPPED_NOT_DUE',
      latency_ms: Date.now() - startedAt,
      error: `Adapter "${integration.adapter_type}" receives push telemetry via local MQTT/Modbus gateway rather than cloud polling.`,
    };
  }

  const mfrId = inferManufacturerIdFromAdapterType(integration.adapter_type);
  const circuitCheck = checkAdapterCircuitAllowed(mfrId, nowMs);
  if (!circuitCheck.ok) {
    return {
      integration_id: integration.id,
      adapter_type: integration.adapter_type,
      device_serial: integration.device_serial,
      status: 'ERROR',
      latency_ms: Date.now() - startedAt,
      error: circuitCheck.reason,
    };
  }

  const configRow = getIntegrationTransportConfigRow(integration.id);
  if (!opts?.force) {
    if (configRow && configRow.poll_enabled === 0) {
      return {
        integration_id: integration.id,
        adapter_type: integration.adapter_type,
        device_serial: integration.device_serial,
        status: 'SKIPPED_NOT_DUE',
        latency_ms: Date.now() - startedAt,
      };
    }
    if (configRow?.next_poll_at && Date.parse(configRow.next_poll_at) > nowMs) {
      return {
        integration_id: integration.id,
        adapter_type: integration.adapter_type,
        device_serial: integration.device_serial,
        status: 'SKIPPED_NOT_DUE',
        next_poll_at: configRow.next_poll_at,
        latency_ms: Date.now() - startedAt,
      };
    }
    if (configRow?.last_polled_at) {
      const elapsedSec = (nowMs - Date.parse(configRow.last_polled_at)) / 1000;
      if (elapsedSec < Math.max(15, integration.polling_interval_sec || 60)) {
        return {
          integration_id: integration.id,
          adapter_type: integration.adapter_type,
          device_serial: integration.device_serial,
          status: 'SKIPPED_NOT_DUE',
          next_poll_at: configRow.next_poll_at || undefined,
          latency_ms: Date.now() - startedAt,
        };
      }
    }
  }

  let fetched:
    | { ok: true; rawPayload: Record<string, unknown>; endpoint: string }
    | { ok: false; unconfigured?: boolean; error: string };

  if (integration.adapter_type === 'deye_cloud') {
    fetched = await fetchDeyeCloudTelemetry({
      deviceSerial: integration.device_serial,
      configRow,
      fetchImpl: opts?.fetchImpl,
    });
    if (fetched.ok) recordAdapterPollSuccess('deye', nowMs);
    else if (!fetched.unconfigured) recordAdapterPollFailure('deye', fetched.error, { nowMs });
  } else if (integration.adapter_type === 'victron_vrm') {
    fetched = await fetchVictronVrmTelemetry({
      deviceSerial: integration.device_serial,
      configRow,
      fetchImpl: opts?.fetchImpl,
    });
    if (fetched.ok) recordAdapterPollSuccess('victron', nowMs);
    else if (!fetched.unconfigured) recordAdapterPollFailure('victron', fetched.error, { nowMs });
  } else {
    const ext = await pollExtendedManufacturerCloud({
      tenantId: integration.tenant_id,
      manufacturerId: mfrId,
      deviceSerial: configRow?.vendor_device_sn?.trim() || integration.device_serial,
      vendorSiteId: configRow?.vendor_site_id,
      cloudBaseUrlOverride: configRow?.cloud_base_url,
      inlineCredentials: decryptIntegrationCredentials(configRow),
      fetchImpl: opts?.fetchImpl,
    });
    fetched =
      ext.ok && ext.rawPayload
        ? { ok: true, rawPayload: ext.rawPayload, endpoint: ext.endpoint || '' }
        : { ok: false, unconfigured: ext.unconfigured, error: ext.error || 'Vendor cloud poll failed.' };
  }

  if (!fetched.ok) {
    const statusKey = fetched.unconfigured ? 'UNCONFIGURED' : 'ERROR';
    const nextPollAt = recordPollOutcome({
      integrationId: integration.id,
      pollingIntervalSec: integration.polling_interval_sec,
      status: statusKey,
      errorMessage: fetched.error,
      nowMs,
      previousFailures: configRow?.consecutive_failures ?? 0,
    });
    if (!fetched.unconfigured) {
      totalPollsFailed += 1;
      db.prepare(`UPDATE telemetry_integrations SET status = 'error', quality_summary = ? WHERE id = ?`).run(
        `Cloud poll failed: ${fetched.error.slice(0, 140)}`,
        integration.id
      );
    }
    return {
      integration_id: integration.id,
      adapter_type: integration.adapter_type,
      device_serial: integration.device_serial,
      status: statusKey,
      next_poll_at: nextPollAt,
      latency_ms: Date.now() - startedAt,
      error: fetched.error,
    };
  }

  const ingested = ingestAdapterTelemetry({
    tenantId: integration.tenant_id,
    actorUserId: opts?.actorUserId || 'system-cloud-poller',
    actorRole: opts?.actorRole || 'platform_admin',
    integrationId: integration.id,
    topic: integration.mqtt_topic_acl,
    credentialFingerprint: integration.credential_fingerprint,
    rawPayload: fetched.rawPayload,
  });

  const nextPollAt = recordPollOutcome({
    integrationId: integration.id,
    pollingIntervalSec: integration.polling_interval_sec,
    status: 'OK',
    errorMessage: null,
    nowMs,
    previousFailures: 0,
  });
  totalPollsSucceeded += 1;

  return {
    integration_id: integration.id,
    adapter_type: integration.adapter_type,
    device_serial: integration.device_serial,
    status: 'INGESTED',
    quality_flag: ingested.quality_flag,
    alerts_raised: ingested.alerts_raised,
    normalized_pv_kw: ingested.normalized.pv_kw,
    next_poll_at: nextPollAt,
    latency_ms: Date.now() - startedAt,
  };
}

export async function pollDueIntegrations(opts?: {
  fetchImpl?: FetchFn;
  nowMs?: number;
}): Promise<{
  scanned: number;
  due: number;
  ingested: number;
  unconfigured: number;
  failed: number;
  skipped: number;
  results: PollIntegrationResult[];
}> {
  const nowMs = opts?.nowMs ?? Date.now();
  lastPollTickAt = new Date(nowMs).toISOString();

  const rows = db
    .prepare(
      `SELECT ti.id, ti.polling_interval_sec, tc.poll_enabled, tc.last_polled_at, tc.next_poll_at
       FROM telemetry_integrations ti
       LEFT JOIN integration_transport_configs tc ON tc.integration_id = ti.id
       WHERE ti.adapter_type IN ('deye_cloud', 'victron_vrm', 'solis_cloud', 'growatt_cloud', 'huawei_fusionsolar', 'sungrow_isolarcloud')
         AND ti.status != 'paused'`
    )
    .all() as Array<{
    id: string;
    polling_interval_sec: number;
    poll_enabled: number | null;
    last_polled_at: string | null;
    next_poll_at: string | null;
  }>;

  const results: PollIntegrationResult[] = [];
  let due = 0;
  let ingested = 0;
  let unconfigured = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of rows) {
    if (row.poll_enabled === 0) {
      skipped += 1;
      continue;
    }

    const isDue =
      !row.last_polled_at ||
      (row.next_poll_at
        ? Date.parse(row.next_poll_at) <= nowMs
        : nowMs - Date.parse(row.last_polled_at) >= Math.max(15, row.polling_interval_sec || 60) * 1000);

    if (!isDue) {
      skipped += 1;
      continue;
    }

    due += 1;
    const outcome = await pollSingleIntegration(row.id, { fetchImpl: opts?.fetchImpl, nowMs });
    results.push(outcome);

    if (outcome.status === 'INGESTED') ingested += 1;
    else if (outcome.status === 'UNCONFIGURED') unconfigured += 1;
    else if (outcome.status === 'ERROR') failed += 1;
    else skipped += 1;
  }

  return { scanned: rows.length, due, ingested, unconfigured, failed, skipped, results };
}

export function startInverterCloudPoller(): void {
  if (process.env.SKIP_SERVER_LISTEN === 'true') {
    return;
  }
  if (pollerTimer) {
    return;
  }
  const tickMs = Math.max(10_000, Number(process.env.INVERTER_POLL_TICK_MS || 15_000));
  pollerTimer = setInterval(() => {
    pollDueIntegrations().catch((err) => {
      logger.warn('INVERTER_CLOUD_POLLER_TICK_FAILED', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, tickMs);
  pollerTimer.unref();
  logger.info('INVERTER_CLOUD_POLLER_STARTED', { tickMs });
}

export function stopInverterCloudPoller(): void {
  if (pollerTimer) {
    clearInterval(pollerTimer);
    pollerTimer = null;
  }
}

export function getCloudPollerStatus(): {
  worker_running: boolean;
  tick_interval_ms: number;
  deye_cloud_env_configured: boolean;
  victron_vrm_env_configured: boolean;
  cloud_integrations_count: number;
  last_tick_at: string | null;
  total_polls_succeeded: number;
  total_polls_failed: number;
} {
  const countRow = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM telemetry_integrations
       WHERE adapter_type IN ('deye_cloud', 'victron_vrm', 'solis_cloud', 'growatt_cloud', 'huawei_fusionsolar', 'sungrow_isolarcloud')`
    )
    .get() as { cnt: number };

  return {
    worker_running: Boolean(pollerTimer),
    tick_interval_ms: Math.max(10_000, Number(process.env.INVERTER_POLL_TICK_MS || 15_000)),
    deye_cloud_env_configured: resolveDeyeCloudConfig(null).configured,
    victron_vrm_env_configured: resolveVictronVrmConfig(null).configured,
    cloud_integrations_count: countRow.cnt,
    last_tick_at: lastPollTickAt,
    total_polls_succeeded: totalPollsSucceeded,
    total_polls_failed: totalPollsFailed,
  };
}
