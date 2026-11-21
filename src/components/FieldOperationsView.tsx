import React, { useEffect, useState } from 'react';
import { Wrench, CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../api';
import type { TenantUser, WorkOrder } from '../types';

interface Props {
  users: TenantUser[];
  activeTenantId: string;
}

export const FieldOperationsView: React.FC<Props> = ({ users, activeTenantId }) => {
  const [workOrders, setWorkOrders] = useState<WorkOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string>('');
  const [techId, setTechId] = useState('');
  const [findings, setFindings] = useState('');
  const [rootCause, setRootCause] = useState('');
  const [correctiveAction, setCorrectiveAction] = useState('');
  const [partsUsed, setPartsUsed] = useState('');
  const [customerConfirmed, setCustomerConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);

  const technicians = users.filter((u) => u.role === 'technician');

  const loadOrders = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<{ workOrders: WorkOrder[] }>('/api/work-orders');
      setWorkOrders(res.workOrders);
      if (res.workOrders[0]) {
        const target = res.workOrders.find((w) => w.id === selectedId) || res.workOrders[0];
        selectOrder(target);
      } else {
        setSelectedId('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load work orders.');
    } finally {
      setLoading(false);
    }
  };

  const selectOrder = (wo: WorkOrder) => {
    setSelectedId(wo.id);
    setTechId(wo.assigned_technician_id || '');
    setFindings(wo.technician_findings || '');
    setRootCause(wo.confirmed_root_cause || '');
    setCorrectiveAction(wo.corrective_action || '');
    setPartsUsed(wo.parts_used || '');
    setCustomerConfirmed(wo.customer_confirmed);
  };

  useEffect(() => {
    loadOrders();
  }, [activeTenantId]);

  const activeOrder = workOrders.find((w) => w.id === selectedId) || null;

  const handleUpdateOrder = async (targetStatus: 'assigned' | 'in_progress' | 'completed') => {
    if (!activeOrder) return;
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/api/work-orders/${activeOrder.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          assigned_technician_id: techId || null,
          status: targetStatus,
          technician_findings: findings,
          confirmed_root_cause: rootCause,
          corrective_action: correctiveAction,
          parts_used: partsUsed,
          customer_confirmed: customerConfirmed,
        }),
      });
      await loadOrders();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update work order.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800">{error}</div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200">
            <h2 className="text-sm font-semibold text-slate-900">Field Work Orders (FSM-001 – FSM-004)</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Escalated L3 diagnostic briefs &amp; technician root-cause verification
            </p>
          </div>

          <div className="divide-y divide-slate-100">
            {loading && workOrders.length === 0 ? (
              <div className="p-6 text-xs text-slate-500">Loading work orders...</div>
            ) : workOrders.length === 0 ? (
              <div className="p-6 text-xs text-slate-500">No field work orders in this tenant workspace.</div>
            ) : (
              workOrders.map((wo) => (
                <button
                  key={wo.id}
                  type="button"
                  onClick={() => selectOrder(wo)}
                  className={`w-full text-left p-4 hover:bg-slate-50 ${
                    wo.id === selectedId ? 'bg-amber-50/60' : 'bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between text-[11px] font-mono">
                    <span className="text-slate-500">{wo.id} · {wo.site_name}</span>
                    <span
                      className={
                        wo.priority === 'critical_safety'
                          ? 'text-red-700 font-semibold'
                          : wo.status === 'completed'
                            ? 'text-emerald-700 font-semibold'
                            : 'text-amber-700 font-semibold'
                      }
                    >
                      {wo.priority === 'critical_safety' ? 'CRITICAL SAFETY' : wo.status.toUpperCase()}
                    </span>
                  </div>
                  <div className="text-xs text-slate-800 mt-1 line-clamp-2">{wo.diagnostic_brief}</div>
                  <div className="text-[11px] text-slate-500 mt-1.5">
                    Technician: {wo.assigned_technician_name || 'Unassigned'} · Case {wo.case_id}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5">
          {!activeOrder ? (
            <div className="p-8 text-center text-sm text-slate-500">Select a work order to inspect diagnostic brief and log field findings.</div>
          ) : (
            <div className="space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100">
                <div>
                  <div className="text-xs font-mono text-slate-500">
                    {activeOrder.id} · {activeOrder.site_name} · Linked Case {activeOrder.case_id}
                  </div>
                  <h3 className="text-base font-semibold text-slate-900 mt-0.5 flex items-center gap-2">
                    <Wrench className="w-4 h-4 text-slate-700" />
                    Field Diagnostic Brief &amp; Closure Report
                  </h3>
                </div>
                <span className="text-xs font-mono font-semibold text-slate-900">
                  Status: {activeOrder.status.toUpperCase()}
                </span>
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded p-4 text-xs space-y-2">
                <div className="font-semibold text-slate-900">AI Escalation Diagnostic Brief</div>
                <p className="text-slate-700 whitespace-pre-wrap leading-relaxed">{activeOrder.diagnostic_brief}</p>
                <div className="font-semibold text-slate-900 pt-2">Recommended Inspection Plan</div>
                <ul className="list-disc pl-5 space-y-1 text-slate-700">
                  {activeOrder.inspection_plan.map((step, i) => (
                    <li key={i}>{step}</li>
                  ))}
                </ul>
              </div>

              <div className="space-y-3 text-xs">
                <div>
                  <label className="block text-slate-600 mb-1 font-medium">Assigned Field Technician (FSM-002)</label>
                  <select
                    value={techId}
                    onChange={(e) => setTechId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white text-sm"
                  >
                    <option value="">-- Select Qualified Technician --</option>
                    {technicians.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({t.region})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-slate-600 mb-1 font-medium">Technician Inspection Findings</label>
                  <textarea
                    rows={2}
                    value={findings}
                    onChange={(e) => setFindings(e.target.value)}
                    placeholder="Measured string Voc/Isc, thermal camera observations, DC isolator state..."
                    className="w-full border border-slate-200 rounded p-2.5 text-sm"
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-slate-600 mb-1 font-medium">
                      Confirmed Root Cause (Separate from AI Hypothesis)
                    </label>
                    <input
                      type="text"
                      value={rootCause}
                      onChange={(e) => setRootCause(e.target.value)}
                      placeholder="e.g., Blown 15A DC fuse on MPPT2 + loose MC4"
                      className="w-full border border-slate-200 rounded px-3 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1 font-medium">Parts Replaced / Used</label>
                    <input
                      type="text"
                      value={partsUsed}
                      onChange={(e) => setPartsUsed(e.target.value)}
                      placeholder="e.g., 1x 1000V 15A gPV Fuse, 2x MC4 pair"
                      className="w-full border border-slate-200 rounded px-3 py-1.5 text-sm"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-slate-600 mb-1 font-medium">Corrective Action Taken</label>
                  <textarea
                    rows={2}
                    value={correctiveAction}
                    onChange={(e) => setCorrectiveAction(e.target.value)}
                    placeholder="Describe repair, re-crimping, commissioning re-verification..."
                    className="w-full border border-slate-200 rounded p-2.5 text-sm"
                  />
                </div>

                <label className="flex items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={customerConfirmed}
                    onChange={(e) => setCustomerConfirmed(e.target.checked)}
                    className="accent-slate-900"
                  />
                  <span>Customer confirmed post-service restoration (FSM-004)</span>
                </label>

                <div className="flex flex-wrap justify-end gap-2 pt-3 border-t border-slate-100">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleUpdateOrder('assigned')}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50"
                  >
                    Save Assignment
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleUpdateOrder('in_progress')}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50"
                  >
                    Mark In Progress
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleUpdateOrder('completed')}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-md hover:bg-emerald-800"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Complete &amp; Close Case
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
