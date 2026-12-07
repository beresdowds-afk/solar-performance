import React, { useEffect, useState } from 'react';
import { CreditCard, ShieldAlert, CheckCircle2, FileText, Gauge, Clock, XCircle } from 'lucide-react';
import { apiFetch } from '../api';
import type { EntitlementDecision, PlanCatalogItem, SubscriptionDetail } from '../types';

interface InvoiceRow {
  id: string;
  subscription_id: string;
  invoice_number: string;
  amount_due_minor: number;
  amount_paid_minor: number;
  currency: string;
  status: string;
  due_at: string;
  paid_at: string | null;
}

interface BillingEventRow {
  id: string;
  provider: string;
  provider_event_id: string;
  event_type: string;
  signature_verified: number;
  received_at: string;
  processing_status: string;
}

interface Props {
  activeTenantId: string;
  authenticatedUserId: string | null;
}

function formatMoney(minor: number, currency: string): string {
  const major = minor / 100;
  return new Intl.NumberFormat('en-NG', {
    style: 'currency',
    currency: currency || 'NGN',
    maximumFractionDigits: 0,
  }).format(major);
}

interface PaymentProvidersResponse {
  mode: 'test' | 'live';
  providers: {
    paystack: {
      id: 'paystack';
      label: string;
      configured: boolean;
      key_mode_mismatch: boolean;
      mode: 'test' | 'live';
      api_base_url: string;
      webhook_url: string;
    };
    opay: {
      id: 'opay';
      label: string;
      configured: boolean;
      mode: 'test' | 'live';
      api_base_url: string;
      webhook_url: string;
    };
  };
}

