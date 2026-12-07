import crypto from 'node:crypto';
import type express from 'express';
import { allowPersonaHeaderFallback, getAppBaseUrl, isAdminMfaRequired } from './config.ts';
import { db, recordAuditEvent } from './db.ts';
import { getGo54StatusSummary } from './go54Domains.ts';
import {
  executePrivacyErasureRequest,
  listGovernancePolicies,
  runDataRetentionPurge,
  updateGovernancePolicy,
} from './governance.ts';
import { hasEnabledMfa, logIdentityAudit, resolveCookieSession, sha256Hex } from './identity.ts';
import { runSubscriptionLifecycleSweep } from './lifecycleWorker.ts';
import { consumeOutboxBatch, getOutboxStats, registerWebhookEndpoint } from './outboxConsumer.ts';
import { getCloudPollerStatus, pollDueIntegrations } from './inverterCloudPoller.ts';
import { getMqttBrokerStatus, reconnectMqttBroker } from './mqttBrokerClient.ts';
import { getPaymentProvidersStatus } from './payments.ts';
import { getDemoDataStatus, purgeDemoSeedData } from './seed.ts';
import { getWebPushHealthStats } from './webPush.ts';
import {
  buildTransactionalEmailHtml,
  confirmOtpVerification,
  createOtpVerification,
  getSendchampStatusSummary,
  listMessagingDeliveries,
  sendEmail,
  sendSms,
  sendWhatsAppTemplate,
  sendWhatsAppText,
  type SendchampOtpChannel,
  type SendchampSmsRoute,
} from './sendchamp.ts';
import type { UserRole } from './types.ts';

interface AdminActor {
  userId: string;
  name: string;
  tenantId: string;
  role: UserRole;
  authMode: 'session' | 'header_context';
  mfaVerified: boolean;
}

function requirePlatformAdmin(req: express.Request, res: express.Response): AdminActor | null {
  const cookieSess = resolveCookieSession(req);
  if (cookieSess) {
    // Enforce X-CSRF-Token on cookie-authenticated mutations
    const usesCookie = Boolean(req.header('cookie')?.includes('sp_session='));
    const usesBearer = Boolean(req.header('authorization')?.startsWith('Bearer '));
    if (usesCookie && !usesBearer && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
      const csrf = req.header('x-csrf-token') || '';
      if (!csrf || sha256Hex(csrf) !== cookieSess.csrfTokenHash) {
        res.status(403).json({
          error: {
            code: 'CSRF_TOKEN_INVALID',
            message: 'Missing or invalid X-CSRF-Token for cookie-authenticated admin mutation.',
          },
        });
        return null;
      }
    }

    const adminMembership = db
      .prepare(
        `SELECT organisation_id, role_key FROM organisation_memberships
         WHERE user_id = ? AND role_key = 'platform_admin' AND status = 'ACTIVE' LIMIT 1`
      )
      .get(cookieSess.user.id) as { organisation_id: string; role_key: UserRole } | undefined;

    if (!adminMembership) {
      res.status(403).json({
        error: {
          code: 'PLATFORM_ADMIN_REQUIRED',
          message: 'Super Admin access requires an active platform_admin role.',
        },
      });
      return null;
    }

    // Mandatory Admin MFA enforcement (OD-06 / ID-008): enforced in production, via ENFORCE_ADMIN_MFA=true,
    // or whenever the admin account has TOTP MFA enabled.
    const mustVerifyMfa = isAdminMfaRequired() || hasEnabledMfa(cookieSess.user.id);
    if (mustVerifyMfa && !cookieSess.mfaVerified) {
      res.status(403).json({
        error: {
          code: 'MFA_VERIFICATION_REQUIRED',
          message:
            'Super Admin routes require a TOTP MFA-verified session. Complete /api/v1/auth/mfa/enroll and /api/v1/auth/mfa/verify.',
        },
      });
      return null;
    }

    return {
      userId: cookieSess.user.id,
      name: cookieSess.user.display_name,
      tenantId: adminMembership.organisation_id,
      role: 'platform_admin',
      authMode: 'session',
      mfaVerified: cookieSess.mfaVerified,
    };
  }

  // Strictly block header-based persona fallback in production or when explicitly disabled
  if (!allowPersonaHeaderFallback()) {
    res.status(401).json({
      error: {
        code: 'AUTHENTICATION_REQUIRED',
        message: 'Authenticated platform_admin session cookie or Bearer token is required.',
      },
    });
    return null;
  }

  // Non-production Workspace RBAC header context (only when no authenticated user session overrides it)
  const requestedUserId = String(req.header('x-user-id') || '');
  if (!requestedUserId) {
    res.status(403).json({
      error: {
        code: 'PLATFORM_ADMIN_REQUIRED',
        message: 'Sign in as a platform_admin or select the Platform Admin persona in Workspace Governance.',
      },
    });
    return null;
  }

  const userRow = db
    .prepare(`SELECT id, tenant_id, name, role FROM tenant_users WHERE id = ? AND active = 1`)
    .get(requestedUserId) as { id: string; tenant_id: string; name: string; role: UserRole } | undefined;

  if (!userRow || userRow.role !== 'platform_admin') {
    res.status(403).json({
      error: {
        code: 'PLATFORM_ADMIN_REQUIRED',
        message: 'Super Admin portal is restricted exclusively to platform_admin operators.',
      },
    });
    return null;
  }

  return {
    userId: userRow.id,
    name: userRow.name,
    tenantId: userRow.tenant_id,
    role: 'platform_admin',
    authMode: 'header_context',
    mfaVerified: false,
  };
}

