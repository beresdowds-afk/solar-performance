import crypto from 'node:crypto';
import type express from 'express';
import { db, recordAuditEvent } from './db.ts';
import { getCloudPollerStatus, pollSingleIntegration, upsertIntegrationTransportConfig } from './inverterCloudPoller.ts';
import { getAllAdapterHealthMetrics, resetAdapterCircuitBreaker } from './manufacturers/adapterFramework.ts';
import { listFaultDictionary, resolveNormalizedFaultEvent } from './manufacturers/faultEngine.ts';
import {
  getManufacturerDefinition,
  listManufacturerDefinitions,
  validateManufacturerCloudHost,
} from './manufacturers/registry.ts';
import {
  createVendorCloudAccount,
  listVendorCloudAccounts,
  reauthorizeVendorCloudAccount,
  revokeVendorCloudAccount,
  type VendorAccountCredentials,
  type VendorAuthMethod,
} from './manufacturers/vendorAuth.ts';
import { getMqttBrokerStatus, refreshMqttSubscriptions } from './mqttBrokerClient.ts';
import type { ManufacturerId, TenantUser, UserRole } from './types.ts';

export interface RouteAuthContext {
  tenantId: string;
  authMode: 'session' | 'header_context';
  mfaVerified: boolean;
  supportElevationId?: string;
  user: TenantUser;
}

type RequireAuthFn = (req: express.Request, res: express.Response) => RouteAuthContext | null;

function hasCustomerInstallationAccess(installationId: string, userId: string): { allowed: boolean; organisationId?: string } {
  const grant = db
    .prepare(
      `SELECT organisation_id FROM installation_access_grants
       WHERE installation_id = ? AND user_id = ? AND status = 'ACTIVE' LIMIT 1`
    )
    .get(installationId, userId) as { organisation_id: string } | undefined;
  if (grant) return { allowed: true, organisationId: grant.organisation_id };
  return { allowed: false };
}

function resolveAuthorizedInstallation(
  ctx: RouteAuthContext,
  installationId: string
): { id: string; tenant_id: string; site_name: string } | null {
  if (ctx.user.role === 'customer') {
    const access = hasCustomerInstallationAccess(installationId, ctx.user.id);
    if (!access.allowed) return null;
    const row = db
      .prepare('SELECT id, tenant_id, site_name FROM installations WHERE id = ?')
      .get(installationId) as { id: string; tenant_id: string; site_name: string } | undefined;
    return row ?? null;
  }

  const row = db
    .prepare('SELECT id, tenant_id, site_name FROM installations WHERE id = ? AND tenant_id = ?')
    .get(installationId, ctx.tenantId) as { id: string; tenant_id: string; site_name: string } | undefined;
  return row ?? null;
}

function getCustomerAllowedInstallationIds(userId: string): string[] {
  const rows = db
    .prepare(`SELECT installation_id FROM installation_access_grants WHERE user_id = ? AND status = 'ACTIVE'`)
    .all(userId) as unknown as Array<{ installation_id: string }>;
  return rows.map((r) => r.installation_id);
}

function computeDataFreshness(
  timestampIso: string | null | undefined,
  freshnessSlaSec = 900
): 'live' | 'delayed' | 'stale' | 'unavailable' {
  if (!timestampIso) return 'unavailable';
  const tsMs = Date.parse(timestampIso);
  if (Number.isNaN(tsMs)) return 'unavailable';
  const ageSec = Math.max(0, (Date.now() - tsMs) / 1000);
  if (ageSec <= freshnessSlaSec) return 'live';
  if (ageSec <= freshnessSlaSec * 4) return 'delayed';
  return 'stale';
}

