import crypto from 'node:crypto';
import { isProduction } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import {
  acquireDeyeAccessToken,
  getIntegrationTransportConfigRow,
  resolveDeyeCloudConfig,
  resolveVictronVrmConfig,
} from './inverterCloudPoller.ts';
import { publishMqttCommand, type MqttPublishResult } from './mqttBrokerClient.ts';
import type { UserRole } from './types.ts';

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

export interface HardwareDispatchOutcome {
  delivered: boolean;
  delivery_status: 'ACKNOWLEDGED' | 'SENT' | 'FAILED' | 'UNCONFIGURED';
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

/**
 * Computes standard Modbus RTU CRC-16 (polynomial 0xA001, initial 0xFFFF, little-endian byte order).
 */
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

/**
 * Encodes a wire-ready Modbus RTU Function Code 06 (Write Single Holding Register) frame in hex.
 */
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
    // mqtt_gateway / smart_meter -> Modbus RTU over EMQX MQTT QoS 1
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

  recordAuditEvent({
    tenant_id: params.command.tenant_id,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action:
      deliveryStatus === 'ACKNOWLEDGED' || deliveryStatus === 'SENT'
        ? params.action === 'rollback'
          ? 'REMOTE_COMMAND_HARDWARE_ROLLED_BACK'
          : 'REMOTE_COMMAND_HARDWARE_DISPATCHED'
        : 'REMOTE_COMMAND_HARDWARE_DISPATCH_INCOMPLETE',
    resource_type: 'remote_command',
    resource_id: params.command.id,
    details: {
      dispatch_id: dispatchId,
      action: params.action,
      transport,
      target_endpoint: targetEndpoint,
      modbus_register: spec.modbus_register,
      modbus_function_code: spec.modbus_function_code,
      applied_value: targetValueStr,
      delivery_status: deliveryStatus,
      http_status: httpStatus,
      latency_ms: latencyMs,
      error: errorMessage,
    },
  });

  const delivered = deliveryStatus === 'ACKNOWLEDGED' || deliveryStatus === 'SENT';
  return {
    delivered,
    delivery_status: deliveryStatus,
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
