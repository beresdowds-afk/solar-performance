import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Building2,
  UserCheck,
  ShieldCheck,
  Cpu,
  Smartphone,
  CheckCircle2,
  Sun,
} from 'lucide-react';
import { apiFetch } from '../api';
import { AccountAuthView, type AuthSubTab } from './AccountAuthView';
import { PWAInstallButton } from './PWAInstallButton';
import { OfflineIndicator } from './OfflineIndicator';
import type { Installation, PlanCatalogItem, PlatformUserProfile, PwaOriginConfig } from '../types';

interface Props {
  authenticatedProfile: PlatformUserProfile | null;
  pwaConfig: PwaOriginConfig | null;
  installations: Installation[];
  onAuthChanged: () => Promise<void>;
  onEnterWorkspace: (targetTab?: 'performance' | 'lyra' | 'billing' | 'pwa') => void;
}

function formatMoney(minor: number, currency: string): string {
  return new Intl.NumberFormat('en-NG', {
    style: 'currency',
    currency: currency || 'NGN',
    maximumFractionDigits: 0,
  }).format(minor / 100);
}

export const LandingPageView: React.FC<Props> = ({
  authenticatedProfile,
  pwaConfig,
  installations,
  onAuthChanged,
  onEnterWorkspace,
}) => {
  const [plans, setPlans] = useState<PlanCatalogItem[]>([]);
  const [planScope, setPlanScope] = useState<'ORGANISATION' | 'CUSTOMER'>('ORGANISATION');
  const [authSubTab, setAuthSubTab] = useState<AuthSubTab>('register');
  const [authPurpose, setAuthPurpose] = useState<'organisation' | 'customer' | 'dual'>('organisation');
  const [heroImgFailed, setHeroImgFailed] = useState(false);
  const [invImgFailed, setInvImgFailed] = useState(false);
  const [techImgFailed, setTechImgFailed] = useState(false);

  useEffect(() => {
    apiFetch<{ data: { plans: PlanCatalogItem[] } }>('/api/v1/plans')
      .then((res) => setPlans(res.data.plans))
      .catch(() => {});
  }, []);

  const brandName =
    pwaConfig?.mode === 'tenant_branded' ? pwaConfig.brand_name : 'Solar Performance Intelligence';

  const scrollToGateway = (purpose: 'organisation' | 'customer' | 'dual', subTab: AuthSubTab) => {
    setAuthPurpose(purpose);
    setAuthSubTab(subTab);
    const el = document.getElementById('auth-onboarding');
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const visiblePlans = plans.filter((p) => p.scope_type === planScope);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-40 bg-white/95 backdrop-blur border-b border-slate-200">
        <div className="max-w-[1440px] mx-auto px-6 py-4 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <a
            href="#top"
            className="text-base font-bold tracking-tight text-slate-900 font-display whitespace-nowrap shrink-0"
          >
            {brandName}
          </a>

          {/* Zone 2: 5 clean single-line navigation links */}
          <nav className="hidden md:flex items-center gap-6 text-xs font-medium text-slate-600">
            <a href="#capabilities" className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">
              Capabilities
            </a>
            <a href="#auth-onboarding" className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">
              Onboarding &amp; Auth
            </a>
            <a href="#plans" className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">
              Plans
            </a>
            <a href="#install-pwa" className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0">
              Install App
            </a>
            <button
              type="button"
              onClick={() => onEnterWorkspace('performance')}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Operations Console
            </button>
          </nav>

          {/* Zone 3: Single primary CTA */}
          <div className="flex items-center gap-3 shrink-0">
            {authenticatedProfile ? (
              <button
                type="button"
                onClick={() => onEnterWorkspace('performance')}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                Open Workspace
              </button>
            ) : (
              <button
                type="button"
                onClick={() => scrollToGateway('organisation', 'register')}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                Get Started
              </button>
            )}
          </div>
        </div>
      </header>

      <OfflineIndicator />

      <main id="top" className="flex-1">
        {/* 1. Hero Section: Balanced Split Architecture + 4-Column Proof Strip */}
        <section className="max-w-[1440px] mx-auto px-6 pt-12 pb-14 lg:pt-16 lg:pb-16">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
            <div className="lg:col-span-6 flex flex-col justify-between space-y-8">
              <div className="space-y-5">
                <div className="text-xs font-medium text-amber-700 tracking-wide">
                  Understand. Diagnose. Optimise. · Multi-Tenant Solar Intelligence &amp; LYRA Agent
                </div>

                <h1
                  className="font-display font-bold tracking-tight text-slate-900 leading-[1.08]"
                  style={{ fontSize: 'clamp(2.25rem, 3.8vw, 3.5rem)', textWrap: 'balance' }}
                >
                  Evidence-driven solar diagnostics from array capacity to battery autonomy
                </h1>

                <p className="text-base text-slate-600 leading-relaxed max-w-xl">
                  Connect installed PV capacity, satellite solar irradiance, live inverter telemetry, and household load behaviour. Investigate underperformance safely with LYRA while preserving deterministic engineering limits.
                </p>
              </div>

              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => scrollToGateway('organisation', 'register')}
                    className="inline-flex items-center gap-2 px-5 py-3 text-xs font-semibold text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
                  >
                    <span>Start 14-Day Installer Trial</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => scrollToGateway('customer', 'signin')}
                    className="inline-flex items-center gap-2 px-5 py-3 text-xs font-semibold text-slate-800 bg-white border border-slate-200 rounded-md hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0"
                  >
                    <span>Sign In / Customer Claim</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onEnterWorkspace('performance')}
                    className="px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-4 whitespace-nowrap shrink-0"
                  >
                    Explore Live Fleet Console
                  </button>
                </div>

                <div className="text-xs text-slate-500">
                  Supports Google SSO (PKCE), verified Email + Password, and Nigerian / E.164 Phone OTP.
                </div>
              </div>
            </div>

            <div className="lg:col-span-6 flex">
              <div className="w-full rounded-lg overflow-hidden border border-slate-200 bg-slate-900 min-h-[320px]">
                {!heroImgFailed ? (
                  <img
                    src="/src/assets/images/hero_solar_architecture_1795251042389.jpg"
                    alt="Commercial and residential rooftop solar PV array in golden-hour Lagos sunlight"
                    referrerPolicy="no-referrer"
                    onError={() => setHeroImgFailed(true)}
                    className="w-full h-full object-cover min-h-[320px]"
                  />
                ) : (
                  <div className="w-full h-full min-h-[320px] bg-gradient-to-br from-slate-900 via-slate-800 to-amber-950 p-8 flex flex-col justify-end text-white">
                    <Sun className="w-8 h-8 text-amber-400 mb-3" />
                    <div className="text-sm font-semibold">Solar Performance Intelligence</div>
                    <div className="text-xs text-slate-300 mt-1">
                      Capacity vs. Weather-Adjusted Yield vs. Load Behaviour
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 4-Column Quantitative Proof Strip Below Hero Split */}
          <div className="mt-10 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 border-t border-b border-slate-200 py-6">
            <div className="space-y-1">
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">14 Days UTC</div>
              <div className="text-xs text-slate-600">
                Automatic organisation trial provisioned idempotently on workspace creation
              </div>
            </div>
            <div className="space-y-1">
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">L0 – L3 Policy</div>
              <div className="text-xs text-slate-600">
                Deterministic physics &amp; manufacturer bounds remain independent of billing tiers
              </div>
            </div>
            <div className="space-y-1">
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">3 Auth Flows</div>
              <div className="text-xs text-slate-600">
                Google OIDC + PKCE, scrypt Email verification, and E.164 Phone OTP
              </div>
            </div>
            <div className="space-y-1">
              <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">NetworkOnly API</div>
              <div className="text-xs text-slate-600">
                Self-installing PWA per origin with zero offline caching of private tenant data
              </div>
            </div>
          </div>
        </section>

        {/* 2. Integrated Onboarding & Authentication Gateway (Primary Carrier) */}
        <section id="auth-onboarding" className="bg-white border-t border-b border-slate-200 py-14">
          <div className="max-w-[1440px] mx-auto px-6 space-y-8">
            <div className="flex flex-wrap items-end justify-between gap-6">
              <div className="space-y-2 max-w-2xl">
                <div className="text-xs font-medium text-amber-700">
                  01. Account Gateway &amp; Workspace Provisioning
                </div>
                <h2 className="text-2xl lg:text-3xl font-bold tracking-tight text-slate-900 font-display">
                  Register, verify identity, and provision your solar workspace
                </h2>
                <p className="text-sm text-slate-600">
                  Choose your onboarding path below. Every credential, verification token, organisation trial, and installation claim runs live against the platform backend.
                </p>
              </div>

              {/* Interactive Path Selector */}
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md border border-slate-200">
                <button
                  type="button"
                  onClick={() => {
                    setAuthPurpose('organisation');
                    setAuthSubTab('register');
                  }}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    authPurpose === 'organisation'
                      ? 'bg-white text-slate-900 border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Building2 className="w-3.5 h-3.5" />
                  <span>Installer Organisation</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAuthPurpose('customer');
                    setAuthSubTab('register');
                  }}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    authPurpose === 'customer'
                      ? 'bg-white text-slate-900 border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>System Owner / Customer</span>
                </button>
              </div>
            </div>

            {/* Onboarding Journey Guidance Cards */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
              {authPurpose === 'organisation' ? (
                <>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-1.5">
                    <div className="font-mono font-semibold text-slate-500">Step 01</div>
                    <div className="font-semibold text-slate-900">Verify Principal Identity</div>
                    <p className="text-slate-600">
                      Register via Email + Password, Phone OTP, or Google SSO and redeem your single-use verification challenge.
                    </p>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-1.5">
                    <div className="font-mono font-semibold text-slate-500">Step 02</div>
                    <div className="font-semibold text-slate-900">Idempotent Tenant Provisioning</div>
                    <p className="text-slate-600">
                      Launch your isolated organisation workspace with durable step tracking and an exact 14-calendar-day UTC trial.
                    </p>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-1.5">
                    <div className="font-mono font-semibold text-slate-500">Step 03</div>
                    <div className="font-semibold text-slate-900">Invite Staff &amp; Grant Customers</div>
                    <p className="text-slate-600">
                      Issue role-scoped technician/support invitations and approve explicit customer access grants per site.
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-1.5">
                    <div className="font-mono font-semibold text-slate-500">Step 01</div>
                    <div className="font-semibold text-slate-900">Sign Up or Verify Phone OTP</div>
                    <p className="text-slate-600">
                      Create a canonical customer account using Nigerian local / E.164 phone OTP, verified email, or Google SSO.
                    </p>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-1.5">
                    <div className="font-mono font-semibold text-slate-500">Step 02</div>
                    <div className="font-semibold text-slate-900">Submit Installation Claim</div>
                    <p className="text-slate-600">
                      Request ownership or occupant access to your commissioned solar installation; Installer Principal verifies the grant.
                    </p>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-1.5">
                    <div className="font-mono font-semibold text-slate-500">Step 03</div>
                    <div className="font-semibold text-slate-900">Monitor &amp; Install PWA</div>
                    <p className="text-slate-600">
                      Access live PV yield vs. load behaviour, LYRA safe L0–L1 guidance, and install the standalone portal app.
                    </p>
                  </div>
                </>
              )}
            </div>

            {/* Live Integrated Auth & Onboarding Controls */}
            <AccountAuthView
              authenticatedProfile={authenticatedProfile}
              installations={installations}
              onAuthChanged={onAuthChanged}
              initialSubTab={authSubTab}
              initialPurpose={authPurpose}
              onEnterWorkspace={() => onEnterWorkspace('performance')}
            />
          </div>
        </section>

        {/* 3. Asymmetric Capabilities Bento Grid + Adjacent Proof */}
        <section id="capabilities" className="max-w-[1440px] mx-auto px-6 py-14 space-y-8">
          <div className="space-y-2 max-w-2xl">
            <div className="text-xs font-medium text-amber-700">
              02. Platform Architecture &amp; Field Evidence
            </div>
            <h2 className="text-2xl lg:text-3xl font-bold tracking-tight text-slate-900 font-display">
              Why generic inverter portals misdiagnose real site complaints
            </h2>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
            {/* Marquee Span-2 Capability */}
            <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg overflow-hidden grid grid-cols-1 md:grid-cols-12">
              <div className="md:col-span-7 p-6 flex flex-col justify-between space-y-4">
                <div className="space-y-2">
                  <div className="text-xs font-mono text-slate-500">01. Weather &amp; Load Physics</div>
                  <h3 className="text-lg font-bold text-slate-900 font-display">
                    Separate panel underperformance from nocturnal load growth
                  </h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    When a homeowner reports a 03:00 AM Fault F56 cutoff, LYRA evaluates satellite irradiance (GHI), temperature-derated PV expectations, battery depth-of-discharge autonomy, and appliance revisions together before dispatching a crew.
                  </p>
                </div>

                <div className="border-t border-slate-200 pt-4 grid grid-cols-2 gap-4 text-xs">
                  <div>
                    <div className="font-mono font-bold text-slate-900 tabular-nums">97% PR</div>
                    <div className="text-slate-500">Lekki 5.45 kWp verified daytime PV harvest</div>
                  </div>
                  <div>
                    <div className="font-mono font-bold text-slate-900 tabular-nums">+1.35 kW AC</div>
                    <div className="text-slate-500">Identified root cause of 4.1h battery depletion</div>
                  </div>
                </div>
              </div>

              <div className="md:col-span-5 bg-slate-100 min-h-[220px]">
                {!invImgFailed ? (
                  <img
                    src="/src/assets/images/diagnostics_inverter_room_1795251042501.jpg"
                    alt="Hybrid inverters and stacked lithium iron phosphate battery bank"
                    referrerPolicy="no-referrer"
                    onError={() => setInvImgFailed(true)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full bg-slate-800 p-6 flex items-end text-white text-xs">
                    Hybrid Inverter &amp; BMS Diagnostics
                  </div>
                )}
              </div>
            </div>

            {/* Adjacent Column-1 Capability */}
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col justify-between">
              <div className="h-44 bg-slate-100">
                {!techImgFailed ? (
                  <img
                    src="/src/assets/images/field_engineer_array_1795251042294.jpg"
                    alt="Solar technician inspecting rooftop combiner terminations with clamp meter"
                    referrerPolicy="no-referrer"
                    onError={() => setTechImgFailed(true)}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full bg-slate-800 p-6 flex items-end text-white text-xs">
                    L3 Field Diagnostic Briefs
                  </div>
                )}
              </div>
              <div className="p-6 space-y-2 flex-1 flex flex-col justify-between">
                <div className="space-y-1.5">
                  <div className="text-xs font-mono text-slate-500">02. MPPT &amp; Field Escalation</div>
                  <h3 className="text-base font-bold text-slate-900 font-display">
                    Structured L3 diagnostic briefs for site crews
                  </h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Asymmetric open-circuit strings (485V Voc / 0.0A on MPPT2) escalate automatically with step-by-step isolator and fuse test plans.
                  </p>
                </div>
                <div className="pt-3 border-t border-slate-200 text-xs text-slate-500 font-mono">
                  L0 Advice · L1 Safe Test · L2 Guarded Command · L3 Dispatch
                </div>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-2">
              <div className="flex items-center gap-2 text-xs font-mono text-slate-500">
                <ShieldCheck className="w-4 h-4 text-slate-700" />
                <span>03. Governed Knowledge &amp; Tenant Isolation</span>
              </div>
              <h3 className="text-base font-bold text-slate-900 font-display">
                Shared approved datasheets with strict customer isolation
              </h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Curators approve manufacturer manuals into a shared repository while customer installations, telemetry points, warranties, and private SOPs stay strictly scoped per tenant and explicit access grant.
              </p>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-2">
              <div className="flex items-center gap-2 text-xs font-mono text-slate-500">
                <Cpu className="w-4 h-4 text-slate-700" />
                <span>04. MQTT &amp; Manufacturer Cloud Ingestion</span>
              </div>
              <h3 className="text-base font-bold text-slate-900 font-display">
                Normalized telemetry across Deye Cloud, Victron VRM, and EMQX
              </h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Device-scoped topic ACLs, freshness SLAs, quality flagging (`valid`, `stale`, `gap`), and human-approved L2 reserve parameter bounds keep remote operations auditable.
              </p>
            </div>
          </div>
        </section>

        {/* 4. Commercial Plans & Self-Installing PWA Strip */}
        <section id="plans" className="bg-white border-t border-slate-200 py-14">
          <div className="max-w-[1440px] mx-auto px-6 space-y-8">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-amber-700">
                  03. Separated Commercial Scopes
                </div>
                <h2 className="text-2xl font-bold tracking-tight text-slate-900 font-display">
                  Organisation fleet plans and direct customer care plans
                </h2>
                <p className="text-xs text-slate-600">
                  Installer organisations receive a 14-calendar-day UTC trial upon provisioning; customer direct monitoring plans are billed separately with webhook-verified settlement.
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md border border-slate-200 text-xs">
                <button
                  type="button"
                  onClick={() => setPlanScope('ORGANISATION')}
                  className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                    planScope === 'ORGANISATION' ? 'bg-white text-slate-900 border border-slate-200' : 'text-slate-600'
                  }`}
                >
                  Organisation Plans
                </button>
                <button
                  type="button"
                  onClick={() => setPlanScope('CUSTOMER')}
                  className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                    planScope === 'CUSTOMER' ? 'bg-white text-slate-900 border border-slate-200' : 'text-slate-600'
                  }`}
                >
                  Customer Direct Plans
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
              {visiblePlans.map((plan) => (
                <div
                  key={plan.id}
                  className="bg-slate-50 border border-slate-200 rounded-lg p-5 flex flex-col justify-between space-y-4"
                >
                  <div className="space-y-2">
                    <div className="text-xs font-mono text-slate-500">{plan.plan_key}</div>
                    <h3 className="text-base font-bold text-slate-900">{plan.name}</h3>
                    <p className="text-xs text-slate-600">{plan.target_audience}</p>
                    <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 pt-1">
                      {formatMoney(plan.price_minor, plan.currency)}
                      <span className="text-xs font-normal text-slate-500"> / mo</span>
                    </div>
                    <ul className="space-y-1.5 pt-3 border-t border-slate-200 text-xs text-slate-700">
                      {plan.features.map((f) => (
                        <li key={f.feature_key} className="flex items-center justify-between gap-2">
                          <span>{f.label}</span>
                          <span className="font-mono font-semibold tabular-nums">
                            {f.limit_value === null
                              ? 'Unlimited'
                              : f.limit_unit === 'boolean'
                              ? f.limit_value > 0
                                ? 'Included'
                                : 'No'
                              : `${f.limit_value} ${f.limit_unit}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      scrollToGateway(planScope === 'ORGANISATION' ? 'organisation' : 'customer', 'register')
                    }
                    className="w-full py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 transition-colors"
                  >
                    {planScope === 'ORGANISATION' ? 'Start 14-Day Trial' : 'Register for Direct Access'}
                  </button>
                </div>
              ))}
            </div>

            {/* Downloadable Self-Installing PWA Banner */}
            <div
              id="install-pwa"
              className="border border-slate-200 rounded-lg p-6 bg-white flex flex-wrap items-center justify-between gap-6"
            >
              <div className="flex items-start gap-4 max-w-2xl">
                <div className="p-2.5 bg-slate-900 text-white rounded-lg shrink-0">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-slate-900">
                    Downloadable Self-Installing App per User &amp; Verified Origin
                  </h3>
                  <p className="text-xs text-slate-600">
                    Install {brandName} directly to desktop, Android, or iOS Home Screen. Verified installer custom domains serve isolated branded manifests while keeping API telemetry NetworkOnly.
                  </p>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 pt-1">
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                      PNG Icons (192 / 512 / Maskable / Apple Touch)
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                      Per-Device Revocation &amp; Encrypted Push
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-3 shrink-0">
                <PWAInstallButton variant="card" brandName={brandName} />
                <button
                  type="button"
                  onClick={() => onEnterWorkspace('pwa')}
                  className="px-3.5 py-2 text-xs font-medium bg-white border border-slate-200 text-slate-700 rounded-md hover:bg-slate-50 whitespace-nowrap"
                >
                  Origin &amp; Device Settings
                </button>
              </div>
            </div>
          </div>
        </section>
      </main>

      {/* Quiet Footer */}
      <footer className="bg-slate-50 border-t border-slate-200 py-8">
        <div className="max-w-[1440px] mx-auto px-6 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <div className="font-semibold text-slate-800">{brandName}</div>
          <div>
            Understand. Diagnose. Optimise. · Deterministic L0–L3 safety guardrails enforced independently of AI inference.
          </div>
          <div className="flex items-center gap-4">
            <a href="#auth-onboarding" className="hover:text-slate-900">
              Account &amp; Onboarding
            </a>
            <button
              type="button"
              onClick={() => onEnterWorkspace('billing')}
              className="hover:text-slate-900"
            >
              Billing &amp; Entitlements
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
};
