import React, { useMemo, useState } from 'react';
import type { TelemetryPoint } from '../types';

interface Props {
  telemetry: TelemetryPoint[];
  installedCapacityKwp: number;
  inverterCapacityKw: number;
}

export const PerformanceCharts: React.FC<Props> = ({
  telemetry,
  installedCapacityKwp,
  inverterCapacityKw,
}) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [windowMode, setWindowMode] = useState<'24h' | '48h'>('48h');

  const points = useMemo(() => {
    return windowMode === '24h' ? telemetry.slice(-24) : telemetry;
  }, [telemetry, windowMode]);

  const width = 920;
  const height = 300;
  const socHeight = 128;
  const padL = 52;
  const padR = 54;
  const padT = 20;
  const padB = 30;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const maxKw = useMemo(() => {
    const vals = [installedCapacityKwp, inverterCapacityKw];
    for (const p of points) {
      if (p.pv_kw !== null) vals.push(p.pv_kw);
      if (p.expected_kw !== null) vals.push(p.expected_kw);
      if (p.load_kw !== null) vals.push(p.load_kw);
    }
    return Math.ceil(Math.max(...vals, 5) * 1.12);
  }, [points, installedCapacityKwp, inverterCapacityKw]);

  const xFor = (i: number) =>
    points.length <= 1 ? padL : padL + (i / (points.length - 1)) * innerW;

  const yKw = (kw: number) => padT + innerH - (Math.max(0, kw) / maxKw) * innerH;
  const yIrr = (wm2: number) => padT + innerH - (Math.min(1100, Math.max(0, wm2)) / 1100) * innerH;
  const ySoc = (soc: number) => 16 + (socHeight - 40) - (Math.min(100, Math.max(0, soc)) / 100) * (socHeight - 40);

  const buildPolyline = (getter: (p: TelemetryPoint) => number | null, yFn: (v: number) => number) => {
    const segments: string[] = [];
    let current: string[] = [];
    points.forEach((p, idx) => {
      const val = getter(p);
      if (val === null || p.quality_flag === 'gap') {
        if (current.length > 0) {
          segments.push(current.join(' '));
          current = [];
        }
      } else {
        current.push(`${xFor(idx).toFixed(1)},${yFn(val).toFixed(1)}`);
      }
    });
    if (current.length > 0) segments.push(current.join(' '));
    return segments;
  };

  const expectedSegments = buildPolyline((p) => p.expected_kw, yKw);
  const actualSegments = buildPolyline((p) => p.pv_kw, yKw);
  const loadSegments = buildPolyline((p) => p.load_kw, yKw);
  const socSegments = buildPolyline((p) => p.battery_soc_pct, ySoc);

  const hovered = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1];

  const formatTime = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  };

  const formatDateShort = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  if (points.length === 0) {
    return (
      <div className="border border-slate-200 bg-white rounded-lg p-8 text-center text-sm text-slate-500">
        No telemetry intervals recorded for this installation yet.
      </div>
    );
  }

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-5">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-4">
        <div>
          <h3 className="text-base font-semibold text-slate-900">
            Capacity, Weather-Adjusted Expected Yield, Actual Output &amp; Load Behaviour
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Synchronized {windowMode} hourly alignment · Telemetry gaps flagged explicitly · Hover to inspect intervals
          </p>
        </div>

        <div className="flex items-center gap-4">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
            <button
              type="button"
              onClick={() => setWindowMode('24h')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                windowMode === '24h' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Last 24h
            </button>
            <button
              type="button"
              onClick={() => setWindowMode('48h')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                windowMode === '48h' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Last 48h
            </button>
          </div>
        </div>
      </div>

      {/* Legend + Live Readout Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 mb-3 border-b border-slate-100 text-xs">
        <div className="flex flex-wrap items-center gap-4 text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-4 h-0.5 border-t border-dashed border-slate-400 inline-block" />
            Installed Capacity ({installedCapacityKwp} kWp)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-4 h-0.5 bg-sky-500 inline-block" />
            Expected Yield (kW)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-4 h-0.5 bg-amber-600 inline-block" />
            Actual PV Output (kW)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-4 h-0.5 bg-rose-600 inline-block" />
            Load Demand (kW)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 bg-amber-100 border border-amber-200 inline-block" />
            Irradiance (W/m²)
          </span>
        </div>

        {hovered && (
          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-slate-700 bg-slate-50 px-2.5 py-1 rounded border border-slate-200">
            <span>{formatDateShort(hovered.timestamp)} {formatTime(hovered.timestamp)}</span>
            <span aria-hidden="true">·</span>
            <span className="text-sky-700">Exp {hovered.expected_kw ?? '—'} kW</span>
            <span className="text-amber-700">Act {hovered.pv_kw ?? 'GAP'} kW</span>
            <span className="text-rose-700">Load {hovered.load_kw ?? '—'} kW</span>
            <span className="text-emerald-700">SOC {hovered.battery_soc_pct ?? '—'}%</span>
            <span className="text-slate-600">GHI {hovered.irradiance_wm2 ?? '—'} W/m²</span>
          </div>
        )}
      </div>

      {/* Primary Multi-Axis Chart */}
      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-auto min-w-[680px] select-none"
          onMouseLeave={() => setHoverIdx(null)}
        >
          {/* Horizontal grid lines */}
          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const val = maxKw * frac;
            const y = yKw(val);
            return (
              <g key={frac}>
                <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#f1f5f9" strokeWidth="1" />
                <text x={padL - 8} y={y + 3} textAnchor="end" className="fill-slate-400 text-[10px] font-mono">
                  {val.toFixed(1)}
                </text>
              </g>
            );
          })}

          {/* Right Axis Irradiance Labels */}
          {[0, 550, 1100].map((wm2) => {
            const y = yIrr(wm2);
            return (
              <text key={wm2} x={width - padR + 8} y={y + 3} textAnchor="start" className="fill-amber-600/70 text-[10px] font-mono">
                {wm2}
              </text>
            );
          })}

          {/* Axis Units */}
          <text x={12} y={padT + 10} className="fill-slate-400 text-[10px] font-mono">kW</text>
          <text x={width - padR + 8} y={padT + 10} className="fill-amber-600/70 text-[10px] font-mono">W/m²</text>

          {/* Irradiance Backdrop Bars */}
          {points.map((p, idx) => {
            const ghi = p.irradiance_wm2 ?? 0;
            if (ghi <= 0) return null;
            const barW = Math.max(4, innerW / points.length - 2);
            const x = xFor(idx) - barW / 2;
            const y = yIrr(ghi);
            return (
              <rect
                key={`irr-${idx}`}
                x={x}
                y={y}
                width={barW}
                height={padT + innerH - y}
                fill="#fef3c7"
                opacity="0.7"
                rx="1"
              />
            );
          })}

          {/* Telemetry Gap Highlights (TEL-005) */}
          {points.map((p, idx) => {
            if (p.quality_flag !== 'gap') return null;
            const x = xFor(idx);
            return (
              <g key={`gap-${idx}`}>
                <rect x={x - 6} y={padT} width={12} height={innerH} fill="#f1f5f9" stroke="#cbd5e1" strokeDasharray="2 2" />
                <text x={x} y={padT + 12} textAnchor="middle" className="fill-slate-500 text-[9px] font-mono">
                  GAP
                </text>
              </g>
            );
          })}

          {/* Installed Capacity Reference Line */}
          <line
            x1={padL}
            y1={yKw(installedCapacityKwp)}
            x2={width - padR}
            y2={yKw(installedCapacityKwp)}
            stroke="#94a3b8"
            strokeWidth="1.25"
            strokeDasharray="5 4"
          />

          {/* Expected Yield Line */}
          {expectedSegments.map((pts, i) => (
            <polyline
              key={`exp-${i}`}
              fill="none"
              stroke="#0284c7"
              strokeWidth="2"
              strokeDasharray="4 3"
              points={pts}
            />
          ))}

          {/* Actual Output Line */}
          {actualSegments.map((pts, i) => (
            <polyline
              key={`act-${i}`}
              fill="none"
              stroke="#d97706"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={pts}
            />
          ))}

          {/* Load Behaviour Line */}
          {loadSegments.map((pts, i) => (
            <polyline
              key={`load-${i}`}
              fill="none"
              stroke="#dc2626"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={pts}
            />
          ))}

          {/* Fault markers */}
          {points.map((p, idx) => {
            if (!p.fault_code) return null;
            const x = xFor(idx);
            const y = yKw(p.load_kw ?? 0);
            return (
              <g key={`flt-${idx}`}>
                <circle cx={x} cy={y} r="4.5" fill="#dc2626" stroke="#ffffff" strokeWidth="1.5" />
                <text x={x} y={y - 8} textAnchor="middle" className="fill-red-700 text-[9px] font-mono font-semibold">
                  {p.fault_code}
                </text>
              </g>
            );
          })}

          {/* X-axis timestamps every ~6 steps */}
          {points.map((p, idx) => {
            if (idx % Math.max(1, Math.floor(points.length / 8)) !== 0 && idx !== points.length - 1) return null;
            return (
              <text key={`xt-${idx}`} x={xFor(idx)} y={height - 8} textAnchor="middle" className="fill-slate-400 text-[10px] font-mono">
                {formatTime(p.timestamp)}
              </text>
            );
          })}

          {/* Hover Vertical Crosshair */}
          {hoverIdx !== null && points[hoverIdx] && (
            <line
              x1={xFor(hoverIdx)}
              y1={padT}
              x2={xFor(hoverIdx)}
              y2={padT + innerH}
              stroke="#0f172a"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
          )}

          {/* Invisible Hover Hit Zones */}
          {points.map((_, idx) => {
            const stepW = innerW / Math.max(1, points.length - 1);
            return (
              <rect
                key={`hit-${idx}`}
                x={xFor(idx) - stepW / 2}
                y={padT}
                width={stepW}
                height={innerH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(idx)}
              />
            );
          })}
        </svg>

        {/* Secondary Synchronized Strip: Battery State of Charge (%) */}
        <div className="mt-2 pt-2 border-t border-slate-100">
          <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
            <span>Battery State of Charge (SOC %)</span>
            <span className="font-mono">Reserve Cutoff Band: 10–20%</span>
          </div>
          <svg viewBox={`0 0 ${width} ${socHeight}`} className="w-full h-auto min-w-[680px] select-none">
            {[20, 50, 100].map((lvl) => (
              <g key={lvl}>
                <line x1={padL} y1={ySoc(lvl)} x2={width - padR} y2={ySoc(lvl)} stroke={lvl === 20 ? '#fecaca' : '#f1f5f9'} strokeWidth="1" strokeDasharray={lvl === 20 ? '3 3' : undefined} />
                <text x={padL - 8} y={ySoc(lvl) + 3} textAnchor="end" className="fill-slate-400 text-[10px] font-mono">
                  {lvl}%
                </text>
              </g>
            ))}
            {socSegments.map((pts, i) => (
              <polyline
                key={`soc-${i}`}
                fill="none"
                stroke="#16a34a"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={pts}
              />
            ))}
            {hoverIdx !== null && points[hoverIdx] && (
              <line
                x1={xFor(hoverIdx)}
                y1={10}
                x2={xFor(hoverIdx)}
                y2={socHeight - 16}
                stroke="#0f172a"
                strokeWidth="1"
                strokeDasharray="2 2"
              />
            )}
          </svg>
        </div>
      </div>
    </div>
  );
};
