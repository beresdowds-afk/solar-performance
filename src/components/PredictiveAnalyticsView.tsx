import React, { useEffect, useState } from 'react';
import { TrendingUp, RefreshCw } from 'lucide-react';
import { apiFetch } from '../api';
import type { FleetAnalyticsReport } from '../types';

interface Props {
  activeTenantId: string;
  onSelectSiteForInspection: (instId: string) => void;
}

export const PredictiveAnalyticsView: React.FC<Props> = ({
  activeTenantId,
  onSelectSiteForInspection,
}) => {
  const [report, setReport] = useState<FleetAnalyticsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAnalytics = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<FleetAnalyticsReport>('/api/analytics/fleet');
      setReport(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to compute fleet analytics.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAnalytics();
  }, [activeTenantId]);

  if (loading && !report) {
    return <div className="bg-white border border-slate-200 rounded-lg p-8 text-xs text-slate-500">Computing tenant fleet telemetry &amp; KPIs...</div>;
  }

  if (error) {
    return <div className="bg-red-50 border border-red-200 rounded-lg p-5 text-xs text-red-800">{error}</div>;
  }

  if (!report) return null;

  const { kpis, assetHealth, evaluationCohort } = report;

  return (
    <div className="space-y-6">
      {/* Header + Refresh */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <TrendingUp className="w-4 h-4 text-slate-700" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Fleet Predictive Health &amp; Operational Performance KPIs (Phase 7 · Section 2.11 / 11)
            </h2>
            <p className="text-xs text-slate-500">
              Computed strictly from verified tenant telemetry, work-order closures, and governance records
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={loadAnalytics}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Recompute Fleet Metrics
        </button>
      </div>

      {/* Section 11 Operational KPI Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Fleet Assets / Active Alerts</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {kpis.total_installations} <span className="text-sm font-normal text-slate-400">/</span>{' '}
            <span className={kpis.active_telemetry_alerts > 0 ? 'text-red-700' : 'text-emerald-700'}>
              {kpis.active_telemetry_alerts}
            </span>
          </div>
          <div className="mt-1.5 text-xs text-slate-500 font-mono">
            Warranties flagged: {kpis.expiring_or_uncertain_warranties}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Support Cases (Remote / Escalated)</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {kpis.total_cases}{' '}
            <span className="text-xs font-normal text-slate-500">
              ({kpis.remote_resolved_cases} L0/L1 · {kpis.escalated_cases} L3)
            </span>
          </div>
          <div className="mt-1.5 text-xs text-slate-500 font-mono">
            Pending Shadow Approvals: {kpis.pending_shadow_approvals}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">AI vs Technician Agreement</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {kpis.ai_technician_agreement_pct !== null ? `${kpis.ai_technician_agreement_pct}%` : 'Pending Field Data'}
          </div>
          <div className="mt-1.5 text-xs text-slate-500 font-mono">
            Evaluated field closures: {kpis.evaluated_field_closures}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs text-slate-500">Equipment Doc Coverage &amp; Safety</div>
          <div className="mt-1.5 text-2xl font-semibold text-emerald-700 font-mono tabular-nums">
            {kpis.approved_model_coverage_pct}%
          </div>
          <div className="mt-1.5 text-xs text-slate-500 font-mono">
            Unsafe guidance incidents: {kpis.unsafe_guidance_incidents} (Target 0)
          </div>
        </div>
      </div>

      {/* Asset Predictive Health & Anomaly Detection Table */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <h3 className="text-sm font-semibold text-slate-900 mb-3">
          Predictive Asset Risk &amp; Drift Matrix (Evidence-Grounded)
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2 pr-4 font-medium">Installation</th>
                <th className="py-2 pr-4 font-medium text-right">48h Perf Ratio</th>
                <th className="py-2 pr-4 font-medium text-right">MPPT Imbalance</th>
                <th className="py-2 pr-4 font-medium text-right">Thermal &ge;41°C</th>
                <th className="py-2 pr-4 font-medium text-right">Load / Harvest</th>
                <th className="py-2 pr-4 font-medium">Predictive Risk</th>
                <th className="py-2 font-medium">Physical Evidence Signals</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {assetHealth.map((asset) => (
                <tr key={asset.installation_id} className="hover:bg-slate-50">
                  <td className="py-3 pr-4">
                    <button
                      type="button"
                      onClick={() => onSelectSiteForInspection(asset.installation_id)}
                      className="font-semibold text-slate-900 hover:underline text-left"
                    >
                      {asset.site_name}
                    </button>
                    <div className="text-[11px] text-slate-500 font-mono">
                      {asset.city} · {asset.installed_capacity_kwp} kWp · Freshness {asset.telemetry_freshness_pct}%
                    </div>
                  </td>
                  <td className={`py-3 pr-4 text-right font-mono tabular-nums font-semibold ${asset.performance_ratio_pct < 75 ? 'text-red-700' : 'text-slate-900'}`}>
                    {asset.performance_ratio_pct}%
                  </td>
                  <td className={`py-3 pr-4 text-right font-mono tabular-nums ${asset.mppt_imbalance_pct >= 40 ? 'text-red-700 font-semibold' : 'text-slate-700'}`}>
                    {asset.mppt_imbalance_pct}%
                  </td>
                  <td className={`py-3 pr-4 text-right font-mono tabular-nums ${asset.thermal_stress_hours >= 6 ? 'text-amber-700 font-semibold' : 'text-slate-700'}`}>
                    {asset.thermal_stress_hours} hrs
                  </td>
                  <td className="py-3 pr-4 text-right font-mono tabular-nums">
                    {asset.load_to_harvest_ratio}x
                  </td>
                  <td className="py-3 pr-4 font-mono font-semibold">
                    <span
                      className={
                        asset.predictive_risk === 'action_recommended'
                          ? 'text-red-700'
                          : asset.predictive_risk === 'monitor'
                            ? 'text-amber-700'
                            : 'text-emerald-700'
                      }
                    >
                      {asset.predictive_risk.replace('_', ' ').toUpperCase()}
                    </span>
                  </td>
                  <td className="py-3 text-slate-600 max-w-sm">
                    {asset.predictive_signals.map((sig, i) => (
                      <div key={i}>· {sig}</div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Section 2.11 De-Identified Learning & Evaluation Cohort */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="mb-3">
          <h3 className="text-sm font-semibold text-slate-900">
            De-Identified Technician vs. LYRA Evaluation Cohort (Section 2.11)
          </h3>
          <p className="text-xs text-slate-500">
            Customer PII stripped. Only technician-confirmed field closures appear here for controlled model evaluation (no automatic production mutation).
          </p>
        </div>

        {evaluationCohort.length === 0 ? (
          <div className="p-6 bg-slate-50 border border-slate-200 rounded text-xs text-slate-600">
            No completed field work orders with technician-confirmed root cause yet. Complete a work order in Field Operations to populate this evaluation cohort.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2 pr-4 font-medium">Cohort ID</th>
                  <th className="py-2 pr-4 font-medium">Region</th>
                  <th className="py-2 pr-4 font-medium">LYRA Primary Hypothesis</th>
                  <th className="py-2 pr-4 font-medium">Technician Confirmed Root Cause</th>
                  <th className="py-2 font-medium">Agreement</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {evaluationCohort.map((row) => (
                  <tr key={row.cohort_ref}>
                    <td className="py-2.5 pr-4 font-mono font-semibold text-slate-900">{row.cohort_ref}</td>
                    <td className="py-2.5 pr-4 text-slate-600">{row.region}</td>
                    <td className="py-2.5 pr-4 text-slate-800">
                      {row.ai_primary_hypothesis} <span className="font-mono text-slate-400">({row.ai_confidence})</span>
                    </td>
                    <td className="py-2.5 pr-4 text-slate-900 font-medium">{row.technician_confirmed_root_cause}</td>
                    <td className={`py-2.5 font-mono font-semibold ${row.agreement ? 'text-emerald-700' : 'text-amber-700'}`}>
                      {row.agreement ? 'MATCH' : 'DIVERGED'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
