import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { db, initSchema } from '../server/db.ts';
import { seedDemoDataIfEnabled, seedEssentialCatalogIfEmpty } from '../server/seed.ts';
import {
  getIntegrationTransportConfigRow,
  getRedactedTransportConfig,
  pollDueIntegrations,
  pollSingleIntegration,
  upsertIntegrationTransportConfig,
  validateVendorCloudUrl,
} from '../server/inverterCloudPoller.ts';
import {
  getDesiredMqttTopics,
  handleIncomingMqttMessage,
  validateMqttBrokerUrl,
} from '../server/mqttBrokerClient.ts';
import {
  buildModbusWriteSingleRegisterFrame,
  dispatchRemoteCommandToHardware,
  listCommandDispatches,
} from '../server/remoteCommandDispatcher.ts';

process.env.SEED_DEMO_DATA = 'true';
process.env.ALLOW_DEV_PERSONA_HEADERS = 'true';
initSchema();
seedEssentialCatalogIfEmpty();
seedDemoDataIfEnabled();

function ensureTestFixture(): { tenantId: string; installationId: string; principalUserId: string; customerId: string } {
  const tenant = db.prepare('SELECT id FROM tenants LIMIT 1').get() as { id: string } | undefined;
  let tenantId = tenant?.id;
  if (!tenantId) {
    tenantId = `ten_hw_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO tenants (id, name, slug, primary_region, supported_languages, shadow_mode, autonomy_max_level, support_email, support_phone, created_at)
       VALUES (?, 'HW Test Tenant', ?, 'NG', '["en"]', 0, 'L1', 'ops@hw.test', '+2348000000000', ?)`
    ).run(tenantId, tenantId, new Date().toISOString());
  }

  let user = db
    .prepare(`SELECT id FROM tenant_users WHERE tenant_id = ? AND role = 'installer_principal' LIMIT 1`)
    .get(tenantId) as { id: string } | undefined;
  if (!user) {
    const uid = `usr_hw_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO tenant_users (id, tenant_id, name, email, role, region, active)
       VALUES (?, ?, 'HW Principal', 'principal@hw.test', 'installer_principal', 'NG', 1)`
    ).run(uid, tenantId);
    user = { id: uid };
  }

  let customer = db.prepare('SELECT id FROM customers WHERE tenant_id = ? LIMIT 1').get(tenantId) as { id: string } | undefined;
  if (!customer) {
    const cid = `cust_hw_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO customers (id, tenant_id, name, contact_channel, phone_or_handle, telemetry_consent, consent_recorded_at)
       VALUES (?, ?, 'HW Customer', 'email', 'cust@hw.test', 1, ?)`
    ).run(cid, tenantId, new Date().toISOString());
    customer = { id: cid };
  }

  let inst = db.prepare('SELECT id FROM installations WHERE tenant_id = ? LIMIT 1').get(tenantId) as { id: string } | undefined;
  if (!inst) {
    const iid = `inst_hw_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO installations (
        id, tenant_id, customer_id, site_name, city, country, latitude, longitude, timezone,
        installed_capacity_kwp, inverter_model_id, inverter_capacity_kw, inverter_surge_kw, inverter_efficiency,
        battery_model_id, battery_nominal_kwh, battery_chemistry, battery_permitted_dod, battery_soh,
        module_model_id, system_derate_factor, commissioning_date, commissioning_baseline_kw, baseline_source,
        string_topology, status, current_revision
      ) VALUES (?, ?, ?, 'HW Base Site', 'Lagos', 'Nigeria', 6.5244, 3.3792, 'Africa/Lagos',
        10.0, 'inv-deye-8k', 8.0, 16.0, 0.97, 'bat-pylon-5k', 15.0, 'LFP', 0.85, 0.98,
        'mod-jinko-550', 0.82, '2025-01-01', 8.2, 'commissioning', '[]', 'nominal', 1)`
    ).run(iid, tenantId, customer.id);
    inst = { id: iid };
  }

  return {
    tenantId,
    installationId: inst.id,
    principalUserId: user.id,
    customerId: customer.id,
  };
}

const FIXTURE = ensureTestFixture();

