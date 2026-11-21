import React, { useEffect, useState } from 'react';
import { Shield, CheckCircle2, Play, Lock } from 'lucide-react';
import { apiFetch } from '../api';
import type { AuditEvent, Tenant, TenantUser } from '../types';

interface SelfTestResult {
  engine_version: string;
  passed: number;
  failed: number;
  cases: Array<{ name: string; passed: boolean; details: string }>;
}

interface Props {
  tenants: Tenant[];
  users: TenantUser[];
  activeTenant: Tenant | null;
  activeUser: TenantUser | null;
  onSwitchContext: (tenantId: string, userId?: string) => Promise<void>;
  onRefreshContext: () => Promise<void>;
}

export const GovernanceView: React.FC<Props> = ({
  tenants,
  users,
  activeTenant,
  activeUser,
  onSwitchContext,
  onRefreshContext,
}) => {
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [selfTest, setSelfTest] = useState<SelfTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const loadAudit = async () => {
    try {
      const res = await apiFetch<{ events: AuditEvent[] }>('/api/audit-events');
      setAuditEvents(res.events);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load audit log.');
    }
  };

  useEffect(() => {
    loadAudit();
  }, [activeTenant?.id]);

  const handleToggleShadowMode = async () => {
    if (!activeTenant) return;
    setSavingPolicy(true);
    setError(null);
    try {
      await apiFetch('/api/tenants/current', {
        method: 'PATCH',
        body: JSON.stringify({ shadow_mode: !activeTenant.shadow_mode }),
      });
      await onRefreshContext();
      await loadAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update shadow mode.');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleRunSelfTest = async () => {
    setError(null);
    try {
      const res = await apiFetch<SelfTestResult>('/api/engineering/self-test');
      setSelfTest(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Self-test execution failed.');
    }
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800">{error}</div>
      )}

      {/* Multi-Tenant Isolation & RBAC Switcher */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Lock className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              Multi-Tenant Isolation &amp; Role Context (INS-001 / Section 5.2)
            </h3>
          </div>
          <p className="text-xs text-slate-600">
            Switching tenants validates server-side membership and isolates customers, installations, telemetry, cases, and private SOPs while preserving shared approved equipment documentation.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block text-slate-600 mb-1 font-medium">Active Installer Tenant</label>
              <select
                value={activeTenant?.id || ''}
                onChange={(e) => onSwitchContext(e.target.value)}
                className="w-full border border-slate-200 rounded px-3 py-2 bg-slate-50 text-sm font-medium"
              >
                {tenants.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.primary_region})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-slate-600 mb-1 font-medium">Active User / RBAC Role</label>
              <select
                value={activeUser?.id || ''}
                onChange={(e) => onSwitchContext(activeTenant?.id || 'tenant-helios-ng', e.target.value)}
                className="w-full border border-slate-200 rounded px-3 py-2 bg-slate-50 text-sm font-medium"
              >
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} · {u.role}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {activeTenant && (
            <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-4">
              <div>
                <div className="text-xs font-semibold text-slate-900">Shadow Mode &amp; Human Review Gate (AI-010)</div>
                <div className="text-xs text-slate-500">
                  {activeTenant.shadow_mode
                    ? 'Enabled: LYRA drafts require human staff authorization before customer delivery.'
                    : 'Disabled: L0/L1 responses deliver autonomously (L3 safety still escalates).'}
                </div>
              </div>
              <button
                type="button"
                disabled={savingPolicy}
                onClick={handleToggleShadowMode}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-md border whitespace-nowrap shrink-0 ${
                  activeTenant.shadow_mode
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {activeTenant.shadow_mode ? 'Shadow Mode: ON' : 'Shadow Mode: OFF'}
              </button>
            </div>
          )}
        </div>

        {/* Platform Safety Policy & Engineering Self-Test */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-slate-700" />
              <h3 className="text-sm font-semibold text-slate-900">
                Platform Safety Matrix (L0–L3) &amp; Engine Verification
              </h3>
            </div>
            <button
              type="button"
              onClick={handleRunSelfTest}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              Run Engineering Tests
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
              <div className="font-mono font-semibold text-slate-900">L0 — Explain</div>
              <div className="text-slate-600 mt-0.5">Weather, energy balance &amp; fault explanations</div>
            </div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
              <div className="font-mono font-semibold text-slate-900">L1 — Safe Customer Checks</div>
              <div className="text-slate-600 mt-0.5">Observe display, switch off discretionary loads</div>
            </div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
              <div className="font-mono font-semibold text-slate-900">L2 — Remote Configuration</div>
              <div className="text-slate-600 mt-0.5">Deferred from MVP; requires explicit approval</div>
            </div>
            <div className="p-2.5 bg-red-50 border border-red-200 rounded">
              <div className="font-mono font-semibold text-red-800">L3 — Physical Work</div>
              <div className="text-red-700 mt-0.5">Qualified technician only; hard-blocked for AI</div>
            </div>
          </div>

          {selfTest && (
            <div className="pt-2 border-t border-slate-100 space-y-1.5 text-xs">
              <div className="font-mono font-semibold text-emerald-700 flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" />
                Engineering Engine v{selfTest.engine_version}: {selfTest.passed}/{selfTest.passed + selfTest.failed} deterministic unit vectors passed
              </div>
              {selfTest.cases.map((c, i) => (
                <div key={i} className="text-slate-600 font-mono text-[11px]">
                  [{c.passed ? 'PASS' : 'FAIL'}] {c.name} — {c.details}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Immutable Audit Log */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <h3 className="text-sm font-semibold text-slate-900 mb-3">
          Immutable Tenant &amp; Governance Audit Log ({auditEvents.length})
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-4 font-medium">Timestamp</th>
                <th className="py-2 pr-4 font-medium">Action</th>
                <th className="py-2 pr-4 font-medium">Actor Role</th>
                <th className="py-2 pr-4 font-medium">Resource</th>
                <th className="py-2 font-medium">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
              {auditEvents.map((ev) => (
                <tr key={ev.id} className="hover:bg-slate-50">
                  <td className="py-2 pr-4 text-slate-500 whitespace-nowrap">
                    {new Date(ev.created_at).toLocaleString()}
                  </td>
                  <td className="py-2 pr-4 font-semibold text-slate-900">{ev.action}</td>
                  <td className="py-2 pr-4 text-slate-600">{ev.actor_role}</td>
                  <td className="py-2 pr-4 text-slate-700">
                    {ev.resource_type}:{ev.resource_id}
                  </td>
                  <td className="py-2 text-slate-500 truncate max-w-md">{JSON.stringify(ev.details)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
