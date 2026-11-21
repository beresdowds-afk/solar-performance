import React, { useEffect, useState } from 'react';
import { Plus, Cpu, CheckCircle2, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../api';
import type { CalculationResult, EquipmentModel, Installation, LoadItem } from '../types';

interface RevisionRecord {
  id: string;
  revision_number: number;
  change_summary: string;
  source_type: string;
  created_at: string;
}

interface TwinPayload {
  installation: Installation;
  models: EquipmentModel[];
  loads: LoadItem[];
  revisions: RevisionRecord[];
  engineering: {
    loadHeadroom: CalculationResult;
    batteryAutonomy: CalculationResult;
    stringChecks: CalculationResult[];
    compatibilityCheck: CalculationResult | null;
  };
}

interface Props {
  installations: Installation[];
  selectedInstallationId: string;
  onSelectInstallation: (id: string) => void;
}

export const DigitalTwinView: React.FC<Props> = ({
  installations,
  selectedInstallationId,
  onSelectInstallation,
}) => {
  const [data, setData] = useState<TwinPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Add load item form
  const [showAddLoad, setShowAddLoad] = useState(false);
  const [applianceName, setApplianceName] = useState('');
  const [ratedWatts, setRatedWatts] = useState('1200');
  const [surgeWatts, setSurgeWatts] = useState('2400');
  const [dutyHours, setDutyHours] = useState('6');
  const [priorityTier, setPriorityTier] = useState<'critical' | 'essential' | 'discretionary'>('essential');
  const [sourceType, setSourceType] = useState('customer_statement');
  const [savingLoad, setSavingLoad] = useState(false);

  // Voc Hard Limit Tester
  const [seriesCount, setSeriesCount] = useState('10');
  const [minTempC, setMinTempC] = useState('10');
  const [vocResult, setVocResult] = useState<CalculationResult | null>(null);

  const loadTwin = async () => {
    if (!selectedInstallationId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<TwinPayload>(`/api/installations/${selectedInstallationId}/performance`);
      setData(res);
      if (res.installation.string_topology[0]) {
        setSeriesCount(String(res.installation.string_topology[0].modules_in_series));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load installation digital twin.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTwin();
  }, [selectedInstallationId]);

  const handleAddLoad = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data) return;
    setSavingLoad(true);
    try {
      await apiFetch(`/api/installations/${data.installation.id}/loads`, {
        method: 'POST',
        body: JSON.stringify({
          appliance_name: applianceName,
          rated_watts: Number(ratedWatts),
          surge_watts: Number(surgeWatts),
          duty_cycle_hours_per_day: Number(dutyHours),
          priority_tier: priorityTier,
          schedule_window: 'Scheduled',
          source_type: sourceType,
        }),
      });
      setShowAddLoad(false);
      setApplianceName('');
      await loadTwin();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add load item.');
    } finally {
      setSavingLoad(false);
    }
  };

  const runVocLimitTest = async () => {
    if (!data) return;
    const modModel = data.models.find((m) => m.id === data.installation.module_model_id);
    const invModel = data.models.find((m) => m.id === data.installation.inverter_model_id);
    try {
      const res = await apiFetch<CalculationResult>('/api/engineering/calculate', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'voc_limits',
          payload: {
            module_voc_stc_v: Number(modModel?.specs.voc_v ?? 49.75),
            module_vmp_stc_v: Number(modModel?.specs.vmp_v ?? 41.8),
            temp_coeff_voc_pct_per_c: Number(modModel?.specs.temp_coeff_voc_pct_c ?? -0.275),
            modules_in_series: Number(seriesCount),
            parallel_strings: 1,
            module_isc_stc_a: Number(modModel?.specs.isc_a ?? 13.93),
            min_expected_ambient_c: Number(minTempC),
            inverter_max_pv_v: Number(invModel?.specs.max_pv_input_v ?? 500),
            inverter_mppt_min_v: Number(invModel?.specs.mppt_min_v ?? 150),
            inverter_mppt_max_v: Number(invModel?.specs.mppt_max_v ?? 425),
            inverter_mppt_max_a: Number(invModel?.specs.mppt_max_a ?? 26),
          },
        }),
      });
      setVocResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Voc limit test failed.');
    }
  };

  if (loading && !data) {
    return <div className="bg-white border border-slate-200 rounded-lg p-8 text-sm text-slate-500">Loading digital twin...</div>;
  }

  if (!data) return null;

  const { installation, models, loads, revisions, engineering } = data;
  const invModel = models.find((m) => m.id === installation.inverter_model_id);
  const batModel = models.find((m) => m.id === installation.battery_model_id);
  const modModel = models.find((m) => m.id === installation.module_model_id);

  return (
    <div className="space-y-6">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-2.5 text-xs text-red-800">{error}</div>
      )}

      {/* Header Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <select
            value={selectedInstallationId}
            onChange={(e) => onSelectInstallation(e.target.value)}
            className="text-sm font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-md px-3 py-1.5"
          >
            {installations.map((i) => (
              <option key={i.id} value={i.id}>
                {i.site_name} · Rev {i.current_revision}
              </option>
            ))}
          </select>
          <span className="text-xs text-slate-500 font-mono">
            {installation.city}, {installation.country} · {installation.latitude.toFixed(4)}, {installation.longitude.toFixed(4)} ({installation.timezone})
          </span>
        </div>

        <div className="text-xs font-mono text-slate-600">
          Commissioned {installation.commissioning_date} · Baseline {installation.commissioning_baseline_kw} kW ({installation.baseline_source})
        </div>
      </div>

      {/* As-Built Hardware & String Topology */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs text-slate-500">Inverter Hardware</div>
          <div className="text-sm font-semibold text-slate-900 mt-1">
            {invModel?.manufacturer} {invModel?.model_number}
          </div>
          <div className="text-xs text-slate-500 mt-0.5">{invModel?.variant}</div>
          <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-2 gap-2 text-xs font-mono">
            <div>Continuous: {installation.inverter_capacity_kw} kW</div>
            <div>Surge: {installation.inverter_surge_kw} kW</div>
            <div>Max PV V: {String(invModel?.specs.max_pv_input_v ?? '—')} V</div>
            <div>MPPT: {String(invModel?.specs.mppt_min_v ?? '—')}–{String(invModel?.specs.mppt_max_v ?? '—')} V</div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs text-slate-500">Battery Storage Bank</div>
          <div className="text-sm font-semibold text-slate-900 mt-1">
            {batModel?.manufacturer} {batModel?.model_number}
          </div>
          <div className="text-xs text-slate-500 mt-0.5">{installation.battery_chemistry} · {batModel?.variant}</div>
          <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-2 gap-2 text-xs font-mono">
            <div>Nominal: {installation.battery_nominal_kwh} kWh</div>
            <div>Permitted DoD: {Math.round(installation.battery_permitted_dod * 100)}%</div>
            <div>Est. SoH: {Math.round(installation.battery_soh * 100)}%</div>
            <div>BMS: {String(batModel?.specs.bms_protocol ?? 'CAN')}</div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs text-slate-500">PV Array &amp; Compatibility Gate (ENG-006)</div>
          <div className="text-sm font-semibold text-slate-900 mt-1">
            {modModel?.manufacturer} {modModel?.model_number}
          </div>
          <div className="text-xs text-slate-500 mt-0.5">
            {installation.installed_capacity_kwp} kWp total across {installation.string_topology.length} MPPT string(s)
          </div>
          {engineering.compatibilityCheck && (
            <div className="mt-3 pt-3 border-t border-slate-100 flex items-center gap-2 text-xs">
              {engineering.compatibilityCheck.outputs.compatible ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span className="text-emerald-800 font-medium">
                    Voltage &amp; BMS Protocol Verified ({String(engineering.compatibilityCheck.outputs.matched_protocol)})
                  </span>
                </>
              ) : (
                <>
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                  <span className="text-red-800 font-medium">Compatibility Violation Detected</span>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* MPPT String Topology & Voc Engineering Validator */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-slate-900 mb-3">PV String &amp; MPPT Electrical Topology (DT-003 / ENG-002)</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2 pr-3 font-medium">MPPT Channel</th>
                  <th className="py-2 pr-3 font-medium">Topology</th>
                  <th className="py-2 pr-3 font-medium">Tilt / Azimuth</th>
                  <th className="py-2 pr-3 font-medium">Cold Voc</th>
                  <th className="py-2 font-medium">Limit Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono">
                {installation.string_topology.map((st, idx) => {
                  const check = engineering.stringChecks[idx];
                  const ok = check?.outputs.within_hard_limits;
                  return (
                    <tr key={st.mppt_channel} className="hover:bg-slate-50">
                      <td className="py-2.5 pr-3 font-semibold text-slate-900">{st.mppt_channel}</td>
                      <td className="py-2.5 pr-3 text-slate-700">
                        {st.modules_in_series}S × {st.parallel_strings}P
                      </td>
                      <td className="py-2.5 pr-3 text-slate-600">
                        {st.tilt_deg}° / {st.azimuth_deg}°
                      </td>
                      <td className="py-2.5 pr-3 text-slate-900">
                        {check ? `${check.outputs.string_voc_cold_v} V` : '—'}
                      </td>
                      <td className={`py-2.5 font-sans font-medium ${ok ? 'text-emerald-700' : 'text-red-700'}`}>
                        {ok ? 'Within Inverter Limits' : check?.constraint_violations[0]}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Deterministic Voc Limit Tester */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">String Voc Hard-Constraint Checker</h3>
          </div>
          <p className="text-xs text-slate-500">
            Verify series module count against cold-morning Voc limits before field rewiring (ENG-002 / ENG-008).
          </p>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <label className="block text-slate-600 mb-1">Modules in Series</label>
              <input
                type="number"
                min="1"
                max="24"
                value={seriesCount}
                onChange={(e) => setSeriesCount(e.target.value)}
                className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
              />
            </div>
            <div>
              <label className="block text-slate-600 mb-1">Min Site Ambient (°C)</label>
              <input
                type="number"
                min="-10"
                max="35"
                value={minTempC}
                onChange={(e) => setMinTempC(e.target.value)}
                className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
              />
            </div>
          </div>
          <button
            type="button"
            onClick={runVocLimitTest}
            className="w-full py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
          >
            Validate String Voltage Limits
          </button>

          {vocResult && (
            <div
              className={`p-3 rounded border text-xs font-mono space-y-1 ${
                vocResult.outputs.within_hard_limits
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-red-50 border-red-200 text-red-900'
              }`}
            >
              <div>Cold Voc: {String(vocResult.outputs.string_voc_cold_v)} V · Hot Vmp: {String(vocResult.outputs.string_vmp_hot_v)} V</div>
              {vocResult.constraint_violations.length > 0 ? (
                vocResult.constraint_violations.map((v, i) => <div key={i} className="font-sans font-medium">{v}</div>)
              ) : (
                <div className="font-sans font-medium">Safe: {String(vocResult.outputs.voltage_margin_v)} V margin below inverter ceiling.</div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Appliance & Load Inventory Table (DT-006 + DT-009 Source Provenance) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Site Appliance &amp; Load Behaviour Inventory</h3>
            <p className="text-xs text-slate-500">
              Distinguishes measured telemetry, commissioning measurements, nameplate ratings, and customer-reported loads (DT-009).
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowAddLoad(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Load / Appliance
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-4 font-medium">Appliance</th>
                <th className="py-2 pr-4 font-medium text-right">Rated (W)</th>
                <th className="py-2 pr-4 font-medium text-right">Surge (W)</th>
                <th className="py-2 pr-4 font-medium text-right">Duty (h/day)</th>
                <th className="py-2 pr-4 font-medium">Priority</th>
                <th className="py-2 pr-4 font-medium">Evidence Source</th>
                <th className="py-2 font-medium">Added</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loads.map((item) => (
                <tr key={item.id} className="hover:bg-slate-50">
                  <td className="py-2.5 pr-4 font-medium text-slate-900">{item.appliance_name}</td>
                  <td className="py-2.5 pr-4 text-right font-mono tabular-nums">{item.rated_watts}</td>
                  <td className="py-2.5 pr-4 text-right font-mono tabular-nums">{item.surge_watts}</td>
                  <td className="py-2.5 pr-4 text-right font-mono tabular-nums">{item.duty_cycle_hours_per_day}</td>
                  <td className="py-2.5 pr-4 capitalize text-slate-700">{item.priority_tier}</td>
                  <td className="py-2.5 pr-4 font-mono text-slate-600">{item.source_type}</td>
                  <td className="py-2.5 font-mono text-slate-500">{item.added_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Immutable Configuration Revision History (DT-008) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <h3 className="text-sm font-semibold text-slate-900 mb-3">Digital Twin Configuration Revision History (DT-008)</h3>
        <div className="space-y-2 text-xs">
          {revisions.map((rev) => (
            <div key={rev.id} className="flex flex-wrap items-center justify-between gap-2 py-2 border-b border-slate-100 last:border-b-0">
              <div>
                <span className="font-mono font-semibold text-slate-900">Rev {rev.revision_number}</span>
                <span className="mx-2 text-slate-300">·</span>
                <span className="text-slate-700">{rev.change_summary}</span>
              </div>
              <div className="font-mono text-slate-500">
                {rev.source_type} · {new Date(rev.created_at).toLocaleString()}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Modal: Add Load Item */}
      {showAddLoad && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Add Appliance to Digital Twin</h3>
            <p className="text-xs text-slate-500 mt-1">Creates an immutable configuration revision for historical auditability.</p>
            <form onSubmit={handleAddLoad} className="mt-4 space-y-3 text-sm">
              <div>
                <label className="block text-xs text-slate-600 mb-1">Appliance Name</label>
                <input
                  type="text"
                  required
                  placeholder="e.g., 2 HP Deep Well Pump"
                  value={applianceName}
                  onChange={(e) => setApplianceName(e.target.value)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5"
                />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Rated (W)</label>
                  <input
                    type="number"
                    required
                    value={ratedWatts}
                    onChange={(e) => setRatedWatts(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Surge (W)</label>
                  <input
                    type="number"
                    required
                    value={surgeWatts}
                    onChange={(e) => setSurgeWatts(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Hours/Day</label>
                  <input
                    type="number"
                    step="0.5"
                    required
                    value={dutyHours}
                    onChange={(e) => setDutyHours(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Priority Tier</label>
                  <select
                    value={priorityTier}
                    onChange={(e) => setPriorityTier(e.target.value as 'critical' | 'essential' | 'discretionary')}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white"
                  >
                    <option value="critical">Critical</option>
                    <option value="essential">Essential</option>
                    <option value="discretionary">Discretionary</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Evidence Source</label>
                  <select
                    value={sourceType}
                    onChange={(e) => setSourceType(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white"
                  >
                    <option value="customer_statement">Customer Statement</option>
                    <option value="nameplate">Appliance Nameplate</option>
                    <option value="commissioning_measurement">Commissioning Measurement</option>
                    <option value="device_telemetry">Smart Meter Telemetry</option>
                  </select>
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button type="button" onClick={() => setShowAddLoad(false)} className="px-4 py-2 text-xs text-slate-600">
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingLoad}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                >
                  {savingLoad ? 'Recording Revision...' : 'Save to Digital Twin'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
