import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Building2,
  CheckCircle2,
  CreditCard,
  Globe,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Smartphone,
  Users,
} from 'lucide-react';
import { apiFetch } from '../api';
import type { PlatformUserProfile, TenantUser, UserRole } from '../types';

interface SuperAdminViewProps {
  activeUser: TenantUser | null;
  authenticatedProfile: PlatformUserProfile | null;
  onSwitchContext: (tenantId: string, userId?: string) => Promise<void>;
  onRefreshContext: () => Promise<void>;
}

type AdminSubTab = 'overview' | 'tenants' | 'users' | 'billing' | 'safety';

interface AdminOverviewData {
  actor: {
    userId: string;
    name: string;
    tenantId: string;
    role: UserRole;
    authMode: 'session' | 'header_context';
  };
  kpis: {
    total_tenants: number;
    active_organisations: number;
    suspended_organisations: number;
    total_installations: number;
    total_capacity_kwp: number;
    total_platform_users: number;
    active_sessions: number;
    open_support_cases: number;
    safety_flagged_cases: number;
    pending_shadow_approvals: number;
    pending_knowledge_docs: number;
    approved_knowledge_docs: number;
    active_paid_subscriptions: number;
    trialing_subscriptions: number;
    mrr_minor_ngn: number;
    verified_custom_domains: number;
    pwa_install_events: number;
  };
}

interface AdminTenantRow {
  id: string;
  name: string;
  slug: string;
  primary_region: string;
  shadow_mode: boolean;
  autonomy_max_level: 'L0' | 'L1';
  support_email: string;
  support_phone: string;
  created_at: string;
  legal_name?: string;
  display_name?: string;
  onboarding_stage?: string;
  org_status: 'ACTIVE' | 'SUSPENDED';
  currency?: string;
  timezone?: string;
  service_regions?: string;
  installation_count: number;
  capacity_kwp: number;
  staff_count: number;
  case_count: number;
  verified_domains: number;
  subscription_id?: string | null;
  subscription_status?: string | null;
  trial_ends_at?: string | null;
  plan_name?: string | null;
  plan_key?: string | null;
}

interface AdminUserRow {
  id: string;
  display_name: string;
  status: 'ACTIVE' | 'SUSPENDED';
  account_purpose: string;
  country_code: string;
  timezone: string;
  created_at: string;
  contacts: Array<{ contact_type: string; contact_value_normalized: string; verification_status: string }>;
  identities: Array<{ provider: string; verified_at: string | null }>;
  memberships: Array<{ id: string; organisation_id: string; organisation_name: string; role_key: UserRole; status: string }>;
  active_sessions: number;
}

interface AdminSubscriptionRow {
  id: string;
  scope_type: 'ORGANISATION' | 'CUSTOMER';
  scope_id: string;
  scope_label: string;
  plan_id: string;
  plan_name: string;
  plan_key: string;
  price_minor: number;
  currency: string;
  billing_period: string;
  status: string;
  trial_ends_at: string | null;
  current_period_end: string;
  cancel_at_period_end: boolean;
}

interface AdminPlanRow {
  id: string;
  scope_type: 'ORGANISATION' | 'CUSTOMER';
  plan_key: string;
  name: string;
  target_audience: string;
  billing_period: string;
  currency: string;
  price_minor: number;
  version: number;
  active: boolean;
  features: Array<{ feature_key: string; label: string; limit_value: number | null; limit_unit: string }>;
}

interface AdminInvoiceRow {
  id: string;
  invoice_number?: string;
  subscription_id: string;
  amount_minor: number;
  currency: string;
  status: string;
  due_at: string;
  paid_at: string | null;
}

interface AdminBillingEventRow {
  id: string;
  provider: string;
  provider_event_id: string;
  event_type: string;
  signature_verified: number;
  received_at: string;
  processing_status: string;
}

interface AdminDomainRow {
  id: string;
  organisation_id: string;
  organisation_name: string;
  hostname: string;
  verification_method: string;
  verification_status: 'VERIFIED' | 'PENDING' | 'REVOKED';
  ssl_status: string;
  verified_at: string | null;
  brand_name: string | null;
  theme_color: string | null;
}

interface AdminPwaEventRow {
  id: string;
  user_id: string | null;
  organisation_id: string | null;
  origin: string;
  platform: string;
  browser: string;
  outcome: string;
  occurred_at: string;
}

interface AdminAuditRow {
  id: string;
  tenant_id: string;
  tenant_name: string;
  actor_user_id: string;
  actor_role: UserRole;
  action: string;
  resource_type: string;
  resource_id: string;
  details: Record<string, unknown>;
  created_at: string;
}

interface AdminSafetyRunRow {
  id: string;
  case_id: string;
  tenant_id: string;
  tenant_name: string;
  installation_id: string;
  triage_category: string;
  safety_triggered: number;
  safety_reason: string | null;
  intervention_level: string;
  approval_status: string;
  created_at: string;
}

interface AdminKnowledgeRow {
  id: string;
  title: string;
  version: string;
  visibility: string;
  status: 'pending_review' | 'approved' | 'rejected' | 'quarantined' | 'superseded';
  owner_tenant_id: string;
  uploaded_by_name: string;
  source_attribution: string;
  created_at: string;
  manufacturer: string;
  model_number: string;
}

const ALL_ROLES: UserRole[] = [
  'platform_admin',
  'knowledge_curator',
  'installer_principal',
  'support_agent',
  'technician',
  'customer',
  'contributor',
];

