import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import path from 'node:path';
import {
  allowPersonaHeaderFallback,
  isAdminMfaRequired,
  isProduction,
  isSupportElevationEnforced,
  validateRuntimeConfiguration,
} from './server/config.ts';
import { checkDatabaseHealth, closeDatabase, db, initSchema, recordAuditEvent } from './server/db.ts';
import {
  analyzeSystemPerformanceBalance,
  calculateBatteryAutonomy,
  calculateLoadHeadroom,
  calculatePvExpectedOutput,
  calculateStringVocLimits,
  checkEquipmentCompatibility,
  runEngineeringSelfTests,
} from './server/engineering.ts';
import { buildFleetAnalytics, deriveWarrantyStatus } from './server/analytics.ts';
import { hasCriticalSafetyIndicators, runLyraDiagnostic } from './server/lyra.ts';
import { seedDemoDataIfEnabled, seedEssentialCatalogIfEmpty } from './server/seed.ts';
import { hasActiveSupportElevation, hasEnabledMfa, resolveCookieSession } from './server/identity.ts';
import { startLifecycleWorker, stopLifecycleWorker } from './server/lifecycleWorker.ts';
import { startOutboxWorker, stopOutboxWorker } from './server/outboxConsumer.ts';
import { buildAndroidAssetLinks, buildAppleAppSiteAssociation } from './server/governance.ts';
import { startPushWorker, stopPushWorker } from './server/webPush.ts';
import { logger, metrics, observabilityMiddleware } from './server/observability.ts';
import { registerV1Routes } from './server/v1Routes.ts';
import { registerAdminRoutes } from './server/adminRoutes.ts';
import { evaluateEntitlement, recordFeatureUsage } from './server/subscriptions.ts';
import {
  buildTransactionalEmailHtml,
  isSendchampConfigured,
  isValidEmail,
  sendEmail,
  sendSms,
  sendWhatsAppText,
} from './server/sendchamp.ts';
import { ingestAdapterTelemetry } from './server/telemetryAdapters.ts';
import {
  getMqttBrokerStatus,
  refreshMqttSubscriptions,
  startMqttBrokerClient,
  stopMqttBrokerClient,
} from './server/mqttBrokerClient.ts';
import {
  getCloudPollerStatus,
  getRedactedTransportConfig,
  pollSingleIntegration,
  startInverterCloudPoller,
  stopInverterCloudPoller,
  upsertIntegrationTransportConfig,
} from './server/inverterCloudPoller.ts';
import {
  REMOTE_PARAM_SPECS,
  dispatchRemoteCommandToHardware,
  listCommandDispatches,
  listCommandVerifications,
  resolveInstallationControlCapabilities,
  verifyRemoteCommandPhysicalState,
} from './server/remoteCommandDispatcher.ts';
import { registerMultiManufacturerRoutes } from './server/multiManufacturerRoutes.ts';
import { getInstallationWeather } from './server/weather.ts';
import type { AdapterType, EquipmentModel, Installation, LoadItem, TelemetryPoint, TenantUser, UserRole } from './server/types.ts';

// Fail fast in production if required cryptographic secrets are missing or weak
const runtimeConfigCheck = validateRuntimeConfiguration();
if (!runtimeConfigCheck.ok) {
  logger.error('STARTUP_CONFIGURATION_INVALID', { errors: runtimeConfigCheck.errors });
  throw new Error(runtimeConfigCheck.errors.join(' | '));
}
if (runtimeConfigCheck.warnings.length > 0 && process.env.SUPPRESS_TEST_LOGS !== 'true') {
  logger.warn('STARTUP_CONFIGURATION_WARNINGS', { warnings: runtimeConfigCheck.warnings });
}

initSchema();
seedEssentialCatalogIfEmpty();
seedDemoDataIfEnabled();

export const app = express();
app.set('trust proxy', 1);
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  })
);

// Structured observability, W3C traceparent & X-Request-ID correlation middleware
app.use(observabilityMiddleware);

// Health, Readiness & Prometheus Metrics endpoints
app.get('/healthz', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'solar-performance-intelligence',
    version: '1.1.0',
    uptime_sec: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get('/readyz', (_req, res) => {
  const dbHealth = checkDatabaseHealth();
  const cfg = validateRuntimeConfiguration();
  const ready = dbHealth.ok && cfg.ok;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'degraded',
    database: dbHealth,
    config_ok: cfg.ok,
    timestamp: new Date().toISOString(),
  });
});

app.get('/metrics', (req, res) => {
  const metricsToken = process.env.METRICS_BEARER_TOKEN?.trim();
  if (isProduction() || metricsToken) {
    const authHeader = req.header('authorization') || '';
    const tokenOk = Boolean(metricsToken && authHeader === `Bearer ${metricsToken}`);
    const sess = resolveCookieSession(req);
    const isAdminSess = Boolean(
      sess &&
        db
          .prepare(
            `SELECT id FROM organisation_memberships WHERE user_id = ? AND role_key = 'platform_admin' AND status = 'ACTIVE' LIMIT 1`
          )
          .get(sess.user.id)
    );
    if (!tokenOk && !isAdminSess) {
      res.status(401).json({ error: 'METRICS_AUTH_REQUIRED' });
      return;
    }
  }
  const dbHealth = checkDatabaseHealth();
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(
    metrics.renderPrometheusText({
      database_ready: dbHealth.ok ? 1 : 0,
      database_tables: dbHealth.table_count,
    })
  );
});

// OD-08: Android TWA Digital Asset Links & iOS Universal Links (Capacitor / Native Store Packaging)
app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(buildAndroidAssetLinks());
});

app.get('/.well-known/apple-app-site-association', (_req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(buildAppleAppSiteAssociation());
});

interface AuthContext {
  tenantId: string;
  user: TenantUser;
  authMode: 'session' | 'header_context';
  mfaVerified: boolean;
  supportElevationId?: string;
}

interface AuthResolutionFailure {
  status: 401 | 403;
  code: string;
  error: string;
}

/**
 * Server-side Tenant & RBAC Context Resolution (INS-001 / Section 5.2 / TEN-010)
 * - In production, strictly requires a verified cookie or Bearer session (no x-user-id impersonation).
 * - Enforces time-bound, purpose-bound support_elevations when platform_admin accesses another tenant.
 */
function resolveTenantContext(
  req: express.Request
): { ok: true; ctx: AuthContext } | { ok: false; failure: AuthResolutionFailure } {
  const cookieSess = resolveCookieSession(req);
  const explicitTenantHeader = req.header('x-tenant-id');

  if (cookieSess) {
    const targetTenantId = explicitTenantHeader || cookieSess.activeOrgId || '';
    if (targetTenantId) {
      // 1. Direct active organisation membership
      const mem = db
        .prepare(
          `SELECT role_key FROM organisation_memberships
           WHERE organisation_id = ? AND user_id = ? AND status = 'ACTIVE'`
        )
        .get(targetTenantId, cookieSess.user.id) as { role_key: UserRole } | undefined;

      if (mem) {
        return {
          ok: true,
          ctx: {
            tenantId: targetTenantId,
            authMode: 'session',
            mfaVerified: cookieSess.mfaVerified,
            user: {
              id: cookieSess.user.id,
              tenant_id: targetTenantId,
              name: cookieSess.user.display_name,
              email: '',
              role: mem.role_key,
              region: cookieSess.user.country_code,
              active: true,
            },
          },
        };
      }

      // 2. Platform-level roles crossing into a customer tenant
      const globalMem = db
        .prepare(
          `SELECT role_key FROM organisation_memberships
           WHERE user_id = ? AND status = 'ACTIVE' AND role_key IN ('platform_admin', 'knowledge_curator') LIMIT 1`
        )
        .get(cookieSess.user.id) as { role_key: UserRole } | undefined;

      if (globalMem) {
        // TEN-010: platform_admin accessing another organisation's tenant endpoints MUST hold an active support elevation
        if (globalMem.role_key === 'platform_admin' && isSupportElevationEnforced()) {
          const elevation = hasActiveSupportElevation(cookieSess.user.id, targetTenantId);
          if (!elevation.active) {
            return {
              ok: false,
              failure: {
                status: 403,
                code: 'SUPPORT_ELEVATION_REQUIRED',
                error:
                  'SUPPORT_ELEVATION_REQUIRED (TEN-010): Cross-tenant admin access requires an active, unexpired support elevation grant for this organisation.',
              },
            };
          }
          return {
            ok: true,
            ctx: {
              tenantId: targetTenantId,
              authMode: 'session',
              mfaVerified: cookieSess.mfaVerified,
              supportElevationId: elevation.elevationId,
              user: {
                id: cookieSess.user.id,
                tenant_id: targetTenantId,
                name: cookieSess.user.display_name,
                email: '',
                role: globalMem.role_key,
                region: cookieSess.user.country_code,
                active: true,
              },
            },
          };
        }

        return {
          ok: true,
          ctx: {
            tenantId: targetTenantId,
            authMode: 'session',
            mfaVerified: cookieSess.mfaVerified,
            user: {
              id: cookieSess.user.id,
              tenant_id: targetTenantId,
              name: cookieSess.user.display_name,
              email: '',
              role: globalMem.role_key,
              region: cookieSess.user.country_code,
              active: true,
            },
          },
        };
      }

      // 3. Active installation access grant for direct customers
      const grant = db
        .prepare(
          `SELECT organisation_id FROM installation_access_grants
           WHERE user_id = ? AND organisation_id = ? AND status = 'ACTIVE' LIMIT 1`
        )
        .get(cookieSess.user.id, targetTenantId) as { organisation_id: string } | undefined;
      if (grant) {
        return {
          ok: true,
          ctx: {
            tenantId: grant.organisation_id,
            authMode: 'session',
            mfaVerified: cookieSess.mfaVerified,
            user: {
              id: cookieSess.user.id,
              tenant_id: grant.organisation_id,
              name: cookieSess.user.display_name,
              email: '',
              role: 'customer',
              region: cookieSess.user.country_code,
              active: true,
            },
          },
        };
      }

      if (explicitTenantHeader) {
        return {
          ok: false,
          failure: {
            status: 403,
            code: 'TENANT_ACCESS_DENIED',
            error: 'TENANT_ACCESS_DENIED: Authenticated user does not hold membership in the requested tenant.',
          },
        };
      }
    }

    // Authenticated customer with no org membership yet: resolve strictly to granted org or isolated personal scope
    const anyGrant = db
      .prepare(`SELECT organisation_id FROM installation_access_grants WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1`)
      .get(cookieSess.user.id) as { organisation_id: string } | undefined;

    const scopedTenant = anyGrant?.organisation_id || '__customer_unlinked__';
    return {
      ok: true,
      ctx: {
        tenantId: scopedTenant,
        authMode: 'session',
        mfaVerified: cookieSess.mfaVerified,
        user: {
          id: cookieSess.user.id,
          tenant_id: scopedTenant,
          name: cookieSess.user.display_name,
          email: '',
          role: 'customer',
          region: cookieSess.user.country_code,
          active: true,
        },
      },
    };
  }

  // Strictly block header-based persona impersonation in production or when explicitly disabled
  if (!allowPersonaHeaderFallback()) {
    return {
      ok: false,
      failure: {
        status: 401,
        code: 'AUTHENTICATION_REQUIRED',
        error: 'AUTHENTICATION_REQUIRED: Sign in with a verified session cookie or Bearer token.',
      },
    };
  }

  const requestedTenantId = String(explicitTenantHeader || 'tenant-helios-ng');
  const requestedUserId = String(req.header('x-user-id') || '');

  if (requestedUserId) {
    const userRow = db
      .prepare('SELECT * FROM tenant_users WHERE id = ? AND active = 1')
      .get(requestedUserId) as (Omit<TenantUser, 'active'> & { active: number }) | undefined;

    if (!userRow) {
      return {
        ok: false,
        failure: {
          status: 403,
          code: 'TENANT_ACCESS_DENIED',
          error: 'TENANT_ACCESS_DENIED: Invalid workspace actor.',
        },
      };
    }

    const isGlobalRole = userRow.role === 'platform_admin' || userRow.role === 'knowledge_curator';
    if (userRow.tenant_id === requestedTenantId || isGlobalRole) {
      return {
        ok: true,
        ctx: {
          tenantId: requestedTenantId,
          authMode: 'header_context',
          mfaVerified: false,
          user: { ...userRow, active: true },
        },
      };
    }
    return {
      ok: false,
      failure: {
        status: 403,
        code: 'TENANT_ACCESS_DENIED',
        error: 'TENANT_ACCESS_DENIED: Authenticated user does not hold membership in the requested tenant.',
      },
    };
  }

  // Default to first active user inside the requested tenant (dev/preview only)
  const fallbackUser = db
    .prepare('SELECT * FROM tenant_users WHERE tenant_id = ? AND active = 1 LIMIT 1')
    .get(requestedTenantId) as (Omit<TenantUser, 'active'> & { active: number }) | undefined;

  if (!fallbackUser) {
    return {
      ok: false,
      failure: {
        status: 403,
        code: 'TENANT_ACCESS_DENIED',
        error: 'TENANT_ACCESS_DENIED: Requested tenant has no active user context.',
      },
    };
  }
  return {
    ok: true,
    ctx: {
      tenantId: requestedTenantId,
      authMode: 'header_context',
      mfaVerified: false,
      user: { ...fallbackUser, active: true },
    },
  };
}