function createTestIntegration(params: {
  adapterType: 'mqtt_gateway' | 'deye_cloud' | 'victron_vrm';
  serial: string;
  pollingIntervalSec?: number;
  installationId?: string;
}): { id: string; topic: string; fingerprint: string; installationId: string } {
  const id = `int_test_${crypto.randomUUID().slice(0, 8)}`;
  const installationId = params.installationId || FIXTURE.installationId;
  const topic = `tenants/${FIXTURE.tenantId}/devices/${params.serial}/telemetry`;
  const fingerprint = `sha256:${crypto.createHash('sha256').update(`${id}:${params.serial}`).digest('hex').slice(0, 16)}`;
  db.prepare(
    `INSERT INTO telemetry_integrations (
      id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl,
      credential_fingerprint, polling_interval_sec, freshness_sla_sec, last_seen_at, status, quality_summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 600, NULL, 'connected', 'Test device', ?)`
  ).run(
    id,
    FIXTURE.tenantId,
    installationId,
    params.adapterType,
    params.serial,
    topic,
    fingerprint,
    params.pollingIntervalSec ?? 60,
    new Date().toISOString()
  );
  return { id, topic, fingerprint, installationId };
}

function createTestInstallation(siteName: string): string {
  const id = `inst_test_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO installations (
      id, tenant_id, customer_id, site_name, city, country, latitude, longitude, timezone,
      installed_capacity_kwp, inverter_model_id, inverter_capacity_kw, inverter_surge_kw, inverter_efficiency,
      battery_model_id, battery_nominal_kwh, battery_chemistry, battery_permitted_dod, battery_soh,
      module_model_id, system_derate_factor, commissioning_date, commissioning_baseline_kw, baseline_source,
      string_topology, status, current_revision
    ) VALUES (?, ?, ?, ?, 'Lagos', 'Nigeria', 6.5244, 3.3792, 'Africa/Lagos',
      10.0, 'inv-deye-8k', 8.0, 16.0, 0.97, 'bat-pylon-5k', 15.0, 'LFP', 0.85, 0.98,
      'mod-jinko-550', 0.82, '2025-01-01', 8.2, 'commissioning', '[]', 'nominal', 1)`
  ).run(id, FIXTURE.tenantId, FIXTURE.customerId, siteName);
  return id;
}

function createTestRemoteCommand(params: {
  installationId: string;
  parameterName: string;
  currentValue: string;
  proposedValue: string;
  unit: string;
}) {
  const id = `rcmd_t_${crypto.randomUUID().slice(0, 8)}`;
  const idem = `idem-${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO remote_commands (
      id, tenant_id, installation_id, case_id, parameter_name, current_value, proposed_value, unit,
      manufacturer_source, expected_effect, policy_validation_status, policy_notes, idempotency_key,
      status, proposed_by, rollback_value, created_at
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 'Test spec', 'Test effect', 'passed', 'Validated', ?, 'proposed', ?, ?, ?)`
  ).run(
    id,
    FIXTURE.tenantId,
    params.installationId,
    params.parameterName,
    params.currentValue,
    params.proposedValue,
    params.unit,
    idem,
    FIXTURE.principalUserId,
    params.currentValue,
    now
  );
  return {
    id,
    tenant_id: FIXTURE.tenantId,
    installation_id: params.installationId,
    parameter_name: params.parameterName,
    current_value: params.currentValue,
    proposed_value: params.proposedValue,
    unit: params.unit,
    policy_validation_status: 'passed',
    idempotency_key: idem,
    status: 'proposed',
    rollback_value: params.currentValue,
  };
}

