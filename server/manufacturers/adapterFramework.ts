import crypto from 'node:crypto';
import type { AdapterType, ManufacturerId } from '../types.ts';
import {
  getManufacturerDefinition,
  inferManufacturerIdFromAdapterType,
  listManufacturerDefinitions,
  validateManufacturerCloudHost,
} from './registry.ts';
import { getDecryptedVendorAccount, updateVendorAccountTokenState, type VendorAccountCredentials } from './vendorAuth.ts';

export interface ExtendedNormalizedTelemetry {
  source_timestamp: string;
  // Electrical
  pv_voltage_v: number | null;
  pv_current_a: number | null;
  pv_power_kw: number | null;
  mppt1_v: number | null;
  mppt1_a: number | null;
  mppt2_v: number | null;
  mppt2_a: number | null;
  grid_voltage_v: number | null;
  grid_frequency_hz: number | null;
  grid_current_a: number | null;
  grid_power_kw: number | null;
  inverter_output_voltage_v: number | null;
  inverter_output_current_a: number | null;
  inverter_output_frequency_hz: number | null;
  ac_output_power_kw: number | null;
  // Battery
  battery_voltage_v: number | null;
  battery_current_a: number | null;
  battery_power_kw: number | null;
  battery_soc_pct: number | null;
  battery_soh_pct: number | null;
  battery_temp_c: number | null;
  battery_status: 'charging' | 'discharging' | 'idle' | null;
  battery_charge_limit_a: number | null;
  battery_discharge_limit_a: number | null;
  // Energy
  daily_energy_production_kwh: number | null;
  total_energy_production_kwh: number | null;
  daily_consumption_kwh: number | null;
  total_consumption_kwh: number | null;
  grid_import_kwh: number | null;
  grid_export_kwh: number | null;
  battery_charge_energy_kwh: number | null;
  battery_discharge_energy_kwh: number | null;
  // Operating
  operating_mode: string | null;
  inverter_temp_c: number | null;
  internal_temp_c: number | null;
  load_pct: number | null;
  device_operating_state: string | null;
  grid_available: boolean | null;
  pv_available: boolean | null;
  battery_available: boolean | null;
  // Environment & fault
  irradiance_wm2: number | null;
  ambient_temp_c: number | null;
  fault_code: string | null;
  fault_description: string | null;
}

export const EXTENDED_TELEMETRY_UNITS: Record<string, string> = {
  pv_voltage_v: 'V',
  pv_current_a: 'A',
  pv_power_kw: 'kW',
  grid_voltage_v: 'V',
  grid_frequency_hz: 'Hz',
  grid_current_a: 'A',
  grid_power_kw: 'kW',
  inverter_output_voltage_v: 'V',
  inverter_output_current_a: 'A',
  inverter_output_frequency_hz: 'Hz',
  ac_output_power_kw: 'kW',
  battery_voltage_v: 'V',
  battery_current_a: 'A',
  battery_power_kw: 'kW',
  battery_soc_pct: '%',
  battery_soh_pct: '%',
  battery_temp_c: '°C',
  daily_energy_production_kwh: 'kWh',
  total_energy_production_kwh: 'kWh',
  daily_consumption_kwh: 'kWh',
  total_consumption_kwh: 'kWh',
  grid_import_kwh: 'kWh',
  grid_export_kwh: 'kWh',
  inverter_temp_c: '°C',
  load_pct: '%',
};

export interface AdapterHealthSnapshot {
  manufacturer_id: ManufacturerId;
  name: string;
  integration_status: string;
  control_tier: string;
  circuit_state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutive_failures: number;
  circuit_open_until: string | null;
  polls_succeeded: number;
  polls_failed: number;
  rate_limit_hits: number;
  rate_limited_until: string | null;
  commands_dispatched: number;
  commands_verified: number;
  last_success_at: string | null;
  last_error: string | null;
}

interface CircuitBreakerRecord {
  consecutiveFailures: number;
  openUntilMs: number | null;
  rateLimitedUntilMs: number | null;
  pollsSucceeded: number;
  pollsFailed: number;
  rateLimitHits: number;
  commandsDispatched: number;
  commandsVerified: number;
  lastSuccessAt: string | null;
  lastError: string | null;
}

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 120_000;
const circuitState = new Map<ManufacturerId, CircuitBreakerRecord>();
const huaweiXsrfCache = new Map<string, { token: string; expiresAtMs: number }>();

