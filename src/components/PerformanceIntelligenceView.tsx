import React, { useEffect, useState } from 'react';
import { CloudSun, RefreshCw, PlusCircle, AlertTriangle, ArrowUpRight } from 'lucide-react';
import { apiFetch } from '../api';
import { PerformanceCharts } from './PerformanceCharts';
import type {
  CalculationResult,
  EquipmentModel,
  Installation,
  LoadItem,
  TelemetryPoint,
  WeatherSnapshot,
} from '../types';

interface PerformancePayload {
  installation: Installation;
  models: EquipmentModel[];
  telemetry: TelemetryPoint[];
  loads: LoadItem[];
  weather: WeatherSnapshot;
  engineering: {
    performanceBalance: CalculationResult;
    loadHeadroom: CalculationResult;
    batteryAutonomy: CalculationResult;
    stringChecks: CalculationResult[];
  };
}

interface Props {
  installations: Installation[];
  selectedInstallationId: string;
  onSelectInstallation: (id: string) => void;
  onOpenLyraCaseForInstallation: (instId: string) => void;
}

export const PerformanceIntelligenceView: React.FC<Props> = ({
  installations,
  selectedInstallationId,
  onSelectInstallation,
  onOpenLyraCaseForInstallation,
}) => {
  const [data, setData] = useState<PerformancePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshingWeather, setRefreshingWeather] = useState(false);

  // Manual / OCR reading modal state (TEL-006)
  const [showReadingModal, setShowReadingModal] = useState(false);
  const [manualPv, setManualPv] = useState('3.8');
  const [manualLoad, setManualLoad] = useState('1.9');
  const [manualSoc, setManualSoc] = useState('72');
  const [manualSource, setManualSource] = useState<'manual' | 'ocr'>('manual');
  const [manualFault, setManualFault] = useState('');
  const [savingReading, setSavingReading] = useState(false);

  // Live deterministic what-if simulation controls (ENG-001)
  const [simIrradiance, setSimIrradiance] = useState(750);
  const [simTempC, setSimTempC] = useState(32);
  const [simLoadKw, setSimLoadKw] = useState(1.8);
  const [simCalcResult, setSimCalcResult] = useState<CalculationResult | null>(null);

  const loadPerformance = async (refreshWeather = false) => {
    if (!selectedInstallationId) return;
    if (refreshWeather) setRefreshingWeather(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<PerformancePayload>(
        `/api/installations/${selectedInstallationId}/performance${refreshWeather ? '?refreshWeather=1' : ''}`
      );
      setData(res);
      if (res.weather.current_ghi_wm2 !== null) {
        setSimIrradiance(Math.round(res.weather.current_ghi_wm2));
      }
      if (res.weather.current_temp_c !== null) {
        setSimTempC(Math.round(res.weather.current_temp_c));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load performance telemetry.');
    } finally {
      setLoading(false);
      setRefreshingWeather(false);
    }
  };

  useEffect(() => {
    loadPerformance(false);
  }, [selectedInstallationId]);

  const runSensitivitySimulation = async () => {
    if (!data) return;
    try {
      const calc = await apiFetch<CalculationResult>('/api/engineering/calculate', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'pv_yield',
          payload: {
            installed_capacity_kwp: data.installation.installed_capacity_kwp,
            poa_irradiance_wm2: simIrradiance,
            ambient_temp_c: simTempC,
            system_derate_factor: data.installation.system_derate_factor,
          },
        }),
      });
      setSimCalcResult(calc);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sensitivity calculation failed.');
    }
  };

  const handleLogReading = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data) return;
    setSavingReading(true);
    try {
      await apiFetch(`/api/installations/${data.installation.id}/manual-reading`, {
        method: 'POST',
        body: JSON.stringify({
          pv_kw: Number(manualPv),
          load_kw: Number(manualLoad),
          battery_soc_pct: Number(manualSoc),
          irradiance_wm2: data.weather.current_ghi_wm2 ?? 650,
          ambient_temp_c: data.weather.current_temp_c ?? 30,
          source_type: manualSource,
          fault_code: manualFault.trim() || undefined,
        }),
      });
      setShowReadingModal(false);
      setManualFault('');
      await loadPerformance(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save manual reading.');
    } finally {
      setSavingReading(false);
    }
  };

  if (installations.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center">
        <h2 className="text-lg font-semibold text-slate-900">No Installations in Active Tenant</h2>
        <p className="text-sm text-slate-600 mt-1">
          Register an installation digital twin in this workspace to analyse solar capacity, expected yield, weather, and load.
        </p>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-24 bg-white border border-slate-200 rounded-lg animate-pulse" />
        <div className="h-80 bg-white border border-slate-200 rounded-lg animate-pulse" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="bg-white border border-red-200 rounded-lg p-6 text-sm text-red-700">
        {error}
      </div>
    );
  }

  if (!data) return null;

  const { installation, telemetry, weather, engineering } = data;
  const perf = engineering.performanceBalance.outputs;
  const autonomy = engineering.batteryAutonomy.outputs;
  const headroom = engineering.loadHeadroom.outputs;
  const autonomyRange = (autonomy.autonomy_range_hours as number[]) ?? [0, 0];
  const perfRatio = Number(perf.performance_vs_expected_pct ?? 0);
  const genToLoad = Number(perf.generation_to_load_ratio ?? 0);
  const missingIntervals = Number(perf.missing_or_excluded_intervals ?? 0);

  const driverExplanation: Record<string, { title: string; summary: string; severity: string }> = {
    generation_underperformance_vs_weather: {
      title: 'Array Output Below Weather-Adjusted Expectation',
      summary: `Actual harvest (${perf.total_actual_kwh} kWh) is tracking at ${perfRatio}% of expected (${perf.total_expected_kwh} kWh) under current irradiance. Inspect MPPT string balance and hardware logs rather than assuming weather deficit.`,
      severity: 'Fault / Deficit Suspected',
    },
    load_demand_exceeds_harvest: {
      title: 'Load Growth Exceeding Solar & Battery Balance',
      summary: `Solar generation matches weather expectation (${perfRatio}%), but cumulative load (${perf.total_load_kwh} kWh) outpaces PV harvest (Gen/Load ratio ${genToLoad}x), accelerating nocturnal battery depletion.`,
      severity: 'Load / Expectation Imbalance',
    },
    inverter_headroom_constraint: {
      title: 'Inverter Continuous / Surge Headroom Constrained',
      summary: `Peak site load (${perf.peak_load_kw} kW) approaches thermally adjusted inverter continuous capacity (${headroom.effective_continuous_kw} kW). Motor surge events risk overload trips.`,
      severity: 'Overload Risk',
    },
    balanced_operation: {
      title: 'System Operating Within Expected Envelope',
      summary: `Measured PV generation aligns closely with weather-adjusted expected yield (${perfRatio}%) and site load demand.`,
      severity: 'Nominal',
    },
  };

  const activeDriver = driverExplanation[String(perf.dominant_diagnostic_driver)] ?? driverExplanation.balanced_operation;

  return (
    <div className="space-y-6">
      {/* Site Context & Live Weather Toolbar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <div>
            <label htmlFor="site-select" className="block text-xs text-slate-500 mb-1">
              Active Installation Digital Twin
            </label>
            <select
              id="site-select"
              value={selectedInstallationId}
              onChange={(e) => onSelectInstallation(e.target.value)}
              className="text-sm font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-md px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-amber-500"
            >
              {installations.map((inst) => (
                <option key={inst.id} value={inst.id}>
                  {inst.site_name} ({inst.city}) · {inst.installed_capacity_kwp} kWp
                </option>
              ))}
            </select>
          </div>

          <div className="h-9 w-px bg-slate-200 hidden sm:block" />

          <div className="text-xs text-slate-600 space-y-0.5">
            <div className="flex items-center gap-2">
              <CloudSun className="w-4 h-4 text-amber-600" />
              <span className="font-medium text-slate-900">
                {weather.status === 'unavailable'
                  ? 'Weather Unavailable'
                  : `${weather.current_ghi_wm2 ?? '—'} W/m² GHI · ${weather.current_temp_c ?? '—'}°C · ${weather.current_cloud_cover_pct ?? '—'}% cloud`}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 font-mono">
              {weather.provider} · {weather.status} · {weather.data_type}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => loadPerformance(true)}
            disabled={refreshingWeather}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshingWeather ? 'animate-spin' : ''}`} />
            {refreshingWeather ? 'Refreshing Weather' : 'Refresh Weather'}
          </button>

          <button
            type="button"
            onClick={() => setShowReadingModal(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            Log Manual / OCR Reading
          </button>

          <button
            type="button"
            onClick={() => onOpenLyraCaseForInstallation(installation.id)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            Diagnose with LYRA
            <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {weather.error_message && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-2.5 text-xs text-amber-900 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
          <span>{weather.error_message}</span>
        </div>
      )}

      {/* 5-Column Relationship KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Installed Capacity</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {installation.installed_capacity_kwp.toFixed(2)} <span className="text-sm font-normal text-slate-500">kWp</span>
          </div>
          <div className="mt-2 text-xs text-slate-500 font-mono">
            Inverter {installation.inverter_capacity_kw} kW · Surge {installation.inverter_surge_kw} kW
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Expected Output (48h)</div>
          <div className="mt-1.5 text-2xl font-semibold text-sky-700 font-mono tabular-nums">
            {Number(perf.total_expected_kwh).toFixed(1)} <span className="text-sm font-normal text-slate-500">kWh</span>
          </div>
          <div className="mt-2 text-xs text-slate-500 font-mono">
            Avg GHI {String(perf.avg_irradiance_wm2)} W/m² · Derate {installation.system_derate_factor}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Actual Measured Output</div>
          <div className="mt-1.5 text-2xl font-semibold text-amber-700 font-mono tabular-nums">
            {Number(perf.total_actual_kwh).toFixed(1)} <span className="text-sm font-normal text-slate-500">kWh</span>
          </div>
          <div className={`mt-2 text-xs font-mono ${perfRatio < 75 ? 'text-red-700' : 'text-emerald-700'}`}>
            {perfRatio.toFixed(1)}% of Expected · Peak {String(perf.peak_pv_kw)} kW
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Load Behaviour (48h)</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {Number(perf.total_load_kwh).toFixed(1)} <span className="text-sm font-normal text-slate-500">kWh</span>
          </div>
          <div className={`mt-2 text-xs font-mono ${Number(headroom.surge_headroom_kw) < 0 ? 'text-red-700' : 'text-slate-600'}`}>
            Peak {String(perf.peak_load_kw)} kW · Headroom {String(headroom.continuous_headroom_kw)} kW
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Battery Autonomy Range</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {autonomyRange[0]}–{autonomyRange[1]} <span className="text-sm font-normal text-slate-500">hrs</span>
          </div>
          <div className="mt-2 text-xs text-slate-500 font-mono">
            {installation.battery_nominal_kwh} kWh {installation.battery_chemistry} · {Math.round(installation.battery_permitted_dod * 100)}% DoD
          </div>
        </div>
      </div>

      {/* Synchronized Performance & SOC Charts */}
      <PerformanceCharts
        telemetry={telemetry}
        installedCapacityKwp={installation.installed_capacity_kwp}
        inverterCapacityKw={installation.inverter_capacity_kw}
      />

      {/* Diagnostic Gap Attribution & Deterministic Sensitivity */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-900">
              Deterministic Performance Attribution (ENG-005 · v{engineering.performanceBalance.engine_version})
            </h3>
            <span className="text-xs font-medium text-amber-800">{activeDriver.severity}</span>
          </div>

          <div className="mt-4 space-y-4">
            <div>
              <div className="text-sm font-semibold text-slate-900">{activeDriver.title}</div>
              <p className="text-sm text-slate-600 mt-1 leading-relaxed">{activeDriver.summary}</p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 text-xs">
              <div>
                <div className="text-slate-500">Capacity Utilization</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">{String(perf.capacity_utilization_pct)}%</div>
              </div>
              <div>
                <div className="text-slate-500">Gen / Load Ratio</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">{String(perf.generation_to_load_ratio)}x</div>
              </div>
              <div>
                <div className="text-slate-500">Grid Supplement</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">{String(perf.total_grid_kwh)} kWh</div>
              </div>
              <div>
                <div className="text-slate-500">Data Quality Gaps</div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">{missingIntervals} intervals</div>
              </div>
            </div>

            <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded p-3 space-y-1">
              <div className="font-medium text-slate-700">Engine Provenance &amp; Assumptions</div>
              {engineering.performanceBalance.assumptions.map((a, i) => (
                <div key={i}>· {a}</div>
              ))}
            </div>
          </div>
        </div>

        {/* Live What-If Sensitivity Panel */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5">
          <div className="pb-3 border-b border-slate-100">
            <h3 className="text-sm font-semibold text-slate-900">
              Expected vs. Load Sensitivity Simulator
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Test how weather irradiance, temperature, and load changes alter output &amp; battery balance
            </p>
          </div>

          <div className="mt-4 space-y-3.5 text-xs">
            <div>
              <div className="flex justify-between text-slate-700 mb-1">
                <span>Solar Irradiance (GHI)</span>
                <span className="font-mono font-medium">{simIrradiance} W/m²</span>
              </div>
              <input
                type="range"
                min={100}
                max={1100}
                step={25}
                value={simIrradiance}
                onChange={(e) => setSimIrradiance(Number(e.target.value))}
                className="w-full accent-amber-600"
              />
            </div>

            <div>
              <div className="flex justify-between text-slate-700 mb-1">
                <span>Ambient Temperature</span>
                <span className="font-mono font-medium">{simTempC}°C</span>
              </div>
              <input
                type="range"
                min={15}
                max={45}
                step={1}
                value={simTempC}
                onChange={(e) => setSimTempC(Number(e.target.value))}
                className="w-full accent-amber-600"
              />
            </div>

            <div>
              <div className="flex justify-between text-slate-700 mb-1">
                <span>Target Continuous Site Load</span>
                <span className="font-mono font-medium">{simLoadKw.toFixed(1)} kW</span>
              </div>
              <input
                type="range"
                min={0.4}
                max={Math.max(5, installation.inverter_capacity_kw * 1.2)}
                step={0.1}
                value={simLoadKw}
                onChange={(e) => setSimLoadKw(Number(e.target.value))}
                className="w-full accent-slate-900"
              />
            </div>

            <button
              type="button"
              onClick={runSensitivitySimulation}
              className="w-full py-2 px-4 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors"
            >
              Run Deterministic Simulation
            </button>

            {simCalcResult && (
              <div className="bg-slate-50 border border-slate-200 rounded p-3 space-y-1.5 font-mono text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-600">Modelled PV Output:</span>
                  <span className="font-semibold text-sky-700">{String(simCalcResult.outputs.expected_kw)} kW</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600">PV Cell Temperature:</span>
                  <span className="text-slate-900">{String(simCalcResult.outputs.cell_temp_c)}°C</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600">Net Battery Charge/Draw:</span>
                  <span
                    className={
                      Number(simCalcResult.outputs.expected_kw) - simLoadKw >= 0
                        ? 'text-emerald-700 font-semibold'
                        : 'text-red-700 font-semibold'
                    }
                  >
                    {(Number(simCalcResult.outputs.expected_kw) - simLoadKw).toFixed(2)} kW
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 pt-1 border-t border-slate-200">
                  Engine v{simCalcResult.engine_version} · Range [{(simCalcResult.outputs.expected_range_kw as number[]).join('–')} kW]
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Modal: Log Manual or OCR Site Reading (TEL-006) */}
      {showReadingModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Log Manual or Display-OCR Reading</h3>
            <p className="text-xs text-slate-500 mt-1">
              Recorded distinctly from automated inverter telemetry with explicit source attribution (TEL-006).
            </p>
            <form onSubmit={handleLogReading} className="mt-4 space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">PV Output (kW)</label>
                  <input
                    type="number"
                    step="0.1"
                    required
                    value={manualPv}
                    onChange={(e) => setManualPv(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Site Load (kW)</label>
                  <input
                    type="number"
                    step="0.1"
                    required
                    value={manualLoad}
                    onChange={(e) => setManualLoad(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono text-sm"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Battery SOC (%)</label>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    required
                    value={manualSoc}
                    onChange={(e) => setManualSoc(e.target.value)}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-600 mb-1">Source Confidence Type</label>
                  <select
                    value={manualSource}
                    onChange={(e) => setManualSource(e.target.value as 'manual' | 'ocr')}
                    className="w-full border border-slate-200 rounded px-3 py-1.5 text-sm bg-white"
                  >
                    <option value="manual">Technician / Customer Manual</option>
                    <option value="ocr">Inverter Display Photo OCR</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-600 mb-1">Observed Fault Code (Optional)</label>
                <input
                  type="text"
                  placeholder="e.g., F56, F18"
                  value={manualFault}
                  onChange={(e) => setManualFault(e.target.value)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono text-sm"
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowReadingModal(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-600 hover:text-slate-900"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingReading}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                >
                  {savingReading ? 'Saving...' : 'Save Observation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
