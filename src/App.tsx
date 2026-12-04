import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bot,
  Cpu,
  BookOpen,
  Wrench,
  ShieldCheck,
  Radio,
  CalendarCheck,
  TrendingUp,
  UserCheck,
  CreditCard,
  Smartphone,
  Home,
  Menu,
  X,
  ShieldAlert,
} from 'lucide-react';
import { apiFetch, setApiSession } from './api';
import { PerformanceIntelligenceView } from './components/PerformanceIntelligenceView';
import { LyraDiagnosticView } from './components/LyraDiagnosticView';
import { DigitalTwinView } from './components/DigitalTwinView';
import { KnowledgeRepositoryView } from './components/KnowledgeRepositoryView';
import { FieldOperationsView } from './components/FieldOperationsView';
import { GovernanceView } from './components/GovernanceView';
import { TelemetryAdaptersView } from './components/TelemetryAdaptersView';
import { MaintenanceWarrantyView } from './components/MaintenanceWarrantyView';
import { PredictiveAnalyticsView } from './components/PredictiveAnalyticsView';
import { AccountAuthView } from './components/AccountAuthView';
import { BillingEntitlementsView } from './components/BillingEntitlementsView';
import { PwaDeviceView } from './components/PwaDeviceView';
import { LandingPageView } from './components/LandingPageView';
import { SuperAdminView } from './components/SuperAdminView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';
import type { Installation, PlatformUserProfile, PwaOriginConfig, Tenant, TenantUser } from './types';

type NavTab =
  | 'performance'
  | 'lyra'
  | 'twin'
  | 'telemetry'
  | 'knowledge'
  | 'field'
  | 'maintenance'
  | 'analytics'
  | 'governance'
  | 'account'
  | 'billing'
  | 'pwa'
  | 'superadmin';

interface ContextPayload {
  activeTenantId: string;
  activeUser: TenantUser;
  tenants: Tenant[];
  users: TenantUser[];
}

