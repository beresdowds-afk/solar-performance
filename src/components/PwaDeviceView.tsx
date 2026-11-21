import React, { useEffect, useState } from 'react';
import {
  Smartphone,
  Globe,
  ShieldCheck,
  Trash2,
  Bell,
  CheckCircle2,
  Lock,
  MonitorSmartphone,
  AlertTriangle,
} from 'lucide-react';
import { apiFetch } from '../api';
import { usePWAInstall } from '../pwa/usePWAInstall';
import { PWAInstallButton } from './PWAInstallButton';
import type { PushSubscriptionRecord, PwaOriginConfig, UserDeviceRecord } from '../types';

interface TenantDomainRow {
  id: string;
  hostname: string;
  verification_status: string;
  verification_token: string;
  primary_domain: number;
  verified_at: string | null;
}

interface Props {
  activeTenantId: string;
  isAuthenticated: boolean;
  pwaConfig: PwaOriginConfig | null;
  onRefreshPwaConfig: (hostOverride?: string) => Promise<void>;
}

export const PwaDeviceView: React.FC<Props> = ({
  activeTenantId,
  isAuthenticated,
  pwaConfig,
  onRefreshPwaConfig,
}) => {
  const { browser, platform, isInstalled, isIOS, canInstall } = usePWAInstall();
  const [manifestPreview, setManifestPreview] = useState<string>('');
  const [hostPreview, setHostPreview] = useState<string>('');
  const [domains, setDomains] = useState<TenantDomainRow[]>([]);
  const [newHostname, setNewHostname] = useState('');
  const [verifyTokens, setVerifyTokens] = useState<Record<string, string>>({});
  const [devices, setDevices] = useState<UserDeviceRecord[]>([]);
  const [pushSubs, setPushSubs] = useState<PushSubscriptionRecord[]>([]);
  const [pushEndpoint, setPushEndpoint] = useState('https://fcm.googleapis.com/fcm/send/demo-device-endpoint');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadManifest = async (hostQuery?: string) => {
    const q = hostQuery ? `?host=${encodeURIComponent(hostQuery)}` : '';
    const res = await fetch(`/api/v1/pwa/manifest.webmanifest${q}`);
    if (res.ok) {
      setManifestPreview(await res.text());
    }
  };

  const loadOrgDomainsAndDevices = async () => {
    if (!isAuthenticated) {
      setDomains([]);
      setDevices([]);
      setPushSubs([]);
      return;
    }
    try {
      const [domRes, devRes] = await Promise.all([
        apiFetch<{ data: { domains: TenantDomainRow[] } }>(`/api/v1/organisations/${activeTenantId}/domains`),
        apiFetch<{ data: { devices: UserDeviceRecord[]; push_subscriptions: PushSubscriptionRecord[] } }>(
          '/api/v1/devices'
        ),
      ]);
      setDomains(domRes.data.domains);
      setDevices(devRes.data.devices);
      setPushSubs(devRes.data.push_subscriptions);
    } catch {
      // May not have org permission if pure customer
    }
  };

  useEffect(() => {
    loadManifest();
    loadOrgDomainsAndDevices();
  }, [activeTenantId, isAuthenticated]);

  const handlePreviewHost = async (host: string) => {
    setHostPreview(host);
    await onRefreshPwaConfig(host || undefined);
    await loadManifest(host || undefined);
  };

  const handleAddDomain = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{
        data: { id: string; hostname: string; txt_record_name: string; txt_record_value: string };
      }>(`/api/v1/organisations/${activeTenantId}/domains`, {
        method: 'POST',
        body: JSON.stringify({ hostname: newHostname }),
      });
      setNewHostname('');
      setNotice(
        `Domain queued (${res.data.hostname}). Provision DNS TXT ${res.data.txt_record_name} = ${res.data.txt_record_value}`
      );
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register custom domain.');
    }
  };

  const handleVerifyDomain = async (domainId: string) => {
    setError(null);
    try {
      await apiFetch(`/api/v1/organisations/${activeTenantId}/domains/${domainId}/verify`, {
        method: 'POST',
        body: JSON.stringify({ challenge_token: verifyTokens[domainId] || '' }),
      });
      setNotice('Custom domain verified. Branded PWA manifest now resolves on this origin.');
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Domain verification failed.');
    }
  };

  const handleRegisterPush = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{ data: { id: string; origin: string } }>('/api/v1/push-subscriptions', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: pushEndpoint,
          keys: { p256dh: 'BOp8-client-public-key', auth: 'auth-secret' },
          origin: window.location.origin,
        }),
      });
      setNotice(`Encrypted push subscription ${res.data.id} bound to ${res.data.origin}.`);
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register push subscription.');
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    setError(null);
    try {
      await apiFetch(`/api/v1/devices/${deviceId}/revoke`, { method: 'POST' });
      setNotice(`Device ${deviceId}, its active sessions, and linked push subscriptions revoked.`);
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to revoke device.');
    }
  };

  const handleRevokePush = async (subId: string) => {
    setError(null);
    try {
      await apiFetch(`/api/v1/push-subscriptions/${subId}`, { method: 'DELETE' });
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to revoke push endpoint.');
    }
  };

  return (
    <div className="space-y-6">
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-800 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* Self-Installing PWA Download & Origin Manifest */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <img
                src={pwaConfig?.logo_url || '/pwa-192x192.png'}
                alt="App Icon"
                className="w-12 h-12 rounded-lg border border-slate-200 bg-slate-900"
              />
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  {pwaConfig?.brand_name || 'Solar Performance Intelligence'}
                </h2>
                <div className="text-xs text-slate-500">
                  Origin Mode:{' '}
                  <span className="font-mono font-medium text-slate-800">
                    {pwaConfig?.mode || 'central'}
                  </span>{' '}
                  · Host: <span className="font-mono">{pwaConfig?.hostname || 'localhost'}</span>
                </div>
              </div>
            </div>
          </div>

          <div className="bg-slate-50 border border-slate-200 rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-slate-700 space-y-0.5">
                <div className="font-semibold text-slate-900">
                  Downloadable Self-Installing PWA ({platform} / {browser})
                </div>
                <div className="text-slate-600">
                  {isInstalled
                    ? 'Running in installed standalone window.'
                    : canInstall
                    ? 'Native install prompt ready on this browser.'
                    : isIOS
                    ? 'Use Safari Share -> Add to Home Screen to install.'
                    : 'Install directly via browser install action or address-bar prompt.'}
                </div>
              </div>
              <PWAInstallButton
                variant="card"
                brandName={pwaConfig?.brand_name || 'Solar Performance Intelligence'}
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-200 text-[11px] font-mono text-slate-600">
              <div>any: 192x192 PNG</div>
              <div>any: 512x512 PNG</div>
              <div>maskable: 512 PNG</div>
              <div>apple: 180x180 PNG</div>
            </div>
          </div>

          {/* Offline Caching & Privacy Matrix (PWA-006) */}
          <div className="space-y-2 text-xs">
            <div className="flex items-center gap-2 font-semibold text-slate-800">
              <Lock className="w-3.5 h-3.5 text-slate-600" />
              <span>Workbox Offline Policy (PWA-006)</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="border border-slate-200 rounded p-2.5">
                <div className="font-medium text-slate-900">Cached App Shell</div>
                <div className="text-slate-500 mt-0.5">
                  HTML, JS/CSS bundles, icons, typography (`CacheFirst`)
                </div>
              </div>
              <div className="border border-slate-200 rounded p-2.5">
                <div className="font-medium text-slate-900">NetworkOnly (`/api/*`)</div>
                <div className="text-slate-500 mt-0.5">
                  Auth tokens, billing, LYRA, &amp; customer records never cached
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Dynamic Origin Manifest & Host Preview */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Globe className="w-4 h-4 text-slate-700" />
              <h3 className="text-sm font-semibold text-slate-900">
                Origin-Bound Web App Manifest (`/api/v1/pwa/manifest.webmanifest`)
              </h3>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => handlePreviewHost('')}
              className={`px-2.5 py-1 rounded border ${
                hostPreview === '' ? 'bg-slate-900 text-white border-slate-900' : 'bg-white border-slate-200 text-slate-700'
              }`}
            >
              Central Origin
            </button>
            <button
              type="button"
              onClick={() => handlePreviewHost('portal.heliosgrid.ng')}
              className={`px-2.5 py-1 rounded border ${
                hostPreview === 'portal.heliosgrid.ng'
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white border-slate-200 text-slate-700'
              }`}
            >
              Verified Tenant: portal.heliosgrid.ng
            </button>
            <button
              type="button"
              onClick={() => handlePreviewHost('unverified.spoof.test')}
              className={`px-2.5 py-1 rounded border ${
                hostPreview === 'unverified.spoof.test'
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white border-slate-200 text-slate-700'
              }`}
            >
              Unverified Spoof Fallback
            </button>
          </div>

          <pre className="bg-slate-950 text-slate-100 rounded p-3 text-[11px] font-mono overflow-x-auto max-h-64">
            {manifestPreview || 'Loading dynamic manifest...'}
          </pre>
        </div>
      </div>

      {/* White-Label Custom Domain Verification + Devices & Encrypted Push */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              Verified Custom Tenant Domains (Entitlement-Gated)
            </h3>
          </div>
          {!isAuthenticated ? (
            <p className="text-xs text-slate-500">
              Sign in on Account &amp; Onboarding to manage custom domains and DNS TXT challenges.
            </p>
          ) : (
            <>
              <form onSubmit={handleAddDomain} className="flex gap-2">
                <input
                  type="text"
                  value={newHostname}
                  onChange={(e) => setNewHostname(e.target.value)}
                  placeholder="app.installer-brand.ng"
                  required
                  className="flex-1 border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 whitespace-nowrap"
                >
                  Add Custom Domain
                </button>
              </form>

              <div className="space-y-2 text-xs">
                {domains.map((d) => (
                  <div key={d.id} className="border border-slate-200 rounded p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-semibold text-slate-900">{d.hostname}</span>
                      <span
                        className={`font-mono text-[11px] font-semibold ${
                          d.verification_status === 'VERIFIED' ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {d.verification_status}
                      </span>
                    </div>
                    {d.verification_status !== 'VERIFIED' && (
                      <div className="space-y-1.5">
                        <div className="font-mono text-[11px] text-slate-500">
                          TXT Challenge Token: {d.verification_token}
                        </div>
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={verifyTokens[d.id] || ''}
                            onChange={(e) => setVerifyTokens((prev) => ({ ...prev, [d.id]: e.target.value }))}
                            placeholder="Paste TXT challenge token"
                            className="flex-1 border border-slate-200 rounded px-2.5 py-1 text-xs font-mono"
                          />
                          <button
                            type="button"
                            onClick={() => handleVerifyDomain(d.id)}
                            className="px-3 py-1 text-xs font-medium bg-emerald-700 text-white rounded"
                          >
                            Verify DNS
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* Registered Devices & AES-256-GCM Encrypted Push Subscriptions */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2">
            <MonitorSmartphone className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">
              Trusted Devices &amp; Origin-Scoped Push Endpoints
            </h3>
          </div>

          {!isAuthenticated ? (
            <p className="text-xs text-slate-500">
              Sign in on Account &amp; Onboarding to inspect active devices, revoke sessions, or bind push endpoints.
            </p>
          ) : (
            <div className="space-y-4 text-xs">
              <div className="space-y-2">
                <div className="font-semibold text-slate-800">Active &amp; Historical Devices</div>
                {devices.map((dev) => (
                  <div key={dev.id} className="flex items-center justify-between border border-slate-200 rounded p-2.5 gap-2">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900 flex items-center gap-1.5">
                        <Smartphone className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        <span className="truncate">{dev.device_label}</span>
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 truncate">
                        {dev.origin} · {dev.revoked_at ? 'REVOKED' : 'ACTIVE'}
                      </div>
                    </div>
                    {!dev.revoked_at && (
                      <button
                        type="button"
                        onClick={() => handleRevokeDevice(dev.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-red-700 border border-red-200 rounded hover:bg-red-50 shrink-0"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Revoke Device</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <form onSubmit={handleRegisterPush} className="pt-3 border-t border-slate-200 space-y-2">
                <div className="flex items-center gap-1.5 font-semibold text-slate-800">
                  <Bell className="w-3.5 h-3.5 text-slate-600" />
                  <span>Register Encrypted Push Endpoint (AES-256-GCM at rest)</span>
                </div>
                <div className="flex gap-2">
                  <input
                    type="url"
                    value={pushEndpoint}
                    onChange={(e) => setPushEndpoint(e.target.value)}
                    required
                    className="flex-1 border border-slate-200 rounded px-2.5 py-1.5 text-xs font-mono"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded whitespace-nowrap"
                  >
                    Bind Push
                  </button>
                </div>
                {pushSubs.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {pushSubs.map((ps) => (
                      <div key={ps.id} className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5 font-mono text-[11px]">
                        <span>
                          {ps.id} · {ps.origin} · {ps.status}
                        </span>
                        {ps.status === 'active' && (
                          <button
                            type="button"
                            onClick={() => handleRevokePush(ps.id)}
                            className="text-red-700 hover:underline"
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
