import crypto from 'node:crypto';
import { db, recordAuditEvent } from './db.ts';
import { calculatePvExpectedOutput } from './engineering.ts';
import {
  EXTENDED_TELEMETRY_UNITS,
  normalizeExtendedManufacturerPayload,
  resolveAdapterManufacturerId,
  type ExtendedNormalizedTelemetry,
} from './manufacturers/adapterFramework.ts';
import { recordNormalizedFaultEvent } from './manufacturers/faultEngine.ts';
import { enqueueOrgAlertPushNotifications } from './webPush.ts';
import type { AdapterType, TelemetryQualityFlag, UserRole } from './types.ts';

export interface CanonicalTelemetryInput {
  timestamp: string;
  pv_kw: number | null;
  load_kw: number | null;
  battery_soc_pct: number | null;
  battery_kw: number | null;
  grid_kw: number | null;
  irradiance_wm2: number | null;
  ambient_temp_c: number | null;
  inverter_temp_c: number | null;
  mppt1_v: number | null;
  mppt1_a: number | null;
  mppt2_v: number | null;
  mppt2_a: number | null;
  fault_code: string | null;
}

/**
 * TEL-001 / TEL-002: Vendor-Independent Canonical Telemetry Adapters
 * Preserves existing Deye Cloud, Victron VRM, and EMQX MQTT normalizers while
 * extending canonical SI normalization to all 14 supported inverter manufacturers.
 */
