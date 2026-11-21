import React, { useEffect, useState } from 'react';
import { CalendarCheck, ShieldCheck, Plus, CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../api';
import type { EquipmentModel, Installation, MaintenanceSchedule, WarrantyRecord } from '../types';

interface Props {
  installations: Installation[];
  activeTenantId: string;
}

export const MaintenanceWarrantyView: React.FC<Props> = ({ installations, activeTenantId }) => {
  const [warranties, setWarranties] = useState<WarrantyRecord[]>([]);
  const [schedules, setSchedules] = useState<MaintenanceSchedule[]>([]);
  const [models, setModels] = useState<EquipmentModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Add Warranty Modal
  const [showAddWarranty, setShowAddWarranty] = useState(false);
  const [warInstId, setWarInstId] = useState('');
  const [warModelId, setWarModelId] = useState('');
  const [warSerial, setWarSerial] = useState('');
  const [warRole, setWarRole] = useState<'inverter' | 'battery' | 'pv_module'>('inverter');
  const [warProvider, setWarProvider] = useState('');
  const [warStart, setWarStart] = useState('');
  const [warMonths, setWarMonths] = useState('60');
  const [warProof, setWarProof] = useState('');

  // Add Maintenance Modal
  const [showAddMaint, setShowAddMaint] = useState(false);
  const [mntInstId, setMntInstId] = useState('');
  const [mntTitle, setMntTitle] = useState('');
  const [mntInterval, setMntInterval] = useState('90');
  const [mntDue, setMntDue] = useState('');

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [ops, kb] = await Promise.all([
        apiFetch<{ warranties: WarrantyRecord[]; schedules: MaintenanceSchedule[] }>('/api/operations/maintenance-warranty'),
        apiFetch<{ models: EquipmentModel[] }>('/api/equipment/knowledge'),
      ]);
      setWarranties(ops.warranties);
      setSchedules(ops.schedules);
      setModels(kb.models);
      if (installations[0]) {
        if (!warInstId) setWarInstId(installations[0].id);
        if (!mntInstId) setMntInstId(installations[0].id);
      }
      if (kb.models[0] && !warModelId) setWarModelId(kb.models[0].id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load warranties & maintenance.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [activeTenantId]);

  const handleCompleteMaintenance = async (id: string) => {
    setError(null);
    try {
      await apiFetch(`/api/operations/maintenance/${id}/complete`, { method: 'PATCH' });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to complete maintenance task.');
    }
  };

  const handleSubmitClaim = async (war: WarrantyRecord, nextStatus: 'draft' | 'submitted') => {
    setError(null);
    try {
      await apiFetch(`/api/operations/warranties/${war.id}/claim`, {
        method: 'PATCH',
        body: JSON.stringify({
          claim_status: nextStatus,
          claim_notes: `Claim ${nextStatus} for ${war.serial_number} (${war.model_label})`,
        }),
      });
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Warranty claim update failed.');
    }
  };

  const handleCreateWarranty = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiFetch('/api/operations/warranties', {
        method: 'POST',
        body: JSON.stringify({
          installation_id: warInstId || installations[0]?.id,
          equipment_model_id: warModelId || models[0]?.id,
          serial_number: warSerial,
          component_role: warRole,
          warranty_provider: warProvider,
          start_date: warStart || undefined,
          term_months: Number(warMonths),
          proof_of_purchase_ref: warProof || undefined,
          terms_summary: `${warMonths}-month coverage via ${warProvider}`,
        }),
      });
      setShowAddWarranty(false);
      setWarSerial('');
      setWarProof('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register warranty.');
    }
  };

  const handleCreateMaint = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiFetch('/api/operations/maintenance', {
        method: 'POST',
        body: JSON.stringify({
          installation_id: mntInstId || installations[0]?.id,
          task_title: mntTitle,
          interval_days: Number(mntInterval),
          next_due_at: mntDue || new Date(Date.now() + 30 * 86400 * 1000).toISOString().slice(0, 10),
          assigned_role: 'technician',
          checklist: ['Inspect DC/AC isolators & terminations', 'Verify telemetry post-service'],
        }),
      });
      setShowAddMaint(false);
      setMntTitle('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to schedule maintenance.');
    }
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800">{error}</div>
      )}

      {/* Preventive Maintenance Schedules (FSM-006) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2">
            <CalendarCheck className="w-4 h-4 text-slate-700" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Preventive Maintenance Schedules (FSM-006)</h2>
              <p className="text-xs text-slate-500">
                Manufacturer-aligned inspection intervals with automated next-due advancement upon completion
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowAddMaint(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Schedule
          </button>
        </div>

        {loading ? (
          <div className="text-xs text-slate-500 py-4">Loading schedules...</div>
        ) : schedules.length === 0 ? (
          <div className="text-xs text-slate-500 py-4">No preventive maintenance schedules configured.</div>
        ) : (
          <div className="space-y-3">
            {schedules.map((sch) => (
              <div key={sch.id} className="border border-slate-200 rounded-md p-4 flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-sm text-slate-900">{sch.task_title}</span>
                    <span
                      className={`font-mono font-semibold ${
                        sch.status === 'overdue'
                          ? 'text-red-700'
                          : sch.status === 'due_soon'
                            ? 'text-amber-700'
                            : 'text-emerald-700'
                      }`}
                    >
                      [{sch.status.replace('_', ' ').toUpperCase()}]
                    </span>
                  </div>
                  <div className="text-slate-600 font-mono">
                    {sch.site_name} · Every {sch.interval_days}d · Next Due: {sch.next_due_at} · Last Completed:{' '}
                    {sch.last_completed_at || 'Never'}
                  </div>
                  <div className="text-slate-500">Checklist: {sch.checklist.join(' · ')}</div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCompleteMaintenance(sch.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-md hover:bg-emerald-800 whitespace-nowrap shrink-0"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Mark Completed &amp; Advance
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Warranty Management & Claims (FSM-005) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-slate-700" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Warranty Registry &amp; Claims (FSM-005)</h2>
              <p className="text-xs text-slate-500">
                Status derived strictly from start dates, term months, and proof-of-purchase; missing proof flags Uncertain
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowAddWarranty(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Register Warranty
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-4 font-medium">Site &amp; Component</th>
                <th className="py-2 pr-4 font-medium">Serial / Proof Ref</th>
                <th className="py-2 pr-4 font-medium">Term</th>
                <th className="py-2 pr-4 font-medium">Derived Status</th>
                <th className="py-2 pr-4 font-medium">Claim State</th>
                <th className="py-2 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {warranties.map((w) => (
                <tr key={w.id} className="hover:bg-slate-50">
                  <td className="py-2.5 pr-4">
                    <div className="font-medium text-slate-900">{w.site_name}</div>
                    <div className="text-slate-500 font-mono text-[11px]">
                      {w.component_role} · {w.model_label}
                    </div>
                  </td>
                  <td className="py-2.5 pr-4 font-mono text-[11px]">
                    <div>S/N: {w.serial_number}</div>
                    <div className={w.proof_of_purchase_ref ? 'text-slate-500' : 'text-amber-700 font-semibold'}>
                      Proof: {w.proof_of_purchase_ref || 'MISSING'}
                    </div>
                  </td>
                  <td className="py-2.5 pr-4 font-mono">
                    {w.term_months} mo (from {w.start_date || 'Unknown'})
                  </td>
                  <td className="py-2.5 pr-4 font-mono font-semibold">
                    <span
                      className={
                        w.derived_status === 'active'
                          ? 'text-emerald-700'
                          : w.derived_status === 'uncertain' || w.derived_status === 'expiring_soon'
                            ? 'text-amber-700'
                            : 'text-red-700'
                      }
                    >
                      {w.derived_status.replace('_', ' ').toUpperCase()}
                    </span>
                  </td>
                  <td className="py-2.5 pr-4 font-mono uppercase text-slate-700">{w.claim_status}</td>
                  <td className="py-2.5 text-right space-x-2 whitespace-nowrap">
                    {w.claim_status === 'none' && (
                      <button
                        type="button"
                        onClick={() => handleSubmitClaim(w, 'draft')}
                        className="px-2.5 py-1 text-xs border border-slate-200 rounded hover:bg-slate-50"
                      >
                        Start Claim Draft
                      </button>
                    )}
                    {(w.claim_status === 'none' || w.claim_status === 'draft') && (
                      <button
                        type="button"
                        onClick={() => handleSubmitClaim(w, 'submitted')}
                        className="px-2.5 py-1 text-xs font-medium text-white bg-slate-900 rounded hover:bg-slate-800"
                      >
                        Submit Claim
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add Warranty Modal */}
      {showAddWarranty && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Register Equipment Warranty</h3>
            <form onSubmit={handleCreateWarranty} className="mt-4 space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Installation</label>
                  <select
                    value={warInstId}
                    onChange={(e) => setWarInstId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white text-xs"
                  >
                    {installations.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.site_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Model</label>
                  <select
                    value={warModelId}
                    onChange={(e) => setWarModelId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white text-xs"
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.manufacturer} {m.model_number}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Serial Number</label>
                  <input
                    type="text"
                    required
                    value={warSerial}
                    onChange={(e) => setWarSerial(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Component Role</label>
                  <select
                    value={warRole}
                    onChange={(e) => setWarRole(e.target.value as typeof warRole)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white text-xs"
                  >
                    <option value="inverter">Inverter</option>
                    <option value="battery">Battery</option>
                    <option value="pv_module">PV Module</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Provider</label>
                  <input
                    type="text"
                    required
                    value={warProvider}
                    onChange={(e) => setWarProvider(e.target.value)}
                    placeholder="e.g., Deye Nigeria"
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Term (Months)</label>
                  <input
                    type="number"
                    required
                    value={warMonths}
                    onChange={(e) => setWarMonths(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Start Date (Optional)</label>
                  <input
                    type="date"
                    value={warStart}
                    onChange={(e) => setWarStart(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Proof Ref (Blank = Uncertain)</label>
                  <input
                    type="text"
                    value={warProof}
                    onChange={(e) => setWarProof(e.target.value)}
                    placeholder="Invoice #..."
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button type="button" onClick={() => setShowAddWarranty(false)} className="px-4 py-2 text-xs text-slate-600">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md">
                  Save Warranty
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Maintenance Modal */}
      {showAddMaint && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Schedule Preventive Maintenance</h3>
            <form onSubmit={handleCreateMaint} className="mt-4 space-y-3 text-sm">
              <div>
                <label className="block text-xs text-slate-600 mb-1">Installation</label>
                <select
                  value={mntInstId}
                  onChange={(e) => setMntInstId(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white text-xs"
                >
                  {installations.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.site_name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-600 mb-1">Task Title</label>
                <input
                  type="text"
                  required
                  value={mntTitle}
                  onChange={(e) => setMntTitle(e.target.value)}
                  placeholder="e.g., Semi-Annual Surge Arrester & Earthing Check"
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 text-xs"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Interval (Days)</label>
                  <input
                    type="number"
                    required
                    value={mntInterval}
                    onChange={(e) => setMntInterval(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Next Due Date</label>
                  <input
                    type="date"
                    value={mntDue}
                    onChange={(e) => setMntDue(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-xs"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button type="button" onClick={() => setShowAddMaint(false)} className="px-4 py-2 text-xs text-slate-600">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md">
                  Create Schedule
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
