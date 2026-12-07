import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { db, initSchema } from '../server/db.ts';
import { seedDemoDataIfEnabled, seedEssentialCatalogIfEmpty } from '../server/seed.ts';
import {
  DEFAULT_MANUFACTURER_DEFINITIONS,
  getManufacturerDefinition,
  listManufacturerDefinitions,
  validateManufacturerCloudHost,
} from '../server/manufacturers/registry.ts';
import {
  interpretManufacturerFault,
  recordNormalizedFaultEvent,
  resolveNormalizedFaultEvent,
} from '../server/manufacturers/faultEngine.ts';
import {
  createVendorCloudAccount,
  getDecryptedVendorAccount,
  listVendorCloudAccounts,
  reauthorizeVendorCloudAccount,
  revokeVendorCloudAccount,
} from '../server/manufacturers/vendorAuth.ts';
import {
  checkAdapterCircuitAllowed,
  getAllAdapterHealthMetrics,
  normalizeExtendedManufacturerPayload,
  pollExtendedManufacturerCloud,
  recordAdapterPollFailure,
  resetAdapterCircuitBreaker,
} from '../server/manufacturers/adapterFramework.ts';
import { ingestAdapterTelemetry } from '../server/telemetryAdapters.ts';
import {
  dispatchRemoteCommandToHardware,
  listCommandVerifications,
  resolveInstallationControlCapabilities,
  verifyRemoteCommandPhysicalState,
} from '../server/remoteCommandDispatcher.ts';
import type { ManufacturerId } from '../server/types.ts';

process.env.SEED_DEMO_DATA = 'true';
process.env.ALLOW_DEV_PERSONA_HEADERS = 'true';
process.env.SKIP_SERVER_LISTEN = 'true';

initSchema();
seedEssentialCatalogIfEmpty();
seedDemoDataIfEnabled();

const REQUIRED_14_MANUFACTURERS: ManufacturerId[] = [
  'deye',
  'victron',
  'growatt',
  'must',
  'felicity',
  'solis',
  'srne',
  'huawei',
  'sungrow',
  'luxpower',
  'sako',
  'sunpolo',
  'lithtech',
  'thinkpower',
];

function createIsolatedInstallation(tenantId: string, siteName: string): string {
  const customer = db
    .prepare('SELECT id FROM customers WHERE tenant_id = ? LIMIT 1')
    .get(tenantId) as { id: string } | undefined;
  let customerId = customer?.id;
  if (!customerId) {
    customerId = `cust_mm_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO customers (id, tenant_id, name, contact_channel, phone_or_handle, telemetry_consent, consent_recorded_at)
       VALUES (?, ?, 'Multi-Mfr Test Customer', 'web', 'mm@test.local', 1, ?)`
    ).run(customerId, tenantId, new Date().toISOString());
  }

  const instId = `inst_mm_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO installations (
      id, tenant_id, customer_id, site_name, city, country, latitude, longitude, timezone,
      installed_capacity_kwp, inverter_model_id, inverter_capacity_kw, inverter_surge_kw, inverter_efficiency,
      battery_model_id, battery_nominal_kwh, battery_chemistry, battery_permitted_dod, battery_soh,
      module_model_id, system_derate_factor, commissioning_date, commissioning_baseline_kw, baseline_source,
      string_topology, status, current_revision
    ) VALUES (?, ?, ?, ?, 'Lagos', 'Nigeria', 6.45, 3.47, 'Africa/Lagos',
      8.0, 'mod-deye-5k', 8.0, 16.0, 0.95, 'mod-pylon-us5000', 10.0, 'LiFePO4', 0.9, 0.98,
      'mod-jasolar-545', 0.85, '2026-01-01', 6.8, 'commissioning_measurement', '[]', 'nominal', 1)`
  ).run(instId, tenantId, customerId, siteName);
  return instId;
}

