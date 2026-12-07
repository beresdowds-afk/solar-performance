import React, { useEffect, useState } from 'react';
import { Radio, Plus, Send, CheckCircle2, RotateCcw, ShieldAlert, RefreshCw, Settings2, Cpu, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../api';
import {
  FaultIntelligencePanel,
  InvertersOnboardingPanel,
  ManufacturersHealthPanel,
  VendorCloudAccountsPanel,
  VerificationBadge,
} from './MultiManufacturerPanels';
import type {
  Installation,
  InstallationControlCapability,
  RemoteCommand,
  TelemetryAlert,
  TelemetryIntegration,
  TelemetryRuntimeStatus,
  TenantUser,
} from '../types';

interface Props {
  installations: Installation[];
  activeTenantId: string;
  activeUser: TenantUser | null;
}

export const TelemetryAdaptersView: React.FC<Props> = ({
  installations,
  activeTenantId,
  activeUser,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<'fleet' | 'manufacturers' | 'onboarding' | 'faults' | 'vendor_auth'>('fleet');
  const [integrations, setIntegrations] = useState<TelemetryIntegration[]>([]);
  const [alerts, setAlerts] = useState<TelemetryAlert[]>([]);
  const [commands, setCommands] = useState<RemoteCommand[]>([]);
  const [installationCaps, setInstallationCaps] = useState<Record<string, InstallationControlCapability>>({});
  const [runtime, setRuntime] = useState<TelemetryRuntimeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [pollingId, setPollingId] = useState<string | null>(null);
  const [verifyingCmdId, setVerifyingCmdId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Transport config modal
  const [cfgTarget, setCfgTarget] = useState<TelemetryIntegration | null>(null);
  const [cfgBaseUrl, setCfgBaseUrl] = useState('');
  const [cfgSiteId, setCfgSiteId] = useState('');
  const [cfgModbusUnit, setCfgModbusUnit] = useState('1');
  const [cfgIntervalSec, setCfgIntervalSec] = useState('60');
  const [cfgCmdTopic, setCfgCmdTopic] = useState('');
  const [cfgAccessToken, setCfgAccessToken] = useState('');
  const [cfgPollEnabled, setCfgPollEnabled] = useState(true);

  // Register device form
  const [showRegister, setShowRegister] = useState(false);
  const [regInstId, setRegInstId] = useState('');
  const [regAdapter, setRegAdapter] = useState<'deye_cloud' | 'victron_vrm' | 'mqtt_gateway'>('mqtt_gateway');
  const [regSerial, setRegSerial] = useState('');

  // Live Adapter Ingestion Tester
  const [ingestIntId, setIngestIntId] = useState('');
  const [ingestTopic, setIngestTopic] = useState('');
  const [ingestPvW, setIngestPvW] = useState('4200');
  const [ingestLoadW, setIngestLoadW] = useState('1850');
  const [ingestSoc, setIngestSoc] = useState('78');
  const [ingestTempC, setIngestTempC] = useState('37');
  const [ingestTimestamp, setIngestTimestamp] = useState('');

  // Remote Command Propose Form
  const [cmdInstId, setCmdInstId] = useState('');
  const [cmdParam, setCmdParam] = useState('grid_charge_reserve_soc_pct');
  const [cmdCurrent, setCmdCurrent] = useState('15');
  const [cmdProposed, setCmdProposed] = useState('30');
  const [cmdEffect, setCmdEffect] = useState('Preserve reserve capacity for critical night refrigeration');

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [telRes, cmdRes] = await Promise.all([
        apiFetch<{
          integrations: TelemetryIntegration[];
          alerts: TelemetryAlert[];
          runtime?: TelemetryRuntimeStatus;
        }>('/api/telemetry/integrations'),
        apiFetch<{
          commands: RemoteCommand[];
          installationCapabilities?: Record<string, InstallationControlCapability>;
        }>('/api/remote-commands'),
      ]);
      setIntegrations(telRes.integrations);
      setAlerts(telRes.alerts);
      setRuntime(telRes.runtime || null);
      setCommands(cmdRes.commands);
      setInstallationCaps(cmdRes.installationCapabilities || {});

      if (telRes.integrations[0] && !telRes.integrations.some((i) => i.id === ingestIntId)) {
        setIngestIntId(telRes.integrations[0].id);
        setIngestTopic(telRes.integrations[0].mqtt_topic_acl);
      }
      if (installations[0]) {
        if (!regInstId) setRegInstId(installations[0].id);
        if (!cmdInstId) setCmdInstId(installations[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load telemetry integrations.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, [activeTenantId]);

  const handleSelectIngestDevice = (id: string) => {
    setIngestIntId(id);
    const match = integrations.find((i) => i.id === id);
    if (match) setIngestTopic(match.mqtt_topic_acl);
  };

  const handleRegisterDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await apiFetch('/api/telemetry/integrations', {
        method: 'POST',
        body: JSON.stringify({
          installation_id: regInstId || installations[0]?.id,
          adapter_type: regAdapter,
          device_serial: regSerial,
        }),
      });
      setShowRegister(false);
      setRegSerial('');
      setNotice('Device adapter registered with per-device credential fingerprint and strict MQTT topic ACL.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Device registration failed.');
    }
  };

  const handleTestIngest = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const target = integrations.find((i) => i.id === ingestIntId);
    if (!target) return;

    const ts = ingestTimestamp.trim() || new Date().toISOString();
    let payload: Record<string, unknown> = {};
    if (target.adapter_type === 'deye_cloud') {
      payload = {
        timestamp: ts,
        pv1PowerW: Number(ingestPvW) * 0.5,
        pv2PowerW: Number(ingestPvW) * 0.5,
        loadPowerW: Number(ingestLoadW),
        socPct: Number(ingestSoc),
        radiatorTempC: Number(ingestTempC),
        irradianceWm2: 760,
      };
    } else if (target.adapter_type === 'victron_vrm') {
      payload = {
        timestamp: ts,
        pv_yield_w: Number(ingestPvW),
        ac_consumption_w: Number(ingestLoadW),
        bms_soc: Number(ingestSoc),
        vebus_temp_c: Number(ingestTempC),
        poa_wm2: 760,
      };
    } else {
      payload = {
        timestamp: ts,
        pv_kw: Number((Number(ingestPvW) / 1000).toFixed(2)),
        load_kw: Number((Number(ingestLoadW) / 1000).toFixed(2)),
        battery_soc_pct: Number(ingestSoc),
        inverter_temp_c: Number(ingestTempC),
        irradiance_wm2: 760,
      };
    }

    try {
      const res = await apiFetch<{ quality_flag: string; quality_notes: string[]; alerts_raised: string[] }>(
        '/api/telemetry/ingest',
        {
          method: 'POST',
          body: JSON.stringify({
            integration_id: target.id,
            topic: ingestTopic,
            credential_fingerprint: target.credential_fingerprint,
            payload,
          }),
        }
      );
      setNotice(
        `Ingested canonical packet (${target.adapter_type}): quality=${res.quality_flag}${
          res.quality_notes.length ? ` (${res.quality_notes.join(' ')})` : ''
        } · alerts raised: ${res.alerts_raised.length}`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Telemetry ingestion failed.');
    }
  };

  const handleAlertStatus = async (alertId: string, status: 'acknowledged' | 'resolved') => {
    try {
      await apiFetch(`/api/telemetry/alerts/${alertId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update alert.');
    }
  };

  const handleProposeRemoteCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/api/remote-commands', {
        method: 'POST',
        body: JSON.stringify({
          installation_id: cmdInstId || installations[0]?.id,
          parameter_name: cmdParam,
          current_value: cmdCurrent,
          proposed_value: cmdProposed,
          expected_effect: cmdEffect,
        }),
      });
      setNotice('Remote command validated against manufacturer range and queued for Principal approval.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Remote command validation failed.');
      await loadAll();
    }
  };

  const handleOpenTransportConfig = (intg: TelemetryIntegration) => {
    setCfgTarget(intg);
    setCfgBaseUrl(intg.transport_config?.cloud_base_url || '');
    setCfgSiteId(intg.transport_config?.vendor_site_id || '');
    setCfgModbusUnit(String(intg.transport_config?.modbus_unit_id ?? 1));
    setCfgIntervalSec(String(intg.polling_interval_sec || 60));
    setCfgCmdTopic(intg.transport_config?.mqtt_command_topic || '');
    setCfgAccessToken('');
    setCfgPollEnabled(intg.transport_config?.poll_enabled ?? true);
  };

  const handleSaveTransportConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cfgTarget) return;
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/telemetry/integrations/${cfgTarget.id}/transport-config`, {
        method: 'PUT',
        body: JSON.stringify({
          cloud_base_url: cfgTarget.adapter_type === 'mqtt_gateway' ? undefined : cfgBaseUrl.trim() || null,
          vendor_site_id: cfgSiteId.trim() || null,
          modbus_unit_id: Number(cfgModbusUnit || 1),
          polling_interval_sec: Number(cfgIntervalSec || 60),
          mqtt_command_topic: cfgCmdTopic.trim() || null,
          poll_enabled: cfgPollEnabled,
          credentials: cfgAccessToken.trim() ? { accessToken: cfgAccessToken.trim() } : undefined,
        }),
      });
      setCfgTarget(null);
      setCfgAccessToken('');
      setNotice('Device transport, Modbus unit, and cloud polling configuration saved.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update transport configuration.');
    }
  };

  const handlePollNow = async (intg: TelemetryIntegration) => {
    setPollingId(intg.id);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{
        status: string;
        quality_flag?: string;
        latency_ms: number;
        error?: string;
      }>(`/api/telemetry/integrations/${intg.id}/poll-now`, { method: 'POST' });
      if (res.status === 'INGESTED') {
        setNotice(`Live cloud poll succeeded for ${intg.device_serial} (${res.latency_ms}ms · quality=${res.quality_flag}).`);
      } else {
        setNotice(`Poll status for ${intg.device_serial}: ${res.status}${res.error ? ` — ${res.error}` : ''}`);
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Live cloud poll failed.');
      await loadAll();
    } finally {
      setPollingId(null);
    }
  };

  const handleDecideRemoteCommand = async (cmdId: string, action: 'approve_and_execute' | 'reject' | 'rollback') => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{
        status: string;
        message?: string;
        hardware_dispatch?: {
          transport: string;
          delivery_status: string;
          modbus_register: number;
          latency_ms: number;
          error?: string | null;
        };
      }>(`/api/remote-commands/${cmdId}/decide`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      if (res.hardware_dispatch) {
        const d = res.hardware_dispatch;
        setNotice(
          `Command ${res.status.toUpperCase()} · Transport: ${d.transport} (Modbus Reg ${d.modbus_register}) · Delivery: ${d.delivery_status} (${d.latency_ms}ms)${
            d.error ? ` — ${d.error}` : ''
          }`
        );
      } else if (res.message) {
        setNotice(res.message);
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Command decision failed.');
      await loadAll();
    }
  };

  const handleVerifyCommandState = async (cmdId: string) => {
    setVerifyingCmdId(cmdId);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        verification: { lifecycle_stage: string; verification_status: string; verification_notes: string };
      }>(`/api/remote-commands/${cmdId}/verify-state`, { method: 'POST' });
      setNotice(
        `Physical State Verification [${res.verification.verification_status}]: ${res.verification.verification_notes}`
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Physical state verification failed.');
    } finally {
      setVerifyingCmdId(null);
    }
  };

  const selectedCmdCap = installationCaps[cmdInstId || installations[0]?.id || ''];

  return (
    <div className="space-y-6">
      {/* Unified Multi-Manufacturer Sub-Navigation */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-3 text-xs">
        {(
          [
            ['fleet', 'Fleet, Live Adapters & L2 Control'],
            ['manufacturers', '14 Manufacturers & Health'],
            ['onboarding', 'Inverters & 11-Step Wi-Fi Onboarding'],
            ['faults', 'Fault Intelligence'],
            ['vendor_auth', 'Vendor Cloud Auth'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setActiveSubTab(id)}
            className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
              activeSubTab === id
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800">{error}</div>
      )}
      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 text-xs text-emerald-900">{notice}</div>
      )}

      {activeSubTab === 'manufacturers' && (
        <ManufacturersHealthPanel
          activeTenantId={activeTenantId}
          activeUser={activeUser}
          onNotice={setNotice}
          onError={setError}
        />
      )}

      {activeSubTab === 'onboarding' && (
        <InvertersOnboardingPanel
          installations={installations}
          activeTenantId={activeTenantId}
          onNotice={setNotice}
          onError={setError}
          onRefreshParent={loadAll}
        />
      )}

      {activeSubTab === 'faults' && (
        <FaultIntelligencePanel activeTenantId={activeTenantId} onNotice={setNotice} onError={setError} />
      )}

      {activeSubTab === 'vendor_auth' && (
        <VendorCloudAccountsPanel
          activeTenantId={activeTenantId}
          activeUser={activeUser}
          onNotice={setNotice}
          onError={setError}
        />
      )}

      {activeSubTab === 'fleet' && (
        <>
      {/* Live MQTT Broker & Cloud Poller Runtime Bar */}
      {runtime && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-900">Live MQTT Broker Listener</span>
              <span
                className={`font-mono font-semibold uppercase ${
                  runtime.mqtt_broker.connection_state === 'connected'
                    ? 'text-emerald-700'
                    : runtime.mqtt_broker.configured
                      ? 'text-amber-700'
                      : 'text-slate-500'
                }`}
              >
                {runtime.mqtt_broker.connection_state}
              </span>
            </div>
            <div className="font-mono text-[11px] text-slate-600">
              Broker: {runtime.mqtt_broker.broker_url || 'Not configured (set MQTT_BROKER_URL)'} · Topics:{' '}
              {runtime.mqtt_broker.subscribed_topic_count}/{runtime.mqtt_broker.desired_topic_count}
            </div>
            <div className="text-slate-500">
              Ingested: {runtime.mqtt_broker.messages_ingested} · Rejected: {runtime.mqtt_broker.messages_rejected} · L2
              Commands Published: {runtime.mqtt_broker.commands_published}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-900">Inverter Cloud Poller (Deye Cloud &amp; Victron VRM)</span>
              <span
                className={`font-mono font-semibold uppercase ${
                  runtime.cloud_poller.worker_running ? 'text-emerald-700' : 'text-slate-500'
                }`}
              >
                {runtime.cloud_poller.worker_running ? 'SCHEDULER ACTIVE' : 'IDLE'}
              </span>
            </div>
            <div className="font-mono text-[11px] text-slate-600">
              Deye Env: {runtime.cloud_poller.deye_cloud_env_configured ? 'CONFIGURED' : 'UNSET'} · Victron VRM Env:{' '}
              {runtime.cloud_poller.victron_vrm_env_configured ? 'CONFIGURED' : 'UNSET'} · Tick:{' '}
              {Math.round(runtime.cloud_poller.tick_interval_ms / 1000)}s
            </div>
            <div className="text-slate-500">
              Cloud Devices: {runtime.cloud_poller.cloud_integrations_count} · Polls OK:{' '}
              {runtime.cloud_poller.total_polls_succeeded} · Failed: {runtime.cloud_poller.total_polls_failed}
            </div>
          </div>
        </div>
      )}

      {/* Adapter Registry + Live Ingestion Tester */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Manufacturer API &amp; EMQX MQTT Device Adapters (TEL-001 – TEL-005)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Per-device credential fingerprints, live MQTT ACL subscriptions, cloud polling schedules, and Modbus unit mapping
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowRegister(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              Register Gateway
            </button>
          </div>

          {loading ? (
            <div className="text-xs text-slate-500 py-6">Loading integrations...</div>
          ) : integrations.length === 0 ? (
            <div className="text-xs text-slate-500 py-6">No telemetry adapters registered in this tenant yet.</div>
          ) : (
            <div className="space-y-3">
              {integrations.map((intg) => {
                const isCloud = intg.adapter_type === 'deye_cloud' || intg.adapter_type === 'victron_vrm';
                const tc = intg.transport_config;
                return (
                  <div key={intg.id} className="border border-slate-200 rounded-md p-3.5 text-xs space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Radio className="w-3.5 h-3.5 text-slate-600" />
                        <span className="font-semibold text-slate-900">{intg.site_name}</span>
                        <span className="font-mono text-slate-500">· {intg.adapter_type} · {intg.device_serial}</span>
                      </div>
                      <span
                        className={`font-mono font-semibold ${
                          intg.status === 'connected' ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {intg.status.toUpperCase()} (Poll {intg.polling_interval_sec}s / SLA {intg.freshness_sla_sec}s)
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-slate-600 break-all">
                      Topic ACL: {intg.mqtt_topic_acl} · Modbus Unit: {tc?.modbus_unit_id ?? 1}
                      {tc?.vendor_site_id ? ` · Site ID: ${tc.vendor_site_id}` : ''}
                      {tc?.has_custom_credentials ? ' · Encrypted Device Token: SET' : ''}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-slate-600">
                      <span>
                        {intg.quality_summary} · Last seen:{' '}
                        {intg.last_seen_at ? new Date(intg.last_seen_at).toLocaleString() : 'Never'}
                        {tc?.last_poll_status ? ` · Last poll: ${tc.last_poll_status}` : ''}
                      </span>
                      <div className="flex items-center gap-2">
                        {isCloud && (
                          <button
                            type="button"
                            disabled={pollingId === intg.id}
                            onClick={() => handlePollNow(intg)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border border-slate-200 rounded hover:bg-slate-50 disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3 h-3 ${pollingId === intg.id ? 'animate-spin' : ''}`} />
                            Poll Cloud Now
                          </button>
                        )}
                        {['installer_principal', 'platform_admin'].includes(activeUser?.role || '') && (
                          <button
                            type="button"
                            onClick={() => handleOpenTransportConfig(intg)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium border border-slate-200 rounded hover:bg-slate-50"
                          >
                            <Settings2 className="w-3 h-3" />
                            Transport Config
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Live Canonical Adapter Ingestion & ACL Tester */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-slate-900">Canonical Adapter &amp; ACL Ingestion Tester</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Send a live vendor payload (Watts / VE.Bus / MQTT) or test an invalid topic ACL / stale timestamp.
          </p>
          <form onSubmit={handleTestIngest} className="mt-4 space-y-3 text-xs">
            <div>
              <label className="block text-slate-600 mb-1">Target Device Integration</label>
              <select
                value={ingestIntId}
                onChange={(e) => handleSelectIngestDevice(e.target.value)}
                className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white"
              >
                {integrations.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.site_name} ({i.adapter_type} · {i.device_serial})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-slate-600 mb-1">MQTT Topic (Test ACL Enforcement)</label>
              <input
                type="text"
                value={ingestTopic}
                onChange={(e) => setIngestTopic(e.target.value)}
                className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-[11px]"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-slate-600 mb-1">Vendor PV Power (W)</label>
                <input
                  type="number"
                  value={ingestPvW}
                  onChange={(e) => setIngestPvW(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Vendor Load Power (W)</label>
                <input
                  type="number"
                  value={ingestLoadW}
                  onChange={(e) => setIngestLoadW(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-slate-600 mb-1">Battery SOC (%)</label>
                <input
                  type="number"
                  value={ingestSoc}
                  onChange={(e) => setIngestSoc(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-600 mb-1">Inverter Temp (°C)</label>
                <input
                  type="number"
                  value={ingestTempC}
                  onChange={(e) => setIngestTempC(e.target.value)}
                  className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                />
              </div>
            </div>

            <div>
              <label className="block text-slate-600 mb-1">Packet Timestamp ISO (Blank = Live Now)</label>
              <input
                type="text"
                placeholder="Leave blank for live, or enter old ISO to test stale drift"
                value={ingestTimestamp}
                onChange={(e) => setIngestTimestamp(e.target.value)}
                className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-[11px]"
              />
            </div>

            <button
              type="submit"
              disabled={!ingestIntId}
              className="w-full inline-flex items-center justify-center gap-1.5 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              Ingest &amp; Normalize Telemetry Packet
            </button>
          </form>
        </div>
      </div>

      {/* Telemetry Alerts */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <h3 className="text-sm font-semibold text-slate-900 mb-3">Active &amp; Historical Telemetry Alerts ({alerts.length})</h3>
        {alerts.length === 0 ? (
          <div className="text-xs text-slate-500">No telemetry alerts raised for this tenant.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2 pr-4 font-medium">Site</th>
                  <th className="py-2 pr-4 font-medium">Alert Type</th>
                  <th className="py-2 pr-4 font-medium">Observed vs Threshold</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {alerts.map((al) => (
                  <tr key={al.id}>
                    <td className="py-2.5 pr-4 font-medium text-slate-900">{al.site_name}</td>
                    <td className="py-2.5 pr-4 font-mono">
                      <span className={al.severity === 'critical' ? 'text-red-700 font-semibold' : 'text-amber-700 font-semibold'}>
                        [{al.severity.toUpperCase()}]
                      </span>{' '}
                      {al.alert_type}
                      <div className="font-sans text-slate-500 mt-0.5">{al.message}</div>
                    </td>
                    <td className="py-2.5 pr-4 font-mono">
                      {al.observed_value} (limit {al.threshold_value})
                    </td>
                    <td className="py-2.5 pr-4 font-mono uppercase">{al.status}</td>
                    <td className="py-2.5 text-right space-x-2 whitespace-nowrap">
                      {al.status === 'active' && (
                        <button
                          type="button"
                          onClick={() => handleAlertStatus(al.id, 'acknowledged')}
                          className="px-2.5 py-1 text-xs border border-slate-200 rounded hover:bg-slate-50"
                        >
                          Acknowledge
                        </button>
                      )}
                      {al.status !== 'resolved' && (
                        <button
                          type="button"
                          onClick={() => handleAlertStatus(al.id, 'resolved')}
                          className="px-2.5 py-1 text-xs text-emerald-700 border border-emerald-200 rounded hover:bg-emerald-50"
                        >
                          Resolve
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Section 6.6 Controlled Remote Configuration Command Protocol */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-slate-100">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              L2 Controlled Remote Configuration Protocol (Section 6.6)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Every proposal undergoes deterministic manufacturer-range validation, requires explicit Principal approval, executes idempotently, and supports audited rollback.
            </p>
          </div>
          <span className="text-xs font-mono text-slate-500">
            Active Role: {activeUser?.role || 'unknown'}
          </span>
        </div>

        <form onSubmit={handleProposeRemoteCommand} className="grid grid-cols-1 md:grid-cols-6 gap-3 text-xs items-end">
          <div>
            <label className="block text-slate-600 mb-1">Installation</label>
            <select
              value={cmdInstId}
              onChange={(e) => setCmdInstId(e.target.value)}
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
            <label className="block text-slate-600 mb-1">Parameter</label>
            <select
              value={cmdParam}
              onChange={(e) => setCmdParam(e.target.value)}
              className="w-full border border-slate-200 rounded px-2.5 py-1.5 bg-white font-mono"
            >
              <option value="grid_charge_reserve_soc_pct">grid_charge_reserve_soc_pct (10–50%)</option>
              <option value="max_grid_charge_current_a">max_grid_charge_current_a (10–80A)</option>
              <option value="bulk_charge_voltage_v">bulk_charge_voltage_v (52.0–53.5V)</option>
            </select>
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Current Value</label>
            <input
              type="text"
              value={cmdCurrent}
              onChange={(e) => setCmdCurrent(e.target.value)}
              className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
            />
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Proposed Value</label>
            <input
              type="text"
              value={cmdProposed}
              onChange={(e) => setCmdProposed(e.target.value)}
              className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
            />
          </div>
          <div>
            <label className="block text-slate-600 mb-1">Expected Effect</label>
            <input
              type="text"
              value={cmdEffect}
              onChange={(e) => setCmdEffect(e.target.value)}
              className="w-full border border-slate-200 rounded px-2.5 py-1.5"
            />
          </div>
          <button
            type="submit"
            disabled={selectedCmdCap && !selectedCmdCap.supportsControl}
            className="py-2 px-3 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap disabled:opacity-40"
          >
            Propose L2 Command
          </button>
        </form>

        {selectedCmdCap && !selectedCmdCap.supportsControl && (
          <div className="bg-amber-50 border border-amber-200 rounded px-3 py-2 text-xs text-amber-900">
            Control Capability Lock ({selectedCmdCap.controlTier}): {selectedCmdCap.reason || 'This installation is monitoring-only and cannot accept L2 remote parameter writes.'}
          </div>
        )}

        <div className="space-y-2.5 pt-2">
          {commands.map((cmd) => {
            const latestDispatch = cmd.dispatches?.[0];
            const latestVerif = cmd.verifications?.[0];
            return (
              <div key={cmd.id} className="border border-slate-200 rounded-md p-3.5 text-xs flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="font-mono font-semibold text-slate-900 flex flex-wrap items-center gap-2">
                    <span>
                      {cmd.site_name} · {cmd.parameter_name}: {cmd.current_value}{cmd.unit} → {cmd.proposed_value}{cmd.unit}
                    </span>
                    <span className="text-slate-500">[{cmd.status.toUpperCase()}]</span>
                    {latestVerif && (
                      <VerificationBadge
                        stage={latestVerif.lifecycle_stage}
                        status={latestVerif.verification_status}
                      />
                    )}
                  </div>
                  <div className="text-slate-600">
                    {cmd.expected_effect} · Source: {cmd.manufacturer_source}
                  </div>
                  <div className="font-mono text-[11px] text-slate-500">
                    Policy: {cmd.policy_notes} · Idempotency: {cmd.idempotency_key}
                  </div>
                  {latestDispatch && (
                    <div className="font-mono text-[11px] text-slate-600 flex flex-wrap items-center gap-2 pt-0.5">
                      <Cpu className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                      <span>
                        Hardware Dispatch ({latestDispatch.action}): {latestDispatch.transport} · Reg{' '}
                        {latestDispatch.modbus_register} (FC0{latestDispatch.modbus_function_code ?? 6}) ·{' '}
                        <span
                          className={
                            latestDispatch.delivery_status === 'ACKNOWLEDGED' || latestDispatch.delivery_status === 'SENT'
                              ? 'text-emerald-700 font-semibold'
                              : latestDispatch.delivery_status === 'FAILED'
                                ? 'text-red-700 font-semibold'
                                : 'text-amber-700 font-semibold'
                          }
                        >
                          {latestDispatch.delivery_status}
                        </span>{' '}
                        ({latestDispatch.latency_ms}ms)
                        {latestDispatch.error_message ? ` — ${latestDispatch.error_message}` : ''}
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {['proposed', 'approved', 'dispatch_failed'].includes(cmd.status) &&
                    cmd.policy_validation_status === 'passed' && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleDecideRemoteCommand(cmd.id, 'approve_and_execute')}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded hover:bg-emerald-800"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {cmd.status === 'proposed' ? 'Approve & Dispatch' : 'Retry Hardware Dispatch'}
                        </button>
                        {cmd.status === 'proposed' && (
                          <button
                            type="button"
                            onClick={() => handleDecideRemoteCommand(cmd.id, 'reject')}
                            className="px-3 py-1.5 text-xs font-medium text-red-700 border border-red-200 rounded hover:bg-red-50"
                          >
                            Reject
                          </button>
                        )}
                      </>
                    )}
                  {cmd.status === 'executed' && (
                    <>
                      <button
                        type="button"
                        disabled={verifyingCmdId === cmd.id}
                        onClick={() => handleVerifyCommandState(cmd.id)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 border border-slate-200 rounded hover:bg-slate-200 disabled:opacity-50"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        {verifyingCmdId === cmd.id ? 'Verifying...' : 'Verify Physical State'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDecideRemoteCommand(cmd.id, 'rollback')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded hover:bg-amber-100"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Hardware Rollback to {cmd.rollback_value}{cmd.unit}
                      </button>
                    </>
                  )}
                  {cmd.policy_validation_status === 'blocked' && (
                    <span className="inline-flex items-center gap-1 text-red-700 font-medium">
                      <ShieldAlert className="w-3.5 h-3.5" />
                      Policy Blocked
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
        </>
      )}

      {/* Modal: Register Device */}
      {showRegister && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">Register Telemetry Adapter / MQTT Gateway</h3>
            <form onSubmit={handleRegisterDevice} className="mt-4 space-y-3 text-sm">
              <div>
                <label className="block text-xs text-slate-600 mb-1">Installation</label>
                <select
                  value={regInstId}
                  onChange={(e) => setRegInstId(e.target.value)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white"
                >
                  {installations.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.site_name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-600 mb-1">Vendor Adapter</label>
                <select
                  value={regAdapter}
                  onChange={(e) => setRegAdapter(e.target.value as typeof regAdapter)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5 bg-white"
                >
                  <option value="mqtt_gateway">EMQX MQTT Local Gateway</option>
                  <option value="deye_cloud">Deye Cloud API Adapter</option>
                  <option value="victron_vrm">Victron VRM Portal Adapter</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-600 mb-1">Device / Gateway Serial Number</label>
                <input
                  type="text"
                  required
                  placeholder="e.g., EMQX-LAG-5K-9910"
                  value={regSerial}
                  onChange={(e) => setRegSerial(e.target.value)}
                  className="w-full border border-slate-200 rounded px-3 py-1.5 font-mono"
                />
              </div>
              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button type="button" onClick={() => setShowRegister(false)} className="px-4 py-2 text-xs text-slate-600">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md">
                  Provision Device &amp; ACL
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Modal: Transport & Cloud Polling Config */}
      {cfgTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-6">
            <h3 className="text-base font-semibold text-slate-900">
              Hardware Transport &amp; Polling Config ({cfgTarget.device_serial})
            </h3>
            <p className="text-xs text-slate-500 mt-1">
              Adapter: {cfgTarget.adapter_type}. Credentials are encrypted at rest and never displayed back.
            </p>
            <form onSubmit={handleSaveTransportConfig} className="mt-4 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 mb-1">Modbus Unit ID (1–247)</label>
                  <input
                    type="number"
                    min={1}
                    max={247}
                    value={cfgModbusUnit}
                    onChange={(e) => setCfgModbusUnit(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 mb-1">Poll Interval (sec)</label>
                  <input
                    type="number"
                    min={15}
                    max={3600}
                    value={cfgIntervalSec}
                    onChange={(e) => setCfgIntervalSec(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                  />
                </div>
              </div>

              {(cfgTarget.adapter_type === 'deye_cloud' || cfgTarget.adapter_type === 'victron_vrm') && (
                <>
                  <div>
                    <label className="block text-slate-600 mb-1">
                      Official Vendor Cloud Base URL (optional override)
                    </label>
                    <input
                      type="text"
                      placeholder={
                        cfgTarget.adapter_type === 'deye_cloud'
                          ? 'https://eu1-developer.deyecloud.com'
                          : 'https://vrmapi.victronenergy.com'
                      }
                      value={cfgBaseUrl}
                      onChange={(e) => setCfgBaseUrl(e.target.value)}
                      className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">Vendor Site / Station ID (required for Victron VRM)</label>
                    <input
                      type="text"
                      placeholder="e.g., 123456"
                      value={cfgSiteId}
                      onChange={(e) => setCfgSiteId(e.target.value)}
                      className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">
                      Per-Device Access Token (write-only; leave blank to keep existing or use server env)
                    </label>
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder="Optional per-device bearer/VRM token"
                      value={cfgAccessToken}
                      onChange={(e) => setCfgAccessToken(e.target.value)}
                      className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-slate-700 pt-1">
                    <input
                      type="checkbox"
                      checked={cfgPollEnabled}
                      onChange={(e) => setCfgPollEnabled(e.target.checked)}
                    />
                    Enable automated background cloud polling
                  </label>
                </>
              )}

              {cfgTarget.adapter_type === 'mqtt_gateway' && (
                <div>
                  <label className="block text-slate-600 mb-1">MQTT Command Topic Override (optional)</label>
                  <input
                    type="text"
                    placeholder={`tenants/${activeTenantId}/devices/${cfgTarget.device_serial}/command`}
                    value={cfgCmdTopic}
                    onChange={(e) => setCfgCmdTopic(e.target.value)}
                    className="w-full border border-slate-200 rounded px-2.5 py-1.5 font-mono text-[11px]"
                  />
                </div>
              )}

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button type="button" onClick={() => setCfgTarget(null)} className="px-4 py-2 text-xs text-slate-600">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md">
                  Save Transport Config
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