export function normalizeVendorPayload(
  adapterType: AdapterType,
  rawPayload: Record<string, unknown>
): CanonicalTelemetryInput {
  const ts = String(rawPayload.timestamp || rawPayload.ts || new Date().toISOString());

  if (adapterType === 'deye_cloud') {
    const pv1W = rawPayload.pv1PowerW !== undefined ? Number(rawPayload.pv1PowerW) : null;
    const pv2W = rawPayload.pv2PowerW !== undefined ? Number(rawPayload.pv2PowerW) : null;
    const loadW = rawPayload.loadPowerW !== undefined ? Number(rawPayload.loadPowerW) : null;
    const gridW = rawPayload.gridImportW !== undefined ? Number(rawPayload.gridImportW) : rawPayload.gridPowerW !== undefined ? Number(rawPayload.gridPowerW) : null;
    const batW = rawPayload.batteryPowerW !== undefined ? Number(rawPayload.batteryPowerW) : null;
    return {
      timestamp: ts,
      pv_kw: pv1W !== null || pv2W !== null ? Number((((pv1W ?? 0) + (pv2W ?? 0)) / 1000).toFixed(2)) : null,
      load_kw: loadW !== null ? Number((loadW / 1000).toFixed(2)) : null,
      battery_soc_pct: rawPayload.socPct !== undefined ? Number(rawPayload.socPct) : null,
      battery_kw: batW !== null ? Number((batW / 1000).toFixed(2)) : null,
      grid_kw: gridW !== null ? Number((gridW / 1000).toFixed(2)) : null,
      irradiance_wm2: rawPayload.irradianceWm2 !== undefined ? Number(rawPayload.irradianceWm2) : null,
      ambient_temp_c: rawPayload.ambientTempC !== undefined ? Number(rawPayload.ambientTempC) : null,
      inverter_temp_c: rawPayload.radiatorTempC !== undefined ? Number(rawPayload.radiatorTempC) : null,
      mppt1_v: rawPayload.pv1VoltageV !== undefined ? Number(rawPayload.pv1VoltageV) : rawPayload.mppt1VoltageV !== undefined ? Number(rawPayload.mppt1VoltageV) : null,
      mppt1_a: rawPayload.pv1CurrentA !== undefined ? Number(rawPayload.pv1CurrentA) : rawPayload.mppt1CurrentA !== undefined ? Number(rawPayload.mppt1CurrentA) : null,
      mppt2_v: rawPayload.pv2VoltageV !== undefined ? Number(rawPayload.pv2VoltageV) : rawPayload.mppt2VoltageV !== undefined ? Number(rawPayload.mppt2VoltageV) : null,
      mppt2_a: rawPayload.pv2CurrentA !== undefined ? Number(rawPayload.pv2CurrentA) : rawPayload.mppt2CurrentA !== undefined ? Number(rawPayload.mppt2CurrentA) : null,
      fault_code: rawPayload.alarmCode ? String(rawPayload.alarmCode) : rawPayload.faultCode ? String(rawPayload.faultCode) : null,
    };
  }

  if (adapterType === 'victron_vrm') {
    const pvW = rawPayload.pv_yield_w !== undefined ? Number(rawPayload.pv_yield_w) : null;
    const acOutW = rawPayload.ac_consumption_w !== undefined ? Number(rawPayload.ac_consumption_w) : null;
    const acInW = rawPayload.grid_in_w !== undefined ? Number(rawPayload.grid_in_w) : rawPayload.grid_power_w !== undefined ? Number(rawPayload.grid_power_w) : null;
    const batW = rawPayload.bat_power_w !== undefined ? Number(rawPayload.bat_power_w) : rawPayload.battery_power_w !== undefined ? Number(rawPayload.battery_power_w) : null;
    return {
      timestamp: ts,
      pv_kw: pvW !== null ? Number((pvW / 1000).toFixed(2)) : null,
      load_kw: acOutW !== null ? Number((acOutW / 1000).toFixed(2)) : null,
      battery_soc_pct: rawPayload.bms_soc !== undefined ? Number(rawPayload.bms_soc) : null,
      battery_kw: batW !== null ? Number((batW / 1000).toFixed(2)) : null,
      grid_kw: acInW !== null ? Number((acInW / 1000).toFixed(2)) : null,
      irradiance_wm2: rawPayload.poa_wm2 !== undefined ? Number(rawPayload.poa_wm2) : null,
      ambient_temp_c: rawPayload.amb_c !== undefined ? Number(rawPayload.amb_c) : null,
      inverter_temp_c: rawPayload.vebus_temp_c !== undefined ? Number(rawPayload.vebus_temp_c) : null,
      mppt1_v: rawPayload.mppt_v !== undefined ? Number(rawPayload.mppt_v) : rawPayload.mppt1_v !== undefined ? Number(rawPayload.mppt1_v) : null,
      mppt1_a: rawPayload.mppt_a !== undefined ? Number(rawPayload.mppt_a) : rawPayload.mppt1_a !== undefined ? Number(rawPayload.mppt1_a) : null,
      mppt2_v: null,
      mppt2_a: null,
      fault_code: rawPayload.vebus_error ? String(rawPayload.vebus_error) : rawPayload.vebus_fault ? String(rawPayload.vebus_fault) : null,
    };
  }

  if (adapterType === 'mqtt_gateway' || adapterType === 'smart_meter') {
    return {
      timestamp: ts,
      pv_kw: rawPayload.pv_kw !== undefined ? Number(rawPayload.pv_kw) : null,
      load_kw: rawPayload.load_kw !== undefined ? Number(rawPayload.load_kw) : null,
      battery_soc_pct: rawPayload.battery_soc_pct !== undefined ? Number(rawPayload.battery_soc_pct) : null,
      battery_kw: rawPayload.battery_kw !== undefined ? Number(rawPayload.battery_kw) : null,
      grid_kw: rawPayload.grid_kw !== undefined ? Number(rawPayload.grid_kw) : null,
      irradiance_wm2: rawPayload.irradiance_wm2 !== undefined ? Number(rawPayload.irradiance_wm2) : null,
      ambient_temp_c: rawPayload.ambient_temp_c !== undefined ? Number(rawPayload.ambient_temp_c) : null,
      inverter_temp_c: rawPayload.inverter_temp_c !== undefined ? Number(rawPayload.inverter_temp_c) : null,
      mppt1_v: rawPayload.mppt1_v !== undefined ? Number(rawPayload.mppt1_v) : null,
      mppt1_a: rawPayload.mppt1_a !== undefined ? Number(rawPayload.mppt1_a) : null,
      mppt2_v: rawPayload.mppt2_v !== undefined ? Number(rawPayload.mppt2_v) : null,
      mppt2_a: rawPayload.mppt2_a !== undefined ? Number(rawPayload.mppt2_a) : null,
      fault_code: rawPayload.fault_code ? String(rawPayload.fault_code) : null,
    };
  }

  // Unified multi-manufacturer normalizer for all 14 brands
  const ext = normalizeExtendedManufacturerPayload(adapterType, rawPayload);
  return {
    timestamp: ext.source_timestamp,
    pv_kw: ext.pv_power_kw,
    load_kw: ext.ac_output_power_kw,
    battery_soc_pct: ext.battery_soc_pct,
    battery_kw: ext.battery_power_kw,
    grid_kw: ext.grid_power_kw,
    irradiance_wm2: ext.irradiance_wm2,
    ambient_temp_c: ext.ambient_temp_c,
    inverter_temp_c: ext.inverter_temp_c,
    mppt1_v: ext.mppt1_v,
    mppt1_a: ext.mppt1_a,
    mppt2_v: ext.mppt2_v,
    mppt2_a: ext.mppt2_a,
    fault_code: ext.fault_code,
  };
}