export const BillingEntitlementsView: React.FC<Props> = ({ activeTenantId, authenticatedUserId }) => {
  const [scope, setScope] = useState<'ORGANISATION' | 'CUSTOMER'>('ORGANISATION');
  const [selectedProvider, setSelectedProvider] = useState<'paystack' | 'opay'>('paystack');
  const [paymentProviders, setPaymentProviders] = useState<PaymentProvidersResponse | null>(null);
  const [plans, setPlans] = useState<PlanCatalogItem[]>([]);
  const [orgSub, setOrgSub] = useState<SubscriptionDetail | null>(null);
  const [custSub, setCustSub] = useState<SubscriptionDetail | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [billingEvents, setBillingEvents] = useState<BillingEventRow[]>([]);
  const [pendingCheckout, setPendingCheckout] = useState<{
    provider: 'paystack' | 'opay';
    mode: string;
    gateway_mode: string;
    subscription_id: string;
    provider_reference: string;
    checkout_url: string | null;
    amount_minor: number;
    currency: string;
    plan_name: string;
  } | null>(null);
  const [verifyingPayment, setVerifyingPayment] = useState(false);
  const [entitlementFeature, setEntitlementFeature] = useState('whitelabel_pwa');
  const [entitlementDecision, setEntitlementDecision] = useState<EntitlementDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadBilling = async () => {
    setError(null);
    try {
      const [planRes, subRes, provRes] = await Promise.all([
        apiFetch<{ data: { plans: PlanCatalogItem[] } }>('/api/v1/plans'),
        apiFetch<{
          data: {
            organisation_subscription: SubscriptionDetail | null;
            customer_subscription: SubscriptionDetail | null;
            invoices: InvoiceRow[];
            billing_events: BillingEventRow[];
          };
        }>('/api/v1/subscriptions/current'),
        apiFetch<{ data: PaymentProvidersResponse }>('/api/v1/payments/providers').catch(() => null),
      ]);
      setPlans(planRes.data.plans);
      setOrgSub(subRes.data.organisation_subscription);
      setCustSub(subRes.data.customer_subscription);
      setInvoices(subRes.data.invoices);
      setBillingEvents(subRes.data.billing_events);
      if (provRes?.data) {
        setPaymentProviders(provRes.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load subscription state.');
    }
  };

  useEffect(() => {
    loadBilling();
  }, [activeTenantId, authenticatedUserId]);

  useEffect(() => {
    setEntitlementFeature(scope === 'ORGANISATION' ? 'whitelabel_pwa' : 'customer_lyra');
  }, [scope]);

  const activeSub = scope === 'ORGANISATION' ? orgSub : custSub;
  const scopedPlans = plans.filter((p) => p.scope_type === scope);

  const handleCheckout = async (plan: PlanCatalogItem) => {
    setError(null);
    setNotice(null);
    const scopeId = scope === 'ORGANISATION' ? activeTenantId : authenticatedUserId || '';
    if (!scopeId) {
      setError('Sign in with a verified account session on Account & Onboarding before initiating checkout.');
      return;
    }

    try {
      const idemKey = `chk_${selectedProvider}_${scope}_${scopeId}_${plan.id}_${Date.now()}`;
      const res = await apiFetch<{
        data: {
          provider: 'paystack' | 'opay';
          mode: string;
          gateway_mode: string;
          subscription_id: string;
          provider_reference: string;
          checkout_url: string | null;
          status: string;
          amount_minor: number;
          currency: string;
          plan_name: string;
          message: string;
        };
      }>('/api/v1/subscriptions/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: JSON.stringify({
          scope_type: scope,
          scope_id: scopeId,
          plan_id: plan.id,
          provider: selectedProvider,
        }),
      });

      setPendingCheckout({
        provider: res.data.provider || selectedProvider,
        mode: res.data.mode || 'test',
        gateway_mode: res.data.gateway_mode || 'sandbox_unconfigured',
        subscription_id: res.data.subscription_id,
        provider_reference: res.data.provider_reference,
        checkout_url: res.data.checkout_url || null,
        amount_minor: res.data.amount_minor,
        currency: res.data.currency,
        plan_name: res.data.plan_name || plan.name,
      });
      setNotice(res.data.message);
      await loadBilling();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed.');
    }
  };

  const handleVerifyProviderPayment = async () => {
    if (!pendingCheckout) return;
    setVerifyingPayment(true);
    setError(null);
    try {
      const res = await apiFetch<{
        data: { verified: boolean; provider: string; status: string; raw_status?: string; error?: string | null };
      }>(`/api/v1/payments/${pendingCheckout.provider}/verify`, {
        method: 'POST',
        body: JSON.stringify({ reference: pendingCheckout.provider_reference }),
      });
      if (res.data.verified) {
        setNotice(
          `${pendingCheckout.provider.toUpperCase()} server-side verification confirmed payment: subscription activated and invoice settled.`
        );
        setPendingCheckout(null);
      } else {
        setNotice(
          `${pendingCheckout.provider.toUpperCase()} status is currently ${res.data.status}${res.data.raw_status ? ` (${res.data.raw_status})` : ''}.`
        );
      }
      await loadBilling();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Server-side payment verification failed.');
    } finally {
      setVerifyingPayment(false);
    }
  };

  const handleSandboxSettle = async (eventType: 'payment.succeeded' | 'payment.failed') => {
    if (!pendingCheckout) return;
    setError(null);
    try {
      await apiFetch('/api/v1/subscriptions/sandbox-settle', {
        method: 'POST',
        body: JSON.stringify({
          provider: pendingCheckout.provider,
          subscription_id: pendingCheckout.subscription_id,
          provider_reference: pendingCheckout.provider_reference,
          amount_minor: pendingCheckout.amount_minor,
          currency: pendingCheckout.currency,
          event_type: eventType,
        }),
      });
      setNotice(
        eventType === 'payment.succeeded'
          ? `Signed ${pendingCheckout.provider.toUpperCase()} webhook verified: subscription activated and invoice settled.`
          : `Signed ${pendingCheckout.provider.toUpperCase()} payment.failed webhook processed: subscription marked PAST_DUE.`
      );
      setPendingCheckout(null);
      await loadBilling();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Webhook settlement failed.');
    }
  };

  const handleCancelAtPeriodEnd = async () => {
    if (!activeSub) return;
    setError(null);
    try {
      await apiFetch(`/api/v1/subscriptions/${activeSub.id}/cancel`, { method: 'POST' });
      setNotice(`Subscription ${activeSub.id} set to cancel at period end.`);
      await loadBilling();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cancellation failed.');
    }
  };

  const handleCheckEntitlement = async () => {
    setError(null);
    try {
      const res = await apiFetch<{ data: EntitlementDecision }>(
        `/api/v1/entitlements/current?scope=${scope}&feature=${encodeURIComponent(entitlementFeature)}`
      );
      setEntitlementDecision(res.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Entitlement check failed.');
    }
  };

  const trialDaysLeft =
    activeSub?.trial_ends_at && activeSub.status === 'TRIALING'
      ? Math.max(0, Math.ceil((new Date(activeSub.trial_ends_at).getTime() - Date.now()) / (86400 * 1000)))
      : null;

  return (
    <div className="space-y-6">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800">{error}</div>
      )}
      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 text-xs text-emerald-800">{notice}</div>
      )}

      {/* Commercial Scope Switcher & Policy */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Subscriptions, 14-Day Trial &amp; Server Entitlements
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Strict commercial separation: Organisation workspaces receive a 14-calendar-day UTC trial upon provisioning; Direct Customer plans bill independently.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-md text-xs">
            <button
              type="button"
              onClick={() => setSelectedProvider('paystack')}
              className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                selectedProvider === 'paystack' ? 'bg-slate-900 text-white' : 'text-slate-600'
              }`}
            >
              Paystack {paymentProviders?.providers.paystack.configured ? '· Live' : '· Sandbox'}
            </button>
            <button
              type="button"
              onClick={() => setSelectedProvider('opay')}
              className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                selectedProvider === 'opay' ? 'bg-emerald-700 text-white' : 'text-slate-600'
              }`}
            >
              OPay {paymentProviders?.providers.opay.configured ? '· Live' : '· Sandbox'}
            </button>
          </div>

          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-md text-xs">
            <button
              type="button"
              onClick={() => setScope('ORGANISATION')}
              className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                scope === 'ORGANISATION' ? 'bg-white text-slate-900 border border-slate-200' : 'text-slate-600'
              }`}
            >
              Organisation Scope
            </button>
            <button
              type="button"
              onClick={() => setScope('CUSTOMER')}
              className={`px-3 py-1.5 rounded font-medium whitespace-nowrap ${
                scope === 'CUSTOMER' ? 'bg-white text-slate-900 border border-slate-200' : 'text-slate-600'
              }`}
            >
              Direct Customer Scope
            </button>
          </div>
        </div>
      </div>

      {/* Pending Webhook Confirmation / Hosted Checkout Banner */}
      {pendingCheckout && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="font-semibold text-amber-950">
                {pendingCheckout.provider === 'opay' ? 'OPay' : 'Paystack'} Checkout ({pendingCheckout.mode.toUpperCase()}) —
                PENDING_WEBHOOK_CONFIRMATION ({pendingCheckout.plan_name})
              </div>
              <div className="text-amber-800 font-mono mt-0.5">
                Ref: {pendingCheckout.provider_reference} · Amount:{' '}
                {formatMoney(pendingCheckout.amount_minor, pendingCheckout.currency)}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {pendingCheckout.checkout_url && (
                <a
                  href={pendingCheckout.checkout_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3 py-1.5 bg-emerald-700 text-white font-medium rounded hover:bg-emerald-800 whitespace-nowrap"
                >
                  Open {pendingCheckout.provider === 'opay' ? 'OPay' : 'Paystack'} Checkout
                </a>
              )}
              {pendingCheckout.gateway_mode === 'live_api' && (
                <button
                  type="button"
                  disabled={verifyingPayment}
                  onClick={handleVerifyProviderPayment}
                  className="px-3 py-1.5 bg-slate-900 text-white font-medium rounded hover:bg-slate-800 whitespace-nowrap disabled:opacity-50"
                >
                  {verifyingPayment ? 'Verifying...' : 'Verify Payment Status'}
                </button>
              )}
              {pendingCheckout.gateway_mode !== 'live_api' && (
                <>
                  <button
                    type="button"
                    onClick={() => handleSandboxSettle('payment.succeeded')}
                    className="px-3 py-1.5 bg-slate-900 text-white font-medium rounded hover:bg-slate-800 whitespace-nowrap"
                  >
                    Dispatch Signed payment.succeeded
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSandboxSettle('payment.failed')}
                    className="px-3 py-1.5 bg-white border border-red-300 text-red-700 font-medium rounded hover:bg-red-50 whitespace-nowrap"
                  >
                    Simulate payment.failed
                  </button>
                </>
              )}
            </div>
          </div>
          <p className="text-amber-800">
            Checkout initiation never mutates active entitlements directly; only HMAC-SHA512 verified provider webhooks or server-side verification settle paid capabilities.
          </p>
        </div>
      )}

      {/* Active Subscription Summary + Live Entitlement Tester */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-slate-700" />
              <h3 className="text-sm font-semibold text-slate-900">
                Active {scope === 'ORGANISATION' ? 'Organisation' : 'Customer'} Subscription
              </h3>
            </div>
            {activeSub && activeSub.status !== 'CANCEL_AT_PERIOD_END' && (
              <button
                type="button"
                onClick={handleCancelAtPeriodEnd}
                className="text-xs text-red-700 hover:underline font-medium"
              >
                Cancel at Period End
              </button>
            )}
          </div>

          {!activeSub ? (
            <div className="text-xs text-slate-500 border border-dashed border-slate-200 rounded p-4">
              No {scope.toLowerCase()} subscription record on this scope yet. Select a plan below to create a checkout.
            </div>
          ) : (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <div className="text-slate-500">Plan</div>
                  <div className="font-semibold text-slate-900 mt-0.5">{activeSub.plan_name}</div>
                </div>
                <div>
                  <div className="text-slate-500">Status</div>
                  <div className="font-mono font-semibold text-slate-900 mt-0.5">{activeSub.status}</div>
                </div>
                <div>
                  <div className="text-slate-500">Price</div>
                  <div className="font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                    {formatMoney(activeSub.price_minor, activeSub.currency)} / mo
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Period End</div>
                  <div className="font-mono tabular-nums text-slate-900 mt-0.5">
                    {new Date(activeSub.current_period_end).toLocaleDateString()}
                  </div>
                </div>
              </div>

              {trialDaysLeft !== null && (
                <div className="flex items-center gap-2 bg-slate-50 border border-slate-200 rounded px-3 py-2 text-slate-700">
                  <Clock className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  <span>
                    14-calendar-day UTC trial active: <span className="font-mono font-semibold">{trialDaysLeft} days remaining</span>{' '}
                    (ends {new Date(activeSub.trial_ends_at!).toISOString().slice(0, 10)}).
                  </span>
                </div>
              )}

              {scope === 'ORGANISATION' && (
                <div className="flex items-center gap-2 text-[11px] text-slate-500">
                  <ShieldAlert className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  <span>
                    Safety L0–L3 engineering guardrails remain enforced on all plans and never downgrade during trial expiration.
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Server Entitlement Tester */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Gauge className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">Server-Side Entitlement Evaluation</h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={entitlementFeature}
              onChange={(e) => setEntitlementFeature(e.target.value)}
              className="flex-1 border border-slate-200 rounded px-3 py-2 text-xs bg-white font-mono"
            >
              {scope === 'ORGANISATION' ? (
                <>
                  <option value="staff_seats">staff_seats</option>
                  <option value="active_installations">active_installations</option>
                  <option value="lyra_diagnostics">lyra_diagnostics</option>
                  <option value="advanced_telemetry">advanced_telemetry</option>
                  <option value="whitelabel_pwa">whitelabel_pwa</option>
                </>
              ) : (
                <>
                  <option value="customer_installations">customer_installations</option>
                  <option value="customer_lyra">customer_lyra</option>
                  <option value="push_alerts">push_alerts</option>
                </>
              )}
            </select>
            <button
              type="button"
              onClick={handleCheckEntitlement}
              className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 whitespace-nowrap"
            >
              Evaluate Entitlement
            </button>
          </div>

          {entitlementDecision && (
            <div className="bg-slate-50 border border-slate-200 rounded p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-mono font-semibold text-slate-900">{entitlementDecision.feature}</span>
                <span
                  className={`inline-flex items-center gap-1 font-mono font-semibold ${
                    entitlementDecision.enabled ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {entitlementDecision.enabled ? (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5" />
                  )}
                  {entitlementDecision.enabled ? 'ENABLED' : 'DENIED'}
                </span>
              </div>
              <div className="text-slate-600">
                Reason: <span className="font-mono">{entitlementDecision.reason}</span> · Usage:{' '}
                <span className="font-mono tabular-nums">
                  {entitlementDecision.usage.current} / {entitlementDecision.limit.value ?? '∞'}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Plan Catalog Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {scopedPlans.map((plan) => {
          const isCurrent = activeSub?.plan_id === plan.id;
          return (
            <div key={plan.id} className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col justify-between space-y-4">
              <div className="space-y-3">
                <div>
                  <div className="text-xs font-mono text-slate-500">{plan.plan_key}</div>
                  <h4 className="text-base font-bold text-slate-900 mt-0.5">{plan.name}</h4>
                  <p className="text-xs text-slate-600 mt-1">{plan.target_audience}</p>
                </div>
                <div className="text-2xl font-bold font-mono tabular-nums text-slate-900">
                  {formatMoney(plan.price_minor, plan.currency)}
                  <span className="text-xs font-normal text-slate-500"> / {plan.billing_period.toLowerCase()}</span>
                </div>
                <ul className="space-y-1.5 pt-2 border-t border-slate-200 text-xs text-slate-700">
                  {plan.features.map((f) => (
                    <li key={f.feature_key} className="flex items-center justify-between gap-2">
                      <span>{f.label}</span>
                      <span className="font-mono font-semibold tabular-nums text-slate-900">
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
                onClick={() => handleCheckout(plan)}
                className={`w-full py-2 text-xs font-medium rounded border transition-colors ${
                  isCurrent
                    ? 'bg-slate-50 border-slate-300 text-slate-700 hover:bg-slate-100'
                    : 'bg-slate-900 border-slate-900 text-white hover:bg-slate-800'
                }`}
              >
                {isCurrent ? 'Renew / Re-Checkout Plan' : `Select ${plan.name}`}
              </button>
            </div>
          );
        })}
      </div>

      {/* Invoices & Webhook Audit Events */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex items-center gap-2">
            <FileText className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">Invoices</h3>
          </div>
          {invoices.length === 0 ? (
            <p className="text-xs text-slate-500">No invoices issued yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Invoice</th>
                    <th className="py-2 pr-3 font-medium">Amount</th>
                    <th className="py-2 pr-3 font-medium">Status</th>
                    <th className="py-2 font-medium">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {invoices.map((inv) => (
                    <tr key={inv.id}>
                      <td className="py-2 pr-3 font-mono font-medium">{inv.invoice_number}</td>
                      <td className="py-2 pr-3 font-mono tabular-nums">
                        {formatMoney(inv.amount_due_minor, inv.currency)}
                      </td>
                      <td className="py-2 pr-3 font-mono font-semibold text-emerald-700">{inv.status}</td>
                      <td className="py-2 font-mono tabular-nums text-slate-500">
                        {new Date(inv.paid_at || inv.due_at).toLocaleDateString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <h3 className="text-sm font-semibold text-slate-900">Verified Billing Webhook Log</h3>
          {billingEvents.length === 0 ? (
            <p className="text-xs text-slate-500">No webhook events recorded yet. Checkout settlement will log signed events here.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Event ID</th>
                    <th className="py-2 pr-3 font-medium">Type</th>
                    <th className="py-2 pr-3 font-medium">HMAC</th>
                    <th className="py-2 font-medium">State</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {billingEvents.map((ev) => (
                    <tr key={ev.id}>
                      <td className="py-2 pr-3 font-mono text-[11px]">{ev.provider_event_id}</td>
                      <td className="py-2 pr-3 font-mono">{ev.event_type}</td>
                      <td className="py-2 pr-3 font-mono text-emerald-700">
                        {ev.signature_verified ? 'VERIFIED' : 'INVALID'}
                      </td>
                      <td className="py-2 font-mono">{ev.processing_status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