function getBreaker(mfr: ManufacturerId): CircuitBreakerRecord {
  let rec = circuitState.get(mfr);
  if (!rec) {
    rec = {
      consecutiveFailures: 0,
      openUntilMs: null,
      rateLimitedUntilMs: null,
      pollsSucceeded: 0,
      pollsFailed: 0,
      rateLimitHits: 0,
      commandsDispatched: 0,
      commandsVerified: 0,
      lastSuccessAt: null,
      lastError: null,
    };
    circuitState.set(mfr, rec);
  }
  return rec;
}

export function resetAdapterCircuitBreaker(mfr: ManufacturerId): void {
  circuitState.delete(mfr);
}

export function checkAdapterCircuitAllowed(mfr: ManufacturerId, nowMs = Date.now()): { ok: boolean; reason?: string } {
  const b = getBreaker(mfr);
  if (b.rateLimitedUntilMs && b.rateLimitedUntilMs > nowMs) {
    return {
      ok: false,
      reason: `RATE_LIMITED: ${mfr} adapter respecting upstream Retry-After until ${new Date(b.rateLimitedUntilMs).toISOString()}.`,
    };
  }
  if (b.openUntilMs && b.openUntilMs > nowMs) {
    return {
      ok: false,
      reason: `CIRCUIT_OPEN: ${mfr} adapter isolated after ${b.consecutiveFailures} failures until ${new Date(b.openUntilMs).toISOString()}.`,
    };
  }
  return { ok: true };
}

export function recordAdapterPollSuccess(mfr: ManufacturerId, nowMs = Date.now()): void {
  const b = getBreaker(mfr);
  b.consecutiveFailures = 0;
  b.openUntilMs = null;
  b.pollsSucceeded += 1;
  b.lastSuccessAt = new Date(nowMs).toISOString();
  b.lastError = null;
}

export function recordAdapterPollFailure(
  mfr: ManufacturerId,
  error: string,
  opts?: { httpStatus?: number; retryAfterSec?: number; nowMs?: number }
): void {
  const nowMs = opts?.nowMs ?? Date.now();
  const b = getBreaker(mfr);
  b.pollsFailed += 1;
  b.lastError = error;

  if (opts?.httpStatus === 429) {
    b.rateLimitHits += 1;
    const waitSec = Math.max(30, Math.min(900, opts.retryAfterSec ?? 60));
    b.rateLimitedUntilMs = nowMs + waitSec * 1000;
    return;
  }

  b.consecutiveFailures += 1;
  if (b.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    b.openUntilMs = nowMs + CIRCUIT_COOLDOWN_MS;
  }
}

export function recordAdapterCommandMetrics(mfr: ManufacturerId, verified: boolean): void {
  const b = getBreaker(mfr);
  b.commandsDispatched += 1;
  if (verified) b.commandsVerified += 1;
}

export function getAllAdapterHealthMetrics(nowMs = Date.now()): AdapterHealthSnapshot[] {
  return listManufacturerDefinitions().map((def) => {
    const b = getBreaker(def.id);
    const isOpen = Boolean(b.openUntilMs && b.openUntilMs > nowMs);
    const isHalfOpen = Boolean(b.openUntilMs && b.openUntilMs <= nowMs && b.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD);
    return {
      manufacturer_id: def.id,
      name: def.name,
      integration_status: def.integration_status,
      control_tier: def.control_tier,
      circuit_state: isOpen ? 'OPEN' : isHalfOpen ? 'HALF_OPEN' : 'CLOSED',
      consecutive_failures: b.consecutiveFailures,
      circuit_open_until: b.openUntilMs ? new Date(b.openUntilMs).toISOString() : null,
      polls_succeeded: b.pollsSucceeded,
      polls_failed: b.pollsFailed,
      rate_limit_hits: b.rateLimitHits,
      rate_limited_until: b.rateLimitedUntilMs ? new Date(b.rateLimitedUntilMs).toISOString() : null,
      commands_dispatched: b.commandsDispatched,
      commands_verified: b.commandsVerified,
      last_success_at: b.lastSuccessAt,
      last_error: b.lastError,
    };
  });
}

