import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Wifi,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../api';
import type {
  CommHardwareDevice,
  Installation,
  InverterAsset,
  ManufacturerId,
  ManufacturerSummary,
  NormalizedFaultEvent,
  TenantUser,
  VendorCloudAccount,
} from '../types';

export const ManufacturersHealthPanel: React.FC<{
  activeTenantId: string;
  activeUser: TenantUser | null;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}> = ({ activeTenantId, activeUser, onNotice, onError }) => {
  const [manufacturers, setManufacturers] = useState<ManufacturerSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterMode, setFilterMode] = useState<'all' | 'cloud' | 'local' | 'controllable'>('all');
  const [search, setSearch] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ manufacturers: ManufacturerSummary[] }>('/api/v1/manufacturers');
      setManufacturers(res.manufacturers);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to load manufacturer registry.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [activeTenantId]);

  const handleResetCircuit = async (mfrId: ManufacturerId) => {
    try {
      await apiFetch(`/api/v1/adapters/${mfrId}/reset-circuit`, { method: 'POST' });
      onNotice(`Circuit breaker reset to CLOSED for ${mfrId}.`);
      await load();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to reset circuit breaker.');
    }
  };

  const filtered = manufacturers.filter((m) => {
    if (filterMode === 'cloud' && !m.cloud_endpoints.official_cloud_api_available) return false;
    if (filterMode === 'local' && m.cloud_endpoints.official_cloud_api_available) return false;
    if (filterMode === 'controllable' && ['monitoring_only', 'read_only_local'].includes(m.control_tier)) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.supported_models.some((sm) => sm.model_number.toLowerCase().includes(q))
      );
    }
    return true;
  });

  const officialCloudCount = manufacturers.filter((m) => m.cloud_endpoints.official_cloud_api_available).length;
  const localOnlyCount = manufacturers.length - officialCloudCount;
  const canReset = activeUser && ['installer_principal', 'platform_admin'].includes(activeUser.role);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <div className="text-slate-500">Registered Manufacturers</div>
          <div className="text-xl font-semibold text-slate-900 font-mono mt-1">{manufacturers.length}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <div className="text-slate-500">Official Cloud APIs</div>
          <div className="text-xl font-semibold text-emerald-700 font-mono mt-1">{officialCloudCount}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <div className="text-slate-500">Local Modbus / MQTT Only</div>
          <div className="text-xl font-semibold text-amber-700 font-mono mt-1">{localOnlyCount}</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <div className="text-slate-500">Open Circuit Breakers</div>
          <div className="text-xl font-semibold text-slate-900 font-mono mt-1">
            {manufacturers.filter((m) => m.adapter_health?.circuit_state === 'OPEN').length}
          </div>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">14-Manufacturer Adapter Registry &amp; Isolated Health</h3>
            <p className="text-xs text-slate-500">
              Configurable registry separating official documented cloud APIs from local Modbus/MQTT-only integrations.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <input
              type="text"
              placeholder="Search brand or model..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="border border-slate-200 rounded px-2.5 py-1.5 text-xs"
            />
            <select
              value={filterMode}
              onChange={(e) => setFilterMode(e.target.value as typeof filterMode)}
              className="border border-slate-200 rounded px-2.5 py-1.5 bg-white text-xs"
            >
              <option value="all">All 14 Brands</option>
              <option value="cloud">Official Cloud API (6)</option>
              <option value="local">Local Modbus/MQTT Only (8)</option>
              <option value="controllable">Supports L2 Control</option>
            </select>
            <button
              type="button"
              onClick={load}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 rounded hover:bg-slate-50"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>
        </div>

        {loading ? (
          <div className="text-xs text-slate-500 py-6">Loading 14-manufacturer registry...</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 font-medium">
                  <th className="py-2 pr-3">Manufacturer</th>
                  <th className="py-2 pr-3">Integration Mode</th>
                  <th className="py-2 pr-3">Control Capability</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Models &amp; Comm</th>
                  <th className="py-2 pr-3">Circuit / Polls</th>
                  <th className="py-2 text-right">Assets</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((m) => {
                  const h = m.adapter_health;
                  return (
                    <tr key={m.id} className="align-top hover:bg-slate-50/70">
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold text-slate-900">{m.name}</div>
                        <div className="font-mono text-[11px] text-slate-500">{m.primary_adapter_type}</div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div
                          className={`font-medium ${
                            m.cloud_endpoints.official_cloud_api_available ? 'text-emerald-700' : 'text-amber-700'
                          }`}
                        >
                          {m.cloud_endpoints.official_cloud_api_available
                            ? 'Official Cloud API + Local'
                            : 'Local Modbus / MQTT Only'}
                        </div>
                        <div className="text-[11px] text-slate-500 max-w-[210px] truncate" title={m.api_docs_availability}>
                          {m.api_docs_availability}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px]">
                        <span
                          className={
                            ['monitoring_only', 'read_only_local'].includes(m.control_tier)
                              ? 'text-slate-600'
                              : 'text-emerald-700 font-semibold'
                          }
                        >
                          {m.control_tier}
                        </span>
                        <div className="text-slate-400">
                          {m.control_capabilities.length > 0
                            ? `${m.control_capabilities.length} controllable params`
                            : 'Read-only monitoring'}
                        </div>
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-700">{m.integration_status}</td>
                      <td className="py-2.5 pr-3 text-[11px] text-slate-600">
                        <div>{m.supported_models.length} catalog models</div>
                        <div className="text-slate-400">{m.comm_modules.map((c) => c.hardware_model).slice(0, 2).join(', ')}</div>
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px]">
                        <div className="flex items-center gap-2">
                          <span
                            className={
                              h?.circuit_state === 'OPEN'
                                ? 'text-red-700 font-semibold'
                                : h?.circuit_state === 'HALF_OPEN'
                                  ? 'text-amber-700 font-semibold'
                                  : 'text-emerald-700'
                            }
                          >
                            {h?.circuit_state || 'CLOSED'}
                          </span>
                          {canReset && h?.circuit_state === 'OPEN' && (
                            <button
                              type="button"
                              onClick={() => handleResetCircuit(m.id)}
                              className="text-[10px] underline text-slate-700 hover:text-slate-900"
                            >
                              Reset
                            </button>
                          )}
                        </div>
                        <div className="text-slate-500">
                          OK: {h?.polls_succeeded ?? 0} · Fail: {h?.polls_failed ?? 0} · 429: {h?.rate_limit_hits ?? 0}
                        </div>
                      </td>
                      <td className="py-2.5 text-right font-mono font-semibold text-slate-900">
                        {m.registered_inverters_count}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export const InvertersOnboardingPanel: React.FC<{
  installations: Installation[];
  activeTenantId: string;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onRefreshParent: () => void;
}> = ({ installations, activeTenantId, onNotice, onError, onRefreshParent }) => {
  const [manufacturers, setManufacturers] = useState<ManufacturerSummary[]>([]);
  const [inverters, setInverters] = useState<InverterAsset[]>([]);
  const [commDevices, setCommDevices] = useState<CommHardwareDevice[]>([]);
  const [vendorAccounts, setVendorAccounts] = useState<VendorCloudAccount[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [filterMfr, setFilterMfr] = useState('');
  const [filterInst, setFilterInst] = useState('');
  const [filterCommType, setFilterCommType] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  // 11-step Wi-Fi Logger Onboarding Modal
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [obInstId, setObInstId] = useState('');
  const [obMfrId, setObMfrId] = useState<ManufacturerId>('deye');
  const [obModel, setObModel] = useState('');
  const [obInverterSerial, setObInverterSerial] = useState('');
  const [obFirmware, setObFirmware] = useState('');
  const [obCommModel, setObCommModel] = useState('');
  const [obCommType, setObCommType] = useState('wifi_cloud');
  const [obLoggerSerial, setObLoggerSerial] = useState('');
  const [obWifiSsid, setObWifiSsid] = useState('');
  const [obWifiConfirmed, setObWifiConfirmed] = useState(true);
  const [obVendorAcctId, setObVendorAcctId] = useState('');
  const [obPollSec, setObPollSec] = useState('300');
  const [submitting, setSubmitting] = useState(false);
  const [lastSteps, setLastSteps] = useState<
    Array<{ step: number; name: string; status: string; detail: string }>
  >([]);

  const load = async () => {
    setLoading(true);
    try {
      const invQs = new URLSearchParams();
      if (filterMfr) invQs.set('manufacturer_id', filterMfr);
      if (filterInst) invQs.set('installation_id', filterInst);
      const commQs = new URLSearchParams();
      if (filterMfr) commQs.set('manufacturer_id', filterMfr);
      if (filterInst) commQs.set('installation_id', filterInst);
      if (filterCommType) commQs.set('communication_type', filterCommType);
      if (filterStatus) commQs.set('connection_status', filterStatus);

      const [mRes, iRes, cRes, vRes] = await Promise.all([
        apiFetch<{ manufacturers: ManufacturerSummary[] }>('/api/v1/manufacturers'),
        apiFetch<{ inverters: InverterAsset[] }>(`/api/v1/inverters?${invQs.toString()}`),
        apiFetch<{ devices: CommHardwareDevice[] }>(`/api/v1/comm-hardware?${commQs.toString()}`),
        apiFetch<{ accounts: VendorCloudAccount[] }>('/api/v1/vendor-accounts').catch(() => ({ accounts: [] })),
      ]);
      setManufacturers(mRes.manufacturers);
      setInverters(iRes.inverters);
      setCommDevices(cRes.devices);
      setVendorAccounts(vRes.accounts);
      if (!obInstId && installations[0]) setObInstId(installations[0].id);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to load inverter inventory.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [activeTenantId, filterMfr, filterInst, filterCommType, filterStatus]);

  const selectedMfrDef = manufacturers.find((m) => m.id === obMfrId) || null;
  const matchingVendorAccounts = vendorAccounts.filter(
    (a) => a.manufacturer_id === obMfrId && a.status !== 'revoked'
  );

  useEffect(() => {
    if (!selectedMfrDef) return;
    if (selectedMfrDef.supported_models[0]) {
      setObModel(selectedMfrDef.supported_models[0].model_number);
    }
    if (selectedMfrDef.comm_modules[0]) {
      setObCommModel(selectedMfrDef.comm_modules[0].hardware_model);
      setObCommType(selectedMfrDef.comm_modules[0].communication_type);
    }
    setObVendorAcctId('');
  }, [obMfrId, manufacturers.length]);

  const handleRunOnboarding = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setLastSteps([]);
    try {
      const res = await apiFetch<{
        ok: boolean;
        registration_mode: string;
        onboarding_steps: Array<{ step: number; name: string; status: string; detail: string }>;
      }>('/api/v1/onboarding/wifi-logger', {
        method: 'POST',
        body: JSON.stringify({
          installation_id: obInstId || installations[0]?.id,
          manufacturer_id: obMfrId,
          model_number: obModel,
          inverter_serial: obInverterSerial,
          inverter_firmware: obFirmware || null,
          comm_hardware_model: obCommModel,
          communication_type: obCommType,
          logger_serial: obLoggerSerial || obInverterSerial,
          wifi_ssid: obWifiSsid || null,
          wifi_connected_confirmed: obWifiConfirmed,
          vendor_cloud_account_id: obVendorAcctId || null,
          polling_interval_sec: Number(obPollSec || 300),
        }),
      });
      setLastSteps(res.onboarding_steps);
      onNotice(
        `11-Step Wi-Fi Logger & Inverter Onboarding completed (${res.registration_mode}) for ${obMfrId.toUpperCase()} ${obModel}.`
      );
      setObInverterSerial('');
      setObLoggerSerial('');
      await load();
      onRefreshParent();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Wi-Fi logger onboarding failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Multi-Inverter &amp; Wi-Fi Logger Inventory</h3>
            <p className="text-xs text-slate-500">
              Exact model-level asset tracking (supports multiple inverters per installation; never inferred from brand alone).
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setLastSteps([]);
              setShowOnboarding(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
          >
            <Wifi className="w-3.5 h-3.5" /> 11-Step Wi-Fi Logger Onboarding
          </button>
        </div>

        {/* Multi-dimensional filter bar */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5 text-xs">
          <select
            value={filterMfr}
            onChange={(e) => setFilterMfr(e.target.value)}
            className="border border-slate-200 rounded px-2.5 py-1.5 bg-white"
          >
            <option value="">All Manufacturers (14)</option>
            {manufacturers.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          <select
            value={filterInst}
            onChange={(e) => setFilterInst(e.target.value)}
            className="border border-slate-200 rounded px-2.5 py-1.5 bg-white"
          >
            <option value="">All Installations</option>
            {installations.map((i) => (
              <option key={i.id} value={i.id}>
                {i.site_name}
              </option>
            ))}
          </select>
          <select
            value={filterCommType}
            onChange={(e) => setFilterCommType(e.target.value)}
            className="border border-slate-200 rounded px-2.5 py-1.5 bg-white"
          >
            <option value="">All Comm Methods</option>
            <option value="wifi_cloud">Wi-Fi Cloud</option>
            <option value="mqtt">MQTT Gateway</option>
            <option value="modbus_rtu_rs485">Modbus RTU / RS485</option>
            <option value="modbus_tcp">Modbus TCP</option>
            <option value="gx_dbus">Victron GX / VRM</option>
            <option value="ethernet">Ethernet</option>
          </select>
          <select
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="border border-slate-200 rounded px-2.5 py-1.5 bg-white"
          >
            <option value="">All Connection States</option>
            <option value="online">Online</option>
            <option value="pending_wifi">Pending Wi-Fi</option>
            <option value="registered">Registered</option>
            <option value="offline">Offline</option>
          </select>
        </div>

        {loading ? (
          <div className="text-xs text-slate-500 py-4">Loading inverter &amp; communication hardware inventory...</div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="border border-slate-200 rounded-md p-3.5 space-y-2">
              <div className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-slate-500" /> Registered Inverter Assets ({inverters.length})
              </div>
              {inverters.length === 0 ? (
                <div className="text-xs text-slate-500 py-3">
                  No exact inverter assets onboarded yet. Use the 11-Step Wi-Fi Logger Onboarding workflow to register one.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 text-xs">
                  {inverters.map((inv) => (
                    <div key={inv.id} className="py-2 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">
                          {inv.manufacturer_name || inv.manufacturer_id.toUpperCase()} · {inv.model_number}
                        </span>
                        <span className="font-mono text-[11px] text-emerald-700">{inv.rated_capacity_kw} kW ({inv.phase_config})</span>
                      </div>
                      <div className="font-mono text-[11px] text-slate-500">
                        SN: {inv.serial_number} · Site: {inv.site_name || inv.installation_id}
                        {inv.firmware_version ? ` · FW: ${inv.firmware_version}` : ''}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        ID Method: {inv.identification_method} · Control Tier: {inv.control_tier || 'n/a'}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="border border-slate-200 rounded-md p-3.5 space-y-2">
              <div className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                <Wifi className="w-3.5 h-3.5 text-slate-500" /> Communication Hardware &amp; Wi-Fi Loggers ({commDevices.length})
              </div>
              {commDevices.length === 0 ? (
                <div className="text-xs text-slate-500 py-3">
                  No Wi-Fi loggers or local Modbus/MQTT gateways registered yet.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 text-xs">
                  {commDevices.map((dev) => (
                    <div key={dev.id} className="py-2 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">
                          {dev.hardware_manufacturer} · {dev.hardware_model}
                        </span>
                        <span
                          className={`font-mono text-[11px] uppercase ${
                            dev.connection_status === 'online' ? 'text-emerald-700 font-semibold' : 'text-amber-700'
                          }`}
                        >
                          {dev.connection_status}
                        </span>
                      </div>
                      <div className="font-mono text-[11px] text-slate-500">
                        Logger SN: {dev.serial_number} · {dev.communication_type}
                        {dev.wifi_ssid ? ` · SSID: ${dev.wifi_ssid}` : ''}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        Inverter: {dev.inverter_model_number || 'Unlinked'} ({dev.inverter_serial_number || '—'}) · Onboarded by {dev.registered_by_role}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Modal: 11-Step Wi-Fi Logger & Inverter Onboarding */}
      {showOnboarding && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-lg max-w-2xl w-full p-6 my-8 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  Standardized 11-Step Wi-Fi Logger &amp; Inverter Onboarding
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Registers exact inverter model, communication hardware, per-device MQTT ACL, and optional vendor cloud link.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowOnboarding(false)}
                className="text-xs text-slate-500 hover:text-slate-800"
              >
                Close
              </button>
            </div>

            <form onSubmit={handleRunOnboarding} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Installation</label>
                  <select
                    value={obInstId}
                    onChange={(e) => setObInstId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white"
                  >
                    {installations.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.site_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Step 1 · Manufacturer (14 Supported)</label>
                  <select
                    value={obMfrId}
                    onChange={(e) => setObMfrId(e.target.value as ManufacturerId)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white"
                  >
                    {manufacturers.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} ({m.cloud_endpoints.official_cloud_api_available ? 'Cloud + Local' : 'Local Gateway'})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Step 2 · Exact Inverter Model *</label>
                  <input
                    type="text"
                    required
                    list="mfr-models-datalist"
                    value={obModel}
                    onChange={(e) => setObModel(e.target.value)}
                    placeholder="e.g., SUN-5K-SG04LP1-EU"
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                  />
                  <datalist id="mfr-models-datalist">
                    {selectedMfrDef?.supported_models.map((sm) => (
                      <option key={sm.model_number} value={sm.model_number} />
                    ))}
                  </datalist>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Inverter Serial Number *</label>
                  <input
                    type="text"
                    required
                    value={obInverterSerial}
                    onChange={(e) => setObInverterSerial(e.target.value)}
                    placeholder="e.g., INV-SOLIS-2026-01"
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Inverter Firmware (optional)</label>
                  <input
                    type="text"
                    value={obFirmware}
                    onChange={(e) => setObFirmware(e.target.value)}
                    placeholder="e.g., v4.12"
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Step 3 · Comm Module / Logger</label>
                  <input
                    type="text"
                    required
                    value={obCommModel}
                    onChange={(e) => setObCommModel(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Communication Protocol</label>
                  <select
                    value={obCommType}
                    onChange={(e) => setObCommType(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white"
                  >
                    <option value="wifi_cloud">Wi-Fi Cloud</option>
                    <option value="mqtt">MQTT Gateway</option>
                    <option value="modbus_rtu_rs485">Modbus RTU / RS485</option>
                    <option value="modbus_tcp">Modbus TCP</option>
                    <option value="gx_dbus">Victron GX / VRM</option>
                    <option value="ethernet">Ethernet</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Step 4 · Logger Serial Number *</label>
                  <input
                    type="text"
                    required
                    value={obLoggerSerial}
                    onChange={(e) => setObLoggerSerial(e.target.value)}
                    placeholder="e.g., DLS-W-991042"
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Step 5 · Site Wi-Fi SSID (optional)</label>
                  <input
                    type="text"
                    value={obWifiSsid}
                    onChange={(e) => setObWifiSsid(e.target.value)}
                    placeholder="e.g., Site-Inverter-2.4G"
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Step 6 · Vendor Cloud Account</label>
                  <select
                    value={obVendorAcctId}
                    onChange={(e) => setObVendorAcctId(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white"
                  >
                    <option value="">None / Local Gateway Only</option>
                    {matchingVendorAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.account_label} ({a.status})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Poll Interval (sec)</label>
                  <input
                    type="number"
                    min={30}
                    max={3600}
                    value={obPollSec}
                    onChange={(e) => setObPollSec(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                  />
                </div>
              </div>

              {selectedMfrDef?.comm_modules[0]?.pairing_instructions && (
                <div className="bg-slate-50 border border-slate-200 rounded p-2.5 text-[11px] text-slate-600">
                  <span className="font-semibold text-slate-800">Manufacturer Pairing Guidance:</span>{' '}
                  {selectedMfrDef.comm_modules[0].pairing_instructions}
                </div>
              )}

              <label className="flex items-center gap-2 text-slate-700">
                <input
                  type="checkbox"
                  checked={obWifiConfirmed}
                  onChange={(e) => setObWifiConfirmed(e.target.checked)}
                />
                Confirm Wi-Fi / LAN link is provisioned and active on logger hardware
              </label>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowOnboarding(false)}
                  className="px-4 py-2 text-xs text-slate-600"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50"
                >
                  {submitting ? 'Executing 11-Step Onboarding...' : 'Complete 11-Step Onboarding'}
                </button>
              </div>
            </form>

            {lastSteps.length > 0 && (
              <div className="border-t border-slate-200 pt-3 space-y-1.5">
                <div className="text-xs font-semibold text-slate-900">Onboarding Verification Audit (11 Steps)</div>
                <div className="max-h-48 overflow-y-auto space-y-1 text-[11px] font-mono">
                  {lastSteps.map((s) => (
                    <div key={s.step} className="flex items-start gap-2">
                      <span
                        className={
                          s.status === 'completed'
                            ? 'text-emerald-700 font-semibold'
                            : s.status === 'warning'
                              ? 'text-amber-700 font-semibold'
                              : 'text-slate-500'
                        }
                      >
                        [{s.step.toString().padStart(2, '0')} {s.status.toUpperCase()}]
                      </span>
                      <span className="text-slate-700">
                        {s.name}: {s.detail}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export const FaultIntelligencePanel: React.FC<{
  activeTenantId: string;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}> = ({ activeTenantId, onNotice, onError }) => {
  const [faults, setFaults] = useState<NormalizedFaultEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
      const res = await apiFetch<{ faults: NormalizedFaultEvent[] }>(`/api/v1/faults${qs}`);
      setFaults(res.faults);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to load fault intelligence events.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [activeTenantId, statusFilter]);

  const handleResolve = async (faultId: string, resolution_status: 'acknowledged' | 'resolved') => {
    try {
      await apiFetch(`/api/v1/faults/${faultId}/resolve`, {
        method: 'PATCH',
        body: JSON.stringify({ resolution_status }),
      });
      onNotice(`Fault ${faultId} marked ${resolution_status}.`);
      await load();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to update fault status.');
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Manufacturer-Independent Fault &amp; Alarm Intelligence</h3>
          <p className="text-xs text-slate-500">
            Preserves exact manufacturer fault codes and original descriptions while mapping into 15 normalized fault categories. Unknown codes are explicitly flagged UNMAPPED.
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="border border-slate-200 rounded px-2.5 py-1.5 bg-white"
          >
            <option value="">All Fault States</option>
            <option value="active">Active</option>
            <option value="acknowledged">Acknowledged</option>
            <option value="resolved">Resolved</option>
          </select>
          <button
            type="button"
            onClick={load}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-200 rounded hover:bg-slate-50"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
      </div>

      {loading ? (
        <div className="text-xs text-slate-500 py-4">Loading normalized fault events...</div>
      ) : faults.length === 0 ? (
        <div className="text-xs text-slate-500 py-6 border border-dashed border-slate-200 rounded text-center">
          No multi-manufacturer fault events recorded in this view. Ingest telemetry containing a fault_code to see live interpretation.
        </div>
      ) : (
        <div className="space-y-2.5">
          {faults.map((f) => (
            <div key={f.id} className="border border-slate-200 rounded-md p-3.5 text-xs flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`font-mono font-semibold uppercase ${
                      f.severity === 'critical'
                        ? 'text-red-700'
                        : f.severity === 'warning'
                          ? 'text-amber-700'
                          : 'text-slate-600'
                    }`}
                  >
                    [{f.severity}]
                  </span>
                  <span className="font-semibold text-slate-900">
                    {f.manufacturer_name || f.manufacturer_id.toUpperCase()} · Code {f.manufacturer_fault_code}
                  </span>
                  <span className="font-mono text-[11px] text-slate-600">→ {f.normalized_category}</span>
                  {!f.interpreted && (
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
                      <AlertTriangle className="w-3 h-3" /> UNMAPPED CODE
                    </span>
                  )}
                </div>
                <div className="text-slate-700">{f.original_description}</div>
                <div className="text-slate-500">Recommended Action: {f.recommended_action}</div>
                <div className="font-mono text-[11px] text-slate-400">
                  Site: {f.site_name || f.installation_id} · Occurrences: {f.occurrence_count} · Last: {new Date(f.last_occurrence).toLocaleString()} · Status: {f.current_status.toUpperCase()}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {f.current_status === 'active' && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleResolve(f.id, 'acknowledged')}
                      className="px-2.5 py-1 border border-slate-200 rounded hover:bg-slate-50"
                    >
                      Acknowledge
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResolve(f.id, 'resolved')}
                      className="px-2.5 py-1 bg-slate-900 text-white rounded hover:bg-slate-800"
                    >
                      Resolve
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const VendorCloudAccountsPanel: React.FC<{
  activeTenantId: string;
  activeUser: TenantUser | null;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}> = ({ activeTenantId, activeUser, onNotice, onError }) => {
  const [accounts, setAccounts] = useState<VendorCloudAccount[]>([]);
  const [manufacturers, setManufacturers] = useState<ManufacturerSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);

  const [mfrId, setMfrId] = useState<ManufacturerId>('solis');
  const [label, setLabel] = useState('');
  const [authMethod, setAuthMethod] = useState('hmac_signed_app');
  const [baseUrl, setBaseUrl] = useState('');
  const [keyOrId, setKeyOrId] = useState('');
  const [secretOrToken, setSecretOrToken] = useState('');

  const canManage = activeUser && ['installer_principal', 'platform_admin'].includes(activeUser.role);

  const load = async () => {
    setLoading(true);
    try {
      const [aRes, mRes] = await Promise.all([
        apiFetch<{ accounts: VendorCloudAccount[] }>('/api/v1/vendor-accounts'),
        apiFetch<{ manufacturers: ManufacturerSummary[] }>('/api/v1/manufacturers'),
      ]);
      setAccounts(aRes.accounts);
      setManufacturers(mRes.manufacturers);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to load vendor cloud accounts.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [activeTenantId]);

  const selectedDef = manufacturers.find((m) => m.id === mfrId);

  useEffect(() => {
    if (!selectedDef) return;
    setAuthMethod(selectedDef.auth_methods[0] || 'access_token');
    setBaseUrl(selectedDef.cloud_endpoints.default_base_url || '');
  }, [mfrId, manufacturers.length]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const credentials: Record<string, string> = {};
      if (authMethod === 'hmac_signed_app') {
        credentials.keyId = keyOrId.trim();
        credentials.keySecret = secretOrToken.trim();
      } else if (authMethod === 'northbound_credentials') {
        credentials.username = keyOrId.trim();
        credentials.systemCode = secretOrToken.trim();
      } else if (authMethod === 'api_key') {
        credentials.apiKey = secretOrToken.trim();
        if (keyOrId.trim()) credentials.appId = keyOrId.trim();
      } else {
        credentials.accessToken = secretOrToken.trim();
        if (keyOrId.trim()) credentials.appId = keyOrId.trim();
      }

      await apiFetch('/api/v1/vendor-accounts', {
        method: 'POST',
        body: JSON.stringify({
          manufacturer_id: mfrId,
          account_label: label.trim() || `${selectedDef?.name || mfrId} Cloud Account`,
          auth_method: authMethod,
          cloud_base_url: baseUrl.trim() || undefined,
          credentials,
        }),
      });
      setShowCreate(false);
      setLabel('');
      setKeyOrId('');
      setSecretOrToken('');
      onNotice('Vendor cloud credentials encrypted at rest (AES-256-GCM) and linked to tenant.');
      await load();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to store vendor cloud credentials.');
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      await apiFetch(`/api/v1/vendor-accounts/${id}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Revoked from Device Management dashboard' }),
      });
      onNotice(`Vendor cloud account ${id} revoked; tokens purged.`);
      await load();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to revoke vendor account.');
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Encrypted Multi-Tenant Vendor Cloud Authentication</h3>
          <p className="text-xs text-slate-500">
            Supports OAuth 2.0, API Keys, HMAC-SHA1 (SolisCloud), Northbound (Huawei), and Device Local Tokens. Secrets are write-only and encrypted with AES-256-GCM.
          </p>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
          >
            <Plus className="w-3.5 h-3.5" /> Add Vendor Account
          </button>
        )}
      </div>

      {loading ? (
        <div className="text-xs text-slate-500 py-4">Loading vendor cloud accounts...</div>
      ) : accounts.length === 0 ? (
        <div className="text-xs text-slate-500 py-6 border border-dashed border-slate-200 rounded text-center">
          No tenant-scoped vendor cloud accounts stored yet. Add official credentials for DEYE, Victron, Solis, Growatt, Huawei, or Sungrow.
        </div>
      ) : (
        <div className="space-y-2.5">
          {accounts.map((a) => (
            <div key={a.id} className="border border-slate-200 rounded-md p-3.5 text-xs flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <KeyRound className="w-3.5 h-3.5 text-slate-500" />
                  <span className="font-semibold text-slate-900">{a.account_label}</span>
                  <span className="font-mono text-[11px] text-slate-500">({a.manufacturer_id} · {a.auth_method})</span>
                  <span
                    className={`font-mono text-[11px] uppercase font-semibold ${
                      a.status === 'active'
                        ? 'text-emerald-700'
                        : a.status === 'revoked'
                          ? 'text-slate-500'
                          : 'text-red-700'
                    }`}
                  >
                    {a.status}
                  </span>
                </div>
                <div className="font-mono text-[11px] text-slate-500">
                  Endpoint: {a.cloud_base_url} · Encrypted Credentials Stored: {a.has_credentials ? 'YES (REDACTED)' : 'NO'}
                  {a.token_expires_at ? ` · Expires: ${new Date(a.token_expires_at).toLocaleString()}` : ''}
                </div>
                {a.last_error && <div className="text-red-700 text-[11px]">Last Auth Error: {a.last_error}</div>}
              </div>
              {canManage && a.status !== 'revoked' && (
                <button
                  type="button"
                  onClick={() => handleRevoke(a.id)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-red-700 border border-red-200 rounded hover:bg-red-50"
                >
                  <XCircle className="w-3.5 h-3.5" /> Revoke
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Link Official Vendor Cloud Account</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Hostnames are validated against each manufacturer&apos;s official endpoint allowlist.
            </p>
            <form onSubmit={handleCreate} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="block text-slate-600 mb-1">Manufacturer</label>
                <select
                  value={mfrId}
                  onChange={(e) => setMfrId(e.target.value as ManufacturerId)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white"
                >
                  {manufacturers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.cloud_endpoints.official_cloud_api_available ? 'Official Cloud' : 'Local Token Only'})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Account Label</label>
                <input
                  type="text"
                  required
                  placeholder="e.g., Lagos Commercial SolisCloud Org"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Authentication Method</label>
                <select
                  value={authMethod}
                  onChange={(e) => setAuthMethod(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white font-mono"
                >
                  {(selectedDef?.auth_methods || ['access_token']).map((am) => (
                    <option key={am} value={am}>
                      {am}
                    </option>
                  ))}
                </select>
              </div>
              {authMethod !== 'device_local_token' && (
                <div>
                  <label className="block text-slate-600 mb-1">Official Cloud Base URL</label>
                  <input
                    type="text"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-[11px]"
                  />
                </div>
              )}
              <div>
                <label className="block text-slate-600 mb-1">
                  {authMethod === 'hmac_signed_app'
                    ? 'Key ID (SolisCloud)'
                    : authMethod === 'northbound_credentials'
                      ? 'Northbound Username'
                      : 'App ID / Identifier (optional)'}
                </label>
                <input
                  type="text"
                  value={keyOrId}
                  onChange={(e) => setKeyOrId(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">
                  {authMethod === 'hmac_signed_app'
                    ? 'Key Secret (write-only)'
                    : authMethod === 'northbound_credentials'
                      ? 'System Code (write-only)'
                      : 'API Key / Access Token (write-only)'}
                </label>
                <input
                  type="password"
                  required
                  autoComplete="off"
                  value={secretOrToken}
                  onChange={(e) => setSecretOrToken(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button type="button" onClick={() => setShowCreate(false)} className="px-4 py-2 text-xs text-slate-600">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md">
                  Encrypt &amp; Save Account
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export const VerificationBadge: React.FC<{
  stage?: string;
  status?: string;
}> = ({ stage, status }) => {
  if (!stage && !status) return null;
  const cls =
    status === 'VERIFIED_SUCCESS'
      ? 'text-emerald-800 bg-emerald-50 border-emerald-200'
      : status === 'VERIFIED_MISMATCH' || status === 'FAILED'
        ? 'text-red-800 bg-red-50 border-red-200'
        : 'text-amber-800 bg-amber-50 border-amber-200';
  return (
    <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-mono text-[10px] ${cls}`}>
      {status === 'VERIFIED_SUCCESS' ? (
        <ShieldCheck className="w-3 h-3" />
      ) : (
        <Activity className="w-3 h-3" />
      )}
      {stage || status}
    </span>
  );
};