function requireAuth(req: express.Request, res: express.Response): AuthContext | null {
  const resolution = resolveTenantContext(req);
  if (!resolution.ok) {
    res.status(resolution.failure.status).json({
      error: resolution.failure.error,
      code: resolution.failure.code,
    });
    return null;
  }
  return resolution.ctx;
}

function getActiveInstallationGrant(installationId: string, userId: string): { id: string; organisation_id: string } | undefined {
  return db
    .prepare(
      `SELECT id, organisation_id FROM installation_access_grants
       WHERE installation_id = ? AND user_id = ? AND status = 'ACTIVE' LIMIT 1`
    )
    .get(installationId, userId) as { id: string; organisation_id: string } | undefined;
}

function rejectIfCustomer(ctx: AuthContext, res: express.Response, resourceLabel: string): boolean {
  if (ctx.user.role === 'customer') {
    res.status(403).json({
      error: `CUSTOMER_ACCESS_DENIED (TEN-007): Customer accounts cannot access internal ${resourceLabel}.`,
    });
    return true;
  }
  return false;
}

// 1. Workspace Context (Tenants, Users, Active Session)
app.get('/api/context', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const isGlobalViewer =
    ctx.authMode === 'header_context' ||
    ctx.user.role === 'platform_admin' ||
    ctx.user.role === 'knowledge_curator';

  const tenantRows = isGlobalViewer
    ? db.prepare('SELECT * FROM tenants ORDER BY name ASC').all()
    : db.prepare('SELECT * FROM tenants WHERE id = ? ORDER BY name ASC').all(ctx.tenantId);

  const tenants = tenantRows.map((t: Record<string, unknown>) => ({
    ...t,
    supported_languages: JSON.parse(String(t.supported_languages)),
    shadow_mode: Boolean(t.shadow_mode),
  }));

  const tenantUsers =
    ctx.user.role === 'customer'
      ? []
      : db
          .prepare('SELECT * FROM tenant_users WHERE tenant_id = ? ORDER BY name ASC')
          .all(ctx.tenantId)
          .map((u: Record<string, unknown>) => ({ ...u, active: Boolean(u.active) }));

  const platformUsers =
    ctx.authMode === 'header_context' || ctx.user.role === 'platform_admin'
      ? db
          .prepare(`SELECT * FROM tenant_users WHERE role IN ('platform_admin', 'knowledge_curator')`)
          .all()
          .map((u: Record<string, unknown>) => ({ ...u, active: Boolean(u.active) }))
      : [];

  const mergedUsersMap = new Map<string, Record<string, unknown>>();
  for (const u of [...tenantUsers, ...platformUsers] as Array<Record<string, unknown>>) {
    mergedUsersMap.set(String(u.id), u);
  }

  res.json({
    activeTenantId: ctx.tenantId,
    activeUser: ctx.user,
    authMode: ctx.authMode,
    mfaVerified: ctx.mfaVerified,
    tenants,
    users: Array.from(mergedUsersMap.values()),
  });
});

// Update Tenant Workspace Settings (INS-002 / INS-006)
app.patch('/api/tenants/current', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (!['installer_principal', 'platform_admin'].includes(ctx.user.role)) {
    res.status(403).json({ error: 'Only Installer Principal or Platform Admin can modify workspace policies.' });
    return;
  }

  const { shadow_mode, autonomy_max_level, support_email, support_phone } = req.body as {
    shadow_mode?: boolean;
    autonomy_max_level?: 'L0' | 'L1';
    support_email?: string;
    support_phone?: string;
  };

  if (autonomy_max_level && !['L0', 'L1'].includes(autonomy_max_level)) {
    res.status(400).json({ error: 'Platform safety policy prohibits autonomous levels above L1.' });
    return;
  }

  const existing = db.prepare('SELECT * FROM tenants WHERE id = ?').get(ctx.tenantId) as Record<string, unknown>;
  const nextShadow = shadow_mode !== undefined ? (shadow_mode ? 1 : 0) : Number(existing.shadow_mode);
  const nextLevel = autonomy_max_level ?? String(existing.autonomy_max_level);
  const nextEmail = support_email ?? String(existing.support_email);
  const nextPhone = support_phone ?? String(existing.support_phone);

  db.prepare(
    `UPDATE tenants SET shadow_mode = ?, autonomy_max_level = ?, support_email = ?, support_phone = ? WHERE id = ?`
  ).run(nextShadow, nextLevel, nextEmail, nextPhone, ctx.tenantId);

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'TENANT_POLICY_UPDATED',
    resource_type: 'tenant',
    resource_id: ctx.tenantId,
    details: { shadow_mode: Boolean(nextShadow), autonomy_max_level: nextLevel },
  });

  res.json({ ok: true, shadow_mode: Boolean(nextShadow), autonomy_max_level: nextLevel });
});

// 2. Installations & Performance Intelligence (Strictly Tenant & Customer-Grant Scoped)
app.get('/api/installations', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const rows =
    ctx.user.role === 'customer'
      ? (db
          .prepare(
            `SELECT i.*, c.name as customer_name
             FROM installations i
             JOIN customers c ON c.id = i.customer_id
             JOIN installation_access_grants g ON g.installation_id = i.id
             WHERE g.user_id = ? AND g.status = 'ACTIVE'
             ORDER BY i.site_name ASC`
          )
          .all(ctx.user.id) as Array<Record<string, unknown>>)
      : (db
          .prepare(
            `SELECT i.*, c.name as customer_name
             FROM installations i
             JOIN customers c ON c.id = i.customer_id
             WHERE i.tenant_id = ?
             ORDER BY i.site_name ASC`
          )
          .all(ctx.tenantId) as Array<Record<string, unknown>>);

  const installations = rows.map((r) => ({
    ...r,
    string_topology: JSON.parse(String(r.string_topology)),
  }));

  res.json({ installations });
});

// Create Installation Digital Twin (enforces active_installations entitlement server-side)
app.post('/api/installations', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'installation provisioning')) return;
  if (!['installer_principal', 'support_agent', 'platform_admin'].includes(ctx.user.role)) {
    res.status(403).json({ error: 'Only Installer Principal or Support Agent may create installations.' });
    return;
  }

  const instEntitlement = evaluateEntitlement({
    scopeType: 'ORGANISATION',
    scopeId: ctx.tenantId,
    featureKey: 'active_installations',
  });
  if (!instEntitlement.enabled) {
    metrics.increment('entitlement_denied');
    res.status(402).json({
      error: `SUBSCRIPTION_ENTITLEMENT_REQUIRED (BILL-010): Active installations limit reached or subscription inactive (${instEntitlement.reason}: ${instEntitlement.usage.current}/${instEntitlement.limit.value ?? 'unlimited'}).`,
      entitlement: instEntitlement,
    });
    return;
  }

  const {
    site_name,
    customer_id,
    city,
    country,
    latitude,
    longitude,
    timezone,
    installed_capacity_kwp,
    inverter_model_id,
    battery_model_id,
    panel_model_id,
    battery_capacity_kwh,
    battery_min_soc_pct,
    system_derate_factor,
  } = req.body as {
    site_name?: string;
    customer_id?: string;
    city?: string;
    country?: string;
    latitude?: number;
    longitude?: number;
    timezone?: string;
    installed_capacity_kwp?: number;
    inverter_model_id?: string;
    battery_model_id?: string;
    panel_model_id?: string;
    battery_capacity_kwh?: number;
    battery_min_soc_pct?: number;
    system_derate_factor?: number;
  };

  if (!site_name?.trim() || !installed_capacity_kwp || installed_capacity_kwp <= 0) {
    res.status(400).json({ error: 'site_name and positive installed_capacity_kwp are required.' });
    return;
  }

  const fallbackCustomer = db
    .prepare('SELECT id FROM customers WHERE tenant_id = ? LIMIT 1')
    .get(ctx.tenantId) as { id: string } | undefined;
  const resolvedCustomerId = customer_id || fallbackCustomer?.id;
  if (!resolvedCustomerId) {
    res.status(400).json({ error: 'A valid customer_id in the active tenant is required.' });
    return;
  }

  const defaultInverter = db.prepare(`SELECT id FROM equipment_models WHERE category = 'inverter' LIMIT 1`).get() as { id: string } | undefined;
  const defaultBattery = db.prepare(`SELECT id FROM equipment_models WHERE category = 'battery' LIMIT 1`).get() as { id: string } | undefined;
  const defaultPanel = db.prepare(`SELECT id FROM equipment_models WHERE category = 'panel' LIMIT 1`).get() as { id: string } | undefined;

  const id = `inst_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO installations (
      id, tenant_id, customer_id, site_name, city, country, latitude, longitude, timezone,
      installed_capacity_kwp, panel_model_id, inverter_model_id, battery_model_id,
      string_topology, battery_capacity_kwh, battery_min_soc_pct, battery_roundtrip_eff,
      system_derate_factor, commissioned_at, telemetry_mode, telemetry_status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.92, ?, ?, 'manual', 'healthy', ?)`
  ).run(
    id,
    ctx.tenantId,
    resolvedCustomerId,
    site_name.trim(),
    (city || 'Lagos').trim(),
    (country || 'Nigeria').trim(),
    Number(latitude ?? 6.5244),
    Number(longitude ?? 3.3792),
    (timezone || 'Africa/Lagos').trim(),
    Number(installed_capacity_kwp),
    panel_model_id || defaultPanel?.id || 'eq-ja-550w',
    inverter_model_id || defaultInverter?.id || 'eq-deye-8k',
    battery_model_id || defaultBattery?.id || 'eq-pylon-us5000',
    JSON.stringify([{ mppt: 1, panels_in_series: 8, strings_in_parallel: 1, tilt_deg: 15, azimuth_deg: 180 }]),
    Number(battery_capacity_kwh ?? 10),
    Number(battery_min_soc_pct ?? 20),
    Number(system_derate_factor ?? 0.8),
    now,
    now
  );

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'INSTALLATION_CREATED',
    resource_type: 'installation',
    resource_id: id,
    details: { site_name: site_name.trim(), installed_capacity_kwp },
  });

  res.status(201).json({ id, site_name: site_name.trim(), installed_capacity_kwp });
});