/**
 * TEL-003 & TEL-005: Authenticate Integration, Enforce MQTT Topic ACL, Deduplicate,
 * Persist Canonical + Extended Telemetry, Interpret Multi-Manufacturer Faults & Raise Alerts
 */
export function ingestAdapterTelemetry(params: {
  tenantId: string;
  actorUserId: string;
  actorRole: UserRole;
  integrationId: string;
  topic?: string;
  credentialFingerprint?: string;
  rawPayload: Record<string, unknown>;
}): {
  quality_flag: TelemetryQualityFlag;
  quality_notes: string[];
  normalized: CanonicalTelemetryInput;
  extended: ExtendedNormalizedTelemetry;
  alerts_raised: string[];
  fault_event_id?: string | null;
  duplicate?: boolean;
  out_of_order?: boolean;
} {
  const integration = db
    .prepare('SELECT * FROM telemetry_integrations WHERE id = ? AND tenant_id = ?')
    .get(params.integrationId, params.tenantId) as
    | {
        id: string;
        tenant_id: string;
        installation_id: string;
        adapter_type: AdapterType;
        device_serial: string;
        mqtt_topic_acl: string;
        credential_fingerprint: string;
        freshness_sla_sec: number;
        last_seen_at: string | null;
      }
    | undefined;

  if (!integration) {
    throw new Error('TELEMETRY_ACL_DENIED: Integration device does not belong to active tenant.');
  }

  // TEL-003: Topic ACL Enforcement preventing cross-device / cross-tenant MQTT publishing
  if (params.topic && params.topic !== integration.mqtt_topic_acl) {
    recordAuditEvent({
      tenant_id: params.tenantId,
      actor_user_id: params.actorUserId,
      actor_role: params.actorRole,
      action: 'MQTT_ACL_VIOLATION_BLOCKED',
      resource_type: 'telemetry_integration',
      resource_id: integration.id,
      details: { expected_acl: integration.mqtt_topic_acl, attempted_topic: params.topic },
    });
    throw new Error(
      `MQTT_TOPIC_ACL_VIOLATION (TEL-003): Device ${integration.device_serial} is restricted to "${integration.mqtt_topic_acl}", rejected "${params.topic}".`
    );
  }

  if (
    params.credentialFingerprint &&
    params.credentialFingerprint !== integration.credential_fingerprint
  ) {
    throw new Error('DEVICE_AUTH_FAILED: Invalid per-device credential fingerprint.');
  }

  const inst = db
    .prepare('SELECT installed_capacity_kwp, system_derate_factor FROM installations WHERE id = ?')
    .get(integration.installation_id) as { installed_capacity_kwp: number; system_derate_factor: number };

  const normalized = normalizeVendorPayload(integration.adapter_type, params.rawPayload);
  const extended = normalizeExtendedManufacturerPayload(integration.adapter_type, params.rawPayload);

  // Resolve linked comm hardware & exact inverter asset if registered
  const commHw = db
    .prepare(
      `SELECT id, inverter_asset_id, manufacturer_id FROM comm_hardware_devices
       WHERE integration_id = ? AND tenant_id = ? LIMIT 1`
    )
    .get(integration.id, params.tenantId) as
    | { id: string; inverter_asset_id: string | null; manufacturer_id: string }
    | undefined;

  const inverterAsset = commHw?.inverter_asset_id
    ? (db
        .prepare('SELECT id, manufacturer_id, model_number FROM inverter_assets WHERE id = ?')
        .get(commHw.inverter_asset_id) as { id: string; manufacturer_id: string; model_number: string } | undefined)
    : (db
        .prepare('SELECT id, manufacturer_id, model_number FROM inverter_assets WHERE installation_id = ? AND tenant_id = ? LIMIT 1')
        .get(integration.installation_id, params.tenantId) as
        | { id: string; manufacturer_id: string; model_number: string }
        | undefined);

  const manufacturerId = resolveAdapterManufacturerId(
    integration.adapter_type,
    commHw?.manufacturer_id || inverterAsset?.manufacturer_id || null
  );

  // Validate ISO-8601 source timestamp
  const parsedMs = new Date(normalized.timestamp).getTime();
  if (Number.isNaN(parsedMs)) {
    throw new Error('INVALID_TIMESTAMP: Telemetry timestamp is not valid ISO-8601.');
  }

  // Deduplication check: same integration + source_timestamp + canonical payload hash
  const payloadHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(params.rawPayload))
    .digest('hex')
    .slice(0, 24);

  const existingDup = db
    .prepare(
      `SELECT id FROM telemetry_extended_records
       WHERE integration_id = ? AND source_timestamp = ? AND payload_hash = ?
       LIMIT 1`
    )
    .get(integration.id, normalized.timestamp, payloadHash) as { id: string } | undefined;

  if (existingDup) {
    return {
      quality_flag: 'valid',
      quality_notes: ['Duplicate telemetry packet suppressed cleanly.'],
      normalized,
      extended,
      alerts_raised: [],
      duplicate: true,
    };
  }

  // TEL-005: Quality, Freshness, Clock Drift, Out-of-order & Physical Outlier Evaluation
  const qualityNotes: string[] = [];
  let qualityFlag: TelemetryQualityFlag = 'valid';
  let outOfOrder = false;

  const lastExt = db
    .prepare(
      `SELECT source_timestamp FROM telemetry_extended_records
       WHERE integration_id = ? ORDER BY source_timestamp DESC LIMIT 1`
    )
    .get(integration.id) as { source_timestamp: string } | undefined;
  if (lastExt && parsedMs < new Date(lastExt.source_timestamp).getTime()) {
    outOfOrder = true;
    qualityNotes.push(`Out-of-order packet (${normalized.timestamp} precedes latest ${lastExt.source_timestamp}).`);
  }

  const driftSec = Math.abs(Date.now() - parsedMs) / 1000;
  if (driftSec > integration.freshness_sla_sec) {
    qualityFlag = 'stale';
    qualityNotes.push(`Clock/freshness drift ${Math.round(driftSec)}s exceeds SLA (${integration.freshness_sla_sec}s).`);
  }

  if (
    (normalized.battery_soc_pct !== null && (normalized.battery_soc_pct < 0 || normalized.battery_soc_pct > 100)) ||
    (normalized.pv_kw !== null && (normalized.pv_kw < 0 || normalized.pv_kw > inst.installed_capacity_kwp * 1.25))
  ) {
    qualityFlag = 'outlier';
    qualityNotes.push(
      `Physical range outlier detected (PV=${normalized.pv_kw} kW vs ${inst.installed_capacity_kwp} kWp or SOC=${normalized.battery_soc_pct}%).`
    );
  }

  const expectedCalc = calculatePvExpectedOutput({
    installed_capacity_kwp: inst.installed_capacity_kwp,
    poa_irradiance_wm2: normalized.irradiance_wm2 ?? 650,
    ambient_temp_c: normalized.ambient_temp_c ?? 30,
    temp_coeff_pmax_pct_per_c: -0.35,
    system_derate_factor: inst.system_derate_factor,
  });

  db.prepare(
    `INSERT INTO telemetry_points (
      tenant_id, installation_id, timestamp, pv_kw, expected_kw, load_kw, battery_soc_pct, battery_kw, grid_kw,
      irradiance_wm2, ambient_temp_c, inverter_temp_c, mppt1_v, mppt1_a, mppt2_v, mppt2_a, fault_code, source_type, quality_flag
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'telemetry', ?)`
  ).run(
    params.tenantId,
    integration.installation_id,
    normalized.timestamp,
    normalized.pv_kw,
    Number(expectedCalc.outputs.expected_kw),
    normalized.load_kw,
    normalized.battery_soc_pct,
    normalized.battery_kw,
    normalized.grid_kw,
    normalized.irradiance_wm2,
    normalized.ambient_temp_c,
    normalized.inverter_temp_c,
    normalized.mppt1_v,
    normalized.mppt1_a,
    normalized.mppt2_v,
    normalized.mppt2_a,
    normalized.fault_code,
    qualityFlag
  );

  // Persist extended multi-manufacturer telemetry record preserving raw payload & hardware identity
  const nowIso = new Date().toISOString();
  const extId = `telext_${crypto.randomUUID().slice(0, 12)}`;
  db.prepare(
    `INSERT INTO telemetry_extended_records (
      id, tenant_id, installation_id, integration_id, inverter_asset_id, manufacturer_id, model_number,
      comm_hardware_id, source_provider, source_timestamp, ingested_at, data_quality, communication_status,
      measurements_json, units_json, raw_payload_json, payload_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    extId,
    params.tenantId,
    integration.installation_id,
    integration.id,
    inverterAsset?.id ?? null,
    manufacturerId,
    inverterAsset?.model_number ?? null,
    commHw?.id ?? null,
    integration.adapter_type,
    normalized.timestamp,
    nowIso,
    qualityFlag,
    qualityFlag === 'stale' ? 'delayed' : 'live',
    JSON.stringify(extended),
    JSON.stringify(EXTENDED_TELEMETRY_UNITS),
    JSON.stringify(params.rawPayload),
    payloadHash
  );

  // Update integration and comm hardware heartbeat
  db.prepare(
    `UPDATE telemetry_integrations SET last_seen_at = ?, status = ?, quality_summary = ? WHERE id = ?`
  ).run(
    nowIso,
    qualityFlag === 'stale' ? 'stale' : 'connected',
    qualityNotes.length > 0 ? qualityNotes.join(' ') : 'Canonical ingestion valid within freshness SLA.',
    integration.id
  );
  if (commHw) {
    db.prepare(
      `UPDATE comm_hardware_devices SET connection_status = ?, last_communication_at = ?, updated_at = ? WHERE id = ?`
    ).run(qualityFlag === 'stale' ? 'degraded' : 'online', nowIso, nowIso, commHw.id);
  }

  // Automatic Telemetry Alert Detection (TEL-005) + Multi-Manufacturer Fault Intelligence
  const alertsRaised: string[] = [];
  let faultEventId: string | null = null;

  const createAlert = (
    alertType: string,
    severity: 'critical' | 'warning',
    metric: string,
    observed: string,
    threshold: string,
    msg: string
  ) => {
    const alertId = `alt_${crypto.randomUUID().slice(0, 8)}`;
    db.prepare(
      `INSERT INTO telemetry_alerts (
        id, tenant_id, installation_id, alert_type, severity, metric_name, observed_value, threshold_value, message, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
    ).run(alertId, params.tenantId, integration.installation_id, alertType, severity, metric, observed, threshold, msg, nowIso);
    alertsRaised.push(alertId);

    try {
      enqueueOrgAlertPushNotifications({
        tenantId: params.tenantId,
        title: `${severity === 'critical' ? 'Critical Solar Alert' : 'Solar Performance Warning'}: ${alertType.replace(/_/g, ' ')}`,
        body: msg,
        severity,
        category: 'solar_alert',
        url: '/?tab=telemetry',
        data: { alert_id: alertId, installation_id: integration.installation_id, alert_type: alertType },
      });
    } catch {
      // Non-blocking push queue enqueue
    }
  };

  if (normalized.inverter_temp_c !== null && normalized.inverter_temp_c >= 44) {
    createAlert(
      'THERMAL_DERATE_THRESHOLD',
      'warning',
      'inverter_temp_c',
      `${normalized.inverter_temp_c}°C`,
      '44°C',
      `Inverter radiator temperature reached ${normalized.inverter_temp_c}°C, entering thermal derating envelope.`
    );
  }

  if (
    normalized.mppt1_a !== null &&
    normalized.mppt2_a !== null &&
    normalized.mppt1_a > 4 &&
    normalized.mppt2_a < 0.5 &&
    (normalized.mppt2_v ?? 0) > 200
  ) {
    createAlert(
      'MPPT_STRING_ASYMMETRY',
      'critical',
      'mppt2_a',
      `${normalized.mppt2_a} A @ ${normalized.mppt2_v} V`,
      '>= 2.0 A balanced',
      `MPPT2 carrying <0.5A at open-circuit voltage (${normalized.mppt2_v}V) while MPPT1 is at ${normalized.mppt1_a}A.`
    );
  }

  if (normalized.fault_code) {
    const faultRec = recordNormalizedFaultEvent({
      tenantId: params.tenantId,
      installationId: integration.installation_id,
      inverterAssetId: inverterAsset?.id ?? null,
      integrationId: integration.id,
      manufacturerId,
      faultCode: normalized.fault_code,
      rawDescription: extended.fault_description,
      occurredAt: normalized.timestamp,
    });
    faultEventId = faultRec.id;

    createAlert(
      'DEVICE_FAULT_CODE',
      faultRec.interpretedFault.severity === 'critical' ? 'critical' : 'warning',
      'fault_code',
      `${normalized.fault_code} (${faultRec.interpretedFault.normalized_category})`,
      'None',
      `${faultRec.interpretedFault.original_description} — ${faultRec.interpretedFault.recommended_action}`
    );
  }

  recordAuditEvent({
    tenant_id: params.tenantId,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: 'TELEMETRY_ADAPTER_INGESTED',
    resource_type: 'telemetry_integration',
    resource_id: integration.id,
    details: {
      adapter: integration.adapter_type,
      manufacturer_id: manufacturerId,
      quality_flag: qualityFlag,
      out_of_order: outOfOrder,
      alerts_raised: alertsRaised,
      fault_event_id: faultEventId,
    },
  });

  return {
    quality_flag: qualityFlag,
    quality_notes: qualityNotes,
    normalized,
    extended,
    alerts_raised: alertsRaised,
    fault_event_id: faultEventId,
    duplicate: false,
    out_of_order: outOfOrder,
  };
}