export function registerMultiManufacturerRoutes(app: express.Express, requireAuth: RequireAuthFn): void {
  // 1. Central 14-Manufacturer Registry & Capabilities
  app.get('/api/v1/manufacturers', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const defs = listManufacturerDefinitions();
    const healthByMfr = new Map(getAllAdapterHealthMetrics().map((h) => [h.manufacturer_id, h]));

    // Count registered inverter assets per manufacturer within tenant scope
    const assetCounts = new Map<string, number>();
    if (ctx.user.role === 'customer') {
      const allowedIds = getCustomerAllowedInstallationIds(ctx.user.id);
      if (allowedIds.length > 0) {
        const placeholders = allowedIds.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT manufacturer_id, COUNT(*) as cnt FROM inverter_assets
             WHERE installation_id IN (${placeholders}) GROUP BY manufacturer_id`
          )
          .all(...allowedIds) as unknown as Array<{ manufacturer_id: string; cnt: number }>;
        for (const r of rows) assetCounts.set(r.manufacturer_id, r.cnt);
      }
    } else {
      const rows = db
        .prepare('SELECT manufacturer_id, COUNT(*) as cnt FROM inverter_assets WHERE tenant_id = ? GROUP BY manufacturer_id')
        .all(ctx.tenantId) as unknown as Array<{ manufacturer_id: string; cnt: number }>;
      for (const r of rows) assetCounts.set(r.manufacturer_id, r.cnt);
    }

    const manufacturers = defs.map((d) => ({
      ...d,
      registered_inverters_count: assetCounts.get(d.id) || 0,
      adapter_health: healthByMfr.get(d.id) || null,
    }));

    res.json({
      total: manufacturers.length,
      official_cloud_api_count: manufacturers.filter((m) => m.cloud_endpoints.official_cloud_api_available).length,
      local_gateway_only_count: manufacturers.filter((m) => !m.cloud_endpoints.official_cloud_api_available).length,
      manufacturers,
    });
  });

  app.get('/api/v1/manufacturers/:id', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const def = getManufacturerDefinition(req.params.id);
    if (!def) {
      res.status(404).json({ error: `Manufacturer "${req.params.id}" is not registered in LYRA.` });
      return;
    }

    const health = getAllAdapterHealthMetrics().find((h) => h.manufacturer_id === def.id) || null;
    const faultDictionary = listFaultDictionary(def.id);
    res.json({ manufacturer: def, adapter_health: health, fault_dictionary: faultDictionary });
  });

  // 2. Isolated Per-Manufacturer Adapter Health & Observability
  app.get('/api/v1/adapters/health', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;
    if (ctx.user.role === 'customer') {
      res.status(403).json({ error: 'CUSTOMER_ACCESS_DENIED: Adapter operational health is restricted to staff roles.' });
      return;
    }

    res.json({
      adapters: getAllAdapterHealthMetrics(),
      mqtt_broker: getMqttBrokerStatus(),
      cloud_poller: getCloudPollerStatus(),
      checked_at: new Date().toISOString(),
    });
  });

  app.post('/api/v1/adapters/:manufacturerId/reset-circuit', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;
    if (!['installer_principal', 'platform_admin'].includes(ctx.user.role)) {
      res.status(403).json({ error: 'Only Installer Principal or Platform Admin may reset adapter circuit breakers.' });
      return;
    }
    const def = getManufacturerDefinition(req.params.manufacturerId);
    if (!def) {
      res.status(404).json({ error: `Unknown manufacturer "${req.params.manufacturerId}".` });
      return;
    }
    resetAdapterCircuitBreaker(def.id);
    recordAuditEvent({
      tenant_id: ctx.tenantId,
      actor_user_id: ctx.user.id,
      actor_role: ctx.user.role,
      action: 'ADAPTER_CIRCUIT_BREAKER_RESET',
      resource_type: 'manufacturer_adapter',
      resource_id: def.id,
      details: { manufacturer_name: def.name },
    });
    res.json({ ok: true, manufacturer_id: def.id, circuit_state: 'closed' });
  });

  // 3. Exact Inverter Asset Registry (Multi-Inverter per Installation)
  app.get('/api/v1/inverters', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const manufacturerFilter = typeof req.query.manufacturer_id === 'string' ? req.query.manufacturer_id.trim() : '';
    const installationFilter = typeof req.query.installation_id === 'string' ? req.query.installation_id.trim() : '';
    const modelFilter = typeof req.query.model_number === 'string' ? req.query.model_number.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';

    const clauses: string[] = [];
    const params: Array<string> = [];

    if (ctx.user.role === 'customer') {
      const allowedIds = getCustomerAllowedInstallationIds(ctx.user.id);
      if (allowedIds.length === 0) {
        res.json({ inverters: [] });
        return;
      }
      clauses.push(`ia.installation_id IN (${allowedIds.map(() => '?').join(',')})`);
      params.push(...allowedIds);
    } else {
      clauses.push('ia.tenant_id = ?');
      params.push(ctx.tenantId);
    }

    if (manufacturerFilter) {
      clauses.push('ia.manufacturer_id = ?');
      params.push(manufacturerFilter);
    }
    if (installationFilter) {
      clauses.push('ia.installation_id = ?');
      params.push(installationFilter);
    }
    if (modelFilter) {
      clauses.push('LOWER(ia.model_number) LIKE ?');
      params.push(`%${modelFilter.toLowerCase()}%`);
    }
    if (statusFilter) {
      clauses.push('ia.status = ?');
      params.push(statusFilter);
    }

    const rows = db
      .prepare(
        `SELECT ia.*, i.site_name, m.name as manufacturer_name, m.control_tier, m.integration_status
         FROM inverter_assets ia
         JOIN installations i ON i.id = ia.installation_id
         LEFT JOIN manufacturer_registry m ON m.id = ia.manufacturer_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ia.created_at DESC`
      )
      .all(...params) as unknown as Array<Record<string, unknown>>;

    res.json({ inverters: rows });
  });

  app.post('/api/v1/inverters', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const body = req.body as {
      installation_id?: string;
      manufacturer_id?: string;
      model_number?: string;
      product_family?: string;
      rated_capacity_kw?: number;
      phase_config?: string;
      battery_voltage_v?: number | null;
      max_pv_input_v?: number | null;
      firmware_version?: string | null;
      hardware_revision?: string | null;
      serial_number?: string;
      device_identifier?: string | null;
      identification_method?: string;
    };

    if (!body.installation_id || !body.manufacturer_id || !body.serial_number?.trim()) {
      res.status(400).json({ error: 'installation_id, manufacturer_id, and serial_number are required.' });
      return;
    }

    // Section 3B: Never infer an exact inverter model solely from the manufacturer name
    if (!body.model_number || !body.model_number.trim()) {
      res.status(400).json({
        code: 'EXACT_MODEL_REQUIRED',
        error:
          'Exact inverter model_number is required. LYRA never infers an exact inverter model solely from the manufacturer name.',
      });
      return;
    }

    const def = getManufacturerDefinition(body.manufacturer_id);
    if (!def) {
      res.status(400).json({ error: `Unsupported manufacturer "${body.manufacturer_id}".` });
      return;
    }

    const inst = resolveAuthorizedInstallation(ctx, body.installation_id);
    if (!inst) {
      res.status(404).json({ error: 'Installation not found or not authorized for this account.' });
      return;
    }

    const catalogModel = def.supported_models.find(
      (m) => m.model_number.toLowerCase() === body.model_number!.trim().toLowerCase()
    );
    const id = `inv_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const serial = body.serial_number.trim();

    try {
      db.prepare(
        `INSERT INTO inverter_assets (
          id, tenant_id, installation_id, manufacturer_id, equipment_model_id, model_number, product_family,
          rated_capacity_kw, phase_config, battery_voltage_v, max_pv_input_v, firmware_version, hardware_revision,
          serial_number, device_identifier, identification_method, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      ).run(
        id,
        inst.tenant_id,
        inst.id,
        def.id,
        body.model_number.trim(),
        body.product_family?.trim() || catalogModel?.product_family || def.supported_families[0] || 'Standard',
        Number(body.rated_capacity_kw ?? catalogModel?.rated_capacity_kw ?? 5),
        body.phase_config?.trim() || catalogModel?.phase_config || '1P',
        body.battery_voltage_v ?? catalogModel?.battery_voltage_v ?? null,
        body.max_pv_input_v ?? catalogModel?.max_pv_input_v ?? null,
        body.firmware_version?.trim() || catalogModel?.default_firmware || null,
        body.hardware_revision?.trim() || null,
        serial,
        body.device_identifier?.trim() || serial,
        body.identification_method?.trim() || (ctx.user.role === 'customer' ? 'customer_self_verified' : 'installer_verified'),
        now,
        now
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE')) {
        res.status(409).json({ error: `Inverter serial "${serial}" is already registered in this organisation.` });
        return;
      }
      throw err;
    }

    recordAuditEvent({
      tenant_id: inst.tenant_id,
      actor_user_id: ctx.user.id,
      actor_role: ctx.user.role,
      action: 'INVERTER_ASSET_REGISTERED',
      resource_type: 'inverter_asset',
      resource_id: id,
      details: {
        installation_id: inst.id,
        manufacturer_id: def.id,
        model_number: body.model_number.trim(),
        serial_number: serial,
      },
    });

    const created = db.prepare('SELECT * FROM inverter_assets WHERE id = ?').get(id);
    res.status(201).json({ inverter: created });
  });

  // 4. Communication Hardware Registry (Wi-Fi loggers, dongles, GX, RS485, MQTT gateways)
  app.get('/api/v1/comm-hardware', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const manufacturerFilter = typeof req.query.manufacturer_id === 'string' ? req.query.manufacturer_id.trim() : '';
    const installationFilter = typeof req.query.installation_id === 'string' ? req.query.installation_id.trim() : '';
    const commTypeFilter = typeof req.query.communication_type === 'string' ? req.query.communication_type.trim() : '';
    const statusFilter = typeof req.query.connection_status === 'string' ? req.query.connection_status.trim() : '';

    const clauses: string[] = [];
    const params: string[] = [];

    if (ctx.user.role === 'customer') {
      const allowedIds = getCustomerAllowedInstallationIds(ctx.user.id);
      if (allowedIds.length === 0) {
        res.json({ devices: [] });
        return;
      }
      clauses.push(`ch.installation_id IN (${allowedIds.map(() => '?').join(',')})`);
      params.push(...allowedIds);
    } else {
      clauses.push('ch.tenant_id = ?');
      params.push(ctx.tenantId);
    }

    if (manufacturerFilter) {
      clauses.push('ch.manufacturer_id = ?');
      params.push(manufacturerFilter);
    }
    if (installationFilter) {
      clauses.push('ch.installation_id = ?');
      params.push(installationFilter);
    }
    if (commTypeFilter) {
      clauses.push('ch.communication_type = ?');
      params.push(commTypeFilter);
    }
    if (statusFilter) {
      clauses.push('ch.connection_status = ?');
      params.push(statusFilter);
    }

    const rows = db
      .prepare(
        `SELECT ch.*, i.site_name, ia.model_number as inverter_model_number, ia.serial_number as inverter_serial_number,
                ti.adapter_type, ti.mqtt_topic_acl, ti.last_seen_at, ti.status as integration_status
         FROM comm_hardware_devices ch
         JOIN installations i ON i.id = ch.installation_id
         LEFT JOIN inverter_assets ia ON ia.id = ch.inverter_asset_id
         LEFT JOIN telemetry_integrations ti ON ti.id = ch.integration_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ch.created_at DESC`
      )
      .all(...params) as unknown as Array<Record<string, unknown>>;

    res.json({ devices: rows });
  });

  app.post('/api/v1/comm-hardware', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const body = req.body as {
      installation_id?: string;
      inverter_asset_id?: string | null;
      integration_id?: string | null;
      manufacturer_id?: string;
      hardware_manufacturer?: string;
      hardware_model?: string;
      hardware_type?: string;
      serial_number?: string;
      firmware_version?: string | null;
      communication_type?: string;
      wifi_ssid?: string | null;
      wifi_verified?: boolean;
    };

    if (!body.installation_id || !body.manufacturer_id || !body.hardware_model?.trim() || !body.serial_number?.trim()) {
      res.status(400).json({ error: 'installation_id, manufacturer_id, hardware_model, and serial_number are required.' });
      return;
    }

    const def = getManufacturerDefinition(body.manufacturer_id);
    if (!def) {
      res.status(400).json({ error: `Unsupported manufacturer "${body.manufacturer_id}".` });
      return;
    }
    const inst = resolveAuthorizedInstallation(ctx, body.installation_id);
    if (!inst) {
      res.status(404).json({ error: 'Installation not found or not authorized for this account.' });
      return;
    }

    const id = `chw_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    try {
      db.prepare(
        `INSERT INTO comm_hardware_devices (
          id, tenant_id, installation_id, inverter_asset_id, integration_id, manufacturer_id,
          hardware_manufacturer, hardware_model, hardware_type, serial_number, firmware_version,
          communication_type, wifi_ssid, wifi_verified, connection_status, last_communication_at,
          onboarding_stage, registered_by_user_id, registered_by_role, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'registered', ?, ?, ?, ?)`
      ).run(
        id,
        inst.tenant_id,
        inst.id,
        body.inverter_asset_id ?? null,
        body.integration_id ?? null,
        def.id,
        body.hardware_manufacturer?.trim() || def.name,
        body.hardware_model.trim(),
        body.hardware_type?.trim() || def.comm_modules[0]?.hardware_type || 'wifi_data_logger',
        body.serial_number.trim(),
        body.firmware_version?.trim() || null,
        body.communication_type?.trim() || def.comm_modules[0]?.communication_type || 'wifi_cloud',
        body.wifi_ssid?.trim() || null,
        body.wifi_verified ? 1 : 0,
        body.wifi_verified ? 'online' : 'registered',
        ctx.user.id,
        ctx.user.role,
        now,
        now
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE')) {
        res.status(409).json({ error: `Communication hardware serial "${body.serial_number.trim()}" is already registered.` });
        return;
      }
      throw err;
    }

    const created = db.prepare('SELECT * FROM comm_hardware_devices WHERE id = ?').get(id);
    res.status(201).json({ device: created });
  });

  // 5. Standardized 11-Step Wi-Fi Logger & Inverter Onboarding Workflow
  // Supports both installer-assisted registration AND authorized customer self-registration
  app.post('/api/v1/onboarding/wifi-logger', async (req, res) => {
    try {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const body = req.body as {
      installation_id?: string;
      manufacturer_id?: string;
      model_number?: string;
      product_family?: string;
      rated_capacity_kw?: number;
      phase_config?: string;
      battery_voltage_v?: number | null;
      max_pv_input_v?: number | null;
      inverter_serial?: string;
      inverter_firmware?: string | null;
      hardware_revision?: string | null;
      comm_hardware_model?: string;
      comm_hardware_type?: string;
      communication_type?: string;
      logger_serial?: string;
      logger_firmware?: string | null;
      wifi_ssid?: string | null;
      wifi_connected_confirmed?: boolean;
      vendor_cloud_account_id?: string | null;
      vendor_site_id?: string | null;
      cloud_base_url?: string | null;
      polling_interval_sec?: number;
      modbus_unit_id?: number;
      attempt_initial_sync?: boolean;
    };

    const steps: Array<{ step: number; name: string; status: 'completed' | 'skipped' | 'warning' | 'failed'; detail: string }> = [];

    // Step 1: Manufacturer selection
    const def = body.manufacturer_id ? getManufacturerDefinition(body.manufacturer_id) : null;
    if (!def) {
      res.status(400).json({
        code: 'STEP_1_MANUFACTURER_INVALID',
        error: 'Step 1 failed: Select one of the 14 supported manufacturers.',
      });
      return;
    }
    steps.push({ step: 1, name: 'Manufacturer Selection', status: 'completed', detail: `Selected ${def.name} (${def.id}).` });

    // Validate installation authorization (tenant membership OR active customer installation grant)
    if (!body.installation_id) {
      res.status(400).json({ error: 'installation_id is required.' });
      return;
    }
    const inst = resolveAuthorizedInstallation(ctx, body.installation_id);
    if (!inst) {
      res.status(403).json({
        code: 'INSTALLATION_ACCESS_DENIED',
        error: 'You are not authorized to onboard devices to this installation.',
      });
      return;
    }

    // Step 2: Exact inverter model identification (never inferred from manufacturer alone)
    if (!body.model_number?.trim() || !body.inverter_serial?.trim()) {
      res.status(400).json({
        code: 'STEP_2_EXACT_MODEL_REQUIRED',
        error: 'Step 2 failed: Exact model_number and inverter_serial are required (never inferred solely from manufacturer).',
      });
      return;
    }
    const matchedModel = def.supported_models.find(
      (m) => m.model_number.toLowerCase() === body.model_number!.trim().toLowerCase()
    );
    steps.push({
      step: 2,
      name: 'Inverter Model Identification',
      status: 'completed',
      detail: matchedModel
        ? `Matched catalog model ${matchedModel.model_number} (${matchedModel.rated_capacity_kw} kW, ${matchedModel.phase_config}).`
        : `Registered verified custom model ${body.model_number.trim()} for ${def.name}.`,
    });

    // Step 3: Communication module identification
    const matchedComm =
      def.comm_modules.find((c) => c.hardware_model.toLowerCase() === String(body.comm_hardware_model || '').toLowerCase()) ||
      def.comm_modules[0];
    const commModel = body.comm_hardware_model?.trim() || matchedComm.hardware_model;
    const commType = body.communication_type?.trim() || matchedComm.communication_type;
    const commHwType = body.comm_hardware_type?.trim() || matchedComm.hardware_type;
    steps.push({
      step: 3,
      name: 'Communication Module Identification',
      status: 'completed',
      detail: `Identified ${commModel} (${commHwType} via ${commType}).`,
    });

    // Step 4: Logger serial number registration
    const loggerSerial = (body.logger_serial || body.inverter_serial).trim();
    steps.push({
      step: 4,
      name: 'Logger Serial Number Registration',
      status: 'completed',
      detail: `Registered communication logger serial ${loggerSerial}.`,
    });

    // Step 5: Wi-Fi connectivity verification
    const wifiVerified = Boolean(body.wifi_connected_confirmed);
    steps.push({
      step: 5,
      name: 'Wi-Fi Connectivity Verification',
      status: wifiVerified ? 'completed' : 'warning',
      detail: wifiVerified
        ? `Wi-Fi connection confirmed${body.wifi_ssid ? ` on SSID "${body.wifi_ssid.trim()}"` : ''}.`
        : 'Wi-Fi pairing not yet confirmed; complete vendor AP pairing or Ethernet/RS485 link before live polling.',
    });

    // Step 6: Vendor cloud account association (if applicable)
    let linkedVendorAccountId: string | null = null;
    if (body.vendor_cloud_account_id) {
      const acct = db
        .prepare('SELECT id, manufacturer_id, status FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ?')
        .get(body.vendor_cloud_account_id, inst.tenant_id) as
        | { id: string; manufacturer_id: string; status: string }
        | undefined;
      if (!acct || acct.manufacturer_id !== def.id || acct.status === 'revoked') {
        res.status(400).json({
          code: 'STEP_6_VENDOR_ACCOUNT_INVALID',
          error: 'Step 6 failed: Vendor cloud account not found in tenant, revoked, or belongs to a different manufacturer.',
        });
        return;
      }
      linkedVendorAccountId = acct.id;
      steps.push({
        step: 6,
        name: 'Vendor Cloud Account Association',
        status: 'completed',
        detail: `Associated encrypted vendor cloud account ${acct.id} (${def.name}).`,
      });
    } else if (def.cloud_endpoints.official_cloud_api_available && commType === 'wifi_cloud') {
      steps.push({
        step: 6,
        name: 'Vendor Cloud Account Association',
        status: 'warning',
        detail: `${def.name} supports official cloud polling; link a vendor cloud account to enable scheduled cloud sync.`,
      });
    } else {
      steps.push({
        step: 6,
        name: 'Vendor Cloud Account Association',
        status: 'skipped',
        detail: `Not required for ${commType} (${def.cloud_endpoints.official_cloud_api_available ? 'local gateway path' : 'local Modbus/MQTT-only manufacturer'}).`,
      });
    }

    // Validate optional custom cloud base URL against manufacturer allowlist
    if (body.cloud_base_url && body.cloud_base_url.trim()) {
      const urlCheck = validateManufacturerCloudHost(def.id, body.cloud_base_url.trim());
      if (!urlCheck.ok) {
        res.status(400).json({ code: 'INVALID_CLOUD_URL', error: urlCheck.error });
        return;
      }
    }

    // Step 7 & 8: Device authentication (credential fingerprint + MQTT ACL) + Inverter-to-logger association
    const now = new Date().toISOString();
    const inverterId = `inv_${crypto.randomUUID().slice(0, 10)}`;
    const integrationId = `int_${crypto.randomUUID().slice(0, 8)}`;
    const commHwId = `chw_${crypto.randomUUID().slice(0, 10)}`;
    const adapterType =
      commType === 'mqtt' || commType === 'modbus_rtu_rs485' || commType === 'modbus_tcp'
        ? def.cloud_endpoints.official_cloud_api_available && commType === 'mqtt'
          ? 'mqtt_gateway'
          : def.primary_adapter_type
        : def.primary_adapter_type;
    const topicAcl = `tenants/${inst.tenant_id}/devices/${loggerSerial}/telemetry`;
    const fingerprint = `sha256:${crypto
      .createHash('sha256')
      .update(`${inst.tenant_id}:${def.id}:${loggerSerial}:${now}`)
      .digest('hex')
      .slice(0, 20)}`;
    const pollingIntervalSec = Math.max(30, Math.min(3600, Number(body.polling_interval_sec || 300)));

    try {
      db.exec('BEGIN');
      db.prepare(
        `INSERT INTO inverter_assets (
          id, tenant_id, installation_id, manufacturer_id, equipment_model_id, model_number, product_family,
          rated_capacity_kw, phase_config, battery_voltage_v, max_pv_input_v, firmware_version, hardware_revision,
          serial_number, device_identifier, identification_method, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      ).run(
        inverterId,
        inst.tenant_id,
        inst.id,
        def.id,
        body.model_number.trim(),
        body.product_family?.trim() || matchedModel?.product_family || def.supported_families[0] || 'Standard',
        Number(body.rated_capacity_kw ?? matchedModel?.rated_capacity_kw ?? 5),
        body.phase_config?.trim() || matchedModel?.phase_config || '1P',
        body.battery_voltage_v ?? matchedModel?.battery_voltage_v ?? null,
        body.max_pv_input_v ?? matchedModel?.max_pv_input_v ?? null,
        body.inverter_firmware?.trim() || matchedModel?.default_firmware || null,
        body.hardware_revision?.trim() || null,
        body.inverter_serial.trim(),
        loggerSerial,
        ctx.user.role === 'customer' ? 'customer_self_onboarding' : 'installer_onboarding',
        now,
        now
      );

      db.prepare(
        `INSERT INTO telemetry_integrations (
          id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl,
          credential_fingerprint, polling_interval_sec, freshness_sla_sec, last_seen_at, status, quality_summary, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 900, NULL, ?, ?, ?)`
      ).run(
        integrationId,
        inst.tenant_id,
        inst.id,
        adapterType,
        loggerSerial,
        topicAcl,
        fingerprint,
        pollingIntervalSec,
        wifiVerified ? 'connected' : 'stale',
        `Onboarded ${def.name} ${body.model_number.trim()} via ${commModel} (${ctx.user.role})`,
        now
      );

      db.prepare(
        `INSERT INTO comm_hardware_devices (
          id, tenant_id, installation_id, inverter_asset_id, integration_id, manufacturer_id,
          hardware_manufacturer, hardware_model, hardware_type, serial_number, firmware_version,
          communication_type, wifi_ssid, wifi_verified, connection_status, last_communication_at,
          onboarding_stage, registered_by_user_id, registered_by_role, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'completed', ?, ?, ?, ?)`
      ).run(
        commHwId,
        inst.tenant_id,
        inst.id,
        inverterId,
        integrationId,
        def.id,
        def.name,
        commModel,
        commHwType,
        loggerSerial,
        body.logger_firmware?.trim() || null,
        commType,
        body.wifi_ssid?.trim() || null,
        wifiVerified ? 1 : 0,
        wifiVerified ? 'online' : 'pending_wifi',
        ctx.user.id,
        ctx.user.role,
        now,
        now
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE')) {
        res.status(409).json({
          code: 'DUPLICATE_DEVICE_SERIAL',
          error: 'Inverter serial or communication logger serial is already registered in this organisation.',
        });
        return;
      }
      throw err;
    }

    // Configure transport config (site ID, cloud URL only for official cloud adapters, Modbus unit ID)
    const isOfficialCloudAdapter =
      def.cloud_endpoints.official_cloud_api_available && adapterType !== 'mqtt_gateway';
    upsertIntegrationTransportConfig({
      integrationId,
      tenantId: inst.tenant_id,
      adapterType,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
      cloudBaseUrl: isOfficialCloudAdapter
        ? body.cloud_base_url?.trim() || def.cloud_endpoints.default_base_url || null
        : undefined,
      vendorSiteId: body.vendor_site_id?.trim() || null,
      vendorDeviceSn: loggerSerial,
      modbusUnitId: Number(body.modbus_unit_id || 1),
      pollEnabled: isOfficialCloudAdapter && Boolean(linkedVendorAccountId),
    });
    refreshMqttSubscriptions();

    steps.push({
      step: 7,
      name: 'Device Authentication & Topic ACL',
      status: 'completed',
      detail: `Provisioned credential fingerprint ${fingerprint} and strict topic ACL ${topicAcl}.`,
    });
    steps.push({
      step: 8,
      name: 'Inverter-to-Logger Association',
      status: 'completed',
      detail: `Linked inverter ${inverterId} (${body.inverter_serial.trim()}) to logger ${commHwId} (${loggerSerial}).`,
    });

    // Step 9: Initial telemetry sync (when requested and official cloud account linked)
    let initialSyncResult: unknown = null;
    if (body.attempt_initial_sync && def.cloud_endpoints.official_cloud_api_available && linkedVendorAccountId) {
      const pollRes = await pollSingleIntegration(integrationId);
      initialSyncResult = pollRes;
      steps.push({
        step: 9,
        name: 'Initial Telemetry Synchronization',
        status: pollRes.status === 'INGESTED' ? 'completed' : 'warning',
        detail: pollRes.status === 'INGESTED'
          ? 'Initial cloud telemetry packet ingested and normalized.'
          : `Initial sync attempted but returned: ${pollRes.error || 'awaiting device telemetry'}.`,
      });
    } else {
      steps.push({
        step: 9,
        name: 'Initial Telemetry Synchronization',
        status: 'skipped',
        detail: def.cloud_endpoints.official_cloud_api_available
          ? 'Ready for cloud polling or MQTT gateway publish on registered ACL topic.'
          : 'Ready for local MQTT / Modbus gateway telemetry publication on registered ACL topic.',
      });
    }

    // Step 10: Connection health verification
    steps.push({
      step: 10,
      name: 'Connection Health Verification',
      status: wifiVerified ? 'completed' : 'warning',
      detail: wifiVerified
        ? `Adapter status healthy; freshness SLA set to 900s (poll interval ${pollingIntervalSec}s).`
        : 'Device registered in pending_wifi state until first verified telemetry heartbeat arrives.',
    });

    // Step 11: Registration completion
    steps.push({
      step: 11,
      name: 'Registration Completion',
      status: 'completed',
      detail: `Onboarding completed by ${ctx.user.role} (${ctx.user.name}) for installation "${inst.site_name}".`,
    });

    recordAuditEvent({
      tenant_id: inst.tenant_id,
      actor_user_id: ctx.user.id,
      actor_role: ctx.user.role,
      action: 'WIFI_LOGGER_ONBOARDING_COMPLETED',
      resource_type: 'comm_hardware_device',
      resource_id: commHwId,
      details: {
        installation_id: inst.id,
        manufacturer_id: def.id,
        inverter_asset_id: inverterId,
        integration_id: integrationId,
        model_number: body.model_number.trim(),
        logger_serial: loggerSerial,
        wifi_verified: wifiVerified,
        registration_mode: ctx.user.role === 'customer' ? 'customer_self_registration' : 'installer_assisted',
      },
    });

    res.status(201).json({
      ok: true,
      registration_mode: ctx.user.role === 'customer' ? 'customer_self_registration' : 'installer_assisted',
      onboarding_steps: steps,
      inverter_asset: db.prepare('SELECT * FROM inverter_assets WHERE id = ?').get(inverterId),
      comm_hardware: db.prepare('SELECT * FROM comm_hardware_devices WHERE id = ?').get(commHwId),
      telemetry_integration: db.prepare('SELECT * FROM telemetry_integrations WHERE id = ?').get(integrationId),
      initial_sync: initialSyncResult,
    });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Onboarding failed unexpectedly.' });
    }
  });

  // 6. Common Vendor Cloud Authentication Accounts (Encrypted at rest, tenant-isolated, zero secret leakage)
  app.get('/api/v1/vendor-accounts', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;
    if (ctx.user.role === 'customer') {
      res.status(403).json({ error: 'CUSTOMER_ACCESS_DENIED: Vendor cloud accounts are managed by installer administrators.' });
      return;
    }

    const manufacturerFilter = typeof req.query.manufacturer_id === 'string' ? req.query.manufacturer_id.trim() : undefined;
    const accounts = listVendorCloudAccounts(ctx.tenantId, manufacturerFilter || undefined);
    res.json({ accounts });
  });

  app.post('/api/v1/vendor-accounts', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;
    if (!['installer_principal', 'platform_admin'].includes(ctx.user.role)) {
      res.status(403).json({
        error: 'Only Installer Principal or Platform Admin may configure vendor cloud authentication credentials.',
      });
      return;
    }

    const body = req.body as {
      manufacturer_id?: ManufacturerId;
      account_label?: string;
      auth_method?: VendorAuthMethod;
      cloud_base_url?: string;
      credentials?: VendorAccountCredentials;
      token_expires_at?: string | null;
    };

    if (!body.manufacturer_id || !body.auth_method || !body.credentials) {
      res.status(400).json({ error: 'manufacturer_id, auth_method, and credentials are required.' });
      return;
    }

    try {
      const account = createVendorCloudAccount({
        tenantId: ctx.tenantId,
        manufacturerId: body.manufacturer_id,
        accountLabel: body.account_label || `${body.manufacturer_id} Cloud Account`,
        authMethod: body.auth_method,
        cloudBaseUrl: body.cloud_base_url,
        credentials: body.credentials,
        tokenExpiresAt: body.token_expires_at ?? null,
        actorUserId: ctx.user.id,
        actorRole: ctx.user.role,
      });
      res.status(201).json({ account });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create vendor cloud account.' });
    }
  });

  app.post('/api/v1/vendor-accounts/:id/revoke', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;
    if (!['installer_principal', 'platform_admin'].includes(ctx.user.role)) {
      res.status(403).json({ error: 'Only Installer Principal or Platform Admin may revoke vendor cloud accounts.' });
      return;
    }

    const reason = typeof (req.body as { reason?: string })?.reason === 'string' ? (req.body as { reason: string }).reason : undefined;
    const updated = revokeVendorCloudAccount({
      accountId: req.params.id,
      tenantId: ctx.tenantId,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
      reason,
    });
    if (!updated) {
      res.status(404).json({ error: 'Vendor cloud account not found in active tenant.' });
      return;
    }
    res.json({ ok: true, account: updated });
  });

  app.post('/api/v1/vendor-accounts/:id/reauthorize', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;
    if (!['installer_principal', 'platform_admin'].includes(ctx.user.role)) {
      res.status(403).json({ error: 'Only Installer Principal or Platform Admin may reauthorize vendor cloud accounts.' });
      return;
    }

    const body = req.body as { credentials?: VendorAccountCredentials; token_expires_at?: string | null };
    if (!body.credentials || Object.keys(body.credentials).length === 0) {
      res.status(400).json({ error: 'Updated credentials object is required for reauthorization.' });
      return;
    }

    const updated = reauthorizeVendorCloudAccount({
      accountId: req.params.id,
      tenantId: ctx.tenantId,
      credentials: body.credentials,
      tokenExpiresAt: body.token_expires_at ?? null,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
    });
    if (!updated) {
      res.status(404).json({ error: 'Vendor cloud account not found in active tenant.' });
      return;
    }
    res.json({ ok: true, account: updated });
  });

  // 7. Manufacturer-Independent Fault & Alarm Intelligence
  app.get('/api/v1/faults', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const manufacturerFilter = typeof req.query.manufacturer_id === 'string' ? req.query.manufacturer_id.trim() : '';
    const installationFilter = typeof req.query.installation_id === 'string' ? req.query.installation_id.trim() : '';
    const categoryFilter = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';

    const clauses: string[] = [];
    const params: string[] = [];

    if (ctx.user.role === 'customer') {
      const allowedIds = getCustomerAllowedInstallationIds(ctx.user.id);
      if (allowedIds.length === 0) {
        res.json({ faults: [] });
        return;
      }
      clauses.push(`f.installation_id IN (${allowedIds.map(() => '?').join(',')})`);
      params.push(...allowedIds);
    } else {
      clauses.push('f.tenant_id = ?');
      params.push(ctx.tenantId);
    }

    if (manufacturerFilter) {
      clauses.push('f.manufacturer_id = ?');
      params.push(manufacturerFilter);
    }
    if (installationFilter) {
      clauses.push('f.installation_id = ?');
      params.push(installationFilter);
    }
    if (categoryFilter) {
      clauses.push('f.normalized_category = ?');
      params.push(categoryFilter);
    }
    if (statusFilter) {
      clauses.push('f.current_status = ?');
      params.push(statusFilter);
    }

    const rows = db
      .prepare(
        `SELECT f.*, i.site_name, m.name as manufacturer_name
         FROM normalized_fault_events f
         JOIN installations i ON i.id = f.installation_id
         LEFT JOIN manufacturer_registry m ON m.id = f.manufacturer_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY f.last_occurrence DESC
         LIMIT 200`
      )
      .all(...params) as unknown as Array<Record<string, unknown> & { interpreted: number }>;

    res.json({
      faults: rows.map((r) => ({
        ...r,
        interpreted: Boolean(r.interpreted),
      })),
    });
  });

  app.patch('/api/v1/faults/:id/resolve', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;
    if (ctx.user.role === 'customer') {
      res.status(403).json({ error: 'CUSTOMER_ACCESS_DENIED: Only support or engineering staff may resolve faults.' });
      return;
    }

    const status = (req.body as { resolution_status?: string })?.resolution_status || 'resolved';
    if (!['acknowledged', 'resolved', 'false_positive'].includes(status)) {
      res.status(400).json({ error: 'resolution_status must be acknowledged, resolved, or false_positive.' });
      return;
    }

    const ok = resolveNormalizedFaultEvent({
      tenantId: ctx.tenantId,
      faultId: req.params.id,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role as UserRole,
      resolutionStatus: status as 'acknowledged' | 'resolved' | 'false_positive',
    });
    if (!ok) {
      res.status(404).json({ error: 'Normalized fault event not found in active tenant.' });
      return;
    }
    res.json({ ok: true, id: req.params.id, resolution_status: status });
  });

  // 8. Extended Normalized Telemetry Read API (Explicit Live vs Delayed vs Stale vs Unavailable distinction)
  app.get('/api/v1/telemetry/extended', (req, res) => {
    const ctx = requireAuth(req, res);
    if (!ctx) return;

    const installationFilter = typeof req.query.installation_id === 'string' ? req.query.installation_id.trim() : '';
    const manufacturerFilter = typeof req.query.manufacturer_id === 'string' ? req.query.manufacturer_id.trim() : '';
    const limit = Math.max(1, Math.min(200, Number(req.query.limit || 50)));

    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (ctx.user.role === 'customer') {
      const allowedIds = getCustomerAllowedInstallationIds(ctx.user.id);
      if (allowedIds.length === 0) {
        res.json({ records: [] });
        return;
      }
      clauses.push(`t.installation_id IN (${allowedIds.map(() => '?').join(',')})`);
      params.push(...allowedIds);
    } else {
      clauses.push('t.tenant_id = ?');
      params.push(ctx.tenantId);
    }

    if (installationFilter) {
      clauses.push('t.installation_id = ?');
      params.push(installationFilter);
    }
    if (manufacturerFilter) {
      clauses.push('t.manufacturer_id = ?');
      params.push(manufacturerFilter);
    }

    const rows = db
      .prepare(
        `SELECT t.*, i.site_name, ti.freshness_sla_sec
         FROM telemetry_extended_records t
         JOIN installations i ON i.id = t.installation_id
         LEFT JOIN telemetry_integrations ti ON ti.id = t.integration_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY t.source_timestamp DESC
         LIMIT ?`
      )
      .all(...params, limit) as unknown as Array<
      Record<string, unknown> & {
        source_timestamp: string;
        freshness_sla_sec: number | null;
        measurements_json: string;
        units_json: string;
      }
    >;

    res.json({
      records: rows.map((r) => ({
        id: r.id,
        installation_id: r.installation_id,
        site_name: r.site_name,
        integration_id: r.integration_id,
        inverter_asset_id: r.inverter_asset_id,
        manufacturer_id: r.manufacturer_id,
        model_number: r.model_number,
        comm_hardware_id: r.comm_hardware_id,
        source_provider: r.source_provider,
        source_timestamp: r.source_timestamp,
        ingested_at: r.ingested_at,
        data_quality: r.data_quality,
        communication_status: r.communication_status,
        data_freshness: computeDataFreshness(r.source_timestamp, r.freshness_sla_sec || 900),
        measurements: JSON.parse(r.measurements_json) as Record<string, unknown>,
        units: JSON.parse(r.units_json) as Record<string, string>,
      })),
    });
  });
}