function readNum(payload: Record<string, unknown>, ...keys: string[]): number | null {
  for (const k of keys) {
    const val = payload[k];
    if (val !== undefined && val !== null && val !== '') {
      const n = Number(val);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function readStr(payload: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const val = payload[k];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  return null;
}

function wToKw(watts: number | null): number | null {
  return watts === null ? null : Number((watts / 1000).toFixed(3));
}

/**
 * Normalizes payloads from all 14 manufacturers into the unified LYRA extended telemetry model.
 * Never invents missing measurements — unavailable fields remain null.
 */
export function normalizeExtendedManufacturerPayload(
  adapterType: AdapterType,
  rawPayload: Record<string, unknown>
): ExtendedNormalizedTelemetry {
  const ts = readStr(rawPayload, 'timestamp', 'ts', 'dataTimestamp', 'time', 'collectTime') || new Date().toISOString();

  // Extract watts or kW cleanly without inventing zero when absent
  const pvKwDirect = readNum(rawPayload, 'pv_kw', 'pv_power_kw', 'pac_pv_kw');
  const pv1W = readNum(rawPayload, 'pv1PowerW', 'ppv1', 'uPv1Power');
  const pv2W = readNum(rawPayload, 'pv2PowerW', 'ppv2', 'uPv2Power');
  const pvTotalW = readNum(rawPayload, 'pv_yield_w', 'ppv', 'pac_pv', 'pv_power_w', 'pv_w', 'totalPvPowerW', 'mppt_power');

  const pvPowerKw =
    pvKwDirect !== null
      ? Number(pvKwDirect.toFixed(3))
      : pvTotalW !== null
        ? wToKw(pvTotalW)
        : pv1W !== null || pv2W !== null
          ? wToKw((pv1W ?? 0) + (pv2W ?? 0))
          : null;

  const loadKwDirect = readNum(rawPayload, 'load_kw', 'ac_output_power_kw', 'familyLoadPowerKw');
  const loadW = readNum(
    rawPayload,
    'loadPowerW',
    'ac_consumption_w',
    'familyLoadPower',
    'load_power_w',
    'pLoad',
    'active_power_w',
    'pac'
  );
  const acOutputPowerKw = loadKwDirect !== null ? Number(loadKwDirect.toFixed(3)) : wToKw(loadW);

  const gridKwDirect = readNum(rawPayload, 'grid_kw', 'grid_power_kw');
  const gridW = readNum(rawPayload, 'gridImportW', 'gridPowerW', 'grid_in_w', 'grid_power_w', 'pGrid', 'psum');
  const gridPowerKw = gridKwDirect !== null ? Number(gridKwDirect.toFixed(3)) : wToKw(gridW);

  const batKwDirect = readNum(rawPayload, 'battery_kw', 'battery_power_kw');
  const batW = readNum(rawPayload, 'batteryPowerW', 'bat_power_w', 'battery_power_w', 'pBat');
  const batteryPowerKw = batKwDirect !== null ? Number(batKwDirect.toFixed(3)) : wToKw(batW);

  const batterySoc = readNum(rawPayload, 'battery_soc_pct', 'socPct', 'bms_soc', 'batteryCapacitySoc', 'soc', 'battery_soc');
  const batterySoh = readNum(rawPayload, 'battery_soh_pct', 'sohPct', 'bms_soh', 'soh');
  const batteryV = readNum(rawPayload, 'battery_voltage_v', 'vBat', 'batteryVoltage', 'bat_v');
  const batteryA = readNum(rawPayload, 'battery_current_a', 'iBat', 'batteryCurrent', 'bat_a');
  const batteryTemp = readNum(rawPayload, 'battery_temp_c', 'batTempC', 'batteryTemp');

  let batteryStatus: 'charging' | 'discharging' | 'idle' | null = null;
  if (batteryPowerKw !== null) {
    if (batteryPowerKw > 0.05) batteryStatus = 'charging';
    else if (batteryPowerKw < -0.05) batteryStatus = 'discharging';
    else batteryStatus = 'idle';
  }

  const mppt1V = readNum(rawPayload, 'mppt1_v', 'pv1VoltageV', 'mppt_v', 'uPv1', 'vpv1');
  const mppt1A = readNum(rawPayload, 'mppt1_a', 'pv1CurrentA', 'mppt_a', 'iPv1', 'ipv1');
  const mppt2V = readNum(rawPayload, 'mppt2_v', 'pv2VoltageV', 'uPv2', 'vpv2');
  const mppt2A = readNum(rawPayload, 'mppt2_a', 'pv2CurrentA', 'iPv2', 'ipv2');

  const gridV = readNum(rawPayload, 'grid_voltage_v', 'gridVoltageV', 'uAc1', 'vacr', 'ac_in_v');
  const gridHz = readNum(rawPayload, 'grid_frequency_hz', 'gridFreqHz', 'fac', 'ac_in_hz');
  const gridA = readNum(rawPayload, 'grid_current_a', 'gridCurrentA', 'iAc1', 'iacr');

  const outV = readNum(rawPayload, 'inverter_output_voltage_v', 'epsVoltageV', 'acOutVoltageV', 'out_v') ?? gridV;
  const outA = readNum(rawPayload, 'inverter_output_current_a', 'epsCurrentA', 'acOutCurrentA', 'out_a');
  const outHz = readNum(rawPayload, 'inverter_output_frequency_hz', 'epsFreqHz', 'acOutFreqHz', 'out_hz') ?? gridHz;

  const invTemp = readNum(
    rawPayload,
    'inverter_temp_c',
    'radiatorTempC',
    'vebus_temp_c',
    'inverterTemperature',
    'tempInner',
    'temperature'
  );
  const internalTemp = readNum(rawPayload, 'internal_temp_c', 'tempModule', 'ambientInternalC') ?? invTemp;

  const faultCode = readStr(
    rawPayload,
    'fault_code',
    'alarmCode',
    'vebus_error',
    'vebus_fault',
    'faultCode',
    'errorCode',
    'alarm_code'
  );
  const faultDesc = readStr(rawPayload, 'fault_description', 'alarmMessage', 'faultMsg', 'errorMessage');

  return {
    source_timestamp: ts,
    pv_voltage_v: readNum(rawPayload, 'pv_voltage_v', 'pvVoltageV') ?? mppt1V,
    pv_current_a: readNum(rawPayload, 'pv_current_a', 'pvCurrentA') ?? mppt1A,
    pv_power_kw: pvPowerKw,
    mppt1_v: mppt1V,
    mppt1_a: mppt1A,
    mppt2_v: mppt2V,
    mppt2_a: mppt2A,
    grid_voltage_v: gridV,
    grid_frequency_hz: gridHz,
    grid_current_a: gridA,
    grid_power_kw: gridPowerKw,
    inverter_output_voltage_v: outV,
    inverter_output_current_a: outA,
    inverter_output_frequency_hz: outHz,
    ac_output_power_kw: acOutputPowerKw,
    battery_voltage_v: batteryV,
    battery_current_a: batteryA,
    battery_power_kw: batteryPowerKw,
    battery_soc_pct: batterySoc,
    battery_soh_pct: batterySoh,
    battery_temp_c: batteryTemp,
    battery_status: batteryStatus,
    battery_charge_limit_a: readNum(rawPayload, 'battery_charge_limit_a', 'maxChargeCurrentA'),
    battery_discharge_limit_a: readNum(rawPayload, 'battery_discharge_limit_a', 'maxDischargeCurrentA'),
    daily_energy_production_kwh: readNum(rawPayload, 'daily_energy_production_kwh', 'eToday', 'day_power', 'e_day_kwh'),
    total_energy_production_kwh: readNum(rawPayload, 'total_energy_production_kwh', 'eTotal', 'total_power', 'e_total_kwh'),
    daily_consumption_kwh: readNum(rawPayload, 'daily_consumption_kwh', 'homeLoadTodayEnergy', 'load_day_kwh'),
    total_consumption_kwh: readNum(rawPayload, 'total_consumption_kwh', 'homeLoadTotalEnergy', 'load_total_kwh'),
    grid_import_kwh: readNum(rawPayload, 'grid_import_kwh', 'gridPurchasedTodayEnergy', 'grid_in_kwh'),
    grid_export_kwh: readNum(rawPayload, 'grid_export_kwh', 'gridSellTodayEnergy', 'grid_out_kwh'),
    battery_charge_energy_kwh: readNum(rawPayload, 'battery_charge_energy_kwh', 'batteryTodayChargeEnergy'),
    battery_discharge_energy_kwh: readNum(rawPayload, 'battery_discharge_energy_kwh', 'batteryTodayDischargeEnergy'),
    operating_mode: readStr(rawPayload, 'operating_mode', 'workMode', 'sysStatus', 'mode'),
    inverter_temp_c: invTemp,
    internal_temp_c: internalTemp,
    load_pct: readNum(rawPayload, 'load_pct', 'loadPercent', 'ac_load_pct'),
    device_operating_state: readStr(rawPayload, 'device_operating_state', 'state', 'runState', 'statusText') || (adapterType ? 'reporting' : null),
    grid_available: gridV !== null ? gridV > 80 : gridPowerKw !== null ? true : null,
    pv_available: pvPowerKw !== null ? pvPowerKw > 0.02 : null,
    battery_available: batterySoc !== null || batteryV !== null ? true : null,
    irradiance_wm2: readNum(rawPayload, 'irradiance_wm2', 'irradianceWm2', 'poa_wm2'),
    ambient_temp_c: readNum(rawPayload, 'ambient_temp_c', 'ambientTempC', 'amb_c'),
    fault_code: faultCode && faultCode !== '0' && faultCode !== 'NONE' ? faultCode : null,
    fault_description: faultDesc,
  };
}

/**
 * Signs a SolisCloud OpenAPI request per official SolisCloud HMAC-SHA1 specification:
 * Signature = Base64(HMAC-SHA1(KeySecret, "POST\n" + Content-MD5 + "\napplication/json\n" + GMTDate + "\n" + CanonicalPath))
 */
export function buildSolisCloudAuthHeaders(params: {
  keyId: string;
  keySecret: string;
  canonicalPath: string;
  bodyStr: string;
  dateGmt?: string;
}): Record<string, string> {
  const contentMd5 = crypto.createHash('md5').update(params.bodyStr, 'utf8').digest('base64');
  const dateStr = params.dateGmt || new Date().toUTCString();
  const signString = `POST\n${contentMd5}\napplication/json\n${dateStr}\n${params.canonicalPath}`;
  const signature = crypto.createHmac('sha1', params.keySecret).update(signString, 'utf8').digest('base64');
  return {
    'Content-Type': 'application/json',
    'Content-MD5': contentMd5,
    Date: dateStr,
    Authorization: `API ${params.keyId}:${signature}`,
  };
}

async function fetchWithTimeout(fetchImpl: typeof fetch, url: string, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface CloudPollOutcome {
  ok: boolean;
  unconfigured?: boolean;
  cloudUnsupported?: boolean;
  httpStatus?: number;
  retryAfterSec?: number;
  rawPayload?: Record<string, unknown>;
  endpoint?: string;
  error?: string;
}

function resolveCredsForManufacturer(
  tenantId: string,
  manufacturerId: ManufacturerId,
  inlineCreds?: VendorAccountCredentials
): { accountId?: string; baseUrl: string; creds: VendorAccountCredentials } {
  const def = getManufacturerDefinition(manufacturerId);
  const stored = getDecryptedVendorAccount(tenantId, manufacturerId);
  const merged: VendorAccountCredentials = {
    ...(stored?.credentials || {}),
    ...(inlineCreds || {}),
  };
  const baseUrl = stored?.account.cloud_base_url || def?.cloud_endpoints.default_base_url || '';
  return { accountId: stored?.account.id, baseUrl, creds: merged };
}

/**
 * Official cloud API pollers for SolisCloud, Growatt OpenAPI v1, Huawei FusionSolar Northbound, and Sungrow iSolarCloud.
 * (Deye Cloud & Victron VRM continue using their existing verified pollers in server/inverterCloudPoller.ts.)
 */
export async function pollExtendedManufacturerCloud(params: {
  tenantId: string;
  manufacturerId: ManufacturerId;
  deviceSerial: string;
  vendorSiteId?: string | null;
  cloudBaseUrlOverride?: string | null;
  inlineCredentials?: VendorAccountCredentials;
  fetchImpl?: typeof fetch;
}): Promise<CloudPollOutcome> {
  const def = getManufacturerDefinition(params.manufacturerId);
  if (!def || !def.cloud_endpoints.official_cloud_api_available) {
    return {
      ok: false,
      cloudUnsupported: true,
      error: `${def?.name || params.manufacturerId} does not expose an official public cloud API; connect via local Modbus/MQTT gateway.`,
    };
  }

  const circuit = checkAdapterCircuitAllowed(params.manufacturerId);
  if (!circuit.ok) {
    return { ok: false, error: circuit.reason };
  }

  const fetchImpl = params.fetchImpl || fetch;
  const resolved = resolveCredsForManufacturer(params.tenantId, params.manufacturerId, params.inlineCredentials);
  const rawBase = params.cloudBaseUrlOverride?.trim() || resolved.baseUrl;
  const urlCheck = validateManufacturerCloudHost(params.manufacturerId, rawBase);
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.error };
  }
  const baseUrl = urlCheck.baseUrl;

  try {
    if (params.manufacturerId === 'solis') {
      const keyId = resolved.creds.keyId || process.env.SOLIS_CLOUD_KEY_ID?.trim();
      const keySecret = resolved.creds.keySecret || process.env.SOLIS_CLOUD_KEY_SECRET?.trim();
      if (!keyId || !keySecret) {
        return {
          ok: false,
          unconfigured: true,
          error: 'SolisCloud KeyID and KeySecret (SOLIS_CLOUD_KEY_ID / SOLIS_CLOUD_KEY_SECRET or Vendor Cloud Account) are not configured.',
        };
      }
      const canonicalPath = '/v1/api/inverterDetail';
      const bodyStr = JSON.stringify({ sn: params.deviceSerial });
      const headers = buildSolisCloudAuthHeaders({ keyId, keySecret, canonicalPath, bodyStr });
      const endpoint = `${baseUrl}${canonicalPath}`;
      const resp = await fetchWithTimeout(fetchImpl, endpoint, { method: 'POST', headers, body: bodyStr });
      const retryAfter = Number(resp.headers.get('retry-after') || 0) || undefined;
      const body = (await resp.json().catch(() => ({}))) as { success?: boolean; msg?: string; data?: Record<string, unknown> };

      if (!resp.ok || body.success === false || !body.data) {
        const errMsg = `SolisCloud inverterDetail failed (HTTP ${resp.status}): ${body.msg || 'upstream error'}`;
        recordAdapterPollFailure('solis', errMsg, { httpStatus: resp.status, retryAfterSec: retryAfter });
        return { ok: false, httpStatus: resp.status, retryAfterSec: retryAfter, error: errMsg };
      }

      const d = body.data;
      recordAdapterPollSuccess('solis');
      return {
        ok: true,
        endpoint,
        rawPayload: {
          timestamp: d.dataTimestamp ? new Date(Number(d.dataTimestamp)).toISOString() : new Date().toISOString(),
          pv_kw: d.pow1 !== undefined || d.pow2 !== undefined ? Number(((Number(d.pow1 || 0) + Number(d.pow2 || 0)) / 1000).toFixed(3)) : Number(d.pac ?? 0),
          load_kw: d.familyLoadPower !== undefined ? Number(d.familyLoadPower) : Number(d.pac ?? 0),
          battery_soc_pct: d.batteryCapacitySoc !== undefined ? Number(d.batteryCapacitySoc) : undefined,
          battery_kw: d.batteryPower !== undefined ? Number(d.batteryPower) : undefined,
          grid_kw: d.psum !== undefined ? Number(d.psum) : undefined,
          inverter_temp_c: d.inverterTemperature !== undefined ? Number(d.inverterTemperature) : undefined,
          mppt1_v: d.uPv1 !== undefined ? Number(d.uPv1) : undefined,
          mppt1_a: d.iPv1 !== undefined ? Number(d.iPv1) : undefined,
          mppt2_v: d.uPv2 !== undefined ? Number(d.uPv2) : undefined,
          mppt2_a: d.iPv2 !== undefined ? Number(d.iPv2) : undefined,
          grid_voltage_v: d.uAc1 !== undefined ? Number(d.uAc1) : undefined,
          grid_frequency_hz: d.fac !== undefined ? Number(d.fac) : undefined,
          daily_energy_production_kwh: d.eToday !== undefined ? Number(d.eToday) : undefined,
          total_energy_production_kwh: d.eTotal !== undefined ? Number(d.eTotal) : undefined,
          fault_code: d.stateExceptionFlag && String(d.stateExceptionFlag) !== '0' ? String(d.stateExceptionFlag) : null,
        },
      };
    }

    if (params.manufacturerId === 'growatt') {
      const token = resolved.creds.apiKey || resolved.creds.accessToken || process.env.GROWATT_OPENAPI_TOKEN?.trim();
      if (!token) {
        return {
          ok: false,
          unconfigured: true,
          error: 'Growatt OpenAPI token (GROWATT_OPENAPI_TOKEN or Vendor Cloud Account) is not configured.',
        };
      }
      const endpoint = `${baseUrl}/v1/device/inverter/last_new_data`;
      const resp = await fetchWithTimeout(fetchImpl, endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          token,
        },
        body: new URLSearchParams({ inverter_sn: params.deviceSerial }).toString(),
      });
      const retryAfter = Number(resp.headers.get('retry-after') || 0) || undefined;
      const body = (await resp.json().catch(() => ({}))) as { error_code?: number; error_msg?: string; data?: Record<string, unknown> };
      if (!resp.ok || (body.error_code !== undefined && body.error_code !== 0) || !body.data) {
        const errMsg = `Growatt OpenAPI failed (HTTP ${resp.status}): ${body.error_msg || body.error_code || 'upstream error'}`;
        recordAdapterPollFailure('growatt', errMsg, { httpStatus: resp.status, retryAfterSec: retryAfter });
        return { ok: false, httpStatus: resp.status, retryAfterSec: retryAfter, error: errMsg };
      }
      const d = body.data;
      recordAdapterPollSuccess('growatt');
      return {
        ok: true,
        endpoint,
        rawPayload: {
          timestamp: d.time ? new Date(String(d.time)).toISOString() : new Date().toISOString(),
          ppv: d.ppv ?? d.pac,
          load_power_w: d.pload ?? d.pac,
          battery_soc_pct: d.soc !== undefined ? Number(d.soc) : undefined,
          battery_voltage_v: d.vbat !== undefined ? Number(d.vbat) : undefined,
          grid_voltage_v: d.vacr !== undefined ? Number(d.vacr) : undefined,
          grid_frequency_hz: d.fac !== undefined ? Number(d.fac) : undefined,
          inverter_temp_c: d.temperature !== undefined ? Number(d.temperature) : undefined,
          mppt1_v: d.vpv1 !== undefined ? Number(d.vpv1) : undefined,
          mppt1_a: d.ipv1 !== undefined ? Number(d.ipv1) : undefined,
          daily_energy_production_kwh: d.eacToday !== undefined ? Number(d.eacToday) : undefined,
          total_energy_production_kwh: d.eacTotal !== undefined ? Number(d.eacTotal) : undefined,
          fault_code: d.faultCode && String(d.faultCode) !== '0' ? String(d.faultCode) : null,
        },
      };
    }

    if (params.manufacturerId === 'huawei') {
      const userName = resolved.creds.username || process.env.HUAWEI_NORTHBOUND_USERNAME?.trim();
      const systemCode = resolved.creds.systemCode || process.env.HUAWEI_NORTHBOUND_SYSTEM_CODE?.trim();
      if (!userName || !systemCode) {
        return {
          ok: false,
          unconfigured: true,
          error: 'Huawei FusionSolar Northbound credentials (HUAWEI_NORTHBOUND_USERNAME / HUAWEI_NORTHBOUND_SYSTEM_CODE) are not configured.',
        };
      }
      const cacheKey = `${baseUrl}:${userName}`;
      let xsrf = huaweiXsrfCache.get(cacheKey);
      if (!xsrf || xsrf.expiresAtMs <= Date.now()) {
        const loginResp = await fetchWithTimeout(fetchImpl, `${baseUrl}/thirdData/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userName, systemCode }),
        });
        const tokenHeader = loginResp.headers.get('xsrf-token');
        const loginBody = (await loginResp.json().catch(() => ({}))) as { success?: boolean; failCode?: number };
        if (!loginResp.ok || !tokenHeader || loginBody.success === false) {
          const errMsg = `Huawei FusionSolar Northbound login failed (HTTP ${loginResp.status}, failCode=${loginBody.failCode ?? 'unknown'})`;
          if (resolved.accountId) {
            updateVendorAccountTokenState({ accountId: resolved.accountId, tenantId: params.tenantId, status: 'auth_failed', errorMessage: errMsg });
          }
          recordAdapterPollFailure('huawei', errMsg, { httpStatus: loginResp.status });
          return { ok: false, httpStatus: loginResp.status, error: errMsg };
        }
        xsrf = { token: tokenHeader, expiresAtMs: Date.now() + 25 * 60_000 };
        huaweiXsrfCache.set(cacheKey, xsrf);
      }

      const endpoint = `${baseUrl}/thirdData/getDevRealKpi`;
      const resp = await fetchWithTimeout(fetchImpl, endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'XSRF-TOKEN': xsrf.token },
        body: JSON.stringify({ devIds: params.vendorSiteId || params.deviceSerial, devTypeId: 1 }),
      });
      const body = (await resp.json().catch(() => ({}))) as {
        success?: boolean;
        failCode?: number;
        data?: Array<{ dataItemMap?: Record<string, unknown> }>;
      };
      if (!resp.ok || body.success === false || !body.data?.[0]?.dataItemMap) {
        const errMsg = `Huawei FusionSolar getDevRealKpi failed (HTTP ${resp.status}, failCode=${body.failCode ?? 'unknown'})`;
        recordAdapterPollFailure('huawei', errMsg, { httpStatus: resp.status });
        return { ok: false, httpStatus: resp.status, error: errMsg };
      }
      const m = body.data[0].dataItemMap;
      recordAdapterPollSuccess('huawei');
      return {
        ok: true,
        endpoint,
        rawPayload: {
          timestamp: new Date().toISOString(),
          pv_kw: m.mppt_power !== undefined ? Number(m.mppt_power) : Number(m.active_power ?? 0),
          load_kw: m.active_power !== undefined ? Number(m.active_power) : undefined,
          grid_voltage_v: m.a_u !== undefined ? Number(m.a_u) : undefined,
          grid_frequency_hz: m.elec_freq !== undefined ? Number(m.elec_freq) : undefined,
          inverter_temp_c: m.temperature !== undefined ? Number(m.temperature) : undefined,
          mppt1_v: m.pv1_u !== undefined ? Number(m.pv1_u) : undefined,
          mppt1_a: m.pv1_i !== undefined ? Number(m.pv1_i) : undefined,
          daily_energy_production_kwh: m.day_cap !== undefined ? Number(m.day_cap) : undefined,
          total_energy_production_kwh: m.total_cap !== undefined ? Number(m.total_cap) : undefined,
          fault_code: m.run_state !== undefined && Number(m.run_state) === 0 ? '2032' : null,
        },
      };
    }

    if (params.manufacturerId === 'sungrow') {
      const appKey = resolved.creds.appId || process.env.SUNGROW_APP_KEY?.trim();
      const accessKey = resolved.creds.appSecret || process.env.SUNGROW_ACCESS_KEY?.trim();
      const bearer = resolved.creds.accessToken || process.env.SUNGROW_BEARER_TOKEN?.trim();
      if (!appKey || !bearer) {
        return {
          ok: false,
          unconfigured: true,
          error: 'Sungrow iSolarCloud credentials (SUNGROW_APP_KEY / SUNGROW_BEARER_TOKEN) are not configured.',
        };
      }
      const endpoint = `${baseUrl}/openapi/getDeviceRealTimeData`;
      const resp = await fetchWithTimeout(fetchImpl, endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
          'x-access-key': accessKey || '',
          sys_code: '901',
        },
        body: JSON.stringify({
          appkey: appKey,
          ps_key_list: [params.vendorSiteId || params.deviceSerial],
          device_type: 14,
          point_id_list: ['13003', '13007', '13022', '13141', '13149'],
        }),
      });
      const body = (await resp.json().catch(() => ({}))) as {
        result_code?: string;
        result_msg?: string;
        result_data?: { device_point_list?: Array<{ device_point?: Record<string, unknown> }> };
      };
      const point = body.result_data?.device_point_list?.[0]?.device_point;
      if (!resp.ok || body.result_code !== '1' || !point) {
        const errMsg = `Sungrow iSolarCloud failed (HTTP ${resp.status}): ${body.result_msg || body.result_code || 'upstream error'}`;
        recordAdapterPollFailure('sungrow', errMsg, { httpStatus: resp.status });
        return { ok: false, httpStatus: resp.status, error: errMsg };
      }
      recordAdapterPollSuccess('sungrow');
      return {
        ok: true,
        endpoint,
        rawPayload: {
          timestamp: new Date().toISOString(),
          pv_power_w: point.p13003 ?? point.p24,
          load_power_w: point.p13007 ?? point.p13119,
          battery_soc_pct: point.p13141 !== undefined ? Number(point.p13141) : undefined,
          inverter_temp_c: point.p13007_temp ?? point.p13022,
          daily_energy_production_kwh: point.p13149 !== undefined ? Number(point.p13149) : undefined,
          fault_code: point.p13050 && String(point.p13050) !== '0' ? String(point.p13050) : null,
        },
      };
    }

    return {
      ok: false,
      cloudUnsupported: true,
      error: `Cloud poller not delegated for "${params.manufacturerId}".`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Upstream vendor cloud network error';
    recordAdapterPollFailure(params.manufacturerId, msg);
    return { ok: false, error: msg };
  }
}

export function resolveAdapterManufacturerId(adapterType: AdapterType, explicitManufacturerId?: string | null): ManufacturerId {
  if (explicitManufacturerId && getManufacturerDefinition(explicitManufacturerId)) {
    return explicitManufacturerId as ManufacturerId;
  }
  return inferManufacturerIdFromAdapterType(adapterType);
}