describe('1. 14-Manufacturer Configurable Registry & Host Allowlist Security', () => {
  it('registers all 14 required manufacturers in SQLite and cleanly separates 6 official cloud APIs from 8 local-only brands', () => {
    const defs = listManufacturerDefinitions();
    assert.equal(defs.length, 14);
    for (const id of REQUIRED_14_MANUFACTURERS) {
      const def = getManufacturerDefinition(id);
      assert.ok(def, `Missing manufacturer "${id}"`);
      assert.ok(def.supported_models.length >= 2, `${id} should define concrete models`);
      assert.ok(def.comm_modules.length >= 1, `${id} should define comm hardware`);
    }

    const officialCloud = defs.filter((d) => d.cloud_endpoints.official_cloud_api_available).map((d) => d.id).sort();
    const localOnly = defs.filter((d) => !d.cloud_endpoints.official_cloud_api_available).map((d) => d.id).sort();

    assert.deepEqual(officialCloud, ['deye', 'growatt', 'huawei', 'solis', 'sungrow', 'victron']);
    assert.deepEqual(localOnly, ['felicity', 'lithtech', 'luxpower', 'must', 'sako', 'srne', 'sunpolo', 'thinkpower']);
  });

  it('rejects private/metadata/non-allowlisted cloud endpoints and accepts official manufacturer hosts', () => {
    assert.equal(validateManufacturerCloudHost('solis', 'https://www.soliscloud.com:13333').ok, true);
    assert.equal(validateManufacturerCloudHost('growatt', 'https://openapi.growatt.com').ok, true);
    assert.equal(validateManufacturerCloudHost('huawei', 'https://eu5.fusionsolar.huawei.com').ok, true);
    assert.equal(validateManufacturerCloudHost('sungrow', 'https://gateway.isolarcloud.eu').ok, true);

    assert.equal(validateManufacturerCloudHost('solis', 'http://169.254.169.254/latest/meta-data').ok, false);
    assert.equal(validateManufacturerCloudHost('growatt', 'https://evil.example.com').ok, false);
    assert.equal(validateManufacturerCloudHost('must', 'https://fake-must-cloud.com').ok, false);
  });
});

describe('2. Common Multi-Tenant Vendor Cloud Auth (Encryption, Expiry, Revocation, Isolation)', () => {
  it('encrypts credentials at rest, redacts API responses, detects expiry, revokes & reauthorizes, and enforces tenant isolation', () => {
    const secretVal = `solis-super-secret-${crypto.randomUUID()}`;
    const pastIso = new Date(Date.now() - 3600_000).toISOString();

    const created = createVendorCloudAccount({
      tenantId: 'tenant-helios-ng',
      manufacturerId: 'solis',
      accountLabel: 'Helios SolisCloud Commercial',
      authMethod: 'hmac_signed_app',
      cloudBaseUrl: 'https://www.soliscloud.com:13333',
      credentials: { keyId: '1300386381676000001', keySecret: secretVal },
      tokenExpiresAt: pastIso,
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
    });

    // Redacted object never contains plaintext secret
    assert.equal(JSON.stringify(created).includes(secretVal), false);
    assert.equal(created.token_expired, true);
    assert.equal(created.status, 'expired');

    // Stored DB row is AES-256-GCM encrypted, never plaintext
    const rawRow = db
      .prepare('SELECT credentials_encrypted FROM vendor_cloud_accounts WHERE id = ?')
      .get(created.id) as { credentials_encrypted: string };
    assert.equal(rawRow.credentials_encrypted.includes(secretVal), false);

    // Decrypted server-side retrieval succeeds for owning tenant ONLY
    const decOwn = getDecryptedVendorAccount('tenant-helios-ng', 'solis', created.id);
    assert.ok(decOwn);
    assert.equal(decOwn.credentials.keySecret, secretVal);

    // Cross-tenant isolation: tenant-savanna-solar cannot read or list tenant-helios-ng account
    const decOther = getDecryptedVendorAccount('tenant-savanna-solar', 'solis', created.id);
    assert.equal(decOther, null);
    const otherList = listVendorCloudAccounts('tenant-savanna-solar', 'solis');
    assert.equal(otherList.some((a) => a.id === created.id), false);

    // Revoke purges tokens and blocks retrieval
    const revoked = revokeVendorCloudAccount({
      accountId: created.id,
      tenantId: 'tenant-helios-ng',
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
      reason: 'Key rotation test',
    });
    assert.equal(revoked?.status, 'revoked');
    assert.equal(getDecryptedVendorAccount('tenant-helios-ng', 'solis', created.id), null);

    // Reauthorize restores active state with future expiry
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const reauthed = reauthorizeVendorCloudAccount({
      accountId: created.id,
      tenantId: 'tenant-helios-ng',
      credentials: { keySecret: 'rotated-secret-value' },
      tokenExpiresAt: futureIso,
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
    });
    assert.equal(reauthed?.status, 'active');
    assert.equal(reauthed?.token_expired, false);
    const decRotated = getDecryptedVendorAccount('tenant-helios-ng', 'solis', created.id);
    assert.equal(decRotated?.credentials.keySecret, 'rotated-secret-value');
  });
});