app.get('/api/installations/:id/performance', async (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (ctx.user.role === 'customer') {
    const hasGrant = db
      .prepare(
        `SELECT id FROM installation_access_grants WHERE installation_id = ? AND user_id = ? AND status = 'ACTIVE'`
      )
      .get(req.params.id, ctx.user.id);
    if (!hasGrant) {
      res.status(403).json({ error: 'CUSTOMER_ACCESS_DENIED: No active installation access grant for this site.' });
      return;
    }
  }

  const instRow = db
    .prepare(
      `SELECT i.*, c.name as customer_name
       FROM installations i
       JOIN customers c ON c.id = i.customer_id
       WHERE i.id = ? AND i.tenant_id = ?`
    )
    .get(req.params.id, ctx.tenantId) as (Omit<Installation, 'string_topology'> & { string_topology: string }) | undefined;

  if (!instRow) {
    res.status(404).json({ error: 'Installation not found in active tenant workspace.' });
    return;
  }

  const installation: Installation = {
    ...instRow,
    string_topology: JSON.parse(instRow.string_topology),
  };

  const telemetry = db
    .prepare(
      'SELECT * FROM telemetry_points WHERE installation_id = ? AND tenant_id = ? ORDER BY timestamp ASC'
    )
    .all(installation.id, ctx.tenantId) as unknown as TelemetryPoint[];

  const loads = db
    .prepare('SELECT * FROM load_items WHERE installation_id = ? AND tenant_id = ? ORDER BY added_at DESC')
    .all(installation.id, ctx.tenantId) as unknown as LoadItem[];

  const revisions = db
    .prepare(
      'SELECT * FROM installation_revisions WHERE installation_id = ? AND tenant_id = ? ORDER BY revision_number DESC'
    )
    .all(installation.id, ctx.tenantId);

  const weather = await getInstallationWeather({
    installation_id: installation.id,
    latitude: installation.latitude,
    longitude: installation.longitude,
    timezone: installation.timezone,
    forceRefresh: req.query.refreshWeather === '1',
  });

  const validTel = telemetry.filter((t) => t.quality_flag === 'valid');
  const latestTel = validTel[validTel.length - 1];

  const performanceBalance = analyzeSystemPerformanceBalance({
    installation,
    telemetry,
    loads,
  });

  const models = db
    .prepare('SELECT * FROM equipment_models WHERE id IN (?, ?, ?)')
    .all(installation.inverter_model_id, installation.battery_model_id, installation.module_model_id) as Array<
    Omit<EquipmentModel, 'specs'> & { specs: string }
  >;

  const inverterModel = models.find((m) => m.id === installation.inverter_model_id);
  const batteryModel = models.find((m) => m.id === installation.battery_model_id);
  const moduleModel = models.find((m) => m.id === installation.module_model_id);

  const invSpecs = inverterModel ? (JSON.parse(inverterModel.specs) as Record<string, number>) : {};
  const modSpecs = moduleModel ? (JSON.parse(moduleModel.specs) as Record<string, number>) : {};

  const loadHeadroom = calculateLoadHeadroom({
    inverter_continuous_kw: installation.inverter_capacity_kw,
    inverter_surge_kw: installation.inverter_surge_kw,
    loads,
    measured_load_kw: latestTel?.load_kw ?? null,
    ambient_temp_c: latestTel?.inverter_temp_c ?? weather.current_temp_c ?? 30,
  });

  const avgDailyLoadKw =
    loads.reduce((s, l) => s + (l.rated_watts * l.duty_cycle_hours_per_day) / 24000, 0) || 1.0;

  const batteryAutonomy = calculateBatteryAutonomy({
    battery_nominal_kwh: installation.battery_nominal_kwh,
    battery_chemistry: installation.battery_chemistry,
    permitted_dod: installation.battery_permitted_dod,
    state_of_health: installation.battery_soh,
    current_soc_pct: latestTel?.battery_soc_pct ?? 75,
    inverter_efficiency: installation.inverter_efficiency,
    load_kw_min: Math.max(0.35, avgDailyLoadKw * 0.75),
    load_kw_max: Math.max(avgDailyLoadKw * 1.4, Number(performanceBalance.outputs.peak_load_kw ?? 1.5)),
  });

  const stringChecks = installation.string_topology.map((st) =>
    calculateStringVocLimits({
      module_voc_stc_v: Number(modSpecs.voc_v ?? 49.75),
      module_vmp_stc_v: Number(modSpecs.vmp_v ?? 41.8),
      temp_coeff_voc_pct_per_c: Number(modSpecs.temp_coeff_voc_pct_c ?? -0.275),
      modules_in_series: st.modules_in_series,
      parallel_strings: st.parallel_strings,
      module_isc_stc_a: Number(modSpecs.isc_a ?? 13.93),
      min_expected_ambient_c: 15,
      inverter_max_pv_v: Number(invSpecs.max_pv_input_v ?? 500),
      inverter_mppt_min_v: Number(invSpecs.mppt_min_v ?? 150),
      inverter_mppt_max_v: Number(invSpecs.mppt_max_v ?? 425),
      inverter_mppt_max_a: Number(invSpecs.mppt_max_a ?? 26),
    })
  );

  let compatibilityCheck = null;
  if (inverterModel && batteryModel && moduleModel) {
    compatibilityCheck = checkEquipmentCompatibility({
      inverter: { ...inverterModel, specs: JSON.parse(inverterModel.specs) },
      battery: { ...batteryModel, specs: JSON.parse(batteryModel.specs) },
      module: { ...moduleModel, specs: JSON.parse(moduleModel.specs) },
    });
  }

  res.json({
    installation,
    models: models.map((m) => ({ ...m, specs: JSON.parse(m.specs) })),
    telemetry,
    loads,
    revisions,
    weather,
    engineering: {
      performanceBalance,
      loadHeadroom,
      batteryAutonomy,
      stringChecks,
      compatibilityCheck,
    },
  });
});

// Add Load Item to Installation Digital Twin (DT-006 + DT-008 Revision)
app.post('/api/installations/:id/loads', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (ctx.user.role === 'customer' && !getActiveInstallationGrant(req.params.id, ctx.user.id)) {
    res.status(403).json({ error: 'CUSTOMER_ACCESS_DENIED: No active installation access grant for this site.' });
    return;
  }

  const inst = db
    .prepare('SELECT * FROM installations WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as { id: string; current_revision: number } | undefined;

  if (!inst) {
    res.status(404).json({ error: 'Installation not found in active tenant.' });
    return;
  }

  const { appliance_name, rated_watts, surge_watts, duty_cycle_hours_per_day, priority_tier, schedule_window, source_type } =
    req.body as {
      appliance_name: string;
      rated_watts: number;
      surge_watts: number;
      duty_cycle_hours_per_day: number;
      priority_tier: 'critical' | 'essential' | 'discretionary';
      schedule_window: string;
      source_type: string;
    };

  if (!appliance_name || !rated_watts || rated_watts <= 0) {
    res.status(400).json({ error: 'Valid appliance_name and positive rated_watts are required.' });
    return;
  }

  const loadId = `ld_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO load_items (id, tenant_id, installation_id, appliance_name, rated_watts, surge_watts, duty_cycle_hours_per_day, priority_tier, schedule_window, source_type, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    loadId,
    ctx.tenantId,
    inst.id,
    appliance_name.trim(),
    Number(rated_watts),
    Number(surge_watts || rated_watts),
    Number(duty_cycle_hours_per_day || 4),
    priority_tier || 'essential',
    schedule_window || 'Daytime',
    source_type || 'customer_statement',
    now.slice(0, 10)
  );

  const nextRev = inst.current_revision + 1;
  db.prepare('UPDATE installations SET current_revision = ? WHERE id = ?').run(nextRev, inst.id);
  db.prepare(
    `INSERT INTO installation_revisions (id, tenant_id, installation_id, revision_number, change_summary, snapshot_json, recorded_by_user_id, source_type, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `rev_${crypto.randomUUID().slice(0, 8)}`,
    ctx.tenantId,
    inst.id,
    nextRev,
    `Added load item "${appliance_name}" (${rated_watts}W, source: ${source_type || 'customer_statement'}).`,
    JSON.stringify({ appliance_name, rated_watts, surge_watts, duty_cycle_hours_per_day }),
    ctx.user.id,
    source_type || 'customer_statement',
    now
  );

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'DIGITAL_TWIN_LOAD_ADDED',
    resource_type: 'installation',
    resource_id: inst.id,
    details: { load_id: loadId, appliance_name, rated_watts, revision: nextRev },
  });

  res.status(201).json({ id: loadId, revision: nextRev });
});