function formatNairaFromMinor(minor: number): string {
  return `₦${Math.round(minor / 100).toLocaleString('en-NG')}`;
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

export const SuperAdminView: React.FC<SuperAdminViewProps> = ({
  activeUser,
  authenticatedProfile,
  onSwitchContext,
  onRefreshContext,
}) => {
  const [subTab, setSubTab] = useState<AdminSubTab>('overview');
  const [loading, setLoading] = useState<boolean>(true);
  const [accessDenied, setAccessDenied] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [overview, setOverview] = useState<AdminOverviewData | null>(null);
  const [tenants, setTenants] = useState<AdminTenantRow[]>([]);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [subscriptions, setSubscriptions] = useState<AdminSubscriptionRow[]>([]);
  const [plans, setPlans] = useState<AdminPlanRow[]>([]);
  const [invoices, setInvoices] = useState<AdminInvoiceRow[]>([]);
  const [billingEvents, setBillingEvents] = useState<AdminBillingEventRow[]>([]);
  const [domains, setDomains] = useState<AdminDomainRow[]>([]);
  const [pwaEvents, setPwaEvents] = useState<AdminPwaEventRow[]>([]);
  const [auditEvents, setAuditEvents] = useState<AdminAuditRow[]>([]);
  const [safetyRuns, setSafetyRuns] = useState<AdminSafetyRunRow[]>([]);
  const [knowledgeDocs, setKnowledgeDocs] = useState<AdminKnowledgeRow[]>([]);

  // Filters & drafts
  const [tenantSearch, setTenantSearch] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [showCreateTenant, setShowCreateTenant] = useState(false);
  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgRegion, setNewOrgRegion] = useState('Nigeria');
  const [newOrgEmail, setNewOrgEmail] = useState('');
  const [newOrgPhone, setNewOrgPhone] = useState('+234 800 000 0000');
  const [newOrgShadow, setNewOrgShadow] = useState(true);
  const [planPriceDrafts, setPlanPriceDrafts] = useState<Record<string, string>>({});
  const [reviewReasons, setReviewReasons] = useState<Record<string, string>>({});

  const loadAllAdminData = useCallback(async () => {
    setLoading(true);
    setAccessDenied(null);
    setBannerError(null);
    try {
      const ov = await apiFetch<{ data: AdminOverviewData }>('/api/v1/admin/overview');
      setOverview(ov.data);

      const [tRes, uRes, bRes, dRes, sRes] = await Promise.all([
        apiFetch<{ data: { tenants: AdminTenantRow[] } }>('/api/v1/admin/tenants'),
        apiFetch<{ data: { users: AdminUserRow[] } }>('/api/v1/admin/users'),
        apiFetch<{
          data: {
            subscriptions: AdminSubscriptionRow[];
            plans: AdminPlanRow[];
            invoices: AdminInvoiceRow[];
            billing_events: AdminBillingEventRow[];
          };
        }>('/api/v1/admin/subscriptions'),
        apiFetch<{ data: { domains: AdminDomainRow[]; install_events: AdminPwaEventRow[] } }>('/api/v1/admin/domains-pwa'),
        apiFetch<{
          data: {
            audit_events: AdminAuditRow[];
            safety_runs: AdminSafetyRunRow[];
            knowledge_docs: AdminKnowledgeRow[];
          };
        }>('/api/v1/admin/audit-safety'),
      ]);

      setTenants(tRes.data.tenants);
      setUsers(uRes.data.users);
      setSubscriptions(bRes.data.subscriptions);
      setPlans(bRes.data.plans);
      setInvoices(bRes.data.invoices);
      setBillingEvents(bRes.data.billing_events);
      const priceDrafts: Record<string, string> = {};
      for (const p of bRes.data.plans) {
        priceDrafts[p.id] = String(Math.round(p.price_minor / 100));
      }
      setPlanPriceDrafts(priceDrafts);
      setDomains(dRes.data.domains);
      setPwaEvents(dRes.data.install_events);
      setAuditEvents(sRes.data.audit_events);
      setSafetyRuns(sRes.data.safety_runs);
      setKnowledgeDocs(sRes.data.knowledge_docs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load Super Admin Portal.';
      if (msg.toLowerCase().includes('platform_admin') || msg.toLowerCase().includes('restricted') || msg.toLowerCase().includes('sign in')) {
        setAccessDenied(msg);
      } else {
        setBannerError(msg);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAllAdminData();
  }, [loadAllAdminData, activeUser?.id, authenticatedProfile?.user.id]);

  const notify = (msg: string) => {
    setBannerSuccess(msg);
    setBannerError(null);
  };

  const handleSwitchToPlatformAdmin = async () => {
    setBusyKey('switch-admin');
    try {
      await onSwitchContext('tenant-helios-ng', 'usr-helios-admin');
      await loadAllAdminData();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to switch to Platform Admin persona.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateTenant = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyKey('create-tenant');
    setBannerError(null);
    try {
      const res = await apiFetch<{ data: { id: string; slug: string; trial_ends_at: string } }>('/api/v1/admin/tenants', {
        method: 'POST',
        body: JSON.stringify({
          name: newOrgName,
          primary_region: newOrgRegion,
          support_email: newOrgEmail,
          support_phone: newOrgPhone,
          shadow_mode: newOrgShadow,
        }),
      });
      setNewOrgName('');
      setNewOrgEmail('');
      setShowCreateTenant(false);
      notify(`Provisioned organisation "${res.data.slug}" with a 14-day trial ending ${formatDateShort(res.data.trial_ends_at)}.`);
      await Promise.all([loadAllAdminData(), onRefreshContext()]);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to provision tenant.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdateTenantPolicy = async (
    orgId: string,
    payload: { org_status?: 'ACTIVE' | 'SUSPENDED'; shadow_mode?: boolean; autonomy_max_level?: 'L0' | 'L1' }
  ) => {
    setBusyKey(`tenant-${orgId}`);
    setBannerError(null);
    try {
      await apiFetch(`/api/v1/admin/tenants/${orgId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      notify(`Updated governance policy for ${orgId}.`);
      await Promise.all([loadAllAdminData(), onRefreshContext()]);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Tenant policy update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdateUser = async (
    userId: string,
    payload: { status?: 'ACTIVE' | 'SUSPENDED'; membership_id?: string; role_key?: UserRole }
  ) => {
    setBusyKey(`user-${userId}`);
    setBannerError(null);
    try {
      await apiFetch(`/api/v1/admin/users/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      notify(
        payload.status
          ? `User ${userId} set to ${payload.status}.`
          : `Updated RBAC membership role to ${payload.role_key}.`
      );
      await loadAllAdminData();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'User update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdateSubscription = async (
    subId: string,
    payload: { status?: string; extend_trial_days?: number }
  ) => {
    setBusyKey(`sub-${subId}`);
    setBannerError(null);
    try {
      await apiFetch(`/api/v1/admin/subscriptions/${subId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      notify(
        payload.extend_trial_days
          ? `Extended trial by ${payload.extend_trial_days} days on subscription ${subId}.`
          : `Subscription ${subId} updated to ${payload.status}.`
      );
      await loadAllAdminData();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Subscription update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdatePlan = async (planId: string, payload: { price_minor?: number; active?: boolean }) => {
    setBusyKey(`plan-${planId}`);
    setBannerError(null);
    try {
      await apiFetch(`/api/v1/admin/plans/${planId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      notify(`Updated plan catalog entry ${planId}.`);
      await loadAllAdminData();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Plan update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDomainStatus = async (domainId: string, verification_status: 'VERIFIED' | 'PENDING' | 'REVOKED') => {
    setBusyKey(`dom-${domainId}`);
    setBannerError(null);
    try {
      await apiFetch(`/api/v1/admin/domains/${domainId}/status`, {
        method: 'POST',
        body: JSON.stringify({ verification_status }),
      });
      notify(`Domain ${domainId} marked ${verification_status}.`);
      await loadAllAdminData();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Domain update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleReviewKnowledge = async (docId: string, status: 'approved' | 'quarantined' | 'rejected') => {
    setBusyKey(`doc-${docId}`);
    setBannerError(null);
    try {
      await apiFetch(`/api/v1/admin/knowledge/${docId}/review`, {
        method: 'POST',
        body: JSON.stringify({
          status,
          reason: reviewReasons[docId] || `Platform curation action: ${status}`,
        }),
      });
      notify(`Document ${docId} marked ${status}.`);
      await loadAllAdminData();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Knowledge review failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const filteredTenants = useMemo(() => {
    const q = tenantSearch.trim().toLowerCase();
    if (!q) return tenants;
    return tenants.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        t.primary_region.toLowerCase().includes(q) ||
        t.support_email.toLowerCase().includes(q)
    );
  }, [tenants, tenantSearch]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return users.filter((u) => {
      const matchesRole =
        roleFilter === 'all' || u.memberships.some((m) => m.role_key === roleFilter);
      if (!matchesRole) return false;
      if (!q) return true;
      return (
        u.display_name.toLowerCase().includes(q) ||
        u.id.toLowerCase().includes(q) ||
        u.contacts.some((c) => c.contact_value_normalized.toLowerCase().includes(q))
      );
    });
  }, [users, userSearch, roleFilter]);

  if (accessDenied) {
    const hasNonAdminCookie =
      authenticatedProfile &&
      !authenticatedProfile.memberships.some(
        (m) => m.role_key === 'platform_admin' && m.status === 'ACTIVE'
      );

    return (
      <div className="max-w-2xl mx-auto mt-8 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
        <div className="flex items-start gap-3">
          <div className="p-2.5 bg-slate-100 border border-slate-200 rounded-md text-slate-700 shrink-0">
            <Lock className="w-5 h-5" />
          </div>
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-slate-900 font-display">
              Super Admin Access Restricted
            </h2>
            <p className="text-sm text-slate-600">{accessDenied}</p>
          </div>
        </div>

        <div className="p-4 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-700 space-y-2">
          <div className="font-semibold text-slate-900">Active Operator Context</div>
          <div>
            {authenticatedProfile ? (
              <span>
                Authenticated session: <span className="font-mono font-semibold">{authenticatedProfile.user.display_name}</span>{' '}
                (cookie session enforces server-side RBAC; header escalation is blocked).
              </span>
            ) : (
              <span>
                Workspace persona: <span className="font-mono font-semibold">{activeUser?.name || 'None'}</span> ·{' '}
                role <span className="font-mono">{activeUser?.role || 'unknown'}</span>
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {!hasNonAdminCookie && (
            <button
              type="button"
              onClick={handleSwitchToPlatformAdmin}
              disabled={busyKey === 'switch-admin'}
              className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {busyKey === 'switch-admin'
                ? 'Switching Persona...'
                : 'Switch to Platform Admin Persona (Kemi Balogun)'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadAllAdminData()}
            className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            Re-check Authorization
          </button>
        </div>
      </div>
    );
  }

  const subTabs: Array<{ id: AdminSubTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'overview', label: 'Platform Overview', icon: Activity },
    { id: 'tenants', label: 'Tenants & Provisioning', icon: Building2 },
    { id: 'users', label: 'Users & RBAC', icon: Users },
    { id: 'billing', label: 'Billing & Plans', icon: CreditCard },
    { id: 'safety', label: 'Safety, Knowledge & PWA', icon: ShieldAlert },
  ];

  return (
    <div className="space-y-6">
      {/* Portal Header */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-bold tracking-tight text-slate-900 font-display">
              Super Admin Control Plane
            </h1>
            <span className="px-2 py-0.5 text-[11px] font-mono font-medium bg-slate-100 text-slate-700 border border-slate-200 rounded">
              platform_admin
            </span>
          </div>
          <p className="text-xs text-slate-600 mt-1">
            Cross-tenant organisation governance, global RBAC directory, subscription overrides, shared knowledge review, and PWA telemetry.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          {overview && (
            <div className="text-xs text-slate-600 font-mono">
              Operator: <span className="font-semibold text-slate-900">{overview.actor.name}</span> ({overview.actor.authMode})
            </div>
          )}
          <button
            type="button"
            onClick={() => void loadAllAdminData()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh Telemetry</span>
          </button>
        </div>
      </div>

      {/* Sub-tab Navigation */}
      <div className="flex items-center gap-1.5 overflow-x-auto border-b border-slate-200 pb-2">
        {subTabs.map((t) => {
          const Icon = t.icon;
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-slate-900 text-white'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {bannerError && (
        <div className="p-3.5 bg-red-50 border border-red-200 rounded-md text-xs text-red-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{bannerError}</span>
          </div>
          <button type="button" onClick={() => setBannerError(null)} className="text-red-700 underline text-[11px]">
            Dismiss
          </button>
        </div>
      )}

      {bannerSuccess && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-md text-xs text-emerald-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{bannerSuccess}</span>
          </div>
          <button type="button" onClick={() => setBannerSuccess(null)} className="text-emerald-700 underline text-[11px]">
            Dismiss
          </button>
        </div>
      )}

      {/* TAB 1: PLATFORM OVERVIEW */}
      {subTab === 'overview' && overview && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs font-medium text-slate-500">Organisations (Active / Suspended)</div>
              <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900">
                {overview.kpis.active_organisations}{' '}
                <span className="text-sm font-normal text-slate-400">/ {overview.kpis.suspended_organisations} susp.</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-500 font-mono">
                {overview.kpis.total_tenants} total provisioned tenants
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs font-medium text-slate-500">Monitored Fleet Capacity</div>
              <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900">
                {overview.kpis.total_capacity_kwp} kWp
              </div>
              <div className="mt-1 text-[11px] text-slate-500 font-mono">
                {overview.kpis.total_installations} active solar installations
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs font-medium text-slate-500">Platform Users &amp; Sessions</div>
              <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900">
                {overview.kpis.total_platform_users}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 font-mono">
                {overview.kpis.active_sessions} live cookie/bearer sessions
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-xs font-medium text-slate-500">Active Recurring Revenue</div>
              <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-slate-900">
                {formatNairaFromMinor(overview.kpis.mrr_minor_ngn)}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 font-mono">
                {overview.kpis.active_paid_subscriptions} paid · {overview.kpis.trialing_subscriptions} trialing
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              { label: 'Open Support Cases', val: overview.kpis.open_support_cases, tab: 'safety' as AdminSubTab },
              { label: 'Safety Flagged Cases', val: overview.kpis.safety_flagged_cases, tab: 'safety' as AdminSubTab },
              { label: 'Shadow Approvals Due', val: overview.kpis.pending_shadow_approvals, tab: 'safety' as AdminSubTab },
              { label: 'Docs Pending Review', val: overview.kpis.pending_knowledge_docs, tab: 'safety' as AdminSubTab },
              { label: 'Verified Domains', val: overview.kpis.verified_custom_domains, tab: 'safety' as AdminSubTab },
              { label: 'PWA Install Events', val: overview.kpis.pwa_install_events, tab: 'safety' as AdminSubTab },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => setSubTab(item.tab)}
                className="text-left bg-white border border-slate-200 rounded-lg p-3.5 hover:border-slate-300 transition-colors"
              >
                <div className="text-[11px] text-slate-500">{item.label}</div>
                <div className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-900">{item.val}</div>
              </button>
            ))}
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="flex items-center justify-between gap-4 mb-3">
              <h2 className="text-sm font-semibold text-slate-900">Recent Cross-Tenant Audit Events</h2>
              <button
                type="button"
                onClick={() => setSubTab('safety')}
                className="text-xs font-medium text-slate-700 hover:text-slate-900 underline"
              >
                Open Full Governance &amp; Audit Ledger
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3 font-medium">Timestamp</th>
                    <th className="py-2 pr-3 font-medium">Organisation</th>
                    <th className="py-2 pr-3 font-medium">Actor</th>
                    <th className="py-2 pr-3 font-medium">Action</th>
                    <th className="py-2 font-medium">Resource</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {auditEvents.slice(0, 8).map((ev) => (
                    <tr key={ev.id} className="h-9">
                      <td className="py-2 pr-3 font-mono text-slate-500 whitespace-nowrap">{formatDateShort(ev.created_at)}</td>
                      <td className="py-2 pr-3 font-medium text-slate-900 whitespace-nowrap">{ev.tenant_name}</td>
                      <td className="py-2 pr-3 font-mono text-slate-600 whitespace-nowrap">
                        {ev.actor_user_id} ({ev.actor_role})
                      </td>
                      <td className="py-2 pr-3 font-mono text-slate-800 whitespace-nowrap">{ev.action}</td>
                      <td className="py-2 font-mono text-slate-500 whitespace-nowrap">
                        {ev.resource_type}:{ev.resource_id}
                      </td>
                    </tr>
                  ))}
                  {auditEvents.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        No audit events recorded yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: TENANTS & PROVISIONING */}
      {subTab === 'tenants' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px] max-w-md">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={tenantSearch}
                onChange={(e) => setTenantSearch(e.target.value)}
                placeholder="Filter by organisation name, slug, region, or support email..."
                className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-slate-400"
              />
            </div>

            <button
              type="button"
              onClick={() => setShowCreateTenant((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{showCreateTenant ? 'Close Provisioner' : 'Provision New Tenant'}</span>
            </button>
          </div>

          {showCreateTenant && (
            <form
              onSubmit={handleCreateTenant}
              className="bg-white border border-slate-200 rounded-lg p-5 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-3 items-end"
            >
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Organisation Name *</label>
                <input
                  type="text"
                  required
                  value={newOrgName}
                  onChange={(e) => setNewOrgName(e.target.value)}
                  placeholder="SunGrid Energy Partners"
                  className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-md"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Primary Region</label>
                <input
                  type="text"
                  value={newOrgRegion}
                  onChange={(e) => setNewOrgRegion(e.target.value)}
                  className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-md"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Support Email *</label>
                <input
                  type="email"
                  required
                  value={newOrgEmail}
                  onChange={(e) => setNewOrgEmail(e.target.value)}
                  placeholder="noc@sungrid.ng"
                  className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-md"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Support Phone</label>
                <input
                  type="text"
                  value={newOrgPhone}
                  onChange={(e) => setNewOrgPhone(e.target.value)}
                  className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-md"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newOrgShadow}
                    onChange={(e) => setNewOrgShadow(e.target.checked)}
                  />
                  <span>Shadow Mode</span>
                </label>
                <button
                  type="submit"
                  disabled={busyKey === 'create-tenant'}
                  className="px-4 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {busyKey === 'create-tenant' ? 'Provisioning...' : 'Provision + 14d Trial'}
                </button>
              </div>
            </form>
          )}

          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <th className="py-2.5 px-4 font-medium">Organisation</th>
                    <th className="py-2.5 px-3 font-medium">Status</th>
                    <th className="py-2.5 px-3 font-medium">Fleet &amp; Cases</th>
                    <th className="py-2.5 px-3 font-medium">Subscription / Trial</th>
                    <th className="py-2.5 px-3 font-medium">Shadow Mode</th>
                    <th className="py-2.5 px-3 font-medium">Autonomy Cap</th>
                    <th className="py-2.5 px-4 font-medium text-right">Governance Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredTenants.map((t) => {
                    const isSuspended = t.org_status === 'SUSPENDED';
                    return (
                      <tr key={t.id} className="hover:bg-slate-50/70">
                        <td className="py-2.5 px-4">
                          <div className="font-semibold text-slate-900">{t.name}</div>
                          <div className="text-[11px] font-mono text-slate-500">
                            {t.id} · {t.primary_region}
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`inline-block px-2 py-0.5 text-[11px] font-mono font-medium border rounded ${
                              isSuspended
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            }`}
                          >
                            {t.org_status}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                          {t.installation_count} sites · {Math.round(t.capacity_kwp * 10) / 10} kWp · {t.case_count} cases
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <div className="text-slate-900 font-medium">{t.plan_name || 'No active plan'}</div>
                          <div className="text-[11px] font-mono text-slate-500">
                            {t.subscription_status || '—'}
                            {t.trial_ends_at ? ` · ends ${formatDateShort(t.trial_ends_at)}` : ''}
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          <button
                            type="button"
                            disabled={busyKey === `tenant-${t.id}`}
                            onClick={() => void handleUpdateTenantPolicy(t.id, { shadow_mode: !t.shadow_mode })}
                            className={`px-2.5 py-1 text-[11px] font-mono font-medium border rounded whitespace-nowrap shrink-0 ${
                              t.shadow_mode
                                ? 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
                                : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200'
                            }`}
                          >
                            {t.shadow_mode ? 'SHADOW ON' : 'SHADOW OFF'}
                          </button>
                        </td>
                        <td className="py-2.5 px-3">
                          <select
                            aria-label={`Autonomy cap for ${t.name}`}
                            value={t.autonomy_max_level}
                            disabled={busyKey === `tenant-${t.id}`}
                            onChange={(e) =>
                              void handleUpdateTenantPolicy(t.id, {
                                autonomy_max_level: e.target.value as 'L0' | 'L1',
                              })
                            }
                            className="px-2 py-1 text-xs font-mono border border-slate-200 rounded bg-white"
                          >
                            <option value="L0">L0 (Read/Advise)</option>
                            <option value="L1">L1 (Safe Assist)</option>
                          </select>
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            disabled={busyKey === `tenant-${t.id}`}
                            onClick={() =>
                              void handleUpdateTenantPolicy(t.id, {
                                org_status: isSuspended ? 'ACTIVE' : 'SUSPENDED',
                              })
                            }
                            className={`px-2.5 py-1 text-[11px] font-medium border rounded whitespace-nowrap shrink-0 ${
                              isSuspended
                                ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                                : 'bg-white text-red-700 border-red-200 hover:bg-red-50'
                            }`}
                          >
                            {isSuspended ? 'Reactivate Org' : 'Suspend Org'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredTenants.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-500">
                        No organisations match your filter.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: USERS & RBAC */}
      {subTab === 'users' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[240px] max-w-md">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Search users by name, ID, email, or E.164 phone..."
                className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-slate-400"
              />
            </div>

            <select
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value)}
              className="px-3 py-1.5 text-xs border border-slate-200 rounded-md bg-white"
            >
              <option value="all">All RBAC Roles</option>
              {ALL_ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <th className="py-2.5 px-4 font-medium">User</th>
                    <th className="py-2.5 px-3 font-medium">Verified Contacts &amp; Auth</th>
                    <th className="py-2.5 px-3 font-medium">Organisation Memberships (RBAC)</th>
                    <th className="py-2.5 px-3 font-medium">Sessions</th>
                    <th className="py-2.5 px-3 font-medium">Status</th>
                    <th className="py-2.5 px-4 font-medium text-right">Account Control</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredUsers.map((u) => {
                    const isSelf = overview?.actor.userId === u.id;
                    const isSuspended = u.status === 'SUSPENDED';
                    return (
                      <tr key={u.id} className="hover:bg-slate-50/70 align-top">
                        <td className="py-2.5 px-4">
                          <div className="font-semibold text-slate-900">{u.display_name}</div>
                          <div className="text-[11px] font-mono text-slate-500">
                            {u.id} · {u.account_purpose}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 space-y-1">
                          {u.contacts.map((c, idx) => (
                            <div key={idx} className="font-mono text-[11px] text-slate-700">
                              {c.contact_value_normalized}{' '}
                              <span className="text-slate-400">({c.verification_status})</span>
                            </div>
                          ))}
                          <div className="text-[11px] text-slate-500">
                            Providers: {u.identities.map((i) => i.provider).join(', ') || 'seeded'}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 space-y-1.5">
                          {u.memberships.map((m) => (
                            <div key={m.id} className="flex items-center gap-2">
                              <span className="text-slate-800 truncate max-w-[160px]" title={m.organisation_name}>
                                {m.organisation_name}
                              </span>
                              <select
                                aria-label={`Role for ${u.display_name} in ${m.organisation_name}`}
                                value={m.role_key}
                                disabled={busyKey === `user-${u.id}`}
                                onChange={(e) =>
                                  void handleUpdateUser(u.id, {
                                    membership_id: m.id,
                                    role_key: e.target.value as UserRole,
                                  })
                                }
                                className="px-2 py-0.5 text-[11px] font-mono border border-slate-200 rounded bg-white"
                              >
                                {ALL_ROLES.map((r) => (
                                  <option key={r} value={r}>
                                    {r}
                                  </option>
                                ))}
                              </select>
                            </div>
                          ))}
                          {u.memberships.length === 0 && (
                            <span className="text-[11px] text-slate-400">Standalone customer</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">
                          {u.active_sessions}
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`inline-block px-2 py-0.5 text-[11px] font-mono font-medium border rounded ${
                              isSuspended
                                ? 'bg-red-50 text-red-700 border-red-200'
                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            }`}
                          >
                            {u.status}
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            disabled={busyKey === `user-${u.id}` || (isSelf && !isSuspended)}
                            onClick={() =>
                              void handleUpdateUser(u.id, {
                                status: isSuspended ? 'ACTIVE' : 'SUSPENDED',
                              })
                            }
                            title={isSelf ? 'Self-lockout guard prevents suspending active operator' : undefined}
                            className={`px-2.5 py-1 text-[11px] font-medium border rounded whitespace-nowrap shrink-0 disabled:opacity-40 ${
                              isSuspended
                                ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                                : 'bg-white text-red-700 border-red-200 hover:bg-red-50'
                            }`}
                          >
                            {isSelf ? 'Current Admin' : isSuspended ? 'Reactivate' : 'Suspend & Revoke'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredUsers.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-slate-500">
                        No users match your search criteria.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: BILLING & PLANS */}
      {subTab === 'billing' && (
        <div className="space-y-6">
          {/* Cross-Tenant Subscriptions */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">
                Cross-Tenant &amp; Customer Subscriptions ({subscriptions.length})
              </h2>
              <span className="text-[11px] font-mono text-slate-500">
                Trial extensions &amp; lifecycle overrides
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <th className="py-2.5 px-4 font-medium">Subscriber</th>
                    <th className="py-2.5 px-3 font-medium">Scope</th>
                    <th className="py-2.5 px-3 font-medium">Plan &amp; Rate</th>
                    <th className="py-2.5 px-3 font-medium">Lifecycle Status</th>
                    <th className="py-2.5 px-3 font-medium">Period / Trial End</th>
                    <th className="py-2.5 px-4 font-medium text-right">Trial Override</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {subscriptions.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-4">
                        <div className="font-semibold text-slate-900">{s.scope_label}</div>
                        <div className="text-[11px] font-mono text-slate-500">{s.id}</div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-700">{s.scope_type}</td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900">{s.plan_name}</div>
                        <div className="text-[11px] font-mono tabular-nums text-slate-500">
                          {formatNairaFromMinor(s.price_minor)} / {s.billing_period.toLowerCase()}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <select
                          aria-label={`Subscription status for ${s.scope_label}`}
                          value={s.status}
                          disabled={busyKey === `sub-${s.id}`}
                          onChange={(e) => void handleUpdateSubscription(s.id, { status: e.target.value })}
                          className="px-2 py-1 text-[11px] font-mono border border-slate-200 rounded bg-white"
                        >
                          <option value="ACTIVE">ACTIVE</option>
                          <option value="TRIALING">TRIALING</option>
                          <option value="PAST_DUE">PAST_DUE</option>
                          <option value="TRIAL_EXPIRED">TRIAL_EXPIRED</option>
                          <option value="CANCEL_AT_PERIOD_END">CANCEL_AT_PERIOD_END</option>
                        </select>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {formatDateShort(s.trial_ends_at || s.current_period_end)}
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={busyKey === `sub-${s.id}`}
                          onClick={() => void handleUpdateSubscription(s.id, { extend_trial_days: 14 })}
                          className="px-2.5 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-50 whitespace-nowrap shrink-0"
                        >
                          +14d Trial
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Plan Catalog Governance */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Plan Catalog Pricing &amp; Availability</h2>
              <span className="text-[11px] font-mono text-slate-500">Amounts entered in NGN (₦)</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <th className="py-2.5 px-4 font-medium">Plan</th>
                    <th className="py-2.5 px-3 font-medium">Scope</th>
                    <th className="py-2.5 px-3 font-medium">Period</th>
                    <th className="py-2.5 px-3 font-medium">Price (NGN ₦)</th>
                    <th className="py-2.5 px-3 font-medium">Catalog Status</th>
                    <th className="py-2.5 px-4 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {plans.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-4">
                        <div className="font-semibold text-slate-900">{p.name}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {p.plan_key} · v{p.version}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-700">{p.scope_type}</td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-700">{p.billing_period}</td>
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            min={0}
                            step={500}
                            value={planPriceDrafts[p.id] ?? String(Math.round(p.price_minor / 100))}
                            onChange={(e) =>
                              setPlanPriceDrafts((prev) => ({ ...prev, [p.id]: e.target.value }))
                            }
                            className="w-28 px-2 py-1 text-xs font-mono tabular-nums border border-slate-200 rounded"
                          />
                          <button
                            type="button"
                            disabled={busyKey === `plan-${p.id}`}
                            onClick={() => {
                              const naira = Number(planPriceDrafts[p.id]);
                              if (Number.isFinite(naira) && naira >= 0) {
                                void handleUpdatePlan(p.id, { price_minor: Math.round(naira * 100) });
                              }
                            }}
                            className="px-2.5 py-1 text-[11px] font-medium bg-slate-900 text-white rounded hover:bg-slate-800 whitespace-nowrap shrink-0"
                          >
                            Save Rate
                          </button>
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-block px-2 py-0.5 text-[11px] font-mono border rounded ${
                            p.active
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-slate-100 text-slate-600 border-slate-200'
                          }`}
                        >
                          {p.active ? 'ACTIVE' : 'ARCHIVED'}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={busyKey === `plan-${p.id}`}
                          onClick={() => void handleUpdatePlan(p.id, { active: !p.active })}
                          className="px-2.5 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-50 whitespace-nowrap shrink-0"
                        >
                          {p.active ? 'Disable Plan' : 'Enable Plan'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Recent Invoices & Billing Webhooks */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <h3 className="text-xs font-semibold text-slate-900 mb-3">Recent Platform Invoices ({invoices.length})</h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1.5 pr-2 font-medium">Invoice</th>
                      <th className="py-1.5 pr-2 font-medium">Amount</th>
                      <th className="py-1.5 pr-2 font-medium">Status</th>
                      <th className="py-1.5 font-medium">Due</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {invoices.slice(0, 8).map((inv) => (
                      <tr key={inv.id} className="h-8">
                        <td className="py-1.5 pr-2 font-mono text-slate-700">{inv.invoice_number || inv.id}</td>
                        <td className="py-1.5 pr-2 font-mono tabular-nums text-slate-900">
                          {formatNairaFromMinor(inv.amount_minor)}
                        </td>
                        <td className="py-1.5 pr-2 font-mono text-[11px]">{inv.status}</td>
                        <td className="py-1.5 font-mono text-[11px] text-slate-500">{formatDateShort(inv.due_at)}</td>
                      </tr>
                    ))}
                    {invoices.length === 0 && (
                      <tr>
                        <td colSpan={4} className="py-4 text-center text-slate-500">
                          No invoices recorded.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <h3 className="text-xs font-semibold text-slate-900 mb-3">
                Signed Billing Webhook Log ({billingEvents.length})
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1.5 pr-2 font-medium">Provider</th>
                      <th className="py-1.5 pr-2 font-medium">Event</th>
                      <th className="py-1.5 pr-2 font-medium">Signature</th>
                      <th className="py-1.5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {billingEvents.slice(0, 8).map((ev) => (
                      <tr key={ev.id} className="h-8">
                        <td className="py-1.5 pr-2 font-mono text-slate-700">{ev.provider}</td>
                        <td className="py-1.5 pr-2 font-mono text-slate-900">{ev.event_type}</td>
                        <td className="py-1.5 pr-2 font-mono text-[11px]">
                          {ev.signature_verified ? 'HMAC OK' : 'UNVERIFIED'}
                        </td>
                        <td className="py-1.5 font-mono text-[11px] text-slate-600">{ev.processing_status}</td>
                      </tr>
                    ))}
                    {billingEvents.length === 0 && (
                      <tr>
                        <td colSpan={4} className="py-4 text-center text-slate-500">
                          No webhook events ingested yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: SAFETY, KNOWLEDGE & PWA */}
      {subTab === 'safety' && (
        <div className="space-y-6">
          {/* Shared Knowledge Review Queue */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-slate-600" />
              <h2 className="text-sm font-semibold text-slate-900">
                Equipment Knowledge Curation Queue ({knowledgeDocs.length})
              </h2>
            </div>
            <div className="divide-y divide-slate-100">
              {knowledgeDocs.map((doc) => (
                <div key={doc.id} className="p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-slate-900">{doc.title}</span>
                      <span className="px-2 py-0.5 text-[11px] font-mono bg-slate-100 border border-slate-200 rounded">
                        {doc.status}
                      </span>
                      <span className="px-2 py-0.5 text-[11px] font-mono bg-white border border-slate-200 rounded text-slate-600">
                        {doc.visibility}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono">
                      {doc.manufacturer} {doc.model_number} · v{doc.version} · Owner: {doc.owner_tenant_id} · By:{' '}
                      {doc.uploaded_by_name}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <input
                      type="text"
                      value={reviewReasons[doc.id] || ''}
                      onChange={(e) => setReviewReasons((prev) => ({ ...prev, [doc.id]: e.target.value }))}
                      placeholder="Review note..."
                      className="px-2.5 py-1 text-xs border border-slate-200 rounded w-44"
                    />
                    <button
                      type="button"
                      disabled={busyKey === `doc-${doc.id}`}
                      onClick={() => void handleReviewKnowledge(doc.id, 'approved')}
                      className="px-2.5 py-1 text-[11px] font-medium bg-emerald-600 text-white rounded hover:bg-emerald-700 whitespace-nowrap shrink-0"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busyKey === `doc-${doc.id}`}
                      onClick={() => void handleReviewKnowledge(doc.id, 'quarantined')}
                      className="px-2.5 py-1 text-[11px] font-medium bg-amber-50 text-amber-800 border border-amber-200 rounded hover:bg-amber-100 whitespace-nowrap shrink-0"
                    >
                      Quarantine
                    </button>
                    <button
                      type="button"
                      disabled={busyKey === `doc-${doc.id}`}
                      onClick={() => void handleReviewKnowledge(doc.id, 'rejected')}
                      className="px-2.5 py-1 text-[11px] font-medium bg-white text-red-700 border border-red-200 rounded hover:bg-red-50 whitespace-nowrap shrink-0"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))}
              {knowledgeDocs.length === 0 && (
                <div className="p-6 text-center text-xs text-slate-500">No knowledge documents found.</div>
              )}
            </div>
          </div>

          {/* Custom Domains & PWA Install Telemetry */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center gap-2">
                <Globe className="w-4 h-4 text-slate-600" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Origin-Bound Custom Domains ({domains.length})
                </h2>
              </div>
              <div className="divide-y divide-slate-100">
                {domains.map((dom) => (
                  <div key={dom.id} className="p-3.5 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="font-mono font-semibold text-slate-900 truncate">{dom.hostname}</div>
                      <div className="text-[11px] text-slate-500">
                        {dom.organisation_name} · {dom.brand_name || 'Default brand'} ·{' '}
                        <span className="font-mono">{dom.verification_status}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busyKey === `dom-${dom.id}` || dom.verification_status === 'VERIFIED'}
                        onClick={() => void handleDomainStatus(dom.id, 'VERIFIED')}
                        className="px-2.5 py-1 text-[11px] font-medium bg-slate-900 text-white rounded disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        Verify
                      </button>
                      <button
                        type="button"
                        disabled={busyKey === `dom-${dom.id}` || dom.verification_status === 'REVOKED'}
                        onClick={() => void handleDomainStatus(dom.id, 'REVOKED')}
                        className="px-2.5 py-1 text-[11px] font-medium bg-white text-red-700 border border-red-200 rounded disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))}
                {domains.length === 0 && (
                  <div className="p-5 text-center text-xs text-slate-500">No custom tenant domains configured.</div>
                )}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-slate-600" />
                <h2 className="text-sm font-semibold text-slate-900">
                  PWA Origin Install Telemetry ({pwaEvents.length})
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                      <th className="py-2 px-3 font-medium">Origin</th>
                      <th className="py-2 px-3 font-medium">Platform</th>
                      <th className="py-2 px-3 font-medium">Outcome</th>
                      <th className="py-2 px-3 font-medium">Date</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {pwaEvents.slice(0, 8).map((ev) => (
                      <tr key={ev.id} className="h-8">
                        <td className="py-1.5 px-3 font-mono text-slate-800 truncate max-w-[160px]">{ev.origin}</td>
                        <td className="py-1.5 px-3 text-slate-600">{ev.platform} / {ev.browser}</td>
                        <td className="py-1.5 px-3 font-mono text-[11px] text-slate-900">{ev.outcome}</td>
                        <td className="py-1.5 px-3 font-mono text-[11px] text-slate-500">{formatDateShort(ev.occurred_at)}</td>
                      </tr>
                    ))}
                    {pwaEvents.length === 0 && (
                      <tr>
                        <td colSpan={4} className="py-6 text-center text-slate-500">
                          No PWA install events recorded yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Cross-Tenant Safety Runs */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200">
              <h2 className="text-sm font-semibold text-slate-900">
                Cross-Tenant Safety Triggers &amp; Shadow Queue ({safetyRuns.length})
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <th className="py-2 px-4 font-medium">Run / Case</th>
                    <th className="py-2 px-3 font-medium">Organisation</th>
                    <th className="py-2 px-3 font-medium">Triage</th>
                    <th className="py-2 px-3 font-medium">Safety / Reason</th>
                    <th className="py-2 px-3 font-medium">Approval</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {safetyRuns.map((run) => (
                    <tr key={run.id} className="h-9">
                      <td className="py-2 px-4 font-mono text-slate-800">
                        {run.id} <span className="text-slate-400">({run.case_id})</span>
                      </td>
                      <td className="py-2 px-3 text-slate-900">{run.tenant_name}</td>
                      <td className="py-2 px-3 font-mono">{run.triage_category} ({run.intervention_level})</td>
                      <td className="py-2 px-3 text-slate-700">
                        {run.safety_triggered ? run.safety_reason || 'Safety hard-stop triggered' : 'Shadow mode gate'}
                      </td>
                      <td className="py-2 px-3 font-mono text-[11px]">{run.approval_status}</td>
                    </tr>
                  ))}
                  {safetyRuns.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        No safety flags or pending shadow approvals across tenants.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Full Global Audit Ledger */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200">
              <h2 className="text-sm font-semibold text-slate-900">Global Audit Ledger (Latest 60 Events)</h2>
            </div>
            <div className="overflow-x-auto max-h-96">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="py-2 px-4 font-medium">Timestamp</th>
                    <th className="py-2 px-3 font-medium">Tenant</th>
                    <th className="py-2 px-3 font-medium">Actor</th>
                    <th className="py-2 px-3 font-medium">Action</th>
                    <th className="py-2 px-4 font-medium">Resource</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {auditEvents.map((ev) => (
                    <tr key={ev.id} className="h-8">
                      <td className="py-1.5 px-4 font-mono text-slate-500 whitespace-nowrap">{ev.created_at}</td>
                      <td className="py-1.5 px-3 text-slate-900 whitespace-nowrap">{ev.tenant_name}</td>
                      <td className="py-1.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                        {ev.actor_user_id} · {ev.actor_role}
                      </td>
                      <td className="py-1.5 px-3 font-mono text-slate-900 whitespace-nowrap">{ev.action}</td>
                      <td className="py-1.5 px-4 font-mono text-slate-500 whitespace-nowrap">
                        {ev.resource_type}:{ev.resource_id}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