export function registerAdminRoutes(app: express.Express): void {
  // 1. Platform Overview Metrics & System KPIs
  app.get('/api/v1/admin/overview', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const totalTenants = (db.prepare('SELECT COUNT(*) as cnt FROM tenants').get() as { cnt: number }).cnt;
    const activeOrgs = (
      db.prepare(`SELECT COUNT(*) as cnt FROM organisation_profiles WHERE status = 'ACTIVE'`).get() as { cnt: number }
    ).cnt;
    const suspendedOrgs = (
      db.prepare(`SELECT COUNT(*) as cnt FROM organisation_profiles WHERE status = 'SUSPENDED'`).get() as { cnt: number }
    ).cnt;

    const instStats = db
      .prepare('SELECT COUNT(*) as cnt, COALESCE(SUM(installed_capacity_kwp), 0) as total_kwp FROM installations')
      .get() as { cnt: number; total_kwp: number };

    const totalUsers = (db.prepare('SELECT COUNT(*) as cnt FROM platform_users').get() as { cnt: number }).cnt;
    const activeSessions = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM user_sessions WHERE revoked_at IS NULL AND expires_at > ?`)
        .get(new Date().toISOString()) as { cnt: number }
    ).cnt;

    const openCases = (
      db.prepare(`SELECT COUNT(*) as cnt FROM support_cases WHERE state != 'RESOLVED'`).get() as { cnt: number }
    ).cnt;
    const safetyCases = (
      db.prepare(`SELECT COUNT(*) as cnt FROM support_cases WHERE safety_flagged = 1`).get() as { cnt: number }
    ).cnt;
    const pendingShadow = (
      db
        .prepare(`SELECT COUNT(*) as cnt FROM diagnostic_runs WHERE approval_status = 'pending_human_approval'`)
        .get() as { cnt: number }
    ).cnt;

    const pendingDocs = (
      db.prepare(`SELECT COUNT(*) as cnt FROM equipment_documents WHERE status = 'pending_review'`).get() as {
        cnt: number;
      }
    ).cnt;
    const approvedDocs = (
      db.prepare(`SELECT COUNT(*) as cnt FROM equipment_documents WHERE status = 'approved'`).get() as { cnt: number }
    ).cnt;

    const activeSubsMrr = db
      .prepare(
        `SELECT COALESCE(SUM(p.price_minor), 0) as mrr_minor, COUNT(*) as cnt
         FROM subscriptions s
         JOIN plans p ON p.id = s.plan_id
         WHERE s.status = 'ACTIVE'`
      )
      .get() as { mrr_minor: number; cnt: number };

    const trialingSubs = (
      db.prepare(`SELECT COUNT(*) as cnt FROM subscriptions WHERE status = 'TRIALING'`).get() as { cnt: number }
    ).cnt;
    const verifiedDomains = (
      db.prepare(`SELECT COUNT(*) as cnt FROM tenant_domains WHERE verification_status = 'VERIFIED'`).get() as {
        cnt: number;
      }
    ).cnt;
    const pwaInstalls = (db.prepare('SELECT COUNT(*) as cnt FROM pwa_install_events').get() as { cnt: number }).cnt;

    res.json({
      data: {
        actor: admin,
        kpis: {
          total_tenants: totalTenants,
          active_organisations: activeOrgs,
          suspended_organisations: suspendedOrgs,
          total_installations: instStats.cnt,
          total_capacity_kwp: Math.round(instStats.total_kwp * 100) / 100,
          total_platform_users: totalUsers,
          active_sessions: activeSessions,
          open_support_cases: openCases,
          safety_flagged_cases: safetyCases,
          pending_shadow_approvals: pendingShadow,
          pending_knowledge_docs: pendingDocs,
          approved_knowledge_docs: approvedDocs,
          active_paid_subscriptions: activeSubsMrr.cnt,
          trialing_subscriptions: trialingSubs,
          mrr_minor_ngn: activeSubsMrr.mrr_minor,
          verified_custom_domains: verifiedDomains,
          pwa_install_events: pwaInstalls,
        },
      },
    });
  });

  // 2. Cross-Tenant Directory & Governance
  app.get('/api/v1/admin/tenants', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const rows = db
      .prepare(
        `SELECT
           t.id, t.name, t.slug, t.primary_region, t.shadow_mode, t.autonomy_max_level,
           t.support_email, t.support_phone, t.created_at,
           op.legal_name, op.display_name, op.onboarding_stage, op.status as org_status,
           op.currency, op.timezone, op.service_regions,
           (SELECT COUNT(*) FROM installations i WHERE i.tenant_id = t.id) as installation_count,
           (SELECT COALESCE(SUM(i.installed_capacity_kwp), 0) FROM installations i WHERE i.tenant_id = t.id) as capacity_kwp,
           (SELECT COUNT(*) FROM organisation_memberships m WHERE m.organisation_id = t.id AND m.status = 'ACTIVE') as staff_count,
           (SELECT COUNT(*) FROM support_cases sc WHERE sc.tenant_id = t.id) as case_count,
           (SELECT COUNT(*) FROM tenant_domains td WHERE td.organisation_id = t.id AND td.verification_status = 'VERIFIED') as verified_domains,
           s.id as subscription_id, s.status as subscription_status, s.trial_ends_at,
           p.name as plan_name, p.plan_key
         FROM tenants t
         LEFT JOIN organisation_profiles op ON op.organisation_id = t.id
         LEFT JOIN subscriptions s ON s.id = (
           SELECT s2.id FROM subscriptions s2 WHERE s2.scope_type = 'ORGANISATION' AND s2.scope_id = t.id ORDER BY s2.created_at DESC LIMIT 1
         )
         LEFT JOIN plans p ON p.id = s.plan_id
         ORDER BY t.created_at DESC`
      )
      .all()
      .map((r: Record<string, unknown>) => ({
        ...r,
        shadow_mode: Boolean(r.shadow_mode),
        org_status: r.org_status || 'ACTIVE',
      }));

    res.json({ data: { tenants: rows } });
  });

  app.patch('/api/v1/admin/tenants/:orgId', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const existing = db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(req.params.orgId) as
      | { id: string; name: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Tenant organisation not found.' } });
      return;
    }

    const { org_status, shadow_mode, autonomy_max_level } = req.body as {
      org_status?: 'ACTIVE' | 'SUSPENDED';
      shadow_mode?: boolean;
      autonomy_max_level?: 'L0' | 'L1';
    };

    const now = new Date().toISOString();
    if (org_status !== undefined) {
      if (!['ACTIVE', 'SUSPENDED'].includes(org_status)) {
        res.status(400).json({ error: { code: 'INVALID_STATUS', message: 'Status must be ACTIVE or SUSPENDED.' } });
        return;
      }
      db.prepare('UPDATE organisation_profiles SET status = ?, updated_at = ? WHERE organisation_id = ?').run(
        org_status,
        now,
        req.params.orgId
      );
    }

    if (typeof shadow_mode === 'boolean') {
      db.prepare('UPDATE tenants SET shadow_mode = ? WHERE id = ?').run(shadow_mode ? 1 : 0, req.params.orgId);
    }

    if (autonomy_max_level !== undefined) {
      if (!['L0', 'L1'].includes(autonomy_max_level)) {
        res.status(400).json({
          error: { code: 'INVALID_AUTONOMY_LEVEL', message: 'Platform tenant cap allows L0 or L1 only.' },
        });
        return;
      }
      db.prepare('UPDATE tenants SET autonomy_max_level = ? WHERE id = ?').run(autonomy_max_level, req.params.orgId);
    }

    recordAuditEvent({
      tenant_id: req.params.orgId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_TENANT_POLICY_UPDATED',
      resource_type: 'tenant',
      resource_id: req.params.orgId,
      details: { org_status, shadow_mode, autonomy_max_level },
    });

    res.json({ data: { ok: true, organisation_id: req.params.orgId } });
  });

  // 3. Global User Directory & RBAC Administration
  app.get('/api/v1/admin/users', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const users = db
      .prepare('SELECT * FROM platform_users ORDER BY created_at DESC')
      .all() as Array<{
      id: string;
      display_name: string;
      status: string;
      account_purpose: string;
      country_code: string;
      timezone: string;
      created_at: string;
    }>;

    const enriched = users.map((u) => {
      const contacts = db
        .prepare('SELECT contact_type, contact_value_normalized, verification_status FROM user_contacts WHERE user_id = ?')
        .all(u.id);
      const identities = db
        .prepare('SELECT provider, verified_at FROM user_identities WHERE user_id = ?')
        .all(u.id);
      const memberships = db
        .prepare(
          `SELECT m.id, m.organisation_id, t.name as organisation_name, m.role_key, m.status
           FROM organisation_memberships m
           JOIN tenants t ON t.id = m.organisation_id
           WHERE m.user_id = ?`
        )
        .all(u.id);
      const activeSessions = (
        db
          .prepare('SELECT COUNT(*) as cnt FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL')
          .get(u.id) as { cnt: number }
      ).cnt;

      return {
        ...u,
        contacts,
        identities,
        memberships,
        active_sessions: activeSessions,
      };
    });

    res.json({ data: { users: enriched } });
  });

  app.patch('/api/v1/admin/users/:userId', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const target = db.prepare('SELECT id, display_name, status FROM platform_users WHERE id = ?').get(req.params.userId) as
      | { id: string; display_name: string; status: string }
      | undefined;
    if (!target) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Platform user not found.' } });
      return;
    }

    const { status, membership_id, role_key } = req.body as {
      status?: 'ACTIVE' | 'SUSPENDED';
      membership_id?: string;
      role_key?: UserRole;
    };

    const now = new Date().toISOString();
    if (status) {
      if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
        res.status(400).json({ error: { code: 'INVALID_STATUS', message: 'User status must be ACTIVE or SUSPENDED.' } });
        return;
      }
      if (target.id === admin.userId && status === 'SUSPENDED') {
        res.status(400).json({ error: { code: 'SELF_LOCKOUT_BLOCKED', message: 'Cannot suspend your own admin account.' } });
        return;
      }
      db.prepare('UPDATE platform_users SET status = ?, updated_at = ? WHERE id = ?').run(status, now, target.id);
      db.prepare('UPDATE tenant_users SET active = ? WHERE id = ?').run(status === 'ACTIVE' ? 1 : 0, target.id);

      if (status === 'SUSPENDED') {
        db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, target.id);
        db.prepare(`UPDATE push_subscriptions SET status = 'revoked', revoked_at = ? WHERE user_id = ? AND status = 'active'`).run(
          now,
          target.id
        );
      }
    }

    if (membership_id && role_key) {
      const allowedRoles: UserRole[] = [
        'platform_admin',
        'knowledge_curator',
        'installer_principal',
        'support_agent',
        'technician',
        'customer',
        'contributor',
      ];
      if (!allowedRoles.includes(role_key)) {
        res.status(400).json({ error: { code: 'INVALID_ROLE', message: 'Invalid RBAC role.' } });
        return;
      }
      db.prepare('UPDATE organisation_memberships SET role_key = ? WHERE id = ? AND user_id = ?').run(
        role_key,
        membership_id,
        target.id
      );
      db.prepare('UPDATE tenant_users SET role = ? WHERE id = ?').run(role_key, target.id);
    }

    logIdentityAudit({
      userId: admin.userId,
      role: 'platform_admin',
      action: 'SUPERADMIN_USER_UPDATED',
      resourceType: 'platform_user',
      resourceId: target.id,
      details: { status, membership_id, role_key },
    });

    res.json({ data: { ok: true, user_id: target.id } });
  });

  // 4. Platform Billing, Plans & Cross-Tenant Subscriptions
  app.get('/api/v1/admin/subscriptions', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const subscriptions = db
      .prepare(
        `SELECT s.*, p.name as plan_name, p.plan_key, p.price_minor, p.currency, p.billing_period,
                COALESCE(t.name, pu.display_name, s.scope_id) as scope_label
         FROM subscriptions s
         JOIN plans p ON p.id = s.plan_id
         LEFT JOIN tenants t ON s.scope_type = 'ORGANISATION' AND t.id = s.scope_id
         LEFT JOIN platform_users pu ON s.scope_type = 'CUSTOMER' AND pu.id = s.scope_id
         ORDER BY s.created_at DESC`
      )
      .all()
      .map((s: Record<string, unknown>) => ({
        ...s,
        cancel_at_period_end: Boolean(s.cancel_at_period_end),
      }));

    const plans = db
      .prepare('SELECT * FROM plans ORDER BY scope_type DESC, price_minor ASC')
      .all()
      .map((p: Record<string, unknown>) => ({
        ...p,
        active: Boolean(p.active),
        features: JSON.parse(String(p.features_json || '[]')),
      }));

    const invoices = db
      .prepare('SELECT id, invoice_number, subscription_id, amount_due_minor as amount_minor, currency, status, due_at, paid_at FROM invoices ORDER BY due_at DESC LIMIT 30')
      .all();
    const billingEvents = db
      .prepare('SELECT id, provider, provider_event_id, event_type, signature_verified, received_at, processing_status FROM billing_events ORDER BY received_at DESC LIMIT 30')
      .all();

    res.json({ data: { subscriptions, plans, invoices, billing_events: billingEvents } });
  });

  app.patch('/api/v1/admin/subscriptions/:subId', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const sub = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(req.params.subId) as
      | { id: string; scope_type: string; scope_id: string; plan_id: string; status: string; trial_ends_at: string | null; current_period_end: string }
      | undefined;

    if (!sub) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Subscription not found.' } });
      return;
    }

    const { status, plan_id, extend_trial_days } = req.body as {
      status?: 'ACTIVE' | 'TRIALING' | 'PAST_DUE' | 'TRIAL_EXPIRED' | 'CANCEL_AT_PERIOD_END';
      plan_id?: string;
      extend_trial_days?: number;
    };

    if (status) {
      if (!['ACTIVE', 'TRIALING', 'PAST_DUE', 'TRIAL_EXPIRED', 'CANCEL_AT_PERIOD_END'].includes(status)) {
        res.status(400).json({ error: { code: 'INVALID_SUB_STATUS', message: 'Unsupported subscription status.' } });
        return;
      }
      db.prepare('UPDATE subscriptions SET status = ? WHERE id = ?').run(status, sub.id);
    }

    if (plan_id) {
      const plan = db.prepare('SELECT id FROM plans WHERE id = ? AND scope_type = ?').get(plan_id, sub.scope_type);
      if (!plan) {
        res.status(400).json({ error: { code: 'INVALID_PLAN_SCOPE', message: 'Plan must match subscription scope_type.' } });
        return;
      }
      db.prepare('UPDATE subscriptions SET plan_id = ? WHERE id = ?').run(plan_id, sub.id);
    }

    if (typeof extend_trial_days === 'number' && extend_trial_days > 0 && extend_trial_days <= 90) {
      const baseMs = sub.trial_ends_at ? Math.max(Date.now(), new Date(sub.trial_ends_at).getTime()) : Date.now();
      const nextTrialEnd = new Date(baseMs + extend_trial_days * 86400 * 1000).toISOString();
      db.prepare(`UPDATE subscriptions SET status = 'TRIALING', trial_ends_at = ?, current_period_end = ? WHERE id = ?`).run(
        nextTrialEnd,
        nextTrialEnd,
        sub.id
      );
    }

    recordAuditEvent({
      tenant_id: sub.scope_type === 'ORGANISATION' ? sub.scope_id : admin.tenantId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_SUBSCRIPTION_UPDATED',
      resource_type: 'subscription',
      resource_id: sub.id,
      details: { status, plan_id, extend_trial_days },
    });

    res.json({ data: { ok: true, subscription_id: sub.id } });
  });

  app.patch('/api/v1/admin/plans/:planId', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const existing = db.prepare('SELECT id FROM plans WHERE id = ?').get(req.params.planId);
    if (!existing) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Plan not found.' } });
      return;
    }

    const { price_minor, active } = req.body as { price_minor?: number; active?: boolean };
    if (typeof price_minor === 'number' && Number.isFinite(price_minor) && price_minor >= 0) {
      db.prepare('UPDATE plans SET price_minor = ?, version = version + 1 WHERE id = ?').run(
        Math.round(price_minor),
        req.params.planId
      );
    }
    if (typeof active === 'boolean') {
      db.prepare('UPDATE plans SET active = ? WHERE id = ?').run(active ? 1 : 0, req.params.planId);
    }

    recordAuditEvent({
      tenant_id: admin.tenantId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_PLAN_CATALOG_UPDATED',
      resource_type: 'plan',
      resource_id: req.params.planId,
      details: { price_minor, active },
    });

    res.json({ data: { ok: true } });
  });

  // 5. Custom Domains & PWA Origin Telemetry
  app.get('/api/v1/admin/domains-pwa', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const domains = db
      .prepare(
        `SELECT td.*, t.name as organisation_name, bp.brand_name, bp.theme_color
         FROM tenant_domains td
         JOIN tenants t ON t.id = td.organisation_id
         LEFT JOIN tenant_brand_profiles bp ON bp.organisation_id = td.organisation_id
         ORDER BY td.created_at DESC`
      )
      .all();

    const installEvents = db
      .prepare('SELECT * FROM pwa_install_events ORDER BY occurred_at DESC LIMIT 30')
      .all();

    res.json({ data: { domains, install_events: installEvents } });
  });

  app.post('/api/v1/admin/domains/:domainId/status', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const { verification_status } = req.body as { verification_status: 'VERIFIED' | 'PENDING' | 'REVOKED' };
    if (!['VERIFIED', 'PENDING', 'REVOKED'].includes(verification_status)) {
      res.status(400).json({ error: { code: 'INVALID_DOMAIN_STATUS', message: 'Invalid domain verification status.' } });
      return;
    }

    const dom = db
      .prepare('SELECT id, organisation_id, hostname FROM tenant_domains WHERE id = ?')
      .get(req.params.domainId) as { id: string; organisation_id: string; hostname: string } | undefined;
    if (!dom) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Domain record not found.' } });
      return;
    }

    const now = new Date().toISOString();
    db.prepare('UPDATE tenant_domains SET verification_status = ?, verified_at = ? WHERE id = ?').run(
      verification_status,
      verification_status === 'VERIFIED' ? now : null,
      dom.id
    );

    recordAuditEvent({
      tenant_id: dom.organisation_id,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_DOMAIN_STATUS_CHANGED',
      resource_type: 'tenant_domain',
      resource_id: dom.id,
      details: { hostname: dom.hostname, verification_status },
    });

    res.json({ data: { ok: true, verification_status } });
  });

  // 6. Cross-Tenant Safety Governance, Knowledge Queue & Global Audit Trail
  app.get('/api/v1/admin/audit-safety', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const auditEvents = db
      .prepare(
        `SELECT a.*, COALESCE(t.name, a.tenant_id) as tenant_name
         FROM audit_events a
         LEFT JOIN tenants t ON t.id = a.tenant_id
         ORDER BY a.created_at DESC LIMIT 60`
      )
      .all()
      .map((a: Record<string, unknown>) => ({
        ...a,
        details: JSON.parse(String(a.details_json || '{}')),
      }));

    const safetyRuns = db
      .prepare(
        `SELECT dr.id, dr.case_id, dr.tenant_id, t.name as tenant_name, dr.installation_id,
                dr.triage_category, dr.safety_triggered, dr.safety_reason, dr.intervention_level,
                dr.approval_status, dr.created_at
         FROM diagnostic_runs dr
         JOIN tenants t ON t.id = dr.tenant_id
         WHERE dr.safety_triggered = 1 OR dr.approval_status = 'pending_human_approval'
         ORDER BY dr.created_at DESC LIMIT 30`
      )
      .all();

    const knowledgeQueue = db
      .prepare(
        `SELECT ed.id, ed.title, ed.version, ed.visibility, ed.status, ed.owner_tenant_id,
                COALESCE(u.name, pu.display_name, ed.uploaded_by_user_id) as uploaded_by_name,
                ed.source_attribution, ed.created_at,
                em.manufacturer, em.model_number
         FROM equipment_documents ed
         JOIN equipment_models em ON em.id = ed.equipment_model_id
         LEFT JOIN tenant_users u ON u.id = ed.uploaded_by_user_id
         LEFT JOIN platform_users pu ON pu.id = ed.uploaded_by_user_id
         ORDER BY CASE WHEN ed.status = 'pending_review' THEN 0 ELSE 1 END, ed.created_at DESC`
      )
      .all();

    res.json({ data: { audit_events: auditEvents, safety_runs: safetyRuns, knowledge_docs: knowledgeQueue } });
  });

  app.post('/api/v1/admin/knowledge/:docId/review', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const { status, reason } = req.body as { status: 'approved' | 'quarantined' | 'rejected'; reason?: string };
    if (!['approved', 'quarantined', 'rejected'].includes(status)) {
      res.status(400).json({ error: { code: 'INVALID_DOC_STATUS', message: 'Status must be approved, quarantined, or rejected.' } });
      return;
    }

    const doc = db
      .prepare('SELECT id, owner_tenant_id, title FROM equipment_documents WHERE id = ?')
      .get(req.params.docId) as { id: string; owner_tenant_id: string; title: string } | undefined;

    if (!doc) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Equipment document not found.' } });
      return;
    }

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE equipment_documents SET status = ?, reviewer_id = ?, review_reason = ?, reviewed_at = ? WHERE id = ?`
    ).run(status, admin.userId, reason || `Reviewed by Super Admin (${admin.name})`, now, doc.id);

    recordAuditEvent({
      tenant_id: doc.owner_tenant_id,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: `SUPERADMIN_KNOWLEDGE_${status.toUpperCase()}`,
      resource_type: 'equipment_document',
      resource_id: doc.id,
      details: { title: doc.title, reason },
    });

    res.json({ data: { ok: true, id: doc.id, status } });
  });

  // 7. Super Admin Quick Organisation Provisioning (Platform-level)
  app.post('/api/v1/admin/tenants', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const { name, primary_region, support_email, support_phone, shadow_mode } = req.body as {
      name: string;
      primary_region: string;
      support_email: string;
      support_phone: string;
      shadow_mode?: boolean;
    };

    if (!name?.trim() || !support_email?.trim()) {
      res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Organisation name and support email are required.' } });
      return;
    }

    const id = `tenant-${crypto.randomUUID().slice(0, 8)}`;
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${crypto.randomUUID().slice(0, 4)}`;
    const now = new Date();
    const isoNow = now.toISOString();
    const trialEnd = new Date(now.getTime() + 14 * 86400 * 1000).toISOString();

    db.prepare(
      `INSERT INTO tenants (id, name, slug, primary_region, supported_languages, shadow_mode, autonomy_max_level, support_email, support_phone, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'L1', ?, ?, ?)`
    ).run(
      id,
      name.trim(),
      slug,
      primary_region?.trim() || 'Nigeria',
      JSON.stringify(['English']),
      shadow_mode === false ? 0 : 1,
      support_email.trim(),
      support_phone?.trim() || '+234 800 000 0000',
      isoNow
    );

    db.prepare(
      `INSERT INTO organisation_profiles (
        organisation_id, legal_name, display_name, business_type, country_code, timezone, currency,
        support_email, support_phone, service_regions, onboarding_stage, completed_stages_json, status, created_by_user_id, provisioned_at, updated_at
      ) VALUES (?, ?, ?, 'solar_installer', 'NG', 'Africa/Lagos', 'NGN', ?, ?, ?, 'business_identity', '["business_identity"]', 'ACTIVE', ?, ?, ?)`
    ).run(
      id,
      name.trim(),
      name.trim(),
      support_email.trim(),
      support_phone?.trim() || '+234 800 000 0000',
      primary_region?.trim() || 'Nigeria',
      admin.userId,
      isoNow,
      isoNow
    );

    db.prepare(
      `INSERT INTO subscriptions (
        id, scope_type, scope_id, plan_id, status, trial_started_at, trial_ends_at,
        current_period_start, current_period_end, cancel_at_period_end, provider, created_at
      ) VALUES (?, 'ORGANISATION', ?, 'plan-org-growth', 'TRIALING', ?, ?, ?, ?, 0, 'trial_engine', ?)`
    ).run(`sub_${crypto.randomUUID().slice(0, 10)}`, id, isoNow, trialEnd, isoNow, trialEnd, isoNow);

    recordAuditEvent({
      tenant_id: id,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_TENANT_CREATED',
      resource_type: 'tenant',
      resource_id: id,
      details: { name: name.trim(), trial_ends_at: trialEnd },
    });

    res.status(201).json({ data: { id, slug, trial_ends_at: trialEnd } });
  });

  // 8. Time-Bound, Purpose-Bound Support Elevations (TEN-010)
  app.get('/api/v1/admin/support-elevations', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const elevations = db
      .prepare(
        `SELECT se.*, t.name as organisation_name
         FROM support_elevations se
         LEFT JOIN tenants t ON t.id = se.target_organisation_id
         ORDER BY se.created_at DESC LIMIT 50`
      )
      .all();

    res.json({ data: { elevations } });
  });

  app.post('/api/v1/admin/support-elevations', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const { target_organisation_id, reason, purpose, ticket_ref, duration_minutes } = req.body as {
      target_organisation_id: string;
      reason?: string;
      purpose?: string;
      ticket_ref?: string;
      duration_minutes?: number;
    };

    const justification = String(purpose || reason || '').trim();
    if (!target_organisation_id || justification.length < 10) {
      res.status(400).json({
        error: {
          code: 'INVALID_ELEVATION_REQUEST',
          message: 'target_organisation_id and a purpose justification (at least 10 characters) are required (TEN-010).',
        },
      });
      return;
    }

    const org = db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(target_organisation_id) as
      | { id: string; name: string }
      | undefined;
    if (!org) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Target organisation not found.' } });
      return;
    }

    const mins = Math.min(240, Math.max(5, Number(duration_minutes || 30)));
    const id = `elev_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date();
    const isoNow = now.toISOString();
    const expiresAt = new Date(now.getTime() + mins * 60 * 1000).toISOString();
    const storedPurpose = ticket_ref?.trim() ? `[${ticket_ref.trim()}] ${justification}` : justification;

    db.prepare(
      `INSERT INTO support_elevations (id, actor_user_id, target_organisation_id, purpose, approved_by, starts_at, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    ).run(id, admin.userId, org.id, storedPurpose, admin.userId, isoNow, expiresAt, isoNow);

    recordAuditEvent({
      tenant_id: org.id,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_SUPPORT_ELEVATION_GRANTED',
      resource_type: 'support_elevation',
      resource_id: id,
      details: { purpose: storedPurpose, ticket_ref: ticket_ref || null, starts_at: isoNow, expires_at: expiresAt, duration_minutes: mins },
    });

    res.status(201).json({ data: { id, target_organisation_id: org.id, purpose: storedPurpose, starts_at: isoNow, expires_at: expiresAt } });
  });

  app.post('/api/v1/admin/support-elevations/:id/revoke', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const elev = db
      .prepare('SELECT id, target_organisation_id FROM support_elevations WHERE id = ?')
      .get(req.params.id) as { id: string; target_organisation_id: string } | undefined;
    if (!elev) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Support elevation record not found.' } });
      return;
    }

    const now = new Date().toISOString();
    db.prepare('UPDATE support_elevations SET revoked_at = ? WHERE id = ?').run(now, elev.id);
    recordAuditEvent({
      tenant_id: elev.target_organisation_id,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_SUPPORT_ELEVATION_REVOKED',
      resource_type: 'support_elevation',
      resource_id: elev.id,
      details: { revoked_at: now },
    });

    res.json({ data: { ok: true, id: elev.id, revoked_at: now } });
  });

  // 9. Entitlement Overrides (BILL-009 / Section 9.5)
  app.get('/api/v1/admin/entitlement-overrides', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const overrides = db
      .prepare('SELECT * FROM entitlement_overrides ORDER BY created_at DESC LIMIT 50')
      .all()
      .map((row: Record<string, unknown>) => ({
        ...row,
        enabled: Boolean(row.enabled),
      }));

    res.json({ data: { overrides } });
  });

  app.post('/api/v1/admin/entitlement-overrides', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const { scope_type, scope_id, feature_key, enabled, limit_value, ends_at, reason } = req.body as {
      scope_type: 'ORGANISATION' | 'CUSTOMER';
      scope_id: string;
      feature_key: string;
      enabled?: boolean;
      limit_value?: number | null;
      ends_at?: string | null;
      reason: string;
    };

    if (!['ORGANISATION', 'CUSTOMER'].includes(scope_type) || !scope_id || !feature_key?.trim() || !reason?.trim()) {
      res.status(400).json({
        error: {
          code: 'INVALID_OVERRIDE',
          message: 'scope_type (ORGANISATION|CUSTOMER), scope_id, feature_key, and reason are required.',
        },
      });
      return;
    }

    const id = `ov_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const enabledInt = typeof enabled === 'boolean' ? (enabled ? 1 : 0) : 1;

    db.prepare(
      `INSERT INTO entitlement_overrides (
        id, scope_type, scope_id, feature_key, enabled, limit_value, starts_at, ends_at, reason, approved_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      scope_type,
      scope_id,
      feature_key.trim(),
      enabledInt,
      typeof limit_value === 'number' ? limit_value : null,
      now,
      ends_at || null,
      reason.trim(),
      admin.userId,
      now
    );

    recordAuditEvent({
      tenant_id: scope_type === 'ORGANISATION' ? scope_id : admin.tenantId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_ENTITLEMENT_OVERRIDE_CREATED',
      resource_type: 'entitlement_override',
      resource_id: id,
      details: { scope_type, scope_id, feature_key: feature_key.trim(), enabled: Boolean(enabledInt), limit_value, ends_at, reason: reason.trim() },
    });

    res.status(201).json({ data: { id, scope_type, scope_id, feature_key: feature_key.trim(), enabled: Boolean(enabledInt) } });
  });

  // 10. Automated Subscription Lifecycle & Outbox Sweep Control
  app.get('/api/v1/admin/lifecycle/runs', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    const runs = db
      .prepare('SELECT * FROM subscription_lifecycle_runs ORDER BY started_at DESC LIMIT 30')
      .all();
    res.json({ data: { runs } });
  });

  app.post('/api/v1/admin/lifecycle/run', async (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    const summary = runSubscriptionLifecycleSweep('admin_manual');
    const outbox = await consumeOutboxBatch();
    res.json({ data: { ...summary, outbox_dispatched: outbox.published, outbox } });
  });

  // 11. Sendchamp Multi-Channel Messaging Operations (SMS, Email, WhatsApp, OTP Verification)
  app.get('/api/v1/admin/messaging/overview', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const stats = db
      .prepare(
        `SELECT channel, status, COUNT(*) as count
         FROM messaging_deliveries
         GROUP BY channel, status
         ORDER BY channel ASC`
      )
      .all() as Array<{ channel: string; status: string; count: number }>;

    const deliveries = listMessagingDeliveries({ limit: 50 });

    res.json({
      data: {
        provider: getSendchampStatusSummary(),
        stats,
        deliveries,
      },
    });
  });

  app.post('/api/v1/admin/messaging/send', async (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const body = req.body as {
      action: 'sms' | 'email' | 'whatsapp_text' | 'whatsapp_template' | 'otp_create' | 'otp_confirm';
      to?: string | string[];
      recipient?: string;
      recipient_name?: string;
      subject?: string;
      message?: string;
      route?: SendchampSmsRoute;
      sender_name?: string;
      template_code?: string;
      custom_data?: Record<string, unknown>;
      otp_channel?: SendchampOtpChannel;
      token_length?: number;
      expiration_minutes?: number;
      verification_code?: string;
      verification_reference?: string;
    };

    const ctx = {
      tenantId: admin.tenantId,
      actorUserId: admin.userId,
      relatedResourceType: 'admin_messaging',
      relatedResourceId: body.action || 'unknown',
    };

    try {
      let result;
      if (body.action === 'sms') {
        result = await sendSms(
          { to: body.to || body.recipient || '', message: body.message || '', senderName: body.sender_name, route: body.route },
          ctx
        );
      } else if (body.action === 'email') {
        const emailAddr = typeof body.to === 'string' ? body.to : body.recipient || '';
        result = await sendEmail(
          {
            to: { email: emailAddr, name: body.recipient_name || emailAddr },
            subject: body.subject || 'Solar Performance Intelligence Notification',
            body: buildTransactionalEmailHtml({
              heading: body.subject || 'Solar Performance Intelligence Notification',
              greeting: body.recipient_name ? `Hello ${body.recipient_name},` : undefined,
              bodyParagraphs: (body.message || '').split(/\n+/).filter(Boolean),
            }),
            bodyType: 'text/html',
          },
          ctx
        );
      } else if (body.action === 'whatsapp_text') {
        result = await sendWhatsAppText(
          { recipient: body.recipient || (typeof body.to === 'string' ? body.to : ''), message: body.message || '' },
          ctx
        );
      } else if (body.action === 'whatsapp_template') {
        result = await sendWhatsAppTemplate(
          {
            recipient: body.recipient || (typeof body.to === 'string' ? body.to : ''),
            templateCode: body.template_code || '',
            customData: body.custom_data,
          },
          ctx
        );
      } else if (body.action === 'otp_create') {
        const otpChannel: SendchampOtpChannel = body.otp_channel || 'sms';
        const target = body.recipient || (typeof body.to === 'string' ? body.to : '');
        result = await createOtpVerification(
          {
            channel: otpChannel,
            customerMobileNumber: otpChannel === 'email' ? undefined : target,
            customerEmailAddress: otpChannel === 'email' ? target : undefined,
            tokenType: 'numeric',
            tokenLength: body.token_length ?? 6,
            expirationMinutes: body.expiration_minutes ?? 10,
          },
          ctx
        );
      } else if (body.action === 'otp_confirm') {
        result = await confirmOtpVerification(
          {
            verificationCode: body.verification_code || '',
            verificationReference: body.verification_reference || '',
          },
          ctx
        );
      } else {
        res.status(400).json({
          error: {
            code: 'INVALID_ACTION',
            message: 'action must be sms, email, whatsapp_text, whatsapp_template, otp_create, or otp_confirm.',
          },
        });
        return;
      }

      recordAuditEvent({
        tenant_id: admin.tenantId,
        actor_user_id: admin.userId,
        actor_role: 'platform_admin',
        action: 'SUPERADMIN_SENDCHAMP_DISPATCH',
        resource_type: 'messaging_delivery',
        resource_id: result.deliveryId,
        details: {
          channel: body.action,
          endpoint: result.endpoint,
          status: result.status,
          provider_reference: result.providerReference,
        },
      });

      res.status(result.ok ? 200 : result.status === 'SIMULATED_UNCONFIGURED' ? 503 : 502).json({ data: result });
    } catch (err) {
      res.status(400).json({
        error: {
          code: 'INVALID_SENDCHAMP_REQUEST',
          message: err instanceof Error ? err.message : 'Invalid Sendchamp dispatch payload.',
        },
      });
    }
  });

  // 12. Payment Service Providers Status & Stats (Paystack & OPay)
  app.get('/api/v1/admin/payments/providers', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const txStats = db
      .prepare(
        `SELECT provider, status, COUNT(*) as count, COALESCE(SUM(amount_minor), 0) as total_minor
         FROM payment_transactions
         GROUP BY provider, status
         ORDER BY provider ASC`
      )
      .all();

    res.json({
      data: {
        ...getPaymentProvidersStatus(getAppBaseUrl(req)),
        transaction_stats: txStats,
      },
    });
  });

  // 13. VAPID Web Push & GO54 Custom Domain DNS / Edge TLS Infrastructure Status
  app.get('/api/v1/admin/infrastructure/status', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const domainCounts = db
      .prepare(
        `SELECT td.verification_status, COALESCE(dtc.tls_status, 'NOT_PROVISIONED') as tls_status, COUNT(*) as count
         FROM tenant_domains td
         LEFT JOIN domain_tls_certificates dtc ON dtc.domain_id = td.id
         GROUP BY td.verification_status, COALESCE(dtc.tls_status, 'NOT_PROVISIONED')`
      )
      .all();

    res.json({
      data: {
        web_push: getWebPushHealthStats(),
        go54_domains: {
          ...getGo54StatusSummary(),
          domain_stats: domainCounts,
        },
        mqtt_broker: getMqttBrokerStatus(),
        inverter_cloud_poller: getCloudPollerStatus(),
      },
    });
  });

  app.post('/api/v1/admin/telemetry/poll-due', async (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    const summary = await pollDueIntegrations();
    recordAuditEvent({
      tenant_id: admin.tenantId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_INVERTER_CLOUD_POLL_TRIGGERED',
      resource_type: 'telemetry_poller',
      resource_id: 'due_batch',
      details: {
        scanned: summary.scanned,
        due: summary.due,
        ingested: summary.ingested,
        unconfigured: summary.unconfigured,
        failed: summary.failed,
      },
    });
    res.json({ data: summary });
  });

  app.post('/api/v1/admin/mqtt/reconnect', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    const result = reconnectMqttBroker();
    recordAuditEvent({
      tenant_id: admin.tenantId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_MQTT_BROKER_RECONNECT',
      resource_type: 'mqtt_broker',
      resource_id: 'client',
      details: { started: result.started, state: result.status.connection_state },
    });
    res.json({ data: result });
  });

  // 14. Transactional Outbox Consumer & Signed Webhook Fanout Control
  app.get('/api/v1/admin/outbox', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    res.json({ data: getOutboxStats() });
  });

  app.post('/api/v1/admin/outbox/dispatch', async (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    const summary = await consumeOutboxBatch();
    recordAuditEvent({
      tenant_id: admin.tenantId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'SUPERADMIN_OUTBOX_BATCH_DISPATCHED',
      resource_type: 'outbox',
      resource_id: 'batch',
      details: summary as unknown as Record<string, unknown>,
    });
    res.json({ data: summary });
  });

  app.post('/api/v1/admin/outbox/webhooks', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const { scope_type, scope_id, target_url, signing_secret, event_filters } = req.body as {
      scope_type?: 'PLATFORM' | 'ORGANISATION';
      scope_id?: string;
      target_url?: string;
      signing_secret?: string;
      event_filters?: string[];
    };

    try {
      const created = registerWebhookEndpoint({
        scopeType: scope_type === 'ORGANISATION' ? 'ORGANISATION' : 'PLATFORM',
        scopeId: scope_type === 'ORGANISATION' ? scope_id || admin.tenantId : 'platform',
        targetUrl: target_url || '',
        signingSecret: signing_secret,
        eventFilters: event_filters,
        createdBy: admin.userId,
      });

      recordAuditEvent({
        tenant_id: admin.tenantId,
        actor_user_id: admin.userId,
        actor_role: 'platform_admin',
        action: 'SUPERADMIN_OUTBOX_WEBHOOK_REGISTERED',
        resource_type: 'webhook_endpoint',
        resource_id: created.id,
        details: { target_url: created.target_url, event_filters: created.event_filters },
      });

      res.status(201).json({ data: created });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid webhook endpoint configuration.';
      res.status(400).json({ error: { code: msg.split(':')[0] || 'INVALID_WEBHOOK_URL', message: msg } });
    }
  });

  // 15. OD-01..OD-08 Governance Policies, NDPA/GDPR Privacy Execution & Retention Purge
  app.get('/api/v1/admin/governance/status', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    res.json({
      data: {
        ...listGovernancePolicies(getAppBaseUrl(req)),
        outbox: getOutboxStats(),
        demo_data: getDemoDataStatus(),
      },
    });
  });

  app.patch('/api/v1/admin/governance/policies/:key', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const patch = (req.body as { config?: Record<string, unknown> }).config;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      res.status(400).json({ error: { code: 'INVALID_POLICY_PATCH', message: 'Provide a config object patch.' } });
      return;
    }

    try {
      const updated = updateGovernancePolicy({
        policyKey: req.params.key,
        configPatch: patch,
        actorUserId: admin.userId,
        tenantId: admin.tenantId,
      });
      res.json({ data: updated });
    } catch (err) {
      res.status(404).json({
        error: { code: 'POLICY_NOT_FOUND', message: err instanceof Error ? err.message : 'Governance policy not found.' },
      });
    }
  });

  app.post('/api/v1/admin/privacy/erasure-requests/:id/execute', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    try {
      const result = executePrivacyErasureRequest({
        requestId: req.params.id,
        actorUserId: admin.userId,
      });
      recordAuditEvent({
        tenant_id: admin.tenantId,
        actor_user_id: admin.userId,
        actor_role: 'platform_admin',
        action: 'NDPA_GDPR_ERASURE_EXECUTED',
        resource_type: 'privacy_request',
        resource_id: req.params.id,
        details: result as unknown as Record<string, unknown>,
      });
      res.json({ data: result });
    } catch (err) {
      res.status(404).json({
        error: { code: 'PRIVACY_REQUEST_NOT_FOUND', message: err instanceof Error ? err.message : 'Erasure request not found.' },
      });
    }
  });

  app.post('/api/v1/admin/privacy/retention-purge', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;
    const result = runDataRetentionPurge('admin_manual');
    recordAuditEvent({
      tenant_id: admin.tenantId,
      actor_user_id: admin.userId,
      actor_role: 'platform_admin',
      action: 'NDPA_GDPR_RETENTION_PURGE_RUN',
      resource_type: 'retention_purge',
      resource_id: result.run_id,
      details: result as unknown as Record<string, unknown>,
    });
    res.json({ data: result });
  });

  // 16. Demo Seed Data Separation & Explicit Production Purge
  app.post('/api/v1/admin/demo-data/purge', (req, res) => {
    const admin = requirePlatformAdmin(req, res);
    if (!admin) return;

    const confirm = String((req.body as { confirm?: string }).confirm || '');
    if (confirm !== 'PURGE_DEMO_DATA') {
      res.status(400).json({
        error: {
          code: 'CONFIRMATION_REQUIRED',
          message: 'Pass { "confirm": "PURGE_DEMO_DATA" } to confirm removal of seeded demonstration tenants and fleets.',
        },
      });
      return;
    }

    const result = purgeDemoSeedData(admin.userId);
    res.json({ data: result });
  });
}