// Log Manual / OCR Telemetry Observation (TEL-006)
app.post('/api/installations/:id/manual-reading', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (ctx.user.role === 'customer' && !getActiveInstallationGrant(req.params.id, ctx.user.id)) {
    res.status(403).json({ error: 'CUSTOMER_ACCESS_DENIED: No active installation access grant for this site.' });
    return;
  }

  const inst = db
    .prepare('SELECT * FROM installations WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as
    | { id: string; installed_capacity_kwp: number; system_derate_factor: number }
    | undefined;

  if (!inst) {
    res.status(404).json({ error: 'Installation not found in active tenant.' });
    return;
  }

  const { pv_kw, load_kw, battery_soc_pct, irradiance_wm2, ambient_temp_c, source_type, fault_code } = req.body as {
    pv_kw: number;
    load_kw: number;
    battery_soc_pct: number;
    irradiance_wm2?: number;
    ambient_temp_c?: number;
    source_type: 'manual' | 'ocr';
    fault_code?: string;
  };

  const ghi = Number(irradiance_wm2 ?? 650);
  const tempC = Number(ambient_temp_c ?? 30);
  const expectedCalc = calculatePvExpectedOutput({
    installed_capacity_kwp: inst.installed_capacity_kwp,
    poa_irradiance_wm2: ghi,
    ambient_temp_c: tempC,
    temp_coeff_pmax_pct_per_c: -0.35,
    system_derate_factor: inst.system_derate_factor,
  });

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO telemetry_points (
      tenant_id, installation_id, timestamp, pv_kw, expected_kw, load_kw, battery_soc_pct, battery_kw, grid_kw,
      irradiance_wm2, ambient_temp_c, inverter_temp_c, mppt1_v, mppt1_a, mppt2_v, mppt2_a, fault_code, source_type, quality_flag
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, 'valid')`
  ).run(
    ctx.tenantId,
    inst.id,
    now,
    Number(pv_kw),
    Number(expectedCalc.outputs.expected_kw),
    Number(load_kw),
    Number(battery_soc_pct),
    Number((pv_kw - load_kw).toFixed(2)),
    0,
    ghi,
    tempC,
    tempC + 6,
    fault_code || null,
    source_type === 'ocr' ? 'ocr' : 'manual'
  );

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'MANUAL_READING_LOGGED',
    resource_type: 'installation',
    resource_id: inst.id,
    details: { pv_kw, load_kw, battery_soc_pct, source_type },
  });

  res.status(201).json({ ok: true, timestamp: now });
});

// 3. Deterministic Engineering Engine Direct Endpoints (ENG-001..008)
app.post('/api/engineering/calculate', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const { mode, payload } = req.body as {
    mode: 'pv_yield' | 'voc_limits' | 'battery_autonomy';
    payload: Record<string, number | string>;
  };

  let result;
  if (mode === 'pv_yield') {
    result = calculatePvExpectedOutput({
      installed_capacity_kwp: Number(payload.installed_capacity_kwp ?? 5.45),
      poa_irradiance_wm2: Number(payload.poa_irradiance_wm2 ?? 800),
      ambient_temp_c: Number(payload.ambient_temp_c ?? 30),
      temp_coeff_pmax_pct_per_c: Number(payload.temp_coeff_pmax_pct_per_c ?? -0.35),
      system_derate_factor: Number(payload.system_derate_factor ?? 0.85),
    });
  } else if (mode === 'voc_limits') {
    result = calculateStringVocLimits({
      module_voc_stc_v: Number(payload.module_voc_stc_v ?? 49.75),
      module_vmp_stc_v: Number(payload.module_vmp_stc_v ?? 41.8),
      temp_coeff_voc_pct_per_c: Number(payload.temp_coeff_voc_pct_per_c ?? -0.275),
      modules_in_series: Number(payload.modules_in_series ?? 8),
      parallel_strings: Number(payload.parallel_strings ?? 1),
      module_isc_stc_a: Number(payload.module_isc_stc_a ?? 13.93),
      min_expected_ambient_c: Number(payload.min_expected_ambient_c ?? 15),
      inverter_max_pv_v: Number(payload.inverter_max_pv_v ?? 500),
      inverter_mppt_min_v: Number(payload.inverter_mppt_min_v ?? 150),
      inverter_mppt_max_v: Number(payload.inverter_mppt_max_v ?? 425),
      inverter_mppt_max_a: Number(payload.inverter_mppt_max_a ?? 26),
    });
  } else {
    result = calculateBatteryAutonomy({
      battery_nominal_kwh: Number(payload.battery_nominal_kwh ?? 9.6),
      battery_chemistry: String(payload.battery_chemistry ?? 'LiFePO4'),
      permitted_dod: Number(payload.permitted_dod ?? 0.9),
      state_of_health: Number(payload.state_of_health ?? 0.96),
      current_soc_pct: Number(payload.current_soc_pct ?? 100),
      inverter_efficiency: Number(payload.inverter_efficiency ?? 0.94),
      load_kw_min: Number(payload.load_kw_min ?? 0.8),
      load_kw_max: Number(payload.load_kw_max ?? 2.0),
    });
  }

  res.json(result);
});

app.get('/api/engineering/self-test', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  res.json(runEngineeringSelfTests());
});

// 4. Shared Equipment Knowledge Repository & Governance (EKR-001..012)
app.get('/api/equipment/knowledge', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const models = db
    .prepare('SELECT * FROM equipment_models ORDER BY manufacturer ASC, model_number ASC')
    .all()
    .map((m: Record<string, unknown>) => ({ ...m, specs: JSON.parse(String(m.specs)) }));

  const isCuratorOrAdmin = ctx.user.role === 'knowledge_curator' || ctx.user.role === 'platform_admin';

  // Governance Rule (EKR-004, EKR-008):
  // - Approved shared docs are visible to all tenants.
  // - Private docs are visible ONLY to their originating tenant.
  // - Pending/rejected/quarantined shared submissions are visible to Curators/Admins OR the submitting tenant!
  const docs = db
    .prepare(
      `SELECT d.*, m.manufacturer, m.model_number, u.name as uploaded_by_name
       FROM equipment_documents d
       JOIN equipment_models m ON m.id = d.equipment_model_id
       LEFT JOIN tenant_users u ON u.id = d.uploaded_by_user_id
       WHERE (d.visibility = 'shared' AND (d.status = 'approved' OR ? = 1 OR d.owner_tenant_id = ?))
          OR (d.visibility = 'private' AND d.owner_tenant_id = ?)
       ORDER BY d.created_at DESC`
    )
    .all(isCuratorOrAdmin ? 1 : 0, ctx.tenantId, ctx.tenantId)
    .map((d: Record<string, unknown>) => ({
      ...d,
      rights_confirmed: Boolean(d.rights_confirmed),
      extracted_specs: JSON.parse(String(d.extracted_specs)),
      passages: JSON.parse(String(d.passages)),
    }));

  res.json({ models, documents: docs });
});

app.post('/api/equipment/documents', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const {
    equipment_model_id,
    title,
    document_type,
    version,
    effective_date,
    visibility,
    source_attribution,
    rights_confirmed,
    passage_text,
    section_name,
  } = req.body as {
    equipment_model_id: string;
    title: string;
    document_type: 'datasheet' | 'manual' | 'fault_codes' | 'compatibility_bulletin' | 'sop';
    version: string;
    effective_date: string;
    visibility: 'shared' | 'private';
    source_attribution: string;
    rights_confirmed: boolean;
    passage_text: string;
    section_name: string;
  };

  if (!equipment_model_id || !title || !passage_text) {
    res.status(400).json({ error: 'equipment_model_id, title, and passage_text are required.' });
    return;
  }

  // EKR-011: Block shared submission without confirmed sharing rights
  if (visibility === 'shared' && !rights_confirmed) {
    res.status(400).json({
      error: 'RIGHTS_DECLARATION_REQUIRED (EKR-011): Shared repository publication requires explicit contributor rights confirmation.',
    });
    return;
  }

  const contentHash = crypto.createHash('sha256').update(`${equipment_model_id}|${title}|${passage_text}`).digest('hex');

  // EKR-009: Duplicate hash check
  const duplicate = db
    .prepare('SELECT id, title, status FROM equipment_documents WHERE content_hash = ?')
    .get(contentHash) as { id: string; title: string; status: string } | undefined;

  if (duplicate) {
    res.status(409).json({
      error: `DUPLICATE_DOCUMENT_DETECTED (EKR-009): Matches existing record "${duplicate.title}" (${duplicate.status}).`,
    });
    return;
  }

  const docId = `doc_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  // EKR-004: Shared submissions ALWAYS enter pending_review; never auto-approved!
  const initialStatus = visibility === 'private' ? 'approved' : 'pending_review';

  db.prepare(
    `INSERT INTO equipment_documents (
      id, equipment_model_id, title, document_type, version, effective_date, visibility,
      owner_tenant_id, uploaded_by_user_id, source_attribution, rights_confirmed, content_hash,
      status, reviewer_id, review_reason, reviewed_at, extracted_specs, passages, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    docId,
    equipment_model_id,
    title.trim(),
    document_type || 'manual',
    version || 'v1.0',
    effective_date || now.slice(0, 10),
    visibility,
    ctx.tenantId,
    ctx.user.id,
    source_attribution || ctx.tenantId,
    rights_confirmed ? 1 : 0,
    contentHash,
    initialStatus,
    visibility === 'private' ? ctx.user.id : null,
    visibility === 'private' ? 'Tenant-private document scoped to originating workspace' : null,
    visibility === 'private' ? now : null,
    JSON.stringify({}),
    JSON.stringify([
      {
        page: 1,
        section: section_name || 'Submitted Extract',
        text: passage_text.trim(),
        confidence: 0.94,
      },
    ]),
    now
  );

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'KNOWLEDGE_DOCUMENT_SUBMITTED',
    resource_type: 'equipment_document',
    resource_id: docId,
    details: { visibility, initial_status: initialStatus, content_hash: contentHash },
  });

  res.status(201).json({ id: docId, status: initialStatus, content_hash: contentHash });
});

// Real Curator Governance Review Action (EKR-005: Approve / Reject / Quarantine / Supersede)
app.post('/api/equipment/documents/:id/review', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (!['knowledge_curator', 'platform_admin'].includes(ctx.user.role)) {
    res.status(403).json({
      error: 'CURATOR_ROLE_REQUIRED (EKR-004): Only Knowledge Curators or Platform Admins may approve or reject shared documents.',
    });
    return;
  }

  const doc = db.prepare('SELECT * FROM equipment_documents WHERE id = ?').get(req.params.id) as
    | { id: string; status: string; rights_confirmed: number; visibility: string; owner_tenant_id: string }
    | undefined;

  if (!doc) {
    res.status(404).json({ error: 'Document not found.' });
    return;
  }

  const { decision, reason } = req.body as {
    decision: 'approved' | 'rejected' | 'quarantined' | 'superseded';
    reason: string;
  };

  if (!['approved', 'rejected', 'quarantined', 'superseded'].includes(decision) || !reason?.trim()) {
    res.status(400).json({ error: 'Valid decision and explicit review rationale are required.' });
    return;
  }

  if (decision === 'approved' && doc.visibility === 'shared' && doc.rights_confirmed !== 1) {
    res.status(400).json({ error: 'Cannot approve shared publication without confirmed sharing rights (EKR-011).' });
    return;
  }

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE equipment_documents SET status = ?, reviewer_id = ?, review_reason = ?, reviewed_at = ? WHERE id = ?`
  ).run(decision, ctx.user.id, reason.trim(), now, doc.id);

  recordAuditEvent({
    tenant_id: doc.owner_tenant_id,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: `DOCUMENT_${decision.toUpperCase()}`,
    resource_type: 'equipment_document',
    resource_id: doc.id,
    details: { prior_status: doc.status, new_status: decision, reason: reason.trim() },
  });

  res.json({ id: doc.id, status: decision, reviewed_at: now });
});

// 5. Support Cases & LYRA Agentic Diagnostics
app.get('/api/cases', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const rawCases =
    ctx.user.role === 'customer'
      ? (db
          .prepare(
            `SELECT sc.*, i.site_name as installation_name, c.name as customer_name
             FROM support_cases sc
             JOIN installations i ON i.id = sc.installation_id
             JOIN customers c ON c.id = sc.customer_id
             JOIN installation_access_grants g ON g.installation_id = sc.installation_id
             WHERE g.user_id = ? AND g.status = 'ACTIVE'
             ORDER BY sc.updated_at DESC`
          )
          .all(ctx.user.id) as Array<Record<string, unknown>>)
      : (db
          .prepare(
            `SELECT sc.*, i.site_name as installation_name, c.name as customer_name
             FROM support_cases sc
             JOIN installations i ON i.id = sc.installation_id
             JOIN customers c ON c.id = sc.customer_id
             WHERE sc.tenant_id = ?
             ORDER BY sc.updated_at DESC`
          )
          .all(ctx.tenantId) as Array<Record<string, unknown>>);

  const cases = rawCases.map((row: Record<string, unknown>) => ({
    ...row,
    safety_flagged: Boolean(row.safety_flagged),
  }));

  res.json({ cases });
});

app.post('/api/cases', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  // PWA-009: Idempotent draft submission / sync via Idempotency-Key header
  const rawIdempotencyKey = String(req.header('idempotency-key') || '').trim();
  const scopedIdempotencyKey = rawIdempotencyKey ? `${ctx.user.id}:${rawIdempotencyKey}` : '';
  if (scopedIdempotencyKey) {
    const existingIdem = db
      .prepare(`SELECT case_id FROM case_idempotency_keys WHERE idempotency_key = ?`)
      .get(scopedIdempotencyKey) as { case_id: string } | undefined;
    if (existingIdem) {
      res.status(200).json({ id: existingIdem.case_id, idempotent: true });
      return;
    }
  }

  const { installation_id, channel, title, symptom_description, run_lyra_immediately, attachments } = req.body as {
    installation_id: string;
    channel: 'web' | 'whatsapp' | 'email';
    title: string;
    symptom_description: string;
    run_lyra_immediately?: boolean;
    attachments?: Array<{ name: string; type: string; size: number }>;
  };

  let effectiveTenantId = ctx.tenantId;
  if (ctx.user.role === 'customer') {
    const grant = getActiveInstallationGrant(installation_id, ctx.user.id);
    if (!grant) {
      res.status(403).json({
        error: 'CUSTOMER_ACCESS_DENIED (TEN-007): No active installation access grant for this site.',
      });
      return;
    }
    effectiveTenantId = grant.organisation_id;
  }

  const inst = db
    .prepare('SELECT id, customer_id FROM installations WHERE id = ? AND tenant_id = ?')
    .get(installation_id, effectiveTenantId) as { id: string; customer_id: string } | undefined;

  if (!inst) {
    res.status(404).json({ error: 'Installation not found in active tenant.' });
    return;
  }

  if (!title?.trim() || !symptom_description?.trim()) {
    res.status(400).json({ error: 'Title and symptom description are required.' });
    return;
  }

  const caseId = `case_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO support_cases (id, tenant_id, installation_id, customer_id, channel, title, symptom_description, category, state, safety_flagged, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', 'RECEIVED', 0, ?, ?)`
  ).run(caseId, effectiveTenantId, inst.id, inst.customer_id, channel || 'web', title.trim(), symptom_description.trim(), now, now);

  if (scopedIdempotencyKey) {
    db.prepare(
      `INSERT OR IGNORE INTO case_idempotency_keys (idempotency_key, tenant_id, case_id, created_at)
       VALUES (?, ?, ?, ?)`
    ).run(scopedIdempotencyKey, effectiveTenantId, caseId, now);
  }

  const safeAttachmentSummary =
    Array.isArray(attachments) && attachments.length > 0
      ? `\n\n[Attached offline evidence: ${attachments
          .slice(0, 5)
          .map((a) => `${String(a.name || 'file').slice(0, 80)} (${Math.round(Number(a.size || 0) / 1024)} KB)`)
          .join(', ')}]`
      : '';

  db.prepare(
    `INSERT INTO case_messages (id, tenant_id, case_id, sender_role, sender_name, body, evidence_tag, visibility, created_at)
     VALUES (?, ?, ?, 'customer', ?, ?, 'customer_reported_fact', 'customer_visible', ?)`
  ).run(
    `msg_${crypto.randomUUID().slice(0, 8)}`,
    effectiveTenantId,
    caseId,
    ctx.user.name,
    `${symptom_description.trim()}${safeAttachmentSummary}`,
    now
  );

  recordAuditEvent({
    tenant_id: effectiveTenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'SUPPORT_CASE_CREATED',
    resource_type: 'support_case',
    resource_id: caseId,
    details: {
      installation_id: inst.id,
      channel,
      idempotency_key: rawIdempotencyKey || null,
      attachment_count: Array.isArray(attachments) ? attachments.length : 0,
    },
  });

  if (run_lyra_immediately) {
    runLyraDiagnostic({
      caseId,
      tenantId: effectiveTenantId,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
    })
      .then((diag) => {
        res.status(201).json({ id: caseId, diagnostic: diag });
      })
      .catch((err) => {
        res.status(201).json({
          id: caseId,
          diagnosticError: err instanceof Error ? err.message : 'LYRA diagnostic failed',
        });
      });
    return;
  }

  res.status(201).json({ id: caseId });
});

