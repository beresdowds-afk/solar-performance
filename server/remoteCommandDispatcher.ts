import crypto from 'node:crypto';
import { isProduction } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import {
  acquireDeyeAccessToken,
  getIntegrationTransportConfigRow,
  resolveDeyeCloudConfig,
  resolveVictronVrmConfig,
} from './inverterCloudPoller.ts';
import { recordAdapterCommandMetrics } from './manufacturers/adapterFramework.ts';
import {
  getManufacturerDefinition,
  inferManufacturerIdFromAdapterType,
  type ControlCapabilityTier,
} from './manufacturers/registry.ts';
import { publishMqttCommand, type MqttPublishResult } from './mqttBrokerClient.ts';
import type { ManufacturerId, UserRole } from './types.ts';

export interface RemoteParameterSpec {
  min: number;
  max: number;
  unit: string;
  source: string;
  modbus_function_code: number;
  modbus_register: number;
  modbus_scale: number;
  deye_control_code: string;
  victron_setting_path: string;
}

export const REMOTE_PARAM_SPECS: Record<string, RemoteParameterSpec> = {
  grid_charge_reserve_soc_pct: {
    min: 10,
    max: 50,
    unit: '%',
    source: 'Manufacturer Hybrid Reserve Spec (10–50%)',
    modbus_function_code: 6, // Write Single Holding Register
    modbus_register: 117, // Grid Charge Start SOC (%)
    modbus_scale: 1,
    deye_control_code: 'grid_charge_start_soc',
    victron_setting_path: 'Settings/CGwacs/BatteryLife/MinimumSocLimit',
  },
  max_grid_charge_current_a: {
    min: 10,
    max: 80,
    unit: 'A',
    source: 'Deye/Pylontech Charge Envelope (10A–80A)',
    modbus_function_code: 6,
    modbus_register: 108, // Max Battery Grid Charge Current (A)
    modbus_scale: 1,
    deye_control_code: 'max_grid_charge_current',
    victron_setting_path: 'Settings/SystemSetup/MaxChargeCurrent',
  },
  bulk_charge_voltage_v: {
    min: 52.0,
    max: 53.5,
    unit: 'V',
    source: 'Pylontech US5000 BMS OVP Ceiling (<= 53.5V)',
    modbus_function_code: 6,
    modbus_register: 101, // Absorption / Bulk Charge Voltage (0.01V units)
    modbus_scale: 100,
    deye_control_code: 'absorption_voltage',
    victron_setting_path: 'Settings/SystemSetup/MaxChargeVoltage',
  },
};

export interface RemoteCommandRecord {
  id: string;
  tenant_id: string;
  installation_id: string;
  parameter_name: string;
  current_value: string;
  proposed_value: string;
  unit: string;
  policy_validation_status: string;
  idempotency_key: string;
  status: string;
  rollback_value: string | null;
}

export interface RemoteCommandDispatchRow {
  id: string;
  command_id: string;
  tenant_id: string;
  installation_id: string;
  integration_id: string | null;
  action: 'execute' | 'rollback';
  transport: 'mqtt_modbus' | 'deye_cloud' | 'victron_vrm' | 'unconfigured_transport';
  target_endpoint: string;
  modbus_unit_id: number | null;
  modbus_function_code: number | null;
  modbus_register: number | null;
  applied_value: string;
  payload_json: string;
  delivery_status: 'ACKNOWLEDGED' | 'SENT' | 'FAILED' | 'UNCONFIGURED';
  ack_payload_json: string | null;
  http_status: number | null;
  latency_ms: number;
  error_message: string | null;
  dispatched_by: string;
  dispatched_at: string;
}

export type CommandLifecycleStage =
  | 'REQUESTED'
  | 'VALIDATED'
  | 'AUTHORIZED'
  | 'SUBMITTED'
  | 'PROVIDER_ACCEPTED'
  | 'PROVIDER_REJECTED'
  | 'INVERTER_ACKNOWLEDGED'
  | 'AWAITING_VERIFICATION'
  | 'VERIFIED_SUCCESS'
  | 'VERIFIED_MISMATCH'
  | 'INDETERMINATE';

export interface CommandVerificationRow {
  id: string;
  command_id: string;
  dispatch_id: string | null;
  tenant_id: string;
  installation_id: string;
  manufacturer_id: string | null;
  lifecycle_stage: CommandLifecycleStage;
  verification_status: 'PENDING' | 'VERIFIED_SUCCESS' | 'VERIFIED_MISMATCH' | 'FAILED' | 'INDETERMINATE';
  parameter_name: string;
  original_value: string | null;
  requested_value: string;
  observed_value: string | null;
  verification_source: string | null;
  verification_notes: string | null;
  checked_by: string;
  checked_at: string;
}