describe('3. Official Cloud Polling Adapters (Solis HMAC, Growatt, Huawei, Sungrow) & Circuit Breaker Isolation', () => {
  it('signs SolisCloud HMAC-SHA1 requests, polls Growatt/Huawei/Sungrow via mocked fetch, and isolates circuit breakers on 429/failures', async () => {
    resetAdapterCircuitBreaker('solis');
    resetAdapterCircuitBreaker('growatt');
    resetAdapterCircuitBreaker('huawei');
    resetAdapterCircuitBreaker('sungrow');

    // 3a. SolisCloud HMAC-SHA1 verification
    let solisAuthHeader = '';
    let solisMd5Header = '';
    const solisPoll = await pollExtendedManufacturerCloud({
      manufacturerId: 'solis',
      tenantId: 'tenant-helios-ng',
      deviceSerial: 'SOLIS-S6-9001',
      cloudBaseUrlOverride: 'https://www.soliscloud.com:13333',
      inlineCredentials: { keyId: 'key-123', keySecret: 'secret-456' },
      fetchImpl: (async (_url, init) => {
        const headers = (init?.headers || {}) as Record<string, string>;
        solisAuthHeader = headers.Authorization || '';
        solisMd5Header = headers['Content-MD5'] || '';
        return new Response(
          JSON.stringify({
            success: true,
            data: { pac: 4.85, batteryCapacitySoc: 81, familyLoadPower: 1.9, inverterTemperature: 39.2, eToday: 22.4 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(solisPoll.ok, true);
    assert.ok(solisAuthHeader.startsWith('API key-123:'));
    assert.ok(solisMd5Header.length > 10);

    // 3b. Growatt OpenAPI v1
    const growattPoll = await pollExtendedManufacturerCloud({
      manufacturerId: 'growatt',
      tenantId: 'tenant-helios-ng',
      deviceSerial: 'GRW-SPF5K-11',
      cloudBaseUrlOverride: 'https://openapi.growatt.com',
      inlineCredentials: { apiKey: 'grw-token-test' },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error_code: 0,
            data: { ppv: 3600, loadPower: 1450, soc: 74, temp: 36.5, eacToday: 18.2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });
    assert.equal(growattPoll.ok, true);

    // 3c. Huawei FusionSolar Northbound (2-step XSRF login + station KPI)
    let huaweiCalls = 0;
    const huaweiPoll = await pollExtendedManufacturerCloud({
      manufacturerId: 'huawei',
      tenantId: 'tenant-helios-ng',
      deviceSerial: 'HW-SUN2000-01',
      vendorSiteId: 'NE=33554432',
      cloudBaseUrlOverride: 'https://eu5.fusionsolar.huawei.com',
      inlineCredentials: { username: 'nb_user', systemCode: 'nb_secret' },
      fetchImpl: (async (url) => {
        huaweiCalls += 1;
        if (String(url).includes('/thirdData/login')) {
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'xsrf-token': 'xsrf-test-token' },
          });
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: [{ stationCode: 'NE=33554432', dataItemMap: { day_power: 24.1, total_power: 1420.5, active_power: 5.2 } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch,
    });
    assert.equal(huaweiPoll.ok, true);
    assert.equal(huaweiCalls, 2);

    // 3d. Sungrow iSolarCloud
    const sungrowPoll = await pollExtendedManufacturerCloud({
      manufacturerId: 'sungrow',
      tenantId: 'tenant-helios-ng',
      deviceSerial: 'SG-SH10RT-77',
      vendorSiteId: 'PS-1001',
      cloudBaseUrlOverride: 'https://gateway.isolarcloud.eu',
      inlineCredentials: { appId: 'sg-app-key', appSecret: 'sg-access-key', accessToken: 'sg-token' },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            result_code: '1',
            result_data: { device_point_list: [{ device_point: { p24: 6100, p13119: 2100, p13141: 88, p13022: 41.0 } }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    });
    assert.equal(sungrowPoll.ok, true);

    // 3e. Isolated circuit breaker & HTTP 429 rate-limit handling
    recordAdapterPollFailure('growatt', 'HTTP 429 Too Many Requests', { httpStatus: 429, retryAfterSec: 60 });
    for (let i = 0; i < 5; i++) {
      recordAdapterPollFailure('growatt', 'Upstream 502 Bad Gateway', { httpStatus: 502 });
    }
    const grwCircuit = checkAdapterCircuitAllowed('growatt');
    assert.equal(grwCircuit.ok, false);
    // Solis & Huawei circuits remain completely unaffected (isolated failure domain!)
    assert.equal(checkAdapterCircuitAllowed('solis').ok, true);
    assert.equal(checkAdapterCircuitAllowed('huawei').ok, true);

    const healthSnap = getAllAdapterHealthMetrics().find((h) => h.manufacturer_id === 'growatt');
    assert.equal(healthSnap?.circuit_state, 'OPEN');
    assert.ok((healthSnap?.rate_limit_hits ?? 0) >= 1);

    resetAdapterCircuitBreaker('growatt');
    assert.equal(checkAdapterCircuitAllowed('growatt').ok, true);
  });
});

describe('4. Extended Telemetry Normalization, Deduplication, Out-of-Order Detection & Fault Intelligence', () => {
  it('normalizes multi-manufacturer payloads with missing fields as null, suppresses duplicates, detects out-of-order timestamps, and interprets known vs unknown faults', () => {
    const instId = createIsolatedInstallation('tenant-helios-ng', 'Solis + SRNE Hybrid Site');
    const intId = `int_solis_${crypto.randomUUID().slice(0, 6)}`;
    const serial = `SOLIS-SN-${crypto.randomUUID().slice(0, 6)}`;
    const topic = `tenants/tenant-helios-ng/devices/${serial}/telemetry`;
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO telemetry_integrations (
        id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl,
        credential_fingerprint, polling_interval_sec, freshness_sla_sec, last_seen_at, status, quality_summary, created_at
      ) VALUES (?, 'tenant-helios-ng', ?, 'solis_cloud', ?, ?, 'sha256:test-solis', 60, 900, NULL, 'connected', 'Ready', ?)`
    ).run(intId, instId, serial, topic, now);

    // Extended normalization preserves missing fields as null (never fake zeros)
    const partialNorm = normalizeExtendedManufacturerPayload('srne_modbus', { pv_w: 2400 });
    assert.equal(partialNorm.pv_power_kw, 2.4);
    assert.equal(partialNorm.battery_soc_pct, null);
    assert.equal(partialNorm.inverter_temp_c, null);

    // 1. Ingest packet with known Solis fault code 2011 (insulation_fault)
    const ts1 = new Date().toISOString();
    const res1 = ingestAdapterTelemetry({
      tenantId: 'tenant-helios-ng',
      integrationId: intId,
      topic,
      credentialFingerprint: 'sha256:test-solis',
      rawPayload: {
        timestamp: ts1,
        pac: 4.1,
        familyLoadPower: 1.8,
        batteryCapacitySoc: 76,
        inverterTemperature: 38,
        fault_code: '2011',
      },
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
    });
    assert.equal(res1.duplicate, false);
    assert.ok(res1.fault_event_id);
    const flt1 = db
      .prepare('SELECT manufacturer_id, normalized_category, interpreted FROM normalized_fault_events WHERE id = ?')
      .get(res1.fault_event_id) as { manufacturer_id: string; normalized_category: string; interpreted: number };
    assert.equal(flt1.manufacturer_id, 'solis');
    assert.equal(flt1.normalized_category, 'insulation_fault');
    assert.equal(flt1.interpreted, 1);

    // 2. Re-ingest exact same packet -> duplicate suppressed!
    const resDup = ingestAdapterTelemetry({
      tenantId: 'tenant-helios-ng',
      integrationId: intId,
      topic,
      credentialFingerprint: 'sha256:test-solis',
      rawPayload: {
        timestamp: ts1,
        pac: 4.1,
        familyLoadPower: 1.8,
        batteryCapacitySoc: 76,
        inverterTemperature: 38,
        fault_code: '2011',
      },
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
    });
    assert.equal(resDup.duplicate, true);

    // 3. Out-of-order older packet with unknown fault code -> flagged out_of_order & UNMAPPED fault
    const olderTs = new Date(Date.now() - 10 * 60_000).toISOString();
    const resOld = ingestAdapterTelemetry({
      tenantId: 'tenant-helios-ng',
      integrationId: intId,
      topic,
      credentialFingerprint: 'sha256:test-solis',
      rawPayload: {
        timestamp: olderTs,
        pac: 3.9,
        familyLoadPower: 1.5,
        batteryCapacitySoc: 72,
        fault_code: 'ZZ_UNKNOWN_999',
      },
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
    });
    assert.equal(resOld.out_of_order, true);
    assert.ok(resOld.fault_event_id);
    const fltUnknown = db
      .prepare('SELECT normalized_category, interpreted FROM normalized_fault_events WHERE id = ?')
      .get(resOld.fault_event_id) as { normalized_category: string; interpreted: number };
    assert.equal(fltUnknown.normalized_category, 'unknown_unmapped');
    assert.equal(fltUnknown.interpreted, 0);

    // Direct fault engine check across all 14 manufacturers & resolution
    const mustFault = interpretManufacturerFault('must', '02');
    assert.equal(mustFault.normalized_category, 'overtemperature');
    assert.equal(mustFault.interpreted, true);

    const rec = recordNormalizedFaultEvent({
      tenantId: 'tenant-helios-ng',
      installationId: instId,
      manufacturerId: 'must',
      faultCode: '02',
    });
    assert.equal(rec.isNew, true);
    const resolved = resolveNormalizedFaultEvent({
      tenantId: 'tenant-helios-ng',
      faultId: rec.id,
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
      resolutionStatus: 'resolved',
    });
    assert.equal(resolved, true);
  });
});

describe('5. Capability-Aware L2 Command Control, Duplicate Prevention & Independent Physical State Verification', () => {
  it('blocks L2 commands on monitoring_only / read_only_local inverters and verifies physical state transitions (VERIFIED_SUCCESS, VERIFIED_MISMATCH, INDETERMINATE)', async () => {
    // 5a. Monitoring-only Huawei installation must be rejected
    const huaweiInst = createIsolatedInstallation('tenant-helios-ng', 'Huawei Monitoring-Only Commercial');
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO inverter_assets (
        id, tenant_id, installation_id, manufacturer_id, model_number, product_family, rated_capacity_kw,
        phase_config, serial_number, identification_method, status, created_at, updated_at
      ) VALUES (?, 'tenant-helios-ng', ?, 'huawei', 'SUN2000-10KTL-M1', 'SUN2000-M1', 10, '3P', ?, 'verified', 'active', ?, ?)`
    ).run(`inv_hw_${crypto.randomUUID().slice(0, 6)}`, huaweiInst, `HW-SN-${crypto.randomUUID().slice(0, 6)}`, now, now);

    const hwCaps = resolveInstallationControlCapabilities('tenant-helios-ng', huaweiInst);
    assert.equal(hwCaps.manufacturerId, 'huawei');
    assert.equal(hwCaps.controlTier, 'monitoring_only');
    assert.equal(hwCaps.supportsControl, false);

    const cmdBlockedId = `rcmd_hw_${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO remote_commands (
        id, tenant_id, installation_id, parameter_name, current_value, proposed_value, unit,
        manufacturer_source, expected_effect, policy_validation_status, policy_notes, idempotency_key,
        status, proposed_by, rollback_value, created_at
      ) VALUES (?, 'tenant-helios-ng', ?, 'grid_charge_reserve_soc_pct', '15', '25', '%',
        'Test', 'Test', 'passed', 'Passed', ?, 'proposed', 'usr-helios-principal', '15', ?)`
    ).run(cmdBlockedId, huaweiInst, `idem-${cmdBlockedId}`, now);

    const blockedDispatch = await dispatchRemoteCommandToHardware({
      command: {
        id: cmdBlockedId,
        tenant_id: 'tenant-helios-ng',
        installation_id: huaweiInst,
        parameter_name: 'grid_charge_reserve_soc_pct',
        current_value: '15',
        proposed_value: '25',
        unit: '%',
        policy_validation_status: 'passed',
        idempotency_key: `idem-${cmdBlockedId}`,
        status: 'proposed',
        rollback_value: '15',
      },
      action: 'execute',
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
    });
    assert.equal(blockedDispatch.delivered, false);
    assert.equal(blockedDispatch.capability_rejected, true);
    assert.equal(blockedDispatch.lifecycle_stage, 'PROVIDER_REJECTED');

    // 5b. Controllable Deye installation: dispatch -> AWAITING_VERIFICATION (never auto-VERIFIED_SUCCESS!)
    const deyeInst = createIsolatedInstallation('tenant-helios-ng', 'Deye Controllable Verification Site');
    const deyeIntId = `int_dy_${crypto.randomUUID().slice(0, 6)}`;
    const deyeSn = `DEYE-VER-${crypto.randomUUID().slice(0, 6)}`;
    db.prepare(
      `INSERT INTO telemetry_integrations (
        id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl,
        credential_fingerprint, polling_interval_sec, freshness_sla_sec, status, quality_summary, created_at
      ) VALUES (?, 'tenant-helios-ng', ?, 'mqtt_gateway', ?, ?, 'sha256:dy', 60, 900, 'connected', 'OK', ?)`
    ).run(deyeIntId, deyeInst, deyeSn, `tenants/tenant-helios-ng/devices/${deyeSn}/telemetry`, now);

    const cmdId = `rcmd_ver_${crypto.randomUUID().slice(0, 6)}`;
    const cmdRecord = {
      id: cmdId,
      tenant_id: 'tenant-helios-ng',
      installation_id: deyeInst,
      parameter_name: 'grid_charge_reserve_soc_pct',
      current_value: '15',
      proposed_value: '30',
      unit: '%',
      policy_validation_status: 'passed',
      idempotency_key: `idem-${cmdId}`,
      status: 'proposed',
      rollback_value: '15',
    };
    db.prepare(
      `INSERT INTO remote_commands (
        id, tenant_id, installation_id, parameter_name, current_value, proposed_value, unit,
        manufacturer_source, expected_effect, policy_validation_status, policy_notes, idempotency_key,
        status, proposed_by, rollback_value, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Deye Manual', 'Raise reserve', 'passed', 'OK', ?, 'proposed', 'usr-helios-principal', '15', ?)`
    ).run(
      cmdRecord.id,
      cmdRecord.tenant_id,
      cmdRecord.installation_id,
      cmdRecord.parameter_name,
      cmdRecord.current_value,
      cmdRecord.proposed_value,
      cmdRecord.unit,
      cmdRecord.idempotency_key,
      now
    );

    const deliveredOutcome = await dispatchRemoteCommandToHardware({
      command: cmdRecord,
      action: 'execute',
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
      mqttPublishImpl: async (topic) => ({
        ok: true,
        topic,
        latencyMs: 14,
      }),
    });
    assert.equal(deliveredOutcome.delivered, true);
    assert.equal(deliveredOutcome.lifecycle_stage, 'AWAITING_VERIFICATION');
    assert.equal(deliveredOutcome.verification_status, 'PENDING');

    // Duplicate execution prevention returns idempotent flag without re-dispatching
    const dupOutcome = await dispatchRemoteCommandToHardware({
      command: cmdRecord,
      action: 'execute',
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
      mqttPublishImpl: async () => {
        throw new Error('Should not re-publish duplicate command!');
      },
    });
    assert.equal(dupOutcome.duplicate_prevented, true);

    // Verification 1: No post-execution parameter readback yet -> INDETERMINATE
    const vIndet = await verifyRemoteCommandPhysicalState({
      command: cmdRecord,
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
      readParameterImpl: async () => ({ observedValue: null, source: 'mock_modbus_read' }),
    });
    assert.equal(vIndet.verification_status, 'INDETERMINATE');

    // Verification 2: Inverter reports 15 instead of 30 -> VERIFIED_MISMATCH
    const vMismatch = await verifyRemoteCommandPhysicalState({
      command: cmdRecord,
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
      readParameterImpl: async () => ({ observedValue: 15, source: 'mock_modbus_read' }),
    });
    assert.equal(vMismatch.verification_status, 'VERIFIED_MISMATCH');

    // Verification 3: Inverter reports 30 -> VERIFIED_SUCCESS
    const vSuccess = await verifyRemoteCommandPhysicalState({
      command: cmdRecord,
      actorUserId: 'usr-helios-principal',
      actorRole: 'installer_principal',
      readParameterImpl: async () => ({ observedValue: 30, source: 'mock_modbus_read' }),
    });
    assert.equal(vSuccess.verification_status, 'VERIFIED_SUCCESS');
    assert.equal(vSuccess.lifecycle_stage, 'VERIFIED_SUCCESS');

    const history = listCommandVerifications([cmdId]).get(cmdId) || [];
    assert.ok(history.length >= 4);
  });
});

describe('6. End-to-End Multi-Manufacturer HTTP APIs & 11-Step Wi-Fi Onboarding (Installer + Customer Self-Registration)', () => {
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    const { app } = await import('../server.ts');
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serves all 14 manufacturers, enforces exact model requirement, executes 11-step onboarding for installer & granted customer, and blocks unauthorized customer', async () => {
    // 6a. GET /api/v1/manufacturers
    const mRes = await fetch(`${baseUrl}/api/v1/manufacturers`, {
      headers: { 'x-tenant-id': 'tenant-helios-ng', 'x-user-id': 'usr-helios-principal' },
    });
    assert.equal(mRes.status, 200);
    const mJson = (await mRes.json()) as {
      total: number;
      official_cloud_api_count: number;
      local_gateway_only_count: number;
    };
    assert.equal(mJson.total, 14);
    assert.equal(mJson.official_cloud_api_count, 6);
    assert.equal(mJson.local_gateway_only_count, 8);

    // 6b. POST /api/v1/inverters rejects missing exact model_number
    const badInvRes = await fetch(`${baseUrl}/api/v1/inverters`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': 'tenant-helios-ng',
        'x-user-id': 'usr-helios-principal',
      },
      body: JSON.stringify({
        installation_id: 'inst-lekki-res',
        manufacturer_id: 'luxpower',
        serial_number: `LUX-NOMODEL-${crypto.randomUUID().slice(0, 6)}`,
      }),
    });
    assert.equal(badInvRes.status, 400);

    // 6c. Installer-assisted 11-step Wi-Fi logger onboarding for Felicity Solar
    const felSn = `FLC-INV-${crypto.randomUUID().slice(0, 6)}`;
    const obRes = await fetch(`${baseUrl}/api/v1/onboarding/wifi-logger`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': 'tenant-helios-ng',
        'x-user-id': 'usr-helios-principal',
      },
      body: JSON.stringify({
        installation_id: 'inst-lekki-res',
        manufacturer_id: 'felicity',
        model_number: 'IVEM5048',
        inverter_serial: felSn,
        comm_hardware_model: 'Felicity Wi-Fi Module + RS485 Gateway',
        communication_type: 'mqtt',
        logger_serial: `LOG-${felSn}`,
        wifi_ssid: 'Lekki-Solar-LAN',
        wifi_connected_confirmed: true,
      }),
    });
    assert.equal(obRes.status, 201);
    const obJson = (await obRes.json()) as {
      ok: boolean;
      registration_mode: string;
      onboarding_steps: Array<{ step: number }>;
    };
    assert.equal(obJson.ok, true);
    assert.equal(obJson.registration_mode, 'installer_assisted');
    assert.equal(obJson.onboarding_steps.length, 11);

    // 6d. Authorized customer self-registration on granted installation succeeds; ungranted site is blocked (403)
    const custGrantedInst = createIsolatedInstallation('tenant-helios-ng', 'Customer Self-Onboard Home');
    const custUngrantedInst = createIsolatedInstallation('tenant-helios-ng', 'Other Customer Home');
    const grantNow = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO installation_access_grants (id, installation_id, organisation_id, user_id, relationship_type, permission_set_json, status, starts_at, created_at)
       VALUES (?, ?, 'tenant-helios-ng', 'usr-helios-cust', 'owner', '["view_telemetry","self_onboard"]', 'ACTIVE', ?, ?)`
    ).run(`g_${crypto.randomUUID().slice(0, 8)}`, custGrantedInst, grantNow, grantNow);

    const custDenied = await fetch(`${baseUrl}/api/v1/onboarding/wifi-logger`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': 'tenant-helios-ng',
        'x-user-id': 'usr-helios-cust',
      },
      body: JSON.stringify({
        installation_id: custUngrantedInst,
        manufacturer_id: 'srne',
        model_number: 'HF4850S80-H',
        inverter_serial: `SRNE-DENY-${crypto.randomUUID().slice(0, 6)}`,
        logger_serial: `LOG-DENY-${crypto.randomUUID().slice(0, 6)}`,
        wifi_connected_confirmed: true,
      }),
    });
    assert.equal(custDenied.status, 403);

    const custOkSn = `SRNE-CUST-${crypto.randomUUID().slice(0, 6)}`;
    const custOk = await fetch(`${baseUrl}/api/v1/onboarding/wifi-logger`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': 'tenant-helios-ng',
        'x-user-id': 'usr-helios-cust',
      },
      body: JSON.stringify({
        installation_id: custGrantedInst,
        manufacturer_id: 'srne',
        model_number: 'HF4850S80-H',
        inverter_serial: custOkSn,
        logger_serial: `LOG-${custOkSn}`,
        wifi_ssid: 'FolakeHomeWiFi',
        wifi_connected_confirmed: true,
      }),
    });
    assert.equal(custOk.status, 201);
    const custOkJson = (await custOk.json()) as { registration_mode: string; onboarding_steps: unknown[] };
    assert.equal(custOkJson.registration_mode, 'customer_self_registration');
    assert.equal(custOkJson.onboarding_steps.length, 11);

    // 6e. GET /api/v1/adapters/health returns all 14 adapters for staff, rejects customer (403)
    const healthStaff = await fetch(`${baseUrl}/api/v1/adapters/health`, {
      headers: { 'x-tenant-id': 'tenant-helios-ng', 'x-user-id': 'usr-helios-principal' },
    });
    assert.equal(healthStaff.status, 200);
    const healthJson = (await healthStaff.json()) as { adapters: unknown[] };
    assert.equal(healthJson.adapters.length, 14);

    const healthCust = await fetch(`${baseUrl}/api/v1/adapters/health`, {
      headers: { 'x-tenant-id': 'tenant-helios-ng', 'x-user-id': 'usr-helios-cust' },
    });
    assert.equal(healthCust.status, 403);

    // 6f. POST /api/remote-commands rejects read_only_local SAKO installation before proposal creation
    const sakoInst = createIsolatedInstallation('tenant-helios-ng', 'SAKO Read-Only Site');
    await fetch(`${baseUrl}/api/v1/onboarding/wifi-logger`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': 'tenant-helios-ng',
        'x-user-id': 'usr-helios-principal',
      },
      body: JSON.stringify({
        installation_id: sakoInst,
        manufacturer_id: 'sako',
        model_number: 'SUNON-PRO-5.5KW',
        inverter_serial: `SAKO-${crypto.randomUUID().slice(0, 6)}`,
        logger_serial: `LOG-SAKO-${crypto.randomUUID().slice(0, 6)}`,
        wifi_connected_confirmed: true,
      }),
    });

    const sakoCmdRes = await fetch(`${baseUrl}/api/remote-commands`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': 'tenant-helios-ng',
        'x-user-id': 'usr-helios-principal',
      },
      body: JSON.stringify({
        installation_id: sakoInst,
        parameter_name: 'grid_charge_reserve_soc_pct',
        current_value: '15',
        proposed_value: '25',
        expected_effect: 'Should be rejected on read_only_local inverter',
      }),
    });
    assert.equal(sakoCmdRes.status, 400);
    const sakoCmdJson = (await sakoCmdRes.json()) as { code: string };
    assert.equal(sakoCmdJson.code, 'CAPABILITY_NOT_SUPPORTED');
  });
});