app.get('/api/cases/:id', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const sc =
    ctx.user.role === 'customer'
      ? (db
          .prepare(
            `SELECT sc.*, i.site_name as installation_name, c.name as customer_name
             FROM support_cases sc
             JOIN installations i ON i.id = sc.installation_id
             JOIN customers c ON c.id = sc.customer_id
             JOIN installation_access_grants g ON g.installation_id = sc.installation_id
             WHERE sc.id = ? AND g.user_id = ? AND g.status = 'ACTIVE'`
          )
          .get(req.params.id, ctx.user.id) as Record<string, unknown> | undefined)
      : (db
          .prepare(
            `SELECT sc.*, i.site_name as installation_name, c.name as customer_name
             FROM support_cases sc
             JOIN installations i ON i.id = sc.installation_id
             JOIN customers c ON c.id = sc.customer_id
             WHERE sc.id = ? AND sc.tenant_id = ?`
          )
          .get(req.params.id, ctx.tenantId) as Record<string, unknown> | undefined);

  if (!sc) {
    res.status(ctx.user.role === 'customer' ? 403 : 404).json({
      error:
        ctx.user.role === 'customer'
          ? 'CUSTOMER_ACCESS_DENIED (TEN-007): No active installation access grant for this support case.'
          : 'Support case not found in active tenant.',
    });
    return;
  }

  const caseTenantId = String(sc.tenant_id);
  const messages =
    ctx.user.role === 'customer'
      ? db
          .prepare(
            `SELECT * FROM case_messages
             WHERE case_id = ? AND tenant_id = ? AND visibility = 'customer_visible'
             ORDER BY created_at ASC`
          )
          .all(req.params.id, caseTenantId)
      : db
          .prepare('SELECT * FROM case_messages WHERE case_id = ? AND tenant_id = ? ORDER BY created_at ASC')
          .all(req.params.id, caseTenantId);

  const runs = db
    .prepare('SELECT * FROM diagnostic_runs WHERE case_id = ? AND tenant_id = ? ORDER BY created_at DESC')
    .all(req.params.id, caseTenantId)
    .map((r: Record<string, unknown>) => ({
      ...r,
      safety_triggered: Boolean(r.safety_triggered),
      escalation_recommended: Boolean(r.escalation_recommended),
      sources_consulted: JSON.parse(String(r.sources_consulted_json)),
      hypotheses: JSON.parse(String(r.hypotheses_json)),
      missing_evidence: JSON.parse(String(r.missing_evidence_json)),
      safe_actions: JSON.parse(String(r.safe_actions_json)),
      blocked_actions: JSON.parse(String(r.blocked_actions_json)),
      calculation_ids: JSON.parse(String(r.calculation_ids_json)),
    }));

  const calcIds = runs.flatMap((r) => (r.calculation_ids as string[]) ?? []);
  const calculations =
    calcIds.length > 0
      ? db
          .prepare(
            `SELECT * FROM calculation_runs WHERE tenant_id = ? AND id IN (${calcIds.map(() => '?').join(',')})`
          )
          .all(caseTenantId, ...calcIds)
          .map((c: Record<string, unknown>) => ({
            ...c,
            inputs: JSON.parse(String(c.inputs_json)),
            units: JSON.parse(String(c.units_json)),
            assumptions: JSON.parse(String(c.assumptions_json)),
            outputs: JSON.parse(String(c.outputs_json)),
            constraint_violations: JSON.parse(String(c.constraint_violations_json)),
            source_references: JSON.parse(String(c.source_references_json)),
          }))
      : [];

  res.json({
    supportCase: { ...sc, safety_flagged: Boolean(sc.safety_flagged) },
    messages,
    diagnosticRuns: runs,
    calculations,
  });
});