export interface HardwareDispatchOutcome {
  delivered: boolean;
  delivery_status: 'ACKNOWLEDGED' | 'SENT' | 'FAILED' | 'UNCONFIGURED';
  lifecycle_stage: CommandLifecycleStage;
  verification_status: 'PENDING' | 'VERIFIED_SUCCESS' | 'VERIFIED_MISMATCH' | 'FAILED' | 'INDETERMINATE';
  manufacturer_id: ManufacturerId | null;
  control_tier: ControlCapabilityTier | 'unknown';
  transport: 'mqtt_modbus' | 'deye_cloud' | 'victron_vrm' | 'unconfigured_transport';
  target_endpoint: string;
  modbus_unit_id: number;
  modbus_function_code: number;
  modbus_register: number;
  modbus_rtu_frame_hex: string;
  applied_value: string;
  http_status: number | null;
  latency_ms: number;
  error: string | null;
  dispatch_id: string;
  strict_rejected?: boolean;
  capability_rejected?: boolean;
  duplicate_prevented?: boolean;
}

type FetchFn = typeof fetch;
type MqttPublishFn = (
  topic: string,
  payload: Record<string, unknown>,
  opts?: { qos?: 0 | 1 | 2; retain?: boolean; timeoutMs?: number }
) => Promise<MqttPublishResult>;

export function isHardwareDispatchStrict(): boolean {
  if (process.env.HARDWARE_DISPATCH_STRICT === 'true') return true;
  if (process.env.HARDWARE_DISPATCH_STRICT === 'false') return false;
  return isProduction();
}

export function computeModbusCrc16(bytes: Uint8Array): [number, number] {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x0001) !== 0) {
        crc = (crc >>> 1) ^ 0xa001;
      } else {
        crc = crc >>> 1;
      }
    }
  }
  return [crc & 0xff, (crc >>> 8) & 0xff];
}

export function buildModbusWriteSingleRegisterFrame(params: {
  unitId: number;
  registerAddress: number;
  rawValue: number;
}): { frameHex: string; pduHex: string; rawRegisterValue: number } {
  const unit = Math.max(1, Math.min(247, Math.trunc(params.unitId)));
  const reg = Math.max(0, Math.min(0xffff, Math.trunc(params.registerAddress)));
  const val = Math.max(0, Math.min(0xffff, Math.round(params.rawValue)));

  const body = Uint8Array.from([
    unit,
    0x06,
    (reg >>> 8) & 0xff,
    reg & 0xff,
    (val >>> 8) & 0xff,
    val & 0xff,
  ]);
  const [crcLo, crcHi] = computeModbusCrc16(body);
  const full = Uint8Array.from([...body, crcLo, crcHi]);

  const toHex = (arr: Uint8Array) =>
    Array.from(arr)
      .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
      .join('');

  return {
    frameHex: toHex(full),
    pduHex: toHex(body),
    rawRegisterValue: val,
  };
}

function deriveMqttCommandTopic(telemetryTopicAcl: string, configuredCommandTopic: string | null): string {
  if (configuredCommandTopic?.trim()) {
    return configuredCommandTopic.trim();
  }
  if (telemetryTopicAcl.endsWith('/telemetry')) {
    return `${telemetryTopicAcl.slice(0, -'/telemetry'.length)}/command`;
  }
  return `${telemetryTopicAcl}/command`;
}

async function fetchWithTimeout(fetchImpl: FetchFn, url: string, init: RequestInit, timeoutMs = 10000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function listCommandDispatches(commandIds: string[]): Map<string, RemoteCommandDispatchRow[]> {
  const map = new Map<string, RemoteCommandDispatchRow[]>();
  if (commandIds.length === 0) return map;
  const placeholders = commandIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT * FROM remote_command_dispatches
       WHERE command_id IN (${placeholders})
       ORDER BY dispatched_at DESC`
    )
    .all(...commandIds) as unknown as RemoteCommandDispatchRow[];

  for (const row of rows) {
    const arr = map.get(row.command_id) || [];
    arr.push(row);
    map.set(row.command_id, arr);
  }
  return map;
}

export function listCommandVerifications(commandIds: string[]): Map<string, CommandVerificationRow[]> {
  const map = new Map<string, CommandVerificationRow[]>();
  if (commandIds.length === 0) return map;
  const placeholders = commandIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT * FROM command_state_verifications
       WHERE command_id IN (${placeholders})
       ORDER BY checked_at DESC`
    )
    .all(...commandIds) as unknown as CommandVerificationRow[];

  for (const row of rows) {
    const arr = map.get(row.command_id) || [];
    arr.push(row);
    map.set(row.command_id, arr);
  }
  return map;
}