describe('Live MQTT Broker Listener, Inverter Cloud Poller & Physical L2 Hardware Dispatch', () => {
  it('validates MQTT broker URLs (allows mqtts/wss, blocks metadata IPs & invalid schemes)', () => {
    const ok = validateMqttBrokerUrl('mqtts://user:secret@broker.emqx.io:8883');
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.redacted, 'mqtts://broker.emqx.io:8883');
      assert.ok(!ok.redacted.includes('secret'));
    }

    const meta = validateMqttBrokerUrl('mqtt://169.254.169.254:1883');
    assert.equal(meta.ok, false);

    const badScheme = validateMqttBrokerUrl('http://broker.emqx.io:8883');
    assert.equal(badScheme.ok, false);
  });

  it('ingests live MQTT broker messages with topic ACL enforcement and rejects malformed or unmatched topics', () => {
    const dev = createTestIntegration({
      adapterType: 'mqtt_gateway',
      serial: `EMQX-LIVE-${crypto.randomUUID().slice(0, 6)}`,
    });

    assert.ok(getDesiredMqttTopics().includes(dev.topic));

    const validRes = handleIncomingMqttMessage(
      dev.topic,
      Buffer.from(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          pv_kw: 4.85,
          load_kw: 1.9,
          battery_soc_pct: 82,
          inverter_temp_c: 39,
          irradiance_wm2: 780,
        })
      )
    );
    assert.equal(validRes.ok, true);
    assert.equal(validRes.integration_id, dev.id);
    assert.equal(validRes.quality_flag, 'valid');

    const badTopic = handleIncomingMqttMessage(
      'tenants/other_tenant/devices/spoof/telemetry',
      JSON.stringify({ pv_kw: 2 })
    );
    assert.equal(badTopic.ok, false);
    assert.equal(badTopic.error, 'MQTT_TOPIC_UNMATCHED');

    const badJson = handleIncomingMqttMessage(dev.topic, '{not valid json');
    assert.equal(badJson.ok, false);
    assert.equal(badJson.error, 'MQTT_PAYLOAD_INVALID_JSON');
  });

  it('enforces official vendor cloud host allowlists and encrypts per-device credentials at rest', () => {
    assert.equal(validateVendorCloudUrl('deye_cloud', 'https://eu1-developer.deyecloud.com').ok, true);
    assert.equal(validateVendorCloudUrl('victron_vrm', 'https://vrmapi.victronenergy.com').ok, true);

    assert.equal(validateVendorCloudUrl('deye_cloud', 'http://eu1-developer.deyecloud.com').ok, false);
    assert.equal(validateVendorCloudUrl('deye_cloud', 'https://169.254.169.254/latest').ok, false);
    assert.equal(validateVendorCloudUrl('deye_cloud', 'https://evil-attacker.example.com').ok, false);
    assert.equal(validateVendorCloudUrl('victron_vrm', 'https://127.0.0.1/v2').ok, false);

    const dev = createTestIntegration({
      adapterType: 'victron_vrm',
      serial: `VRM-ENC-${crypto.randomUUID().slice(0, 6)}`,
    });

    const redacted = upsertIntegrationTransportConfig({
      integrationId: dev.id,
      tenantId: FIXTURE.tenantId,
      adapterType: 'victron_vrm',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      vendorSiteId: '449912',
      modbusUnitId: 5,
      credentials: { accessToken: 'vrm_super_secret_token_999' },
    });

    assert.equal(redacted.has_custom_credentials, true);
    assert.equal(redacted.vendor_site_id, '449912');
    assert.equal(redacted.modbus_unit_id, 5);
    assert.ok(!JSON.stringify(redacted).includes('vrm_super_secret_token_999'));

    const rawRow = getIntegrationTransportConfigRow(dev.id);
    assert.ok(rawRow?.credentials_encrypted);
    assert.ok(!rawRow!.credentials_encrypted!.includes('vrm_super_secret_token_999'));
  });

  it('polls Deye Cloud and Victron VRM APIs and strictly honors polling_interval_sec', async () => {
    const deyeDev = createTestIntegration({
      adapterType: 'deye_cloud',
      serial: `DEYE-POLL-${crypto.randomUUID().slice(0, 6)}`,
      pollingIntervalSec: 120,
    });
    upsertIntegrationTransportConfig({
      integrationId: deyeDev.id,
      tenantId: FIXTURE.tenantId,
      adapterType: 'deye_cloud',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      credentials: {
        appId: 'deye_app_1',
        appSecret: 'deye_secret_1',
        email: 'ops@heliosgrid.ng',
        passwordSha256: 'abc123sha256',
      },
    });

    const vrmDev = createTestIntegration({
      adapterType: 'victron_vrm',
      serial: `VRM-POLL-${crypto.randomUUID().slice(0, 6)}`,
      pollingIntervalSec: 90,
    });
    upsertIntegrationTransportConfig({
      integrationId: vrmDev.id,
      tenantId: FIXTURE.tenantId,
      adapterType: 'victron_vrm',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      vendorSiteId: '778899',
      credentials: { accessToken: 'vrm_live_tok_7788' },
    });

    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('/v1.0/account/token')) {
        return new Response(JSON.stringify({ accessToken: 'deye_bearer_xyz', expiresIn: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1.0/device/latest')) {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('authorization'), 'Bearer deye_bearer_xyz');
        return new Response(
          JSON.stringify({
            success: true,
            deviceDataList: [
              {
                deviceSn: deyeDev.id,
                collectionTime: Math.floor(Date.now() / 1000),
                dataList: [
                  { key: 'PV1Power', value: '2400' },
                  { key: 'PV2Power', value: '2100' },
                  { key: 'TotalLoadPower', value: '1800' },
                  { key: 'SOC', value: '79' },
                  { key: 'RadiatorTemp', value: '41.5' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/v2/installations/778899/diagnostics')) {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('x-authorization'), 'Token vrm_live_tok_7788');
        return new Response(
          JSON.stringify({
            success: true,
            records: [
              { code: 'Pv', description: 'PV - DC-coupled', rawValue: 3900, timestamp: Math.floor(Date.now() / 1000) },
              { code: 'Ac/Consumption', description: 'AC Consumption', rawValue: 1550, timestamp: Math.floor(Date.now() / 1000) },
              { code: 'bs', description: 'Battery State of Charge', rawValue: 84, timestamp: Math.floor(Date.now() / 1000) },
              { code: 'bt', description: 'VE.Bus Temperature', rawValue: 38, timestamp: Math.floor(Date.now() / 1000) },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 404 });
    };

    const t0 = Date.now();
    const resDeye = await pollSingleIntegration(deyeDev.id, { fetchImpl: mockFetch, nowMs: t0 });
    assert.equal(resDeye.status, 'INGESTED');
    assert.equal(resDeye.normalized_pv_kw, 4.5);

    const resVrm = await pollSingleIntegration(vrmDev.id, { fetchImpl: mockFetch, nowMs: t0 });
    assert.equal(resVrm.status, 'INGESTED');
    assert.equal(resVrm.normalized_pv_kw, 3.9);

    // Immediately polling 30s later MUST skip both because polling_interval_sec is 120s and 90s
    const tooEarlyDeye = await pollSingleIntegration(deyeDev.id, { fetchImpl: mockFetch, nowMs: t0 + 30_000 });
    assert.equal(tooEarlyDeye.status, 'SKIPPED_NOT_DUE');
    const tooEarlyVrm = await pollSingleIntegration(vrmDev.id, { fetchImpl: mockFetch, nowMs: t0 + 30_000 });
    assert.equal(tooEarlyVrm.status, 'SKIPPED_NOT_DUE');

    // 130s later, pollDueIntegrations polls both again
    const dueSweep = await pollDueIntegrations({ fetchImpl: mockFetch, nowMs: t0 + 130_000 });
    assert.ok(dueSweep.ingested >= 2);
    assert.ok(calledUrls.some((u) => u.includes('/v1.0/device/latest')));
    assert.ok(calledUrls.some((u) => u.includes('/v2/installations/778899/diagnostics')));

    const cfgAfter = getRedactedTransportConfig(deyeDev.id);
    assert.equal(cfgAfter.last_poll_status, 'OK');
    assert.equal(cfgAfter.consecutive_failures, 0);
  });

  it('encodes valid Modbus RTU Function Code 06 write frames with standard CRC-16', () => {
    const frame = buildModbusWriteSingleRegisterFrame({ unitId: 1, registerAddress: 117, rawValue: 30 });
    assert.equal(frame.pduHex, '01060075001E');
    assert.equal(frame.frameHex.length, 16);
    assert.ok(frame.frameHex.startsWith('01060075001E'));
  });

  it('dispatches L2 execute & rollback physically via Modbus-over-MQTT, Deye Cloud, and Victron VRM, and never fakes execution on failure', async () => {
    // 1. Modbus-over-MQTT Gateway execute + rollback
    const mqttInst = createTestInstallation('MQTT Physical Dispatch Site');
    const mqttDev = createTestIntegration({
      adapterType: 'mqtt_gateway',
      serial: `EMQX-CMD-${crypto.randomUUID().slice(0, 6)}`,
      installationId: mqttInst,
    });
    const mqttCmd = createTestRemoteCommand({
      installationId: mqttInst,
      parameterName: 'grid_charge_reserve_soc_pct',
      currentValue: '20',
      proposedValue: '35',
      unit: '%',
    });

    const publishedMessages: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const mockPublish = async (topic: string, payload: Record<string, unknown>) => {
      publishedMessages.push({ topic, payload });
      return { ok: true, topic, latencyMs: 14 };
    };

    const mqttExec = await dispatchRemoteCommandToHardware({
      command: mqttCmd,
      action: 'execute',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      mqttPublishImpl: mockPublish,
    });
    assert.equal(mqttExec.delivered, true);
    assert.equal(mqttExec.transport, 'mqtt_modbus');
    assert.equal(mqttExec.delivery_status, 'SENT');
    assert.equal(mqttExec.modbus_register, 117);
    assert.equal(publishedMessages[0].topic, mqttDev.topic.replace('/telemetry', '/command'));
    assert.equal((publishedMessages[0].payload.modbus as Record<string, unknown>).raw_value, 35);

    const mqttRollback = await dispatchRemoteCommandToHardware({
      command: mqttCmd,
      action: 'rollback',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      mqttPublishImpl: mockPublish,
    });
    assert.equal(mqttRollback.delivered, true);
    assert.equal(mqttRollback.applied_value, '20');
    assert.equal((publishedMessages[1].payload.modbus as Record<string, unknown>).raw_value, 20);

    const history = listCommandDispatches([mqttCmd.id]).get(mqttCmd.id) || [];
    assert.equal(history.length, 2);

    // 2. Deye Cloud physical control write (success + upstream HTTP 502 failure)
    const deyeInst = createTestInstallation('Deye Cloud Control Site');
    const deyeDev = createTestIntegration({
      adapterType: 'deye_cloud',
      serial: `DEYE-CTL-${crypto.randomUUID().slice(0, 6)}`,
      installationId: deyeInst,
    });
    upsertIntegrationTransportConfig({
      integrationId: deyeDev.id,
      tenantId: FIXTURE.tenantId,
      adapterType: 'deye_cloud',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      credentials: { accessToken: 'deye_direct_token_abc' },
    });
    const deyeCmd = createTestRemoteCommand({
      installationId: deyeInst,
      parameterName: 'bulk_charge_voltage_v',
      currentValue: '52.8',
      proposedValue: '53.2',
      unit: 'V',
    });

    let deyeControlBody = '';
    const deyeOkFetch: typeof fetch = async (input, init) => {
      assert.ok(String(input).endsWith('/v1.0/order/customControl'));
      deyeControlBody = String(init?.body || '');
      return new Response(JSON.stringify({ success: true, orderId: 'ord_991' }), { status: 200 });
    };

    const deyeExec = await dispatchRemoteCommandToHardware({
      command: deyeCmd,
      action: 'execute',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      fetchImpl: deyeOkFetch,
    });
    assert.equal(deyeExec.delivered, true);
    assert.equal(deyeExec.transport, 'deye_cloud');
    assert.equal(deyeExec.delivery_status, 'ACKNOWLEDGED');
    assert.equal(deyeExec.modbus_register, 101);
    assert.ok(deyeControlBody.includes(deyeExec.modbus_rtu_frame_hex));

    const deyeFailFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ success: false, msg: 'Inverter offline' }), { status: 502 });
    const deyeFailed = await dispatchRemoteCommandToHardware({
      command: deyeCmd,
      action: 'rollback',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      fetchImpl: deyeFailFetch,
    });
    assert.equal(deyeFailed.delivered, false);
    assert.equal(deyeFailed.delivery_status, 'FAILED');
    assert.equal(deyeFailed.http_status, 502);

    // 3. Victron VRM physical settings write
    const vrmInst = createTestInstallation('Victron VRM Control Site');
    const vrmDev = createTestIntegration({
      adapterType: 'victron_vrm',
      serial: `VRM-CTL-${crypto.randomUUID().slice(0, 6)}`,
      installationId: vrmInst,
    });
    upsertIntegrationTransportConfig({
      integrationId: vrmDev.id,
      tenantId: FIXTURE.tenantId,
      adapterType: 'victron_vrm',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      vendorSiteId: '551122',
      credentials: { accessToken: 'vrm_ctrl_tok_5511' },
    });
    const vrmCmd = createTestRemoteCommand({
      installationId: vrmInst,
      parameterName: 'max_grid_charge_current_a',
      currentValue: '40',
      proposedValue: '60',
      unit: 'A',
    });

    const vrmExec = await dispatchRemoteCommandToHardware({
      command: vrmCmd,
      action: 'execute',
      actorUserId: FIXTURE.principalUserId,
      actorRole: 'installer_principal',
      fetchImpl: async (input, init) => {
        assert.ok(String(input).includes('/v2/installations/551122/settings'));
        const body = JSON.parse(String(init?.body || '{}')) as { setting?: string; value?: number };
        assert.equal(body.setting, 'Settings/SystemSetup/MaxChargeCurrent');
        assert.equal(body.value, 60);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });
    assert.equal(vrmExec.delivered, true);
    assert.equal(vrmExec.transport, 'victron_vrm');
    assert.equal(vrmExec.delivery_status, 'ACKNOWLEDGED');
  });

  describe('HTTP API enforcement for runtime status & strict unconfigured L2 dispatch', () => {
    let server: http.Server;
    let baseUrl = '';

    before(async () => {
      const { app } = await import('../server.ts');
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
    });

    it('returns runtime status and refuses to falsely mark unconfigured L2 commands executed', async () => {
      const headers = {
        'Content-Type': 'application/json',
        'x-tenant-id': FIXTURE.tenantId,
        'x-user-id': FIXTURE.principalUserId,
      };

      const rtRes = await fetch(`${baseUrl}/api/telemetry/runtime-status`, { headers });
      assert.equal(rtRes.status, 200);
      const rtBody = (await rtRes.json()) as {
        mqtt_broker: { connection_state: string };
        cloud_poller: { tick_interval_ms: number };
      };
      assert.ok(typeof rtBody.mqtt_broker.connection_state === 'string');
      assert.ok(rtBody.cloud_poller.tick_interval_ms >= 10000);

      const uncfgInst = createTestInstallation('Unconfigured Hardware Site');
      createTestIntegration({
        adapterType: 'mqtt_gateway',
        serial: `UNCFG-${crypto.randomUUID().slice(0, 6)}`,
        installationId: uncfgInst,
      });

      const proposeRes = await fetch(`${baseUrl}/api/remote-commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          installation_id: uncfgInst,
          parameter_name: 'grid_charge_reserve_soc_pct',
          current_value: '20',
          proposed_value: '30',
          expected_effect: 'Verify unconfigured hardware guard',
        }),
      });
      assert.equal(proposeRes.status, 201);
      const proposed = (await proposeRes.json()) as { id: string };

      const prevStrict = process.env.HARDWARE_DISPATCH_STRICT;
      const prevBroker = process.env.MQTT_BROKER_URL;
      process.env.HARDWARE_DISPATCH_STRICT = 'true';
      delete process.env.MQTT_BROKER_URL;
      try {
        const decideRes = await fetch(`${baseUrl}/api/remote-commands/${proposed.id}/decide`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'approve_and_execute' }),
        });
        assert.equal(decideRes.status, 503);
        const decideBody = (await decideRes.json()) as {
          code: string;
          status: string;
          hardware_dispatch: { delivery_status: string; delivered: boolean };
        };
        assert.equal(decideBody.code, 'HARDWARE_TRANSPORT_NOT_CONFIGURED');
        assert.equal(decideBody.status, 'approved');
        assert.equal(decideBody.hardware_dispatch.delivered, false);
        assert.equal(decideBody.hardware_dispatch.delivery_status, 'UNCONFIGURED');
      } finally {
        if (prevStrict === undefined) delete process.env.HARDWARE_DISPATCH_STRICT;
        else process.env.HARDWARE_DISPATCH_STRICT = prevStrict;
        if (prevBroker !== undefined) process.env.MQTT_BROKER_URL = prevBroker;
      }
    });
  });
});