app.post('/api/cases/:id/messages', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const sc =
    ctx.user.role === 'customer'
      ? (db
          .prepare(
            `SELECT sc.id, sc.tenant_id FROM support_cases sc
             JOIN installation_access_grants g ON g.installation_id = sc.installation_id
             WHERE sc.id = ? AND g.user_id = ? AND g.status = 'ACTIVE'`
          )
          .get(req.params.id, ctx.user.id) as { id: string; tenant_id: string } | undefined)
      : (db
          .prepare('SELECT id, tenant_id FROM support_cases WHERE id = ? AND tenant_id = ?')
          .get(req.params.id, ctx.tenantId) as { id: string; tenant_id: string } | undefined);

  if (!sc) {
    res.status(ctx.user.role === 'customer' ? 403 : 404).json({
      error:
        ctx.user.role === 'customer'
          ? 'CUSTOMER_ACCESS_DENIED (TEN-007): No active installation access grant for this case.'
          : 'Support case not found in active tenant.',
    });
    return;
  }

  const { body, trigger_lyra } = req.body as { body: string; trigger_lyra?: boolean };
  if (!body?.trim()) {
    res.status(400).json({ error: 'Message body is required.' });
    return;
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO case_messages (id, tenant_id, case_id, sender_role, sender_name, body, evidence_tag, visibility, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'customer_reported_fact', 'customer_visible', ?)`
  ).run(`msg_${crypto.randomUUID().slice(0, 8)}`, sc.tenant_id, sc.id, ctx.user.role, ctx.user.name, body.trim(), now);

  db.prepare('UPDATE support_cases SET updated_at = ? WHERE id = ?').run(now, sc.id);

  if (trigger_lyra) {
    runLyraDiagnostic({
      caseId: sc.id,
      tenantId: sc.tenant_id,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
      additionalMessage: body.trim(),
    })
      .then((diag) => res.json({ ok: true, diagnostic: diag }))
      .catch((err) =>
        res.status(502).json({ error: err instanceof Error ? err.message : 'LYRA diagnostic failed' })
      );
    return;
  }

  res.json({ ok: true });
});

app.post('/api/cases/:id/diagnose', async (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const sc =
    ctx.user.role === 'customer'
      ? (db
          .prepare(
            `SELECT sc.id, sc.tenant_id, sc.title, sc.symptom_description, sc.safety_flagged FROM support_cases sc
             JOIN installation_access_grants g ON g.installation_id = sc.installation_id
             WHERE sc.id = ? AND g.user_id = ? AND g.status = 'ACTIVE'`
          )
          .get(req.params.id, ctx.user.id) as
          | { id: string; tenant_id: string; title: string; symptom_description: string; safety_flagged: number }
          | undefined)
      : (db
          .prepare('SELECT id, tenant_id, title, symptom_description, safety_flagged FROM support_cases WHERE id = ? AND tenant_id = ?')
          .get(req.params.id, ctx.tenantId) as
          | { id: string; tenant_id: string; title: string; symptom_description: string; safety_flagged: number }
          | undefined);

  if (!sc) {
    res.status(ctx.user.role === 'customer' ? 403 : 404).json({
      error:
        ctx.user.role === 'customer'
          ? 'CUSTOMER_ACCESS_DENIED (TEN-007): No active installation access grant for this case.'
          : 'Support case not found in active tenant.',
    });
    return;
  }

  // PLATFORM_POLICY.md & Section 17 Principle #10:
  // Safety-flagged or hazard-indicating cases ALWAYS bypass commercial billing limits.
  const isSafetyCase = Boolean(sc.safety_flagged) || hasCriticalSafetyIndicators(`${sc.title} ${sc.symptom_description}`);
  const usageScopeType = ctx.user.role === 'customer' ? 'CUSTOMER' : 'ORGANISATION';
  const usageScopeId = ctx.user.role === 'customer' ? ctx.user.id : sc.tenant_id;
  const usageFeatureKey = ctx.user.role === 'customer' ? 'customer_lyra' : 'lyra_diagnostics';

  if (!isSafetyCase) {
    const lyraEnt = evaluateEntitlement({
      scopeType: usageScopeType,
      scopeId: usageScopeId,
      featureKey: usageFeatureKey,
    });
    if (!lyraEnt.enabled) {
      metrics.increment('entitlement_denied');
      res.status(402).json({
        error: `SUBSCRIPTION_ENTITLEMENT_REQUIRED (BILL-010): Monthly LYRA diagnostic quota reached or subscription inactive (${lyraEnt.reason}: ${lyraEnt.usage.current}/${lyraEnt.limit.value ?? 'unlimited'}). Safety escalations remain unconditionally permitted.`,
        entitlement: lyraEnt,
      });
      return;
    }
  }

  try {
    const result = await runLyraDiagnostic({
      caseId: sc.id,
      tenantId: sc.tenant_id,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
    });

    if (result.diagnosticRun?.safety_triggered) {
      metrics.increment('lyra_safety_escalations');
    } else if (result.diagnosticRun?.id) {
      recordFeatureUsage({
        scopeType: usageScopeType,
        scopeId: usageScopeId,
        featureKey: usageFeatureKey,
        quantity: 1,
        unit: 'runs',
        sourceEventId: `diag:${result.diagnosticRun.id}`,
      });
    }

    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'LYRA diagnostic orchestration failed.',
    });
  }
});

// Shadow Mode Human Approval Gate (AI-010) + Optional Sendchamp Customer Dispatch
app.post('/api/cases/:id/approve-draft', async (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (!['installer_principal', 'support_agent', 'platform_admin'].includes(ctx.user.role)) {
    res.status(403).json({
      error: 'HUMAN_REVIEWER_ROLE_REQUIRED: Only Installer Principal or Support Agent can authorise Shadow Mode customer messages.',
    });
    return;
  }

  const { diagnostic_run_id, edited_message, decision, deliver_to_customer } = req.body as {
    diagnostic_run_id: string;
    edited_message?: string;
    decision: 'approved' | 'rejected';
    deliver_to_customer?: boolean;
  };

  const run = db
    .prepare('SELECT * FROM diagnostic_runs WHERE id = ? AND case_id = ? AND tenant_id = ?')
    .get(diagnostic_run_id, req.params.id, ctx.tenantId) as
    | { id: string; customer_draft: string; approval_status: string }
    | undefined;

  if (!run) {
    res.status(404).json({ error: 'Diagnostic run not found.' });
    return;
  }

  const now = new Date().toISOString();
  const finalText = edited_message?.trim() || run.customer_draft;

  db.prepare(
    `UPDATE diagnostic_runs SET approval_status = ?, approved_by = ?, approved_at = ?, customer_draft = ? WHERE id = ?`
  ).run(decision, ctx.user.id, now, finalText, run.id);

  let deliverySummary: { attempted: boolean; channel?: string; status?: string; provider_reference?: string | null } = {
    attempted: false,
  };

  if (decision === 'approved') {
    db.prepare(
      `INSERT INTO case_messages (id, tenant_id, case_id, sender_role, sender_name, body, evidence_tag, visibility, created_at)
       VALUES (?, ?, ?, 'lyra_agent', ?, ?, 'documented_fact', 'customer_visible', ?)`
    ).run(
      `msg_${crypto.randomUUID().slice(0, 8)}`,
      ctx.tenantId,
      req.params.id,
      `LYRA (Approved by ${ctx.user.name})`,
      finalText,
      now
    );

    db.prepare(`UPDATE support_cases SET state = 'SAFE_RESOLUTION', updated_at = ? WHERE id = ?`).run(now, req.params.id);

    if (deliver_to_customer !== false && isSendchampConfigured()) {
      const caseCustomer = db
        .prepare(
          `SELECT sc.title, c.name as customer_name, c.contact_channel, c.contact_handle
           FROM support_cases sc
           JOIN customers c ON c.id = sc.customer_id
           WHERE sc.id = ? AND sc.tenant_id = ?`
        )
        .get(req.params.id, ctx.tenantId) as
        | { title: string; customer_name: string; contact_channel: string; contact_handle: string }
        | undefined;

      if (caseCustomer?.contact_handle) {
        const dispatchCtx = {
          tenantId: ctx.tenantId,
          actorUserId: ctx.user.id,
          relatedResourceType: 'support_case',
          relatedResourceId: req.params.id,
        };
        try {
          if (caseCustomer.contact_channel === 'whatsapp') {
            const waRes = await sendWhatsAppText(
              { recipient: caseCustomer.contact_handle, message: finalText },
              dispatchCtx
            );
            deliverySummary = {
              attempted: true,
              channel: 'whatsapp_text',
              status: waRes.status,
              provider_reference: waRes.providerReference,
            };
          } else if (isValidEmail(caseCustomer.contact_handle)) {
            const emRes = await sendEmail(
              {
                to: { email: caseCustomer.contact_handle, name: caseCustomer.customer_name },
                subject: `Solar Support Update: ${caseCustomer.title}`,
                body: buildTransactionalEmailHtml({
                  heading: caseCustomer.title,
                  greeting: `Hello ${caseCustomer.customer_name},`,
                  bodyParagraphs: finalText.split(/\n+/).filter(Boolean),
                  footerNote: 'Sent by LYRA Technical Support after human engineer review.',
                }),
                bodyType: 'text/html',
              },
              dispatchCtx
            );
            deliverySummary = {
              attempted: true,
              channel: 'email',
              status: emRes.status,
              provider_reference: emRes.providerReference,
            };
          } else {
            const smsRes = await sendSms({ to: caseCustomer.contact_handle, message: finalText.slice(0, 1500) }, dispatchCtx);
            deliverySummary = {
              attempted: true,
              channel: 'sms',
              status: smsRes.status,
              provider_reference: smsRes.providerReference,
            };
          }
        } catch {
          deliverySummary = { attempted: true, channel: caseCustomer.contact_channel, status: 'FAILED' };
        }
      }
    }
  }

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: decision === 'approved' ? 'SHADOW_DRAFT_APPROVED' : 'SHADOW_DRAFT_REJECTED',
    resource_type: 'diagnostic_run',
    resource_id: run.id,
    details: {
      case_id: req.params.id,
      edited: Boolean(edited_message && edited_message !== run.customer_draft),
      delivery: deliverySummary,
    },
  });

  res.json({ ok: true, approval_status: decision, delivery: deliverySummary });
});

// 6. Field Operations & Work Orders (FSM-001..004, TEN-005 Technician Scoping, TEN-007 Customer Exclusion)
app.get('/api/work-orders', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'field work orders')) return;

  const rows =
    ctx.user.role === 'technician'
      ? db
          .prepare(
            `SELECT wo.*, i.site_name, u.name as assigned_technician_name
             FROM work_orders wo
             JOIN installations i ON i.id = wo.installation_id
             LEFT JOIN tenant_users u ON u.id = wo.assigned_technician_id
             WHERE wo.tenant_id = ? AND wo.assigned_technician_id = ?
             ORDER BY wo.created_at DESC`
          )
          .all(ctx.tenantId, ctx.user.id)
      : db
          .prepare(
            `SELECT wo.*, i.site_name, u.name as assigned_technician_name
             FROM work_orders wo
             JOIN installations i ON i.id = wo.installation_id
             LEFT JOIN tenant_users u ON u.id = wo.assigned_technician_id
             WHERE wo.tenant_id = ?
             ORDER BY wo.created_at DESC`
          )
          .all(ctx.tenantId);

  const orders = rows.map((wo: Record<string, unknown>) => ({
    ...wo,
    customer_confirmed: Boolean(wo.customer_confirmed),
    inspection_plan: JSON.parse(String(wo.inspection_plan_json)),
  }));

  res.json({ workOrders: orders });
});

app.patch('/api/work-orders/:id', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'field work orders')) return;

  const wo = db
    .prepare('SELECT * FROM work_orders WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as
    | { id: string; case_id: string; status: string; assigned_technician_id: string | null }
    | undefined;

  if (!wo) {
    res.status(404).json({ error: 'Work order not found in active tenant.' });
    return;
  }

  if (ctx.user.role === 'technician' && wo.assigned_technician_id !== ctx.user.id) {
    res.status(403).json({
      error: 'TECHNICIAN_SCOPE_DENIED (TEN-005): Technicians may only update work orders assigned to them.',
    });
    return;
  }

  const {
    assigned_technician_id,
    status,
    technician_findings,
    confirmed_root_cause,
    corrective_action,
    parts_used,
    customer_confirmed,
  } = req.body as {
    assigned_technician_id?: string | null;
    status?: 'open' | 'assigned' | 'in_progress' | 'completed';
    technician_findings?: string;
    confirmed_root_cause?: string;
    corrective_action?: string;
    parts_used?: string;
    customer_confirmed?: boolean;
  };

  if (status === 'completed' && (!confirmed_root_cause?.trim() || !corrective_action?.trim())) {
    res.status(400).json({
      error: 'FSM-003 / FSM-004: Closing a work order requires technician-confirmed root cause and corrective action.',
    });
    return;
  }

  const now = new Date().toISOString();
  const nextStatus = status ?? wo.status;
  const completedAt = nextStatus === 'completed' ? now : null;

  db.prepare(
    `UPDATE work_orders
     SET assigned_technician_id = COALESCE(?, assigned_technician_id),
         status = ?,
         technician_findings = COALESCE(?, technician_findings),
         confirmed_root_cause = COALESCE(?, confirmed_root_cause),
         corrective_action = COALESCE(?, corrective_action),
         parts_used = COALESCE(?, parts_used),
         customer_confirmed = COALESCE(?, customer_confirmed),
         completed_at = COALESCE(?, completed_at)
     WHERE id = ?`
  ).run(
    assigned_technician_id ?? null,
    nextStatus,
    technician_findings ?? null,
    confirmed_root_cause ?? null,
    corrective_action ?? null,
    parts_used ?? null,
    customer_confirmed !== undefined ? (customer_confirmed ? 1 : 0) : null,
    completedAt,
    wo.id
  );

  if (nextStatus === 'completed') {
    db.prepare(`UPDATE support_cases SET state = 'CLOSED', updated_at = ? WHERE id = ?`).run(now, wo.case_id);
  }

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: nextStatus === 'completed' ? 'WORK_ORDER_COMPLETED' : 'WORK_ORDER_UPDATED',
    resource_type: 'work_order',
    resource_id: wo.id,
    details: { status: nextStatus, confirmed_root_cause },
  });

  res.json({ ok: true, status: nextStatus });
});

// 7. Immutable Audit Trail (Tenant-Scoped, Staff Only)
app.get('/api/audit-events', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'tenant audit logs')) return;

  const events = db
    .prepare('SELECT * FROM audit_events WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 80')
    .all(ctx.tenantId)
    .map((e: Record<string, unknown>) => ({
      ...e,
      details: JSON.parse(String(e.details_json)),
    }));

  res.json({ events });
});

// 8. Phase 5: Telemetry Integrations, MQTT ACL Ingestion & Alerts (TEL-001..007)
app.get('/api/telemetry/integrations', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'telemetry integrations')) return;

  const rawIntegrations = db
    .prepare(
      `SELECT ti.*, i.site_name
       FROM telemetry_integrations ti
       JOIN installations i ON i.id = ti.installation_id
       WHERE ti.tenant_id = ?
       ORDER BY i.site_name ASC`
    )
    .all(ctx.tenantId) as Array<Record<string, unknown> & { id: string }>;

  const integrations = rawIntegrations.map((intg) => ({
    ...intg,
    transport_config: getRedactedTransportConfig(intg.id),
  }));

  const alerts = db
    .prepare(
      `SELECT ta.*, i.site_name
       FROM telemetry_alerts ta
       JOIN installations i ON i.id = ta.installation_id
       WHERE ta.tenant_id = ?
       ORDER BY ta.created_at DESC`
    )
    .all(ctx.tenantId);

  res.json({
    integrations,
    alerts,
    runtime: {
      mqtt_broker: getMqttBrokerStatus(),
      cloud_poller: getCloudPollerStatus(),
    },
  });
});

app.get('/api/telemetry/runtime-status', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'telemetry runtime status')) return;

  res.json({
    mqtt_broker: getMqttBrokerStatus(),
    cloud_poller: getCloudPollerStatus(),
  });
});

app.post('/api/telemetry/integrations', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (!['installer_principal', 'platform_admin', 'technician'].includes(ctx.user.role)) {
    res.status(403).json({ error: 'Only Installer Principal, Technician, or Admin can register telemetry devices.' });
    return;
  }

  // BILL-010: Server-side subscription entitlement enforcement for advanced telemetry connectors
  const telemetryEnt = evaluateEntitlement({
    scopeType: 'ORGANISATION',
    scopeId: ctx.tenantId,
    featureKey: 'advanced_telemetry',
  });
  if (!telemetryEnt.enabled) {
    res.status(402).json({
      error: {
        code: 'SUBSCRIPTION_ENTITLEMENT_REQUIRED',
        message: `Advanced telemetry device registration requires an active plan entitlement (${telemetryEnt.reason}).`,
        feature_key: 'advanced_telemetry',
        entitlement: telemetryEnt,
      },
    });
    return;
  }

  const { installation_id, adapter_type, device_serial, polling_interval_sec, freshness_sla_sec } = req.body as {
    installation_id: string;
    adapter_type: AdapterType;
    device_serial: string;
    polling_interval_sec?: number;
    freshness_sla_sec?: number;
  };

  const inst = db
    .prepare('SELECT id FROM installations WHERE id = ? AND tenant_id = ?')
    .get(installation_id, ctx.tenantId) as { id: string } | undefined;

  if (!inst || !device_serial?.trim()) {
    res.status(400).json({ error: 'Valid tenant installation_id and device_serial are required.' });
    return;
  }

  const id = `int_${crypto.randomUUID().slice(0, 8)}`;
  const serial = device_serial.trim();
  const topicAcl = `tenants/${ctx.tenantId}/devices/${serial}/telemetry`;
  const fingerprint = `sha256:${crypto.createHash('sha256').update(`${ctx.tenantId}:${serial}:${id}`).digest('hex').slice(0, 16)}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO telemetry_integrations (
      id, tenant_id, installation_id, adapter_type, device_serial, mqtt_topic_acl,
      credential_fingerprint, polling_interval_sec, freshness_sla_sec, last_seen_at, status, quality_summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'connected', 'Registered; awaiting first packet', ?)`
  ).run(
    id,
    ctx.tenantId,
    inst.id,
    adapter_type || 'mqtt_gateway',
    serial,
    topicAcl,
    fingerprint,
    Number(polling_interval_sec || 60),
    Number(freshness_sla_sec || 600),
    now
  );

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'TELEMETRY_DEVICE_REGISTERED',
    resource_type: 'telemetry_integration',
    resource_id: id,
    details: { adapter_type, device_serial: serial, mqtt_topic_acl: topicAcl },
  });

  refreshMqttSubscriptions();

  res.status(201).json({ id, mqtt_topic_acl: topicAcl, credential_fingerprint: fingerprint });
});

app.put('/api/telemetry/integrations/:id/transport-config', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (!['installer_principal', 'platform_admin'].includes(ctx.user.role)) {
    res.status(403).json({
      error: 'Only Installer Principal or Platform Admin may configure vendor cloud or Modbus transport settings.',
    });
    return;
  }

  const integration = db
    .prepare('SELECT id, adapter_type FROM telemetry_integrations WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as { id: string; adapter_type: string } | undefined;

  if (!integration) {
    res.status(404).json({ error: 'Telemetry integration not found in active tenant.' });
    return;
  }

  const {
    cloud_base_url,
    vendor_site_id,
    vendor_device_sn,
    modbus_unit_id,
    mqtt_command_topic,
    poll_enabled,
    polling_interval_sec,
    credentials,
  } = req.body as {
    cloud_base_url?: string | null;
    vendor_site_id?: string | null;
    vendor_device_sn?: string | null;
    modbus_unit_id?: number;
    mqtt_command_topic?: string | null;
    poll_enabled?: boolean;
    polling_interval_sec?: number;
    credentials?: {
      accessToken?: string;
      appId?: string;
      appSecret?: string;
      email?: string;
      passwordSha256?: string;
    } | null;
  };

  if (polling_interval_sec !== undefined) {
    const interval = Number(polling_interval_sec);
    if (!Number.isInteger(interval) || interval < 15 || interval > 3600) {
      res.status(400).json({ error: 'polling_interval_sec must be an integer between 15 and 3600 seconds.' });
      return;
    }
    db.prepare('UPDATE telemetry_integrations SET polling_interval_sec = ? WHERE id = ?').run(interval, integration.id);
  }

  try {
    const transportConfig = upsertIntegrationTransportConfig({
      integrationId: integration.id,
      tenantId: ctx.tenantId,
      adapterType: integration.adapter_type,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
      cloudBaseUrl: cloud_base_url,
      vendorSiteId: vendor_site_id,
      vendorDeviceSn: vendor_device_sn,
      modbusUnitId: modbus_unit_id,
      mqttCommandTopic: mqtt_command_topic,
      pollEnabled: poll_enabled,
      credentials,
    });
    refreshMqttSubscriptions();
    res.json({ ok: true, transport_config: transportConfig });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid transport configuration.' });
  }
});

app.post('/api/telemetry/integrations/:id/poll-now', async (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'inverter cloud polling')) return;

  const integration = db
    .prepare('SELECT id FROM telemetry_integrations WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as { id: string } | undefined;

  if (!integration) {
    res.status(404).json({ error: 'Telemetry integration not found in active tenant.' });
    return;
  }

  try {
    const result = await pollSingleIntegration(integration.id, {
      force: true,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
    });
    const statusCode = result.status === 'ERROR' ? 502 : 200;
    res.status(statusCode).json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Cloud poll failed.' });
  }
});

app.post('/api/telemetry/ingest', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'telemetry ingestion')) return;

  const { integration_id, topic, credential_fingerprint, payload } = req.body as {
    integration_id: string;
    topic?: string;
    credential_fingerprint?: string;
    payload: Record<string, unknown>;
  };

  try {
    const result = ingestAdapterTelemetry({
      tenantId: ctx.tenantId,
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
      integrationId: integration_id,
      topic,
      credentialFingerprint: credential_fingerprint,
      rawPayload: payload || {},
    });
    res.status(201).json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Ingestion failed.';
    const status = msg.includes('ACL') || msg.includes('AUTH') ? 403 : 400;
    res.status(status).json({ error: msg });
  }
});

app.patch('/api/telemetry/alerts/:id', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'telemetry alerts')) return;

  const { status } = req.body as { status: 'acknowledged' | 'resolved' };
  const alert = db
    .prepare('SELECT id FROM telemetry_alerts WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as { id: string } | undefined;

  if (!alert) {
    res.status(404).json({ error: 'Alert not found in active tenant.' });
    return;
  }

  db.prepare('UPDATE telemetry_alerts SET status = ?, acknowledged_by = ? WHERE id = ?').run(
    status,
    ctx.user.id,
    alert.id
  );
  res.json({ ok: true, status });
});

// 9. Phase 6: Warranty Management & Preventive Maintenance (FSM-005 & FSM-006)
app.get('/api/operations/maintenance-warranty', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  const rawWarranties =
    ctx.user.role === 'customer'
      ? (db
          .prepare(
            `SELECT w.*, i.site_name, m.manufacturer || ' ' || m.model_number as model_label
             FROM warranty_records w
             JOIN installations i ON i.id = w.installation_id
             JOIN installation_access_grants g ON g.installation_id = w.installation_id
             LEFT JOIN equipment_models m ON m.id = w.equipment_model_id
             WHERE g.user_id = ? AND g.status = 'ACTIVE'
             ORDER BY w.created_at DESC`
          )
          .all(ctx.user.id) as Array<Record<string, unknown>>)
      : (db
          .prepare(
            `SELECT w.*, i.site_name, m.manufacturer || ' ' || m.model_number as model_label
             FROM warranty_records w
             JOIN installations i ON i.id = w.installation_id
             LEFT JOIN equipment_models m ON m.id = w.equipment_model_id
             WHERE w.tenant_id = ?
             ORDER BY w.created_at DESC`
          )
          .all(ctx.tenantId) as Array<Record<string, unknown>>);

  const warranties = rawWarranties.map((w: Record<string, unknown>) => ({
    ...w,
    derived_status: deriveWarrantyStatus({
      start_date: w.start_date ? String(w.start_date) : null,
      term_months: Number(w.term_months),
      proof_of_purchase_ref: w.proof_of_purchase_ref ? String(w.proof_of_purchase_ref) : null,
    }),
  }));

  const rawSchedules =
    ctx.user.role === 'customer'
      ? (db
          .prepare(
            `SELECT ms.*, i.site_name
             FROM maintenance_schedules ms
             JOIN installations i ON i.id = ms.installation_id
             JOIN installation_access_grants g ON g.installation_id = ms.installation_id
             WHERE g.user_id = ? AND g.status = 'ACTIVE'
             ORDER BY ms.next_due_at ASC`
          )
          .all(ctx.user.id) as Array<Record<string, unknown>>)
      : (db
          .prepare(
            `SELECT ms.*, i.site_name
             FROM maintenance_schedules ms
             JOIN installations i ON i.id = ms.installation_id
             WHERE ms.tenant_id = ?
             ORDER BY ms.next_due_at ASC`
          )
          .all(ctx.tenantId) as Array<Record<string, unknown>>);

  const schedules = rawSchedules.map((s: Record<string, unknown>) => {
    const dueMs = new Date(String(s.next_due_at)).getTime();
    const daysToDue = (dueMs - Date.now()) / (1000 * 86400);
    const derivedMaintStatus =
      s.status === 'completed'
        ? 'completed'
        : daysToDue < 0
          ? 'overdue'
          : daysToDue <= 14
            ? 'due_soon'
            : 'scheduled';
    return {
      ...s,
      checklist: JSON.parse(String(s.checklist_json)),
      status: derivedMaintStatus,
    };
  });

  res.json({ warranties, schedules });
});

app.post('/api/operations/warranties', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'warranty administration')) return;

  const {
    installation_id,
    equipment_model_id,
    serial_number,
    component_role,
    warranty_provider,
    start_date,
    term_months,
    proof_of_purchase_ref,
    terms_summary,
  } = req.body as {
    installation_id: string;
    equipment_model_id: string;
    serial_number: string;
    component_role: 'inverter' | 'battery' | 'pv_module';
    warranty_provider: string;
    start_date?: string;
    term_months: number;
    proof_of_purchase_ref?: string;
    terms_summary: string;
  };

  const inst = db
    .prepare('SELECT id FROM installations WHERE id = ? AND tenant_id = ?')
    .get(installation_id, ctx.tenantId);
  if (!inst || !serial_number?.trim()) {
    res.status(400).json({ error: 'Valid installation_id and serial_number are required.' });
    return;
  }

  const derived = deriveWarrantyStatus({
    start_date: start_date || null,
    term_months: Number(term_months || 36),
    proof_of_purchase_ref: proof_of_purchase_ref || null,
  });

  const id = `war_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO warranty_records (
      id, tenant_id, installation_id, equipment_model_id, serial_number, component_role,
      warranty_provider, start_date, term_months, proof_of_purchase_ref, terms_summary,
      derived_status, claim_status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', ?)`
  ).run(
    id,
    ctx.tenantId,
    installation_id,
    equipment_model_id,
    serial_number.trim(),
    component_role || 'inverter',
    warranty_provider || 'Manufacturer Warranty',
    start_date || null,
    Number(term_months || 36),
    proof_of_purchase_ref?.trim() || null,
    terms_summary || 'Standard manufacturer terms',
    derived,
    now
  );

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'WARRANTY_REGISTERED',
    resource_type: 'warranty_record',
    resource_id: id,
    details: { serial_number, derived_status: derived },
  });

  res.status(201).json({ id, derived_status: derived });
});