export function resolveInstallationControlCapabilities(tenantId: string, installationId: string): {
  manufacturerId: ManufacturerId | null;
  controlTier: ControlCapabilityTier | 'unknown';
  supportsControl: boolean;
  supportedParameters: string[];
  reason: string;
} {
  const invAsset = db
    .prepare(
      `SELECT manufacturer_id, model_number FROM inverter_assets
       WHERE tenant_id = ? AND installation_id = ? AND status = 'active'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(tenantId, installationId) as { manufacturer_id: ManufacturerId; model_number: string } | undefined;

  const integration = db
    .prepare(
      `SELECT adapter_type FROM telemetry_integrations
       WHERE tenant_id = ? AND installation_id = ? AND status != 'paused'
       ORDER BY CASE WHEN status = 'connected' THEN 0 ELSE 1 END, created_at DESC LIMIT 1`
    )
    .get(tenantId, installationId) as { adapter_type: string } | undefined;

  const mfrId = invAsset?.manufacturer_id || (integration ? inferManufacturerIdFromAdapterType(integration.adapter_type) : null);
  if (!mfrId) {
    return {
      manufacturerId: null,
      controlTier: 'unknown',
      supportsControl: false,
      supportedParameters: [],
      reason: 'No registered inverter asset or telemetry integration found for this installation.',
    };
  }

  const def = getManufacturerDefinition(mfrId);
  if (!def) {
    return {
      manufacturerId: mfrId,
      controlTier: 'unknown',
      supportsControl: false,
      supportedParameters: [],
      reason: `Manufacturer "${mfrId}" is not present in the manufacturer registry.`,
    };
  }

  const supportsControl =
    def.control_tier !== 'monitoring_only' &&
    def.control_tier !== 'read_only_local' &&
    def.control_capabilities.length > 0;

  return {
    manufacturerId: def.id,
    controlTier: def.control_tier,
    supportsControl,
    supportedParameters: def.control_capabilities,
    reason: !supportsControl
      ? `${def.name} is classified as "${def.control_tier}" and does not support remote parameter writes.`
      : `${def.name} supports [${def.control_capabilities.join(', ')}] via ${def.control_tier}.`,
  };
}

function recordVerificationEntry(params: {
  commandId: string;
  dispatchId: string | null;
  tenantId: string;
  installationId: string;
  manufacturerId: string | null;
  lifecycleStage: CommandLifecycleStage;
  verificationStatus: CommandVerificationRow['verification_status'];
  parameterName: string;
  originalValue: string | null;
  requestedValue: string;
  observedValue: string | null;
  verificationSource: string | null;
  verificationNotes: string;
  checkedBy: string;
}): CommandVerificationRow {
  const id = `ver_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO command_state_verifications (
      id, command_id, dispatch_id, tenant_id, installation_id, manufacturer_id,
      lifecycle_stage, verification_status, parameter_name, original_value, requested_value,
      observed_value, verification_source, verification_notes, checked_by, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.commandId,
    params.dispatchId,
    params.tenantId,
    params.installationId,
    params.manufacturerId,
    params.lifecycleStage,
    params.verificationStatus,
    params.parameterName,
    params.originalValue,
    params.requestedValue,
    params.observedValue,
    params.verificationSource,
    params.verificationNotes,
    params.checkedBy,
    now
  );

  return {
    id,
    command_id: params.commandId,
    dispatch_id: params.dispatchId,
    tenant_id: params.tenantId,
    installation_id: params.installationId,
    manufacturer_id: params.manufacturerId,
    lifecycle_stage: params.lifecycleStage,
    verification_status: params.verificationStatus,
    parameter_name: params.parameterName,
    original_value: params.originalValue,
    requested_value: params.requestedValue,
    observed_value: params.observedValue,
    verification_source: params.verificationSource,
    verification_notes: params.verificationNotes,
    checked_by: params.checkedBy,
    checked_at: now,
  };
}

export async function dispatchRemoteCommandToHardware(params: {
  command: RemoteCommandRecord;
  action: 'execute' | 'rollback';
  actorUserId: string;
  actorRole: UserRole;
  fetchImpl?: FetchFn;
  mqttPublishImpl?: MqttPublishFn;
}): Promise<HardwareDispatchOutcome> {
  const startedAt = Date.now();
  const spec = REMOTE_PARAM_SPECS[params.command.parameter_name];
  if (!spec) {
    throw new Error(`UNSUPPORTED_L2_PARAMETER: "${params.command.parameter_name}" has no permitted Modbus/cloud register mapping.`);
  }

  const targetValueStr =
    params.action === 'rollback'
      ? String(params.command.rollback_value ?? params.command.current_value)
      : String(params.command.proposed_value);

  const numericValue = Number(targetValueStr);
  if (Number.isNaN(numericValue) || numericValue < spec.min || numericValue > spec.max) {
    throw new Error(
      `L2_BOUNDS_VIOLATION: Target value ${targetValueStr}${spec.unit} for "${params.command.parameter_name}" is outside [${spec.min}${spec.unit}, ${spec.max}${spec.unit}].`
    );
  }

  // Duplicate dispatch prevention: do not repeat already acknowledged/sent action for the same command
  const existingSuccess = db
    .prepare(
      `SELECT id, transport, target_endpoint, modbus_unit_id, modbus_function_code, modbus_register, delivery_status, http_status
       FROM remote_command_dispatches
       WHERE command_id = ? AND action = ? AND delivery_status IN ('ACKNOWLEDGED', 'SENT')
       ORDER BY dispatched_at DESC LIMIT 1`
    )
    .get(params.command.id, params.action) as
    | {
        id: string;
        transport: HardwareDispatchOutcome['transport'];
        target_endpoint: string;
        modbus_unit_id: number | null;
        modbus_function_code: number | null;
        modbus_register: number | null;
        delivery_status: 'ACKNOWLEDGED' | 'SENT';
        http_status: number | null;
      }
    | undefined;

  const caps = resolveInstallationControlCapabilities(params.command.tenant_id, params.command.installation_id);

  if (existingSuccess) {
    const frame = buildModbusWriteSingleRegisterFrame({
      unitId: existingSuccess.modbus_unit_id ?? 1,
      registerAddress: spec.modbus_register,
      rawValue: numericValue * spec.modbus_scale,
    });
    return {
      delivered: true,
      delivery_status: existingSuccess.delivery_status,
      lifecycle_stage: 'AWAITING_VERIFICATION',
      verification_status: 'PENDING',
      manufacturer_id: caps.manufacturerId,
      control_tier: caps.controlTier,
      transport: existingSuccess.transport,
      target_endpoint: existingSuccess.target_endpoint,
      modbus_unit_id: existingSuccess.modbus_unit_id ?? 1,
      modbus_function_code: existingSuccess.modbus_function_code ?? spec.modbus_function_code,
      modbus_register: existingSuccess.modbus_register ?? spec.modbus_register,
      modbus_rtu_frame_hex: frame.frameHex,
      applied_value: targetValueStr,
      http_status: existingSuccess.http_status,
      latency_ms: 0,
      error: null,
      dispatch_id: existingSuccess.id,
      duplicate_prevented: true,
    };
  }

  // Capability-aware authorization (Section 10): reject monitoring-only / read-only / unsupported parameters
  if (
    caps.manufacturerId &&
    (caps.controlTier === 'monitoring_only' ||
      caps.controlTier === 'read_only_local' ||
      !caps.supportedParameters.includes(params.command.parameter_name))
  ) {
    const dispatchId = `dsp_${crypto.randomUUID().slice(0, 12)}`;
    const frame = buildModbusWriteSingleRegisterFrame({
      unitId: 1,
      registerAddress: spec.modbus_register,
      rawValue: numericValue * spec.modbus_scale,
    });
    const capError = `CAPABILITY_NOT_SUPPORTED: ${caps.reason}`;
    recordVerificationEntry({
      commandId: params.command.id,
      dispatchId,
      tenantId: params.command.tenant_id,
      installationId: params.command.installation_id,
      manufacturerId: caps.manufacturerId,
      lifecycleStage: 'PROVIDER_REJECTED',
      verificationStatus: 'FAILED',
      parameterName: params.command.parameter_name,
      originalValue: params.command.current_value,
      requestedValue: targetValueStr,
      observedValue: null,
      verificationSource: 'capability_gate',
      verificationNotes: capError,
      checkedBy: params.actorUserId,
    });
    recordAuditEvent({
      tenant_id: params.command.tenant_id,
      actor_user_id: params.actorUserId,
      actor_role: params.actorRole,
      action: 'REMOTE_COMMAND_CAPABILITY_BLOCKED',
      resource_type: 'remote_command',
      resource_id: params.command.id,
      details: { manufacturer_id: caps.manufacturerId, control_tier: caps.controlTier, parameter: params.command.parameter_name },
    });
    return {
      delivered: false,
      delivery_status: 'FAILED',
      lifecycle_stage: 'PROVIDER_REJECTED',
      verification_status: 'FAILED',
      manufacturer_id: caps.manufacturerId,
      control_tier: caps.controlTier,
      transport: 'unconfigured_transport',
      target_endpoint: 'blocked://unsupported-device-capability',
      modbus_unit_id: 1,
      modbus_function_code: spec.modbus_function_code,
      modbus_register: spec.modbus_register,
      modbus_rtu_frame_hex: frame.frameHex,
      applied_value: targetValueStr,
      http_status: 400,
      latency_ms: Date.now() - startedAt,
      error: capError,
      dispatch_id: dispatchId,
      capability_rejected: true,
    };
  }

  // Resolve active telemetry integration for this installation
  const integration = db
    .prepare(
      `SELECT id, adapter_type, device_serial, mqtt_topic_acl, status
       FROM telemetry_integrations
       WHERE installation_id = ? AND tenant_id = ? AND status != 'paused'
       ORDER BY CASE WHEN status = 'connected' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 1`
    )
    .get(params.command.installation_id, params.command.tenant_id) as
    | {
        id: string;
        adapter_type: string;
        device_serial: string;
        mqtt_topic_acl: string;
        status: string;
      }
    | undefined;

  const configRow = integration ? getIntegrationTransportConfigRow(integration.id) : null;
  const modbusUnitId = configRow?.modbus_unit_id ?? 1;
  const modbusFrame = buildModbusWriteSingleRegisterFrame({
    unitId: modbusUnitId,
    registerAddress: spec.modbus_register,
    rawValue: numericValue * spec.modbus_scale,
  });

  const dispatchId = `dsp_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const fetchImpl = params.fetchImpl || fetch;
  const mqttPublishImpl = params.mqttPublishImpl || publishMqttCommand;

  let transport: HardwareDispatchOutcome['transport'] = 'unconfigured_transport';
  let targetEndpoint = 'unconfigured://no-active-device-adapter';
  let payloadObj: Record<string, unknown> = {};
  let deliveryStatus: HardwareDispatchOutcome['delivery_status'] = 'UNCONFIGURED';
  let ackPayload: Record<string, unknown> | null = null;
  let httpStatus: number | null = null;
  let errorMessage: string | null = null;

  if (!integration) {
    errorMessage = 'No active telemetry device integration is registered for this installation.';
    payloadObj = {
      protocol: 'modbus_rtu_fc06',
      action: params.action,
      idempotency_key: params.command.idempotency_key,
      parameter_name: params.command.parameter_name,
      value: numericValue,
      unit: spec.unit,
      modbus_unit_id: modbusUnitId,
      modbus_register: spec.modbus_register,
      modbus_rtu_frame_hex: modbusFrame.frameHex,
    };
  } else if (integration.adapter_type === 'deye_cloud') {
    transport = 'deye_cloud';
    const deyeCfg = resolveDeyeCloudConfig(configRow);
    const deviceSn = configRow?.vendor_device_sn?.trim() || integration.device_serial;
    targetEndpoint = `${deyeCfg.baseUrl}/v1.0/order/customControl`;
    payloadObj = {
      deviceSn,
      action: params.action,
      idempotencyKey: `${params.command.idempotency_key}:${params.action}`,
      controlCode: spec.deye_control_code,
      parameter: params.command.parameter_name,
      value: numericValue,
      unit: spec.unit,
      content: modbusFrame.frameHex,
      modbusRegister: spec.modbus_register,
      modbusRawValue: modbusFrame.rawRegisterValue,
      timeoutSeconds: 15,
    };

    if (!deyeCfg.configured) {
      deliveryStatus = 'UNCONFIGURED';
      errorMessage = 'Deye Cloud API credentials are not configured in server environment or device transport settings.';
    } else {
      try {
        const token = await acquireDeyeAccessToken(deyeCfg, fetchImpl);
        const resp = await fetchWithTimeout(fetchImpl, targetEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Idempotency-Key': `${params.command.idempotency_key}:${params.action}`,
          },
          body: JSON.stringify({
            deviceSn,
            content: modbusFrame.frameHex,
            timeoutSeconds: 15,
          }),
        });
        httpStatus = resp.status;
        const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        ackPayload = body;
        if (resp.ok && body.success !== false) {
          deliveryStatus = 'ACKNOWLEDGED';
        } else {
          deliveryStatus = 'FAILED';
          errorMessage = `Deye Cloud customControl rejected command (HTTP ${resp.status}): ${String(body.msg || body.error || 'upstream error')}`;
        }
      } catch (err) {
        deliveryStatus = 'FAILED';
        errorMessage = err instanceof Error ? err.message : 'Deye Cloud control dispatch failed';
      }
    }
  } else if (integration.adapter_type === 'victron_vrm') {
    transport = 'victron_vrm';
    const vrmCfg = resolveVictronVrmConfig(configRow);
    const siteId = vrmCfg.siteId || (/^\d+$/.test(integration.device_serial) ? integration.device_serial : null);
    targetEndpoint = siteId
      ? `${vrmCfg.baseUrl}/v2/installations/${encodeURIComponent(siteId)}/settings`
      : `${vrmCfg.baseUrl}/v2/installations/<siteId>/settings`;
    payloadObj = {
      action: params.action,
      idempotency_key: `${params.command.idempotency_key}:${params.action}`,
      setting_path: spec.victron_setting_path,
      parameter_name: params.command.parameter_name,
      value: numericValue,
      unit: spec.unit,
      modbus_register: spec.modbus_register,
      modbus_rtu_frame_hex: modbusFrame.frameHex,
    };

    if (!vrmCfg.configured || !vrmCfg.accessToken || !siteId) {
      deliveryStatus = 'UNCONFIGURED';
      errorMessage = 'Victron VRM access token and numeric vendor_site_id are required for physical VRM parameter writes.';
    } else {
      try {
        const resp = await fetchWithTimeout(fetchImpl, targetEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Authorization': `Token ${vrmCfg.accessToken}`,
            'X-Idempotency-Key': `${params.command.idempotency_key}:${params.action}`,
          },
          body: JSON.stringify({
            idSite: Number(siteId) || siteId,
            setting: spec.victron_setting_path,
            value: numericValue,
            unit: spec.unit,
          }),
        });
        httpStatus = resp.status;
        const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        ackPayload = body;
        if (resp.ok && body.success !== false) {
          deliveryStatus = 'ACKNOWLEDGED';
        } else {
          deliveryStatus = 'FAILED';
          errorMessage = `Victron VRM settings write rejected (HTTP ${resp.status}): ${String(body.error_code || body.message || 'upstream error')}`;
        }
      } catch (err) {
        deliveryStatus = 'FAILED';
        errorMessage = err instanceof Error ? err.message : 'Victron VRM settings write failed';
      }
    }
  } else {
    // Authorized local Modbus RTU over MQTT QoS 1
    transport = 'mqtt_modbus';
    const commandTopic = deriveMqttCommandTopic(integration.mqtt_topic_acl, configRow?.mqtt_command_topic ?? null);
    targetEndpoint = `mqtt://${commandTopic}`;
    payloadObj = {
      protocol: 'modbus_rtu_over_mqtt',
      command_id: params.command.id,
      action: params.action,
      idempotency_key: `${params.command.idempotency_key}:${params.action}`,
      device_serial: integration.device_serial,
      parameter_name: params.command.parameter_name,
      value: numericValue,
      unit: spec.unit,
      modbus: {
        unit_id: modbusUnitId,
        function_code: spec.modbus_function_code,
        register_address: spec.modbus_register,
        raw_value: modbusFrame.rawRegisterValue,
        scale: spec.modbus_scale,
        rtu_frame_hex: modbusFrame.frameHex,
      },
      issued_at: now,
    };

    const pub = await mqttPublishImpl(commandTopic, payloadObj, { qos: 1, timeoutMs: 6000 });
    if (pub.ok) {
      deliveryStatus = 'SENT';
      ackPayload = { mqtt_qos: 1, broker_puback: true, topic: pub.topic, latency_ms: pub.latencyMs };
    } else if (pub.unconfigured) {
      deliveryStatus = 'UNCONFIGURED';
      errorMessage = pub.error || 'MQTT_BROKER_URL is not configured.';
    } else {
      deliveryStatus = 'FAILED';
      errorMessage = pub.error || 'MQTT publish failed.';
    }
  }

  const latencyMs = Date.now() - startedAt;

  db.prepare(
    `INSERT INTO remote_command_dispatches (
      id, command_id, tenant_id, installation_id, integration_id, action, transport, target_endpoint,
      modbus_unit_id, modbus_function_code, modbus_register, applied_value, payload_json,
      delivery_status, ack_payload_json, http_status, latency_ms, error_message, dispatched_by, dispatched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    dispatchId,
    params.command.id,
    params.command.tenant_id,
    params.command.installation_id,
    integration?.id || null,
    params.action,
    transport,
    targetEndpoint,
    modbusUnitId,
    spec.modbus_function_code,
    spec.modbus_register,
    targetValueStr,
    JSON.stringify(payloadObj),
    deliveryStatus,
    ackPayload ? JSON.stringify(ackPayload) : null,
    httpStatus,
    latencyMs,
    errorMessage,
    params.actorUserId,
    now
  );

  const delivered = deliveryStatus === 'ACKNOWLEDGED' || deliveryStatus === 'SENT';
  // Requirement Section 11: Provider HTTP 200 / MQTT PUBACK does NOT establish physical state change!
  // Always enter AWAITING_VERIFICATION until physical parameter state is independently re-read.
  const lifecycleStage: CommandLifecycleStage = delivered
    ? 'AWAITING_VERIFICATION'
    : deliveryStatus === 'FAILED'
      ? 'PROVIDER_REJECTED'
      : 'AUTHORIZED';
  const verificationStatus: HardwareDispatchOutcome['verification_status'] = delivered
    ? 'PENDING'
    : deliveryStatus === 'FAILED'
      ? 'FAILED'
      : 'INDETERMINATE';

  recordVerificationEntry({
    commandId: params.command.id,
    dispatchId,
    tenantId: params.command.tenant_id,
    installationId: params.command.installation_id,
    manufacturerId: caps.manufacturerId,
    lifecycleStage,
    verificationStatus,
    parameterName: params.command.parameter_name,
    originalValue: params.command.current_value,
    requestedValue: targetValueStr,
    observedValue: null,
    verificationSource: transport,
    verificationNotes: delivered
      ? `Submitted via ${transport} (${deliveryStatus}). Awaiting independent physical parameter re-read verification.`
      : errorMessage || 'Hardware transport unconfigured; physical state unchanged.',
    checkedBy: params.actorUserId,
  });

  if (caps.manufacturerId && delivered) {
    recordAdapterCommandMetrics(caps.manufacturerId, false);
  }

  recordAuditEvent({
    tenant_id: params.command.tenant_id,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: delivered
      ? params.action === 'rollback'
        ? 'REMOTE_COMMAND_HARDWARE_ROLLED_BACK'
        : 'REMOTE_COMMAND_HARDWARE_DISPATCHED'
      : 'REMOTE_COMMAND_HARDWARE_DISPATCH_INCOMPLETE',
    resource_type: 'remote_command',
    resource_id: params.command.id,
    details: {
      dispatch_id: dispatchId,
      action: params.action,
      manufacturer_id: caps.manufacturerId,
      transport,
      target_endpoint: targetEndpoint,
      modbus_register: spec.modbus_register,
      applied_value: targetValueStr,
      delivery_status: deliveryStatus,
      lifecycle_stage: lifecycleStage,
      verification_status: verificationStatus,
      http_status: httpStatus,
      latency_ms: latencyMs,
      error: errorMessage,
    },
  });

  return {
    delivered,
    delivery_status: deliveryStatus,
    lifecycle_stage: lifecycleStage,
    verification_status: verificationStatus,
    manufacturer_id: caps.manufacturerId,
    control_tier: caps.controlTier,
    transport,
    target_endpoint: targetEndpoint,
    modbus_unit_id: modbusUnitId,
    modbus_function_code: spec.modbus_function_code,
    modbus_register: spec.modbus_register,
    modbus_rtu_frame_hex: modbusFrame.frameHex,
    applied_value: targetValueStr,
    http_status: httpStatus,
    latency_ms: latencyMs,
    error: errorMessage,
    dispatch_id: dispatchId,
    strict_rejected: deliveryStatus === 'UNCONFIGURED' && isHardwareDispatchStrict(),
  };
}

/**
 * Section 11: Independent Physical State Verification.
 * Re-reads the affected inverter parameter after dispatch and compares observed vs requested value.
 * Never reports VERIFIED_SUCCESS unless an independent post-execution readback matches the requested value.
 */
export async function verifyRemoteCommandPhysicalState(params: {
  command: RemoteCommandRecord;
  actorUserId: string;
  actorRole: UserRole;
  readParameterImpl?: (parameterName: string) => Promise<{ observedValue: string | number | null; source: string }>;
}): Promise<CommandVerificationRow> {
  const latestDispatch = db
    .prepare(
      `SELECT id, action, applied_value, delivery_status, dispatched_at
       FROM remote_command_dispatches
       WHERE command_id = ?
       ORDER BY dispatched_at DESC LIMIT 1`
    )
    .get(params.command.id) as
    | { id: string; action: 'execute' | 'rollback'; applied_value: string; delivery_status: string; dispatched_at: string }
    | undefined;

  const caps = resolveInstallationControlCapabilities(params.command.tenant_id, params.command.installation_id);
  const requestedValue = latestDispatch?.applied_value ?? params.command.proposed_value;

  if (!latestDispatch || !['ACKNOWLEDGED', 'SENT'].includes(latestDispatch.delivery_status)) {
    return recordVerificationEntry({
      commandId: params.command.id,
      dispatchId: latestDispatch?.id ?? null,
      tenantId: params.command.tenant_id,
      installationId: params.command.installation_id,
      manufacturerId: caps.manufacturerId,
      lifecycleStage: 'INDETERMINATE',
      verificationStatus: 'INDETERMINATE',
      parameterName: params.command.parameter_name,
      originalValue: params.command.current_value,
      requestedValue,
      observedValue: null,
      verificationSource: 'none',
      verificationNotes: 'Command has not been confirmed delivered to physical hardware; state cannot be verified.',
      checkedBy: params.actorUserId,
    });
  }

  let observedRaw: string | number | null = null;
  let source = 'post_dispatch_telemetry_readback';

  if (params.readParameterImpl) {
    const read = await params.readParameterImpl(params.command.parameter_name);
    observedRaw = read.observedValue;
    source = read.source;
  } else {
    // Check latest post-dispatch telemetry_extended_records for reported parameter readback
    const ext = db
      .prepare(
        `SELECT measurements_json, raw_payload_json, source_provider, source_timestamp
         FROM telemetry_extended_records
         WHERE tenant_id = ? AND installation_id = ? AND ingested_at >= ?
         ORDER BY ingested_at DESC LIMIT 1`
      )
      .get(params.command.tenant_id, params.command.installation_id, latestDispatch.dispatched_at) as
      | { measurements_json: string; raw_payload_json: string; source_provider: string; source_timestamp: string }
      | undefined;

    if (ext) {
      source = `telemetry_readback:${ext.source_provider}@${ext.source_timestamp}`;
      const raw = JSON.parse(ext.raw_payload_json) as Record<string, unknown>;
      const meas = JSON.parse(ext.measurements_json) as Record<string, unknown>;
      if (raw[params.command.parameter_name] !== undefined) {
        observedRaw = raw[params.command.parameter_name] as string | number;
      } else if (params.command.parameter_name === 'max_grid_charge_current_a' && meas.battery_charge_limit_a != null) {
        observedRaw = Number(meas.battery_charge_limit_a);
      }
    }
  }

  let lifecycleStage: CommandLifecycleStage;
  let verificationStatus: CommandVerificationRow['verification_status'];
  let notes: string;

  if (observedRaw === null || observedRaw === undefined || String(observedRaw).trim() === '') {
    lifecycleStage = 'INDETERMINATE';
    verificationStatus = 'INDETERMINATE';
    notes =
      'No post-execution parameter readback received from inverter yet. State remains unverified/indeterminate until device reports the updated register.';
  } else {
    const reqNum = Number(requestedValue);
    const obsNum = Number(observedRaw);
    const matches =
      !Number.isNaN(reqNum) && !Number.isNaN(obsNum)
        ? Math.abs(reqNum - obsNum) <= 0.1
        : String(observedRaw).trim() === String(requestedValue).trim();

    if (matches) {
      lifecycleStage = 'VERIFIED_SUCCESS';
      verificationStatus = 'VERIFIED_SUCCESS';
      notes = `Independent readback confirmed ${params.command.parameter_name}=${observedRaw}${params.command.unit} matches requested ${requestedValue}${params.command.unit}.`;
      if (caps.manufacturerId) {
        recordAdapterCommandMetrics(caps.manufacturerId, true);
      }
    } else {
      lifecycleStage = 'VERIFIED_MISMATCH';
      verificationStatus = 'VERIFIED_MISMATCH';
      notes = `Physical state mismatch: inverter reported ${observedRaw}${params.command.unit} instead of requested ${requestedValue}${params.command.unit}.`;
    }
  }

  const row = recordVerificationEntry({
    commandId: params.command.id,
    dispatchId: latestDispatch.id,
    tenantId: params.command.tenant_id,
    installationId: params.command.installation_id,
    manufacturerId: caps.manufacturerId,
    lifecycleStage,
    verificationStatus,
    parameterName: params.command.parameter_name,
    originalValue: params.command.current_value,
    requestedValue,
    observedValue: observedRaw !== null && observedRaw !== undefined ? String(observedRaw) : null,
    verificationSource: source,
    verificationNotes: notes,
    checkedBy: params.actorUserId,
  });

  recordAuditEvent({
    tenant_id: params.command.tenant_id,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: 'REMOTE_COMMAND_PHYSICAL_STATE_VERIFIED',
    resource_type: 'remote_command',
    resource_id: params.command.id,
    details: {
      verification_id: row.id,
      lifecycle_stage: lifecycleStage,
      verification_status: verificationStatus,
      requested_value: requestedValue,
      observed_value: row.observed_value,
      source,
    },
  });

  return row;
}