export default function App() {
  const [showLanding, setShowLanding] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<NavTab>('performance');
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [users, setUsers] = useState<TenantUser[]>([]);
  const [activeTenant, setActiveTenant] = useState<Tenant | null>(null);
  const [activeUser, setActiveUser] = useState<TenantUser | null>(null);
  const [authenticatedProfile, setAuthenticatedProfile] = useState<PlatformUserProfile | null>(null);
  const [pwaConfig, setPwaConfig] = useState<PwaOriginConfig | null>(null);
  const [installations, setInstallations] = useState<Installation[]>([]);
  const [selectedInstallationId, setSelectedInstallationId] = useState<string>('');
  const [preselectedCaseInstId, setPreselectedCaseInstId] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const loadPwaConfig = async (hostOverride?: string) => {
    try {
      const q = hostOverride ? `?host=${encodeURIComponent(hostOverride)}` : '';
      const res = await apiFetch<{ data: PwaOriginConfig }>(`/api/v1/pwa/config${q}`);
      setPwaConfig(res.data);
      if (res.data.brand_name) {
        document.title =
          res.data.mode === 'tenant_branded'
            ? `${res.data.brand_name} — Solar Performance`
            : 'Solar Performance Intelligence — Understand. Diagnose. Optimise.';
      }
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      if (themeMeta && res.data.theme_color) {
        themeMeta.setAttribute('content', res.data.theme_color);
      }
    } catch {
      // Optional during initial boot
    }
  };

  const loadAuthProfile = async (): Promise<PlatformUserProfile | null> => {
    try {
      const res = await apiFetch<{
        data: { authenticated: boolean; active_org_id?: string | null; profile: PlatformUserProfile | null };
      }>('/api/v1/auth/me');
      const profile = res.data.authenticated ? res.data.profile : null;
      setAuthenticatedProfile(profile);
      return profile;
    } catch {
      setAuthenticatedProfile(null);
      return null;
    }
  };

  const bootstrapContext = async () => {
    const ctx = await apiFetch<ContextPayload>('/api/context');
    setTenants(ctx.tenants);
    setUsers(ctx.users);
    setActiveUser(ctx.activeUser);
    const currentTenant = ctx.tenants.find((t) => t.id === ctx.activeTenantId) || null;
    setActiveTenant(currentTenant);

    const instRes = await apiFetch<{ installations: Installation[] }>('/api/installations');
    setInstallations(instRes.installations);
    if (
      instRes.installations.length > 0 &&
      !instRes.installations.some((i) => i.id === selectedInstallationId)
    ) {
      setSelectedInstallationId(instRes.installations[0].id);
    } else if (instRes.installations.length === 0) {
      setSelectedInstallationId('');
    }
  };

  const refreshAll = async () => {
    const [, profile] = await Promise.all([bootstrapContext(), loadAuthProfile()]);
    if (!profile) {
      setShowLanding(true);
    }
  };

  useEffect(() => {
    Promise.all([bootstrapContext(), loadAuthProfile(), loadPwaConfig()])
      .then(([, profile]) => {
        if (profile && window.location.search.includes('auth=google_ok')) {
          setShowLanding(false);
        }
      })
      .catch(console.error);
  }, []);

  const handleSwitchContext = async (tenantId: string, userId?: string) => {
    setApiSession({ tenantId, userId: userId || '' });
    await bootstrapContext();
  };

  const navItems: Array<{ id: NavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'performance', label: 'Performance Intelligence', icon: Activity },
    { id: 'lyra', label: 'LYRA Diagnostics', icon: Bot },
    { id: 'twin', label: 'Installation Twin', icon: Cpu },
    { id: 'telemetry', label: 'Telemetry & Control', icon: Radio },
    { id: 'knowledge', label: 'Equipment Knowledge', icon: BookOpen },
    { id: 'field', label: 'Field Operations', icon: Wrench },
    { id: 'maintenance', label: 'Maintenance & Warranty', icon: CalendarCheck },
    { id: 'analytics', label: 'Fleet Analytics', icon: TrendingUp },
    { id: 'account', label: 'Account & Onboarding', icon: UserCheck },
    { id: 'billing', label: 'Billing & Plans', icon: CreditCard },
    { id: 'pwa', label: 'PWA & Devices', icon: Smartphone },
    { id: 'governance', label: 'Workspace & Governance', icon: ShieldCheck },
    { id: 'superadmin', label: 'Super Admin Portal', icon: ShieldAlert },
  ];

  const activeNavTitle = navItems.find((n) => n.id === activeTab)?.label || 'Solar Performance Intelligence';
  const sidebarBrandTitle =
    pwaConfig?.mode === 'tenant_branded' ? pwaConfig.brand_name : 'Solar Performance Intelligence';

  if (showLanding) {
    return (
      <LandingPageView
        authenticatedProfile={authenticatedProfile}
        pwaConfig={pwaConfig}
        installations={installations}
        onAuthChanged={refreshAll}
        onEnterWorkspace={(targetTab) => {
          if (targetTab) setActiveTab(targetTab);
          setShowLanding(false);
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex">
      {/* Desktop Sidebar Navigation */}
      <aside className="hidden lg:flex lg:flex-col w-64 bg-white border-r border-slate-200 shrink-0">
        <div className="p-5 border-b border-slate-200">
          <button
            type="button"
            onClick={() => setShowLanding(true)}
            className="text-left text-base font-bold tracking-tight text-slate-900 font-display hover:text-slate-700"
          >
            {sidebarBrandTitle}
          </button>
          <div className="text-xs text-slate-500 mt-1">Understand. Diagnose. Optimise.</div>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          <button
            type="button"
            onClick={() => setShowLanding(true)}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-md text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors whitespace-nowrap"
          >
            <Home className="w-4 h-4 shrink-0" />
            <span>Landing &amp; Onboarding</span>
          </button>
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        {activeTenant && activeUser && (
          <div className="p-4 border-t border-slate-200 text-xs space-y-1">
            <div className="font-semibold text-slate-900 truncate">{activeTenant.name}</div>
            <div className="text-slate-500 truncate">
              {authenticatedProfile ? authenticatedProfile.user.display_name : activeUser.name} ·{' '}
              {activeUser.role.replace('_', ' ')}
            </div>
            <div className="font-mono text-[11px] text-slate-500">
              {authenticatedProfile ? 'Verified Cookie Session' : activeTenant.shadow_mode ? 'Shadow Mode Active' : 'L0/L1 Policy Active'}
            </div>
          </div>
        )}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative w-64 bg-white h-full border-r border-slate-200 p-4 flex flex-col">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200">
              <span className="font-bold text-sm text-slate-900">{sidebarBrandTitle}</span>
              <button type="button" onClick={() => setMobileMenuOpen(false)} className="p-1 text-slate-500">
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="mt-4 space-y-1 flex-1 overflow-y-auto">
              <button
                type="button"
                onClick={() => {
                  setShowLanding(true);
                  setMobileMenuOpen(false);
                }}
                className="w-full flex items-center gap-3 px-3 py-2 rounded-md text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                <Home className="w-4 h-4 shrink-0" />
                <span>Landing &amp; Onboarding</span>
              </button>
              {navItems.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3 py-2 rounded-md text-xs font-medium ${
                      activeTab === item.id ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract: Contextual Breadcrumb & Primary Action */}
        <header className="bg-white border-b border-slate-200 px-6 py-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 text-slate-600 hover:text-slate-900"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="font-semibold text-slate-900 whitespace-nowrap shrink-0">
                {activeTenant?.name || 'Solar Intelligence'}
              </span>
              <span className="text-slate-300" aria-hidden="true">/</span>
              <span className="text-slate-600 truncate">{activeNavTitle}</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <PWAInstallButton brandName={sidebarBrandTitle} />
            <button
              type="button"
              onClick={() => setActiveTab('lyra')}
              className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              Open LYRA Agent
            </button>
          </div>
        </header>

        <OfflineIndicator />

        {/* Active Viewport */}
        <main className="flex-1 p-6 max-w-[1440px] w-full mx-auto">
          {activeTab === 'performance' && (
            <PerformanceIntelligenceView
              installations={installations}
              selectedInstallationId={selectedInstallationId}
              onSelectInstallation={setSelectedInstallationId}
              onOpenLyraCaseForInstallation={(instId) => {
                setPreselectedCaseInstId(instId);
                setActiveTab('lyra');
              }}
            />
          )}

          {activeTab === 'lyra' && (
            <LyraDiagnosticView
              installations={installations}
              activeTenant={activeTenant}
              preselectedInstallationId={preselectedCaseInstId}
              onWorkOrderCreated={() => {}}
            />
          )}

          {activeTab === 'twin' && (
            <DigitalTwinView
              installations={installations}
              selectedInstallationId={selectedInstallationId}
              onSelectInstallation={setSelectedInstallationId}
            />
          )}

          {activeTab === 'telemetry' && (
            <TelemetryAdaptersView
              installations={installations}
              activeTenantId={activeTenant?.id || ''}
              activeUser={activeUser}
            />
          )}

          {activeTab === 'knowledge' && <KnowledgeRepositoryView activeUser={activeUser} />}

          {activeTab === 'field' && (
            <FieldOperationsView users={users} activeTenantId={activeTenant?.id || ''} />
          )}

          {activeTab === 'maintenance' && (
            <MaintenanceWarrantyView
              installations={installations}
              activeTenantId={activeTenant?.id || ''}
            />
          )}

          {activeTab === 'analytics' && (
            <PredictiveAnalyticsView
              activeTenantId={activeTenant?.id || ''}
              onSelectSiteForInspection={(instId) => {
                setSelectedInstallationId(instId);
                setActiveTab('performance');
              }}
            />
          )}

          {activeTab === 'account' && (
            <AccountAuthView
              authenticatedProfile={authenticatedProfile}
              installations={installations}
              onAuthChanged={refreshAll}
            />
          )}

          {activeTab === 'billing' && (
            <BillingEntitlementsView
              activeTenantId={activeTenant?.id || 'tenant-helios-ng'}
              authenticatedUserId={authenticatedProfile?.user.id || null}
            />
          )}

          {activeTab === 'pwa' && (
            <PwaDeviceView
              activeTenantId={activeTenant?.id || 'tenant-helios-ng'}
              isAuthenticated={Boolean(authenticatedProfile)}
              pwaConfig={pwaConfig}
              onRefreshPwaConfig={loadPwaConfig}
            />
          )}

          {activeTab === 'governance' && (
            <GovernanceView
              tenants={tenants}
              users={users}
              activeTenant={activeTenant}
              activeUser={activeUser}
              onSwitchContext={handleSwitchContext}
              onRefreshContext={bootstrapContext}
            />
          )}

          {activeTab === 'superadmin' && (
            <SuperAdminView
              activeUser={activeUser}
              authenticatedProfile={authenticatedProfile}
              onSwitchContext={handleSwitchContext}
              onRefreshContext={bootstrapContext}
            />
          )}
        </main>
      </div>
    </div>
  );
}