app.patch('/api/operations/warranties/:id/claim', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'warranty claim administration')) return;

  const war = db
    .prepare('SELECT * FROM warranty_records WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as { id: string; proof_of_purchase_ref: string | null } | undefined;

  if (!war) {
    res.status(404).json({ error: 'Warranty record not found.' });
    return;
  }

  const { claim_status, claim_notes, proof_of_purchase_ref } = req.body as {
    claim_status: 'draft' | 'submitted' | 'approved' | 'denied';
    claim_notes: string;
    proof_of_purchase_ref?: string;
  };

  if (claim_status === 'submitted' && !(proof_of_purchase_ref || war.proof_of_purchase_ref)) {
    res.status(400).json({
      error: 'FSM-005: Cannot submit formal manufacturer warranty claim without proof-of-purchase reference.',
    });
    return;
  }

  db.prepare(
    `UPDATE warranty_records
     SET claim_status = ?, claim_notes = ?, proof_of_purchase_ref = COALESCE(?, proof_of_purchase_ref)
     WHERE id = ?`
  ).run(claim_status, claim_notes || '', proof_of_purchase_ref?.trim() || null, war.id);

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'WARRANTY_CLAIM_UPDATED',
    resource_type: 'warranty_record',
    resource_id: war.id,
    details: { claim_status },
  });

  res.json({ ok: true, claim_status });
});

app.post('/api/operations/maintenance', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'preventive maintenance scheduling')) return;

  const { installation_id, task_title, interval_days, next_due_at, assigned_role, checklist } = req.body as {
    installation_id: string;
    task_title: string;
    interval_days: number;
    next_due_at: string;
    assigned_role: UserRole;
    checklist: string[];
  };

  const inst = db
    .prepare('SELECT id FROM installations WHERE id = ? AND tenant_id = ?')
    .get(installation_id, ctx.tenantId);
  if (!inst || !task_title?.trim()) {
    res.status(400).json({ error: 'Valid installation_id and task_title are required.' });
    return;
  }

  const id = `mnt_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO maintenance_schedules (
      id, tenant_id, installation_id, task_title, interval_days, last_completed_at, next_due_at, assigned_role, checklist_json, status
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'scheduled')`
  ).run(
    id,
    ctx.tenantId,
    installation_id,
    task_title.trim(),
    Number(interval_days || 90),
    next_due_at || new Date(Date.now() + 30 * 86400 * 1000).toISOString().slice(0, 10),
    assigned_role || 'technician',
    JSON.stringify(checklist?.length ? checklist : ['Visual & thermal inspection', 'Verify telemetry baseline']),
  );

  res.status(201).json({ id });
});

app.patch('/api/operations/maintenance/:id/complete', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'preventive maintenance completion')) return;

  const sched = db
    .prepare('SELECT * FROM maintenance_schedules WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as { id: string; interval_days: number } | undefined;

  if (!sched) {
    res.status(404).json({ error: 'Maintenance schedule not found.' });
    return;
  }

  const now = new Date();
  const nextDue = new Date(now.getTime() + sched.interval_days * 86400 * 1000).toISOString().slice(0, 10);
  const completedDate = now.toISOString().slice(0, 10);

  db.prepare(
    `UPDATE maintenance_schedules SET last_completed_at = ?, next_due_at = ?, status = 'scheduled' WHERE id = ?`
  ).run(completedDate, nextDue, sched.id);

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: 'PREVENTIVE_MAINTENANCE_COMPLETED',
    resource_type: 'maintenance_schedule',
    resource_id: sched.id,
    details: { completed_at: completedDate, next_due_at: nextDue },
  });

  res.json({ ok: true, last_completed_at: completedDate, next_due_at: nextDue });
});

// 10. Phase 6: Controlled Remote Configuration Command Protocol (Section 6.6)
const REMOTE_PARAM_BOUNDS = REMOTE_PARAM_SPECS;

app.get('/api/remote-commands', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'remote inverter commands')) return;

  const rawCommands = db
    .prepare(
      `SELECT rc.*, i.site_name
       FROM remote_commands rc
       JOIN installations i ON i.id = rc.installation_id
       WHERE rc.tenant_id = ?
       ORDER BY rc.created_at DESC`
    )
    .all(ctx.tenantId) as Array<Record<string, unknown> & { id: string }>;

  const dispatchesByCmd = listCommandDispatches(rawCommands.map((c) => c.id));
  const verificationsByCmd = listCommandVerifications(rawCommands.map((c) => c.id));
  const commands = rawCommands.map((cmd) => ({
    ...cmd,
    dispatches: dispatchesByCmd.get(cmd.id) || [],
    verifications: verificationsByCmd.get(cmd.id) || [],
  }));

  const tenantInsts = db
    .prepare('SELECT id FROM installations WHERE tenant_id = ?')
    .all(ctx.tenantId) as unknown as Array<{ id: string }>;
  const installationCapabilities: Record<string, ReturnType<typeof resolveInstallationControlCapabilities>> = {};
  for (const inst of tenantInsts) {
    installationCapabilities[inst.id] = resolveInstallationControlCapabilities(ctx.tenantId, inst.id);
  }

  res.json({ commands, permittedParameters: REMOTE_PARAM_BOUNDS, installationCapabilities });
});

