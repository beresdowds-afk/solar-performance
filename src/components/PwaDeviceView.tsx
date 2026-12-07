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
  RefreshCw,
  Send,
  Server,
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
  dns_txt_verified?: number | null;
  dns_cname_verified?: number | null;
  last_dns_check_at?: string | null;
  last_dns_error?: string | null;
  tls_provider?: string | null;
  tls_status?: string | null;
  tls_issuer?: string | null;
  tls_expires_at?: string | null;
  last_tls_error?: string | null;
  go54_sync_status?: string | null;
}

interface Go54ProviderSummary {
  provider: string;
  label: string;
  reseller_api_configured: boolean;
  cpanel_dns_tls_configured: boolean;
  nameservers: string[];
  edge_cname_target: string;
  live_dns_verification: boolean;
  tls_provisioning_mode: string;
}

interface VapidMetadata {
  configured: boolean;
  ephemeral_dev_key: boolean;
  public_key: string | null;
  subject: string;
}

interface Props {
  activeTenantId: string;
  isAuthenticated: boolean;
  pwaConfig: PwaOriginConfig | null;
  onRefreshPwaConfig: (hostOverride?: string) => Promise<void>;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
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
  const [go54Info, setGo54Info] = useState<Go54ProviderSummary | null>(null);
  const [vapidMeta, setVapidMeta] = useState<VapidMetadata | null>(null);
  const [newHostname, setNewHostname] = useState('');
  const [devices, setDevices] = useState<UserDeviceRecord[]>([]);
  const [pushSubs, setPushSubs] = useState<PushSubscriptionRecord[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [browserPushPermission, setBrowserPushPermission] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadManifest = async (hostQuery?: string) => {
    const q = hostQuery ? `?host=${encodeURIComponent(hostQuery)}` : '';
    const res = await fetch(`/api/v1/pwa/manifest.webmanifest${q}`);
    if (res.ok) {
      setManifestPreview(await res.text());
    }
  };

  const loadPublicInfraStatus = async () => {
    try {
      const [vapidRes, go54Res] = await Promise.all([
        fetch('/api/v1/push/vapid-public-key').then((r) => (r.ok ? r.json() : null)),
        fetch('/api/v1/domains/provider-status').then((r) => (r.ok ? r.json() : null)),
      ]);
      if (vapidRes?.data) setVapidMeta(vapidRes.data as VapidMetadata);
      if (go54Res?.data) setGo54Info(go54Res.data as Go54ProviderSummary);
    } catch {
      // Non-fatal metadata load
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
        apiFetch<{ data: { domains: TenantDomainRow[]; provider?: Go54ProviderSummary } }>(
          `/api/v1/organisations/${activeTenantId}/domains`
        ),
        apiFetch<{ data: { devices: UserDeviceRecord[]; push_subscriptions: PushSubscriptionRecord[] } }>(
          '/api/v1/devices'
        ),
      ]);
      setDomains(domRes.data.domains);
      if (domRes.data.provider) setGo54Info(domRes.data.provider);
      setDevices(devRes.data.devices);
      setPushSubs(devRes.data.push_subscriptions);
    } catch {
      // May not have org permission if pure customer
    }
  };

  useEffect(() => {
    loadManifest();
    loadPublicInfraStatus();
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
    setBusyAction('add-domain');
    try {
      const res = await apiFetch<{
        data: {
          id: string;
          hostname: string;
          txt_record_name: string;
          txt_record_value: string;
          cname_record_target: string;
        };
      }>(`/api/v1/organisations/${activeTenantId}/domains`, {
        method: 'POST',
        body: JSON.stringify({ hostname: newHostname }),
      });
      setNewHostname('');
      setNotice(
        `Domain queued (${res.data.hostname}). Add DNS TXT ${res.data.txt_record_name} = ${res.data.txt_record_value} and CNAME -> ${res.data.cname_record_target} in GO54, then run Verify Live DNS.`
      );
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register custom domain.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleVerifyLiveDns = async (domainId: string) => {
    setError(null);
    setNotice(null);
    setBusyAction(`verify-${domainId}`);
    try {
      const res = await apiFetch<{
        data: {
          ok: boolean;
          verification_status: string;
          tls?: { tlsStatus: string; message: string };
        };
      }>(`/api/v1/organisations/${activeTenantId}/domains/${domainId}/verify`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setNotice(
        `Live DNS TXT verified. Edge TLS status: ${res.data.tls?.tlsStatus || 'PENDING'} — ${res.data.tls?.message || ''}`
      );
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Live DNS TXT verification failed.');
      await loadOrgDomainsAndDevices();
    } finally {
      setBusyAction(null);
    }
  };

  const handleGo54DnsSync = async (domainId: string) => {
    setError(null);
    setNotice(null);
    setBusyAction(`go54-${domainId}`);
    try {
      const res = await apiFetch<{
        data: {
          sync_status: string;
          dns_zone?: { recordsCreated?: string[]; error?: string | null };
          nameservers?: { nameservers?: string[]; error?: string | null };
        };
      }>(`/api/v1/organisations/${activeTenantId}/domains/${domainId}/go54/dns`, {
        method: 'POST',
        body: JSON.stringify({ sync_nameservers: true }),
      });
      const created = res.data.dns_zone?.recordsCreated?.join(', ');
      setNotice(
        created
          ? `GO54 DNS provisioned: ${created}. Allow propagation, then run Verify Live DNS.`
          : `GO54 sync completed (${res.data.sync_status}).`
      );
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'GO54 DNS provisioning request failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleProvisionTls = async (domainId: string) => {
    setError(null);
    setNotice(null);
    setBusyAction(`tls-${domainId}`);
    try {
      const res = await apiFetch<{
        data: { tlsStatus: string; issuer?: string | null; expiresAt?: string | null; message: string };
      }>(`/api/v1/organisations/${activeTenantId}/domains/${domainId}/tls/provision`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setNotice(`Edge TLS (${res.data.tlsStatus}): ${res.data.message}`);
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Edge TLS provisioning failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleEnableBrowserPush = async () => {
    setError(null);
    setNotice(null);
    setBusyAction('enable-push');
    try {
      if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        throw new Error('This browser does not support Service Worker Web Push (PushManager API).');
      }
      if (!vapidMeta?.configured || !vapidMeta.public_key) {
        throw new Error('Server VAPID public key is not configured yet.');
      }

      const permission = await Notification.requestPermission();
      setBrowserPushPermission(permission);
      if (permission !== 'granted') {
        throw new Error('Browser notification permission was not granted.');
      }

      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidMeta.public_key),
        });
      }

      const subJson = subscription.toJSON();
      if (!subJson.endpoint || !subJson.keys?.p256dh || !subJson.keys?.auth) {
        throw new Error('Browser PushManager did not return valid P-256 ECDH push keys.');
      }

      const res = await apiFetch<{ data: { id: string; origin: string; deduplicated?: boolean } }>(
        '/api/v1/push-subscriptions',
        {
          method: 'POST',
          body: JSON.stringify({
            endpoint: subJson.endpoint,
            keys: {
              p256dh: subJson.keys.p256dh,
              auth: subJson.keys.auth,
            },
            origin: window.location.origin,
          }),
        }
      );

      setNotice(
        `Browser VAPID push subscription ${res.data.id} ${res.data.deduplicated ? 'refreshed' : 'registered'} and encrypted at rest for ${res.data.origin}.`
      );
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to enable browser Web Push notifications.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendTestPush = async () => {
    setError(null);
    setNotice(null);
    setBusyAction('test-push');
    try {
      const res = await apiFetch<{
        data: { attempted: number; delivered: number; revoked: number; failed: number };
      }>('/api/v1/push/test', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (res.data.attempted === 0) {
        setError('No active browser push subscriptions found for your account. Enable Web Push first.');
      } else if (res.data.delivered > 0) {
        setNotice(
          `VAPID Web Push delivered to ${res.data.delivered}/${res.data.attempted} active device subscription(s).`
        );
      } else {
        setError(
          `Push delivery attempted (${res.data.attempted}), delivered ${res.data.delivered}, revoked expired ${res.data.revoked}, failed ${res.data.failed}.`
        );
      }
      await loadOrgDomainsAndDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to dispatch test Web Push notification.');
    } finally {
      setBusyAction(null);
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
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        const existing = await reg?.pushManager?.getSubscription();
        if (existing) {
          await existing.unsubscribe().catch(() => false);
        }
      }
      await apiFetch(`/api/v1/push-subscriptions/${subId}`, { method: 'DELETE' });
      setNotice(`Push subscription ${subId} revoked.`);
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
              <span>Workbox Offline &amp; Push Policy</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="border border-slate-200 rounded p-2.5">
                <div className="font-medium text-slate-900">Cached App Shell + SW Push</div>
                <div className="text-slate-500 mt-0.5">
                  HTML, JS/CSS, icons, Background Sync &amp; VAPID push worker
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

      {/* GO54 Custom Domain Live DNS & Edge TLS + Real Browser VAPID Web Push */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-slate-700" />
              <h3 className="text-sm font-semibold text-slate-900">
                GO54 Custom Domain Live DNS &amp; Edge TLS
              </h3>
            </div>
            <span className="text-[11px] font-mono text-slate-600 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
              {go54Info?.cpanel_dns_tls_configured
                ? 'GO54 AutoSSL Ready'
                : go54Info?.reseller_api_configured
                ? 'GO54 Reseller Connected'
                : 'Live DNS + TLS Probe'}
            </span>
          </div>

          {go54Info && (
            <div className="bg-slate-50 border border-slate-200 rounded p-3 text-[11px] space-y-1">
              <div className="font-medium text-slate-800 flex items-center gap-1.5">
                <Server className="w-3.5 h-3.5 text-slate-600" />
                <span>Authoritative Live DNS &amp; GO54 Edge Routing Target</span>
              </div>
              <div className="font-mono text-slate-600">
                Edge CNAME Target: <span className="text-slate-900">{go54Info.edge_cname_target}</span>
              </div>
              <div className="font-mono text-slate-600">
                GO54 Nameservers: <span className="text-slate-900">{go54Info.nameservers.join(', ')}</span>
              </div>
            </div>
          )}

          {!isAuthenticated ? (
            <p className="text-xs text-slate-500">
              Sign in on Account &amp; Onboarding to manage custom domains, live DNS TXT verification, and GO54 Edge TLS.
            </p>
          ) : (
            <>
              <form onSubmit={handleAddDomain} className="flex gap-2">
                <input
                  type="text"
                  value={newHostname}
                  onChange={(e) => setNewHostname(e.target.value)}
                  placeholder="portal.installer-brand.ng"
                  required
                  className="flex-1 border border-slate-200 rounded px-3 py-1.5 text-xs font-mono"
                />
                <button
                  type="submit"
                  disabled={busyAction === 'add-domain'}
                  className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 whitespace-nowrap disabled:opacity-50"
                >
                  Add Custom Domain
                </button>
              </form>

              <div className="space-y-3 text-xs">
                {domains.map((d) => (
                  <div key={d.id} className="border border-slate-200 rounded p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono font-semibold text-slate-900">{d.hostname}</span>
                      <div className="flex items-center gap-2 font-mono text-[11px]">
                        <span
                          className={
                            d.verification_status === 'VERIFIED'
                              ? 'text-emerald-700 font-semibold'
                              : 'text-amber-700 font-semibold'
                          }
                        >
                          DNS: {d.verification_status}
                        </span>
                        <span className="text-slate-300">|</span>
                        <span
                          className={
                            d.tls_status === 'ACTIVE'
                              ? 'text-emerald-700 font-semibold'
                              : d.tls_status === 'ISSUING'
                              ? 'text-sky-700 font-semibold'
                              : 'text-slate-600'
                          }
                        >
                          TLS: {d.tls_status || 'NOT_PROVISIONED'}
                        </span>
                      </div>
                    </div>

                    <div className="bg-slate-50 border border-slate-200 rounded p-2 font-mono text-[11px] space-y-1 text-slate-700">
                      <div className="break-all">
                        <span className="text-slate-500">TXT</span> _solar-verify.{d.hostname} ={' '}
                        <span className="text-slate-900 font-semibold">{d.verification_token}</span>
                      </div>
                      <div className="break-all">
                        <span className="text-slate-500">CNAME</span> {d.hostname} →{' '}
                        <span className="text-slate-900">{go54Info?.edge_cname_target || 'edge.solarperformance.io'}</span>
                      </div>
                    </div>

                    {d.tls_issuer && (
                      <div className="text-[11px] text-emerald-800 font-mono">
                        Cert Issuer: {d.tls_issuer}
                        {d.tls_expires_at ? ` · Expires ${d.tls_expires_at.slice(0, 10)}` : ''}
                      </div>
                    )}

                    {d.last_dns_error && d.verification_status !== 'VERIFIED' && (
                      <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                        {d.last_dns_error}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busyAction === `verify-${d.id}`}
                        onClick={() => handleVerifyLiveDns(d.id)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-emerald-700 text-white rounded hover:bg-emerald-800 disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${busyAction === `verify-${d.id}` ? 'animate-spin' : ''}`} />
                        <span>Verify Live DNS</span>
                      </button>

                      <button
                        type="button"
                        disabled={busyAction === `go54-${d.id}`}
                        onClick={() => handleGo54DnsSync(d.id)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium border border-slate-300 text-slate-800 rounded hover:bg-slate-50 disabled:opacity-50"
                      >
                        <span>Sync GO54 DNS</span>
                      </button>

                      <button
                        type="button"
                        disabled={busyAction === `tls-${d.id}` || d.verification_status !== 'VERIFIED'}
                        onClick={() => handleProvisionTls(d.id)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-40"
                      >
                        <Lock className="w-3 h-3" />
                        <span>Provision / Check Edge TLS</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* Registered Devices & Real Browser VAPID Web Push Subscriptions */}
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MonitorSmartphone className="w-4 h-4 text-slate-700" />
              <h3 className="text-sm font-semibold text-slate-900">
                Trusted Devices &amp; VAPID Web Push Alerts
              </h3>
            </div>
            <span className="text-[11px] font-mono text-slate-600 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
              {vapidMeta?.configured
                ? vapidMeta.ephemeral_dev_key
                  ? 'VAPID Dev Keypair'
                  : 'VAPID Production Key'
                : 'VAPID Unconfigured'}
            </span>
          </div>

          {!isAuthenticated ? (
            <p className="text-xs text-slate-500">
              Sign in on Account &amp; Onboarding to inspect active devices, revoke sessions, or subscribe this browser to VAPID Web Push alerts.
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

              <div className="pt-3 border-t border-slate-200 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-slate-800">
                    <Bell className="w-3.5 h-3.5 text-slate-600" />
                    <span>Browser PushManager Subscription (VAPID + AES-256-GCM)</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">
                    Permission: {browserPushPermission}
                  </span>
                </div>

                <p className="text-[11px] text-slate-600">
                  Subscribes this browser directly via <span className="font-mono">PushManager.subscribe()</span> using the server&apos;s VAPID P-256 public key so solar alerts and LYRA escalations reach your device even when the tab is closed.
                </p>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busyAction === 'enable-push' || !vapidMeta?.configured}
                    onClick={handleEnableBrowserPush}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Bell className="w-3.5 h-3.5" />
                    <span>{busyAction === 'enable-push' ? 'Subscribing...' : 'Enable Browser Web Push'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={busyAction === 'test-push' || pushSubs.filter((p) => p.status === 'active').length === 0}
                    onClick={handleSendTestPush}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-300 text-slate-800 rounded hover:bg-slate-50 disabled:opacity-40"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{busyAction === 'test-push' ? 'Sending...' : 'Send Test Push'}</span>
                  </button>
                </div>

                {pushSubs.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {pushSubs.map((ps) => (
                      <div
                        key={ps.id}
                        className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5 font-mono text-[11px]"
                      >
                        <span className="truncate">
                          {ps.id} · {ps.origin} · {ps.status}
                        </span>
                        {ps.status === 'active' && (
                          <button
                            type="button"
                            onClick={() => handleRevokePush(ps.id)}
                            className="text-red-700 hover:underline shrink-0 ml-2"
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