app.post('/api/remote-commands', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'remote inverter commands')) return;

  const { installation_id, parameter_name, current_value, proposed_value, expected_effect } = req.body as {
    installation_id: string;
    parameter_name: string;
    current_value: string;
    proposed_value: string;
    expected_effect: string;
  };

  const inst = db
    .prepare('SELECT id FROM installations WHERE id = ? AND tenant_id = ?')
    .get(installation_id, ctx.tenantId);
  if (!inst) {
    res.status(404).json({ error: 'Installation not found in active tenant.' });
    return;
  }

  const rule = REMOTE_PARAM_BOUNDS[parameter_name];
  if (!rule) {
    res.status(400).json({ error: `Unsupported or prohibited L2 parameter "${parameter_name}".` });
    return;
  }

  // Section 10: Capability-aware command validation before even creating a proposal
  const caps = resolveInstallationControlCapabilities(ctx.tenantId, installation_id);
  if (!caps.supportsControl || (caps.supportedParameters.length > 0 && !caps.supportedParameters.includes(parameter_name))) {
    res.status(400).json({
      code: 'CAPABILITY_NOT_SUPPORTED',
      error:
        caps.reason ||
        `Remote control of "${parameter_name}" is not supported for this installation's inverter capability tier (${caps.controlTier}).`,
      manufacturer_id: caps.manufacturerId,
      control_tier: caps.controlTier,
    });
    return;
  }

  const numVal = Number(proposed_value);
  const inBounds = !Number.isNaN(numVal) && numVal >= rule.min && numVal <= rule.max;
  const validationStatus = inBounds ? 'passed' : 'blocked';
  const policyNotes = inBounds
    ? `Validated within manufacturer limits [${rule.min}${rule.unit}, ${rule.max}${rule.unit}]. Awaiting explicit approval.`
    : `BLOCKED (Section 6.6 / ENG-008): Proposed ${numVal}${rule.unit} violates safe range [${rule.min}${rule.unit}, ${rule.max}${rule.unit}].`;

  const id = `rcmd_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO remote_commands (
      id, tenant_id, installation_id, case_id, parameter_name, current_value, proposed_value, unit,
      manufacturer_source, expected_effect, policy_validation_status, policy_notes, idempotency_key,
      status, proposed_by, rollback_value, created_at
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    ctx.tenantId,
    installation_id,
    parameter_name,
    String(current_value),
    String(proposed_value),
    rule.unit,
    rule.source,
    expected_effect || 'Tune operating envelope within manufacturer specs',
    validationStatus,
    policyNotes,
    `idem-${crypto.randomUUID().slice(0, 12)}`,
    inBounds ? 'proposed' : 'rejected',
    ctx.user.id,
    String(current_value),
    now
  );

  recordAuditEvent({
    tenant_id: ctx.tenantId,
    actor_user_id: ctx.user.id,
    actor_role: ctx.user.role,
    action: inBounds ? 'REMOTE_COMMAND_PROPOSED' : 'REMOTE_COMMAND_POLICY_BLOCKED',
    resource_type: 'remote_command',
    resource_id: id,
    details: { parameter_name, proposed_value, validationStatus },
  });

  if (!inBounds) {
    res.status(400).json({ error: policyNotes, id, policy_validation_status: 'blocked' });
    return;
  }

  res.status(201).json({ id, status: 'proposed', policy_validation_status: 'passed' });
});

app.post('/api/remote-commands/:id/decide', async (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;

  if (!['installer_principal', 'platform_admin'].includes(ctx.user.role)) {
    res.status(403).json({
      error: 'L2_APPROVAL_REQUIRED (Section 6.6): Only Installer Principal or Platform Admin may execute or roll back remote inverter parameters.',
    });
    return;
  }

  // Enforce step-up MFA on L2 remote inverter parameter execution when required or enrolled
  if (ctx.authMode === 'session' && (isAdminMfaRequired() || hasEnabledMfa(ctx.user.id)) && !ctx.mfaVerified) {
    res.status(403).json({
      error: 'MFA_VERIFICATION_REQUIRED (OD-06): Remote L2 inverter parameter control requires a TOTP MFA-verified session.',
      code: 'MFA_VERIFICATION_REQUIRED',
    });
    return;
  }

  const cmd = db
    .prepare('SELECT * FROM remote_commands WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as
    | {
        id: string;
        tenant_id: string;
        installation_id: string;
        status: string;
        policy_validation_status: string;
        parameter_name: string;
        current_value: string;
        proposed_value: string;
        unit: string;
        idempotency_key: string;
        rollback_value: string | null;
      }
    | undefined;

  if (!cmd) {
    res.status(404).json({ error: 'Remote command not found.' });
    return;
  }

  const { action } = req.body as { action: 'approve_and_execute' | 'reject' | 'rollback' };
  const now = new Date().toISOString();

  if (action === 'approve_and_execute') {
    if (cmd.policy_validation_status !== 'passed') {
      res.status(400).json({ error: 'Cannot execute a policy-blocked remote command.' });
      return;
    }
    if (cmd.status === 'executed') {
      res.json({ ok: true, idempotent: true, status: 'executed' });
      return;
    }

    const dispatch = await dispatchRemoteCommandToHardware({
      command: cmd,
      action: 'execute',
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
    });

    if (dispatch.capability_rejected) {
      res.status(400).json({
        ok: false,
        code: 'CAPABILITY_NOT_SUPPORTED',
        status: cmd.status,
        error: dispatch.error || 'Remote control is not supported for this inverter model or capability tier.',
        hardware_dispatch: dispatch,
      });
      return;
    }

    if (dispatch.delivered) {
      db.prepare(
        `UPDATE remote_commands SET status = 'executed', approved_by = ?, executed_at = ? WHERE id = ?`
      ).run(ctx.user.id, now, cmd.id);
      res.json({ ok: true, status: 'executed', hardware_dispatch: dispatch });
      return;
    }

    if (dispatch.delivery_status === 'FAILED') {
      db.prepare(`UPDATE remote_commands SET status = 'dispatch_failed', approved_by = ? WHERE id = ?`).run(
        ctx.user.id,
        cmd.id
      );
      res.status(502).json({
        ok: false,
        status: 'dispatch_failed',
        error: dispatch.error || 'Physical hardware dispatch failed.',
        hardware_dispatch: dispatch,
      });
      return;
    }

    // UNCONFIGURED transport: never falsely mark command executed
    db.prepare(`UPDATE remote_commands SET status = 'approved', approved_by = ? WHERE id = ?`).run(ctx.user.id, cmd.id);
    if (dispatch.strict_rejected) {
      res.status(503).json({
        ok: false,
        code: 'HARDWARE_TRANSPORT_NOT_CONFIGURED',
        status: 'approved',
        error: dispatch.error || 'Live MQTT broker or inverter cloud credentials are not configured.',
        hardware_dispatch: dispatch,
      });
      return;
    }
    res.status(202).json({
      ok: true,
      status: 'approved',
      message:
        'Approved and Modbus/vendor payload audited, awaiting live MQTT broker or inverter cloud credentials for physical execution.',
      hardware_dispatch: dispatch,
    });
    return;
  }

  if (action === 'rollback') {
    if (cmd.status !== 'executed') {
      res.status(400).json({ error: 'Only executed commands can be rolled back to hardware.' });
      return;
    }

    const dispatch = await dispatchRemoteCommandToHardware({
      command: cmd,
      action: 'rollback',
      actorUserId: ctx.user.id,
      actorRole: ctx.user.role,
    });

    if (dispatch.delivered) {
      db.prepare(`UPDATE remote_commands SET status = 'rolled_back' WHERE id = ?`).run(cmd.id);
      res.json({ ok: true, status: 'rolled_back', hardware_dispatch: dispatch });
      return;
    }

    if (dispatch.delivery_status === 'FAILED') {
      res.status(502).json({
        ok: false,
        status: cmd.status,
        error: dispatch.error || 'Physical hardware rollback failed.',
        hardware_dispatch: dispatch,
      });
      return;
    }

    if (dispatch.strict_rejected) {
      res.status(503).json({
        ok: false,
        code: 'HARDWARE_TRANSPORT_NOT_CONFIGURED',
        status: cmd.status,
        error: dispatch.error || 'Live hardware transport is not configured for rollback.',
        hardware_dispatch: dispatch,
      });
      return;
    }

    res.status(202).json({
      ok: false,
      status: cmd.status,
      message: 'Rollback frame audited; configure live MQTT broker or vendor cloud credentials to restore physical hardware.',
      hardware_dispatch: dispatch,
    });
    return;
  }

  if (action === 'reject') {
    db.prepare(`UPDATE remote_commands SET status = 'rejected', approved_by = ? WHERE id = ?`).run(ctx.user.id, cmd.id);
    res.json({ ok: true, status: 'rejected' });
    return;
  }

  res.status(400).json({ error: `Unsupported action "${String(action)}". Expected approve_and_execute, reject, or rollback.` });
});

// 10b. Independent Physical State Verification for L2 Remote Commands (Section 11)
app.post('/api/remote-commands/:id/verify-state', async (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'remote command state verification')) return;

  const cmd = db
    .prepare('SELECT * FROM remote_commands WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, ctx.tenantId) as
    | {
        id: string;
        tenant_id: string;
        installation_id: string;
        status: string;
        policy_validation_status: string;
        parameter_name: string;
        current_value: string;
        proposed_value: string;
        unit: string;
        idempotency_key: string;
        rollback_value: string | null;
      }
    | undefined;
  if (!cmd) {
    res.status(404).json({ error: 'Remote command not found in active tenant.' });
    return;
  }

  const verification = await verifyRemoteCommandPhysicalState({
    command: cmd,
    actorUserId: ctx.user.id,
    actorRole: ctx.user.role,
  });

  res.json({ ok: true, verification });
});

// 11. Phase 7: Predictive Fleet Analytics & Continuous Improvement Cohort (Section 2.11 / 11)
app.get('/api/analytics/fleet', (req, res) => {
  const ctx = requireAuth(req, res);
  if (!ctx) return;
  if (rejectIfCustomer(ctx, res, 'fleet analytics')) return;

  const report = buildFleetAnalytics(ctx.tenantId);
  res.json(report);
});

// 12. v1.1 Identity, Onboarding, Subscriptions, Webhooks & Origin-Scoped PWA APIs
registerV1Routes(app);

// 13. Super Admin Platform Management APIs (platform_admin RBAC enforced)
registerAdminRoutes(app);

// 14. Multi-Manufacturer Inverter Platform, 11-Step Onboarding, Vendor Auth & Fault Intelligence APIs
registerMultiManufacturerRoutes(app, requireAuth);

// Vite Dev Middleware or Production Static Serving on Port 3000
export async function startServer(): Promise<http.Server> {
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Start automated subscription lifecycle, outbox consumer, Web Push, live MQTT broker & inverter cloud poller workers
  startLifecycleWorker();
  startOutboxWorker();
  startPushWorker();
  startMqttBrokerClient();
  startInverterCloudPoller();

  const PORT = Number(process.env.PORT || 3000);
  await new Promise<void>((resolve) => {
    httpServer.listen(PORT, '0.0.0.0', () => {
      logger.info('SERVER_LISTENING', {
        url: `http://0.0.0.0:${PORT}`,
        mode: process.env.NODE_ENV || 'development',
      });
      resolve();
    });
  });

  const gracefulShutdown = (signal: string) => {
    logger.info('SERVER_SHUTDOWN_INITIATED', { signal });
    stopLifecycleWorker();
    stopOutboxWorker();
    stopPushWorker();
    stopMqttBrokerClient();
    stopInverterCloudPoller();
    httpServer.close(() => {
      closeDatabase();
      logger.info('SERVER_SHUTDOWN_COMPLETE', { signal });
      process.exit(0);
    });
    setTimeout(() => {
      closeDatabase();
      process.exit(1);
    }, 8000).unref();
  };

  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));

  return httpServer;
}

if (process.env.SKIP_SERVER_LISTEN !== 'true') {
  startServer().catch((err) => {
    logger.error('SERVER_START_FAILED', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  });
}
