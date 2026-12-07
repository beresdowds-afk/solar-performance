import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { db } from './db.ts';
import { logger, metrics } from './observability.ts';

export const GO54_DEFAULT_API_BASE_URL =
  'https://www.whogohost.com/host/modules/addons/DomainsReseller/api/index.php';

const GO54_ALLOWED_API_HOST_SUFFIXES = ['.whogohost.com', '.go54.com', '.go54.ng'];

export interface DnsResolverAdapter {
  resolveTxt(hostname: string): Promise<string[][]>;
  resolveCname(hostname: string): Promise<string[]>;
  resolve4(hostname: string): Promise<string[]>;
}

export interface TlsInspectorAdapter {
  inspectCertificate(hostname: string): Promise<{
    valid: boolean;
    issuer: string | null;
    subject: string | null;
    validFrom: string | null;
    validTo: string | null;
    error: string | null;
  }>;
}

export interface Go54CallOptions {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface Go54RuntimeConfig {
  resellerConfigured: boolean;
  cpanelConfigured: boolean;
  apiBaseUrl: string;
  apiEmail: string;
  apiKey: string;
  nameservers: string[];
  cpanelHost: string | null;
  cpanelUser: string;
  cpanelApiToken: string;
  edgeCnameTarget: string;
}

export interface LiveDnsVerificationResult {
  hostname: string;
  txtRecordName: string;
  expectedToken: string;
  txtVerified: boolean;
  observedTxtRecords: string[];
  cnameTargetExpected: string;
  cnameVerified: boolean;
  observedCnames: string[];
  observedIpv4: string[];
  checkedAt: string;
  error: string | null;
}

export interface DomainTlsProvisioningResult {
  ok: boolean;
  provider: string;
  tlsStatus: 'ACTIVE' | 'ISSUING' | 'PENDING_DNS' | 'FAILED';
  orderRef: string | null;
  issuer: string | null;
  subject: string | null;
  validFrom: string | null;
  expiresAt: string | null;
  message: string;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal') || lower.endsWith('.localhost')) {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    return false;
  }
  if (ipType === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

/**
 * Strict FQDN hostname validation for custom tenant domains.
 * Rejects IP literals, localhost, internal suffixes, wildcards, paths, or malformed labels.
 */
export function validateCustomDomainHostname(raw: string): { ok: true; hostname: string } | { ok: false; message: string } {
  const hostname = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname.length > 253) {
    return { ok: false, message: 'Provide a valid domain hostname (1-253 characters).' };
  }
  if (net.isIP(hostname) !== 0 || isPrivateOrLocalHost(hostname)) {
    return { ok: false, message: 'Custom domains must be public DNS hostnames (IP addresses and local hosts are blocked).' };
  }
  const labels = hostname.split('.');
  if (labels.length < 2) {
    return { ok: false, message: 'Custom domain must include a valid top-level domain (e.g. portal.yourbrand.ng).' };
  }
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return { ok: false, message: `Invalid DNS label "${label}" in hostname.` };
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,24}$/.test(tld)) {
    return { ok: false, message: 'Custom domain must end with a valid public top-level domain.' };
  }
  return { ok: true, hostname };
}

/**
 * Extract apex/registrable domain (supports common two-part Nigerian/UK TLDs like .com.ng, .org.ng, .co.uk).
 */
export function extractRegistrableZone(hostname: string): { zone: string; subdomainPrefix: string } {
  const labels = hostname.toLowerCase().replace(/\.$/, '').split('.');
  const twoPartTlds = new Set(['com.ng', 'org.ng', 'net.ng', 'gov.ng', 'edu.ng', 'co.uk', 'org.uk', 'co.za', 'com.gh']);
  if (labels.length >= 3 && twoPartTlds.has(`${labels[labels.length - 2]}.${labels[labels.length - 1]}`)) {
    const zone = labels.slice(-3).join('.');
    const subdomainPrefix = labels.slice(0, -3).join('.');
    return { zone, subdomainPrefix };
  }
  const zone = labels.slice(-2).join('.');
  const subdomainPrefix = labels.slice(0, -2).join('.');
  return { zone, subdomainPrefix };
}

/**
 * Enforces HTTPS on official GO54 / WhoGoHost domains only (prevents SSRF).
 */
export function resolveGo54ApiBaseUrl(rawUrl?: string): string {
  const candidate = (rawUrl || GO54_DEFAULT_API_BASE_URL).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('GO54_INVALID_BASE_URL: GO54 API base URL must be a valid HTTPS URL.');
  }
  const host = parsed.hostname.toLowerCase();
  const allowed =
    parsed.protocol === 'https:' &&
    (GO54_ALLOWED_API_HOST_SUFFIXES.some((s) => host.endsWith(s)) ||
      host === 'whogohost.com' ||
      host === 'go54.com' ||
      host === 'go54.ng');

  if (!allowed) {
    throw new Error(
      'GO54_DISALLOWED_HOST: GO54_API_BASE_URL must use HTTPS on an official GO54/WhoGoHost domain (*.go54.com, *.go54.ng, or *.whogohost.com).'
    );
  }
  return candidate;
}

/**
 * Validates optional GO54 cPanel/WHM HTTPS host while blocking loopback/private/metadata IP addresses.
 */
export function resolveGo54CpanelBaseUrl(rawHost?: string): string | null {
  const trimmed = (rawHost || '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('GO54_INVALID_CPANEL_HOST: GO54_CPANEL_HOST must be a valid HTTPS hostname.');
  }
  if (parsed.protocol !== 'https:' || isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error(
      'GO54_DISALLOWED_CPANEL_HOST: GO54_CPANEL_HOST must use HTTPS on a public hosting server (private/local addresses are blocked).'
    );
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export function getGo54Config(env: NodeJS.ProcessEnv = process.env): Go54RuntimeConfig {
  const apiBaseUrl = resolveGo54ApiBaseUrl(env.GO54_API_BASE_URL);
  const apiEmail = (env.GO54_API_EMAIL || '').trim();
  const apiKey = (env.GO54_API_KEY || '').trim();
  const nameservers = (env.GO54_NAMESERVERS || 'nsa.whogohost.com,nsb.whogohost.com')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const cpanelHost = resolveGo54CpanelBaseUrl(env.GO54_CPANEL_HOST);
  const cpanelUser = (env.GO54_CPANEL_USER || '').trim();
  const cpanelApiToken = (env.GO54_CPANEL_API_TOKEN || '').trim();

  let edgeCnameTarget = (env.EDGE_CNAME_TARGET || '').trim().toLowerCase();
  if (!edgeCnameTarget && env.APP_URL && /^https?:\/\//i.test(env.APP_URL) && !env.APP_URL.includes('MY_APP_URL')) {
    try {
      edgeCnameTarget = new URL(env.APP_URL).hostname.toLowerCase();
    } catch {
      edgeCnameTarget = 'edge.solarperformance.io';
    }
  }
  if (!edgeCnameTarget) {
    edgeCnameTarget = 'edge.solarperformance.io';
  }

  return {
    resellerConfigured: Boolean(apiEmail && apiKey.length >= 8),
    cpanelConfigured: Boolean(cpanelHost && cpanelUser && cpanelApiToken.length >= 8),
    apiBaseUrl,
    apiEmail,
    apiKey,
    nameservers: nameservers.length >= 2 ? nameservers : ['nsa.whogohost.com', 'nsb.whogohost.com'],
    cpanelHost,
    cpanelUser,
    cpanelApiToken,
    edgeCnameTarget,
  };
}

export function getGo54StatusSummary(env: NodeJS.ProcessEnv = process.env) {
  const cfg = getGo54Config(env);
  return {
    provider: 'go54',
    label: 'GO54 (WhoGoHost) DNS & Edge TLS',
    reseller_api_configured: cfg.resellerConfigured,
    cpanel_dns_tls_configured: cfg.cpanelConfigured,
    api_base_url: cfg.apiBaseUrl,
    nameservers: cfg.nameservers,
    edge_cname_target: cfg.edgeCnameTarget,
    live_dns_verification: true,
    tls_provisioning_mode: cfg.cpanelConfigured ? 'go54_cpanel_autossl' : 'live_tls_probe_ready',
  };
}

/**
 * Official GO54 (WhoGoHost) DomainsReseller hourly UTC HMAC-SHA256 token formula:
 * base64(hash_hmac("sha256", apiKey, `${email}:${yy-mm-dd HH}`))
 */
export function buildGo54AuthToken(apiEmail: string, apiKey: string, now: Date = new Date()): string {
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const keyMaterial = `${apiEmail}:${yy}-${mm}-${dd} ${hh}`;
  const hmacHex = crypto.createHmac('sha256', keyMaterial).update(apiKey, 'utf8').digest('hex');
  return Buffer.from(hmacHex, 'utf8').toString('base64');
}

const defaultDnsResolver: DnsResolverAdapter = {
  resolveTxt: (hostname) => dns.resolveTxt(hostname),
  resolveCname: (hostname) => dns.resolveCname(hostname),
  resolve4: (hostname) => dns.resolve4(hostname),
};

const defaultTlsInspector: TlsInspectorAdapter = {
  inspectCertificate: (hostname) =>
    new Promise((resolve) => {
      const socket = tls.connect(
        {
          host: hostname,
          port: 443,
          servername: hostname,
          rejectUnauthorized: true,
          timeout: 8000,
        },
        () => {
          const cert = socket.getPeerCertificate();
          const authorized = socket.authorized;
          socket.end();
          if (!cert || !cert.subject) {
            resolve({
              valid: false,
              issuer: null,
              subject: null,
              validFrom: null,
              validTo: null,
              error: 'No TLS peer certificate returned.',
            });
            return;
          }
          const firstStr = (v: string | string[] | undefined): string | null =>
            Array.isArray(v) ? v[0] || null : typeof v === 'string' && v ? v : null;
          resolve({
            valid: authorized,
            issuer: firstStr(cert.issuer?.O) || firstStr(cert.issuer?.CN),
            subject: firstStr(cert.subject?.CN) || hostname,
            validFrom: cert.valid_from ? new Date(cert.valid_from).toISOString() : null,
            validTo: cert.valid_to ? new Date(cert.valid_to).toISOString() : null,
            error: authorized ? null : String(socket.authorizationError || 'Certificate not trusted'),
          });
        }
      );
      socket.on('error', (err) => {
        resolve({
          valid: false,
          issuer: null,
          subject: null,
          validFrom: null,
          validTo: null,
          error: err.message,
        });
      });
      socket.on('timeout', () => {
        socket.destroy();
        resolve({
          valid: false,
          issuer: null,
          subject: null,
          validFrom: null,
          validTo: null,
          error: 'TLS handshake timeout on port 443.',
        });
      });
    }),
};

/**
 * Queries real authoritative DNS TXT records at `_solar-verify.<hostname>` plus CNAME / A records.
 * Never trusts a caller-submitted token.
 */
export async function verifyLiveCustomDomainDns(
  params: {
    hostname: string;
    expectedToken: string;
    edgeCnameTarget?: string;
  },
  opts?: {
    resolver?: DnsResolverAdapter;
    env?: NodeJS.ProcessEnv;
  }
): Promise<LiveDnsVerificationResult> {
  const cfg = getGo54Config(opts?.env);
  const resolver = opts?.resolver || defaultDnsResolver;
  const txtRecordName = `_solar-verify.${params.hostname}`;
  const expectedCname = (params.edgeCnameTarget || cfg.edgeCnameTarget).toLowerCase().replace(/\.$/, '');
  const checkedAt = new Date().toISOString();

  let observedTxtRecords: string[] = [];
  let observedCnames: string[] = [];
  let observedIpv4: string[] = [];
  let txtError: string | null = null;

  try {
    const rawTxt = await resolver.resolveTxt(txtRecordName);
    observedTxtRecords = rawTxt.map((chunks) => chunks.join('').trim()).filter(Boolean);
  } catch (err) {
    txtError = err instanceof Error ? err.message : 'DNS TXT lookup failed';
  }

  try {
    const rawCname = await resolver.resolveCname(params.hostname);
    observedCnames = rawCname.map((c) => c.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
  } catch {
    observedCnames = [];
  }

  try {
    observedIpv4 = await resolver.resolve4(params.hostname);
  } catch {
    observedIpv4 = [];
  }

  const expectedBuf = Buffer.from(params.expectedToken.trim(), 'utf8');
  const txtVerified = observedTxtRecords.some((rec) => {
    const recBuf = Buffer.from(rec, 'utf8');
    return recBuf.length === expectedBuf.length && crypto.timingSafeEqual(recBuf, expectedBuf);
  });

  const cnameVerified = observedCnames.some((c) => c === expectedCname);
  metrics.increment(txtVerified ? 'custom_domain_dns_verified_total' : 'custom_domain_dns_failed_total');

  return {
    hostname: params.hostname,
    txtRecordName,
    expectedToken: params.expectedToken,
    txtVerified,
    observedTxtRecords,
    cnameTargetExpected: expectedCname,
    cnameVerified,
    observedCnames,
    observedIpv4,
    checkedAt,
    error: txtVerified
      ? null
      : txtError ||
        `No matching TXT record found at ${txtRecordName}. Publish TXT "${params.expectedToken}" in your GO54 DNS Zone and retry.`,
  };
}

/**
 * Call GO54 DomainsReseller API to configure nameservers or sync domain status.
 */
export async function syncGo54DomainNameservers(
  params: {
    hostname: string;
    nameservers?: string[];
  },
  opts?: Go54CallOptions
): Promise<{ ok: boolean; configured: boolean; zone: string; nameservers: string[]; httpStatus: number | null; error: string | null }> {
  const cfg = getGo54Config(opts?.env);
  const { zone } = extractRegistrableZone(params.hostname);
  const targetNs = (params.nameservers?.length ? params.nameservers : cfg.nameservers).slice(0, 4);

  if (!cfg.resellerConfigured) {
    return {
      ok: false,
      configured: false,
      zone,
      nameservers: targetNs,
      httpStatus: null,
      error: 'GO54_NOT_CONFIGURED: Set GO54_API_EMAIL and GO54_API_KEY in server secrets to automate GO54 registrar updates.',
    };
  }

  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const token = buildGo54AuthToken(cfg.apiEmail, cfg.apiKey, opts?.now);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetchFn(`${cfg.apiBaseUrl}/domains/${encodeURIComponent(zone)}/nameservers`, {
      method: 'POST',
      headers: {
        username: cfg.apiEmail,
        token,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        domain: zone,
        nameservers: targetNs,
      }),
      signal: controller.signal,
    });

    const parsed = (await res.json().catch(() => null)) as { result?: string; message?: string; error?: string } | null;
    const ok = res.ok && (parsed?.result === 'success' || !parsed?.error);

    logger.info('GO54 nameserver sync completed', { zone, http_status: res.status, ok });
    return {
      ok,
      configured: true,
      zone,
      nameservers: targetNs,
      httpStatus: res.status,
      error: ok ? null : parsed?.message || parsed?.error || `GO54 HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      zone,
      nameservers: targetNs,
      httpStatus: null,
      error: err instanceof Error ? err.message : 'GO54 nameserver request failed.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Provision TXT (`_solar-verify.<hostname>`) and CNAME records on GO54 hosting DNS Zone via cPanel API2/UAPI.
 */
export async function provisionGo54DnsRecords(
  params: {
    hostname: string;
    verificationToken: string;
    edgeCnameTarget?: string;
  },
  opts?: Go54CallOptions
): Promise<{ ok: boolean; configured: boolean; zone: string; recordsCreated: string[]; error: string | null }> {
  const cfg = getGo54Config(opts?.env);
  const { zone, subdomainPrefix } = extractRegistrableZone(params.hostname);
  const targetCname = (params.edgeCnameTarget || cfg.edgeCnameTarget).replace(/\.$/, '');

  if (!cfg.cpanelConfigured || !cfg.cpanelHost) {
    return {
      ok: false,
      configured: false,
      zone,
      recordsCreated: [],
      error:
        'GO54_CPANEL_NOT_CONFIGURED: Set GO54_CPANEL_HOST, GO54_CPANEL_USER, and GO54_CPANEL_API_TOKEN for automated GO54 DNS zone writes, or add the TXT/CNAME records manually in GO54 Client Area.',
    };
  }

  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const authHeader = `cpanel ${cfg.cpanelUser}:${cfg.cpanelApiToken}`;
  const txtName = subdomainPrefix ? `_solar-verify.${subdomainPrefix}` : '_solar-verify';

  const recordsToAdd: Array<{ label: string; query: URLSearchParams }> = [
    {
      label: `TXT ${txtName}.${zone}`,
      query: new URLSearchParams({
        cpanel_jsonapi_apiversion: '2',
        cpanel_jsonapi_module: 'ZoneEdit',
        cpanel_jsonapi_func: 'add_zone_record',
        domain: zone,
        name: `${txtName}.${zone}.`,
        type: 'TXT',
        txtdata: params.verificationToken,
        ttl: '300',
      }),
    },
  ];

  if (subdomainPrefix) {
    recordsToAdd.push({
      label: `CNAME ${params.hostname} -> ${targetCname}`,
      query: new URLSearchParams({
        cpanel_jsonapi_apiversion: '2',
        cpanel_jsonapi_module: 'ZoneEdit',
        cpanel_jsonapi_func: 'add_zone_record',
        domain: zone,
        name: `${params.hostname}.`,
        type: 'CNAME',
        cname: `${targetCname}.`,
        ttl: '300',
      }),
    });
  }

  const created: string[] = [];
  for (const rec of recordsToAdd) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetchFn(`${cfg.cpanelHost}/json-api/cpanel?${rec.query.toString()}`, {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      const parsed = (await res.json().catch(() => null)) as {
        cpanelresult?: { event?: { result?: number }; error?: string };
      } | null;

      if (!res.ok || parsed?.cpanelresult?.event?.result === 0) {
        return {
          ok: false,
          configured: true,
          zone,
          recordsCreated: created,
          error: parsed?.cpanelresult?.error || `GO54 DNS record write failed (HTTP ${res.status}).`,
        };
      }
      created.push(rec.label);
    } catch (err) {
      return {
        ok: false,
        configured: true,
        zone,
        recordsCreated: created,
        error: err instanceof Error ? err.message : 'GO54 DNS zone network error.',
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  return { ok: true, configured: true, zone, recordsCreated: created, error: null };
}

/**
 * Trigger automated Edge / DV TLS certificate provisioning via GO54 cPanel AutoSSL UAPI
 * and/or inspect live HTTPS certificate state via TLS handshake (OD-07).
 */
export async function provisionGo54EdgeTls(
  params: {
    domainId: string;
    organisationId: string;
    hostname: string;
    dnsVerified: boolean;
  },
  opts?: Go54CallOptions & { tlsInspector?: TlsInspectorAdapter }
): Promise<DomainTlsProvisioningResult> {
  const nowIso = new Date().toISOString();

  if (!params.dnsVerified) {
    upsertDomainTlsRecord({
      domainId: params.domainId,
      organisationId: params.organisationId,
      hostname: params.hostname,
      tlsStatus: 'PENDING_DNS',
      lastTlsError: 'Complete live DNS TXT verification before requesting Edge TLS issuance.',
    });
    return {
      ok: false,
      provider: 'go54_autossl',
      tlsStatus: 'PENDING_DNS',
      orderRef: null,
      issuer: null,
      subject: null,
      validFrom: null,
      expiresAt: null,
      message: 'Live DNS TXT ownership must be verified before TLS certificate issuance.',
    };
  }

  const cfg = getGo54Config(opts?.env);
  const fetchFn = opts?.fetchImpl || globalThis.fetch;
  const inspector = opts?.tlsInspector || defaultTlsInspector;

  // 1. If GO54 cPanel/WHM credentials are configured, trigger real AutoSSL issuance + query installed cert
  if (cfg.cpanelConfigured && cfg.cpanelHost) {
    const authHeader = `cpanel ${cfg.cpanelUser}:${cfg.cpanelApiToken}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);

    try {
      const triggerUrl = `${cfg.cpanelHost}/execute/SSL/start_autossl_check_for_one_user?username=${encodeURIComponent(cfg.cpanelUser)}`;
      const triggerRes = await fetchFn(triggerUrl, {
        method: 'POST',
        headers: { Authorization: authHeader, Accept: 'application/json' },
        signal: controller.signal,
      });
      const triggerParsed = (await triggerRes.json().catch(() => null)) as {
        status?: number;
        errors?: string[] | null;
        data?: { pid?: string | number; queue_id?: string };
      } | null;

      if (!triggerRes.ok || triggerParsed?.status === 0) {
        const errMsg = triggerParsed?.errors?.join('; ') || `GO54 AutoSSL HTTP ${triggerRes.status}`;
        upsertDomainTlsRecord({
          domainId: params.domainId,
          organisationId: params.organisationId,
          hostname: params.hostname,
          tlsStatus: 'FAILED',
          lastTlsError: errMsg,
        });
        return {
          ok: false,
          provider: 'go54_autossl',
          tlsStatus: 'FAILED',
          orderRef: null,
          issuer: null,
          subject: null,
          validFrom: null,
          expiresAt: null,
          message: errMsg,
        };
      }

      // Query currently installed best cert for this domain via UAPI
      const certRes = await fetchFn(
        `${cfg.cpanelHost}/execute/SSL/fetch_best_for_domain?domain=${encodeURIComponent(params.hostname)}`,
        {
          method: 'GET',
          headers: { Authorization: authHeader, Accept: 'application/json' },
          signal: controller.signal,
        }
      );
      const certParsed = (await certRes.json().catch(() => null)) as {
        status?: number;
        data?: {
          crt?: {
            issuer?: { organizationName?: string; commonName?: string };
            subject?: { commonName?: string };
            not_before?: number;
            not_after?: number;
            id?: string;
          };
        };
      } | null;

      const crt = certParsed?.data?.crt;
      const orderRef =
        crt?.id || (triggerParsed?.data?.pid ? `go54_autossl_${triggerParsed.data.pid}` : `go54_tls_${crypto.randomUUID().slice(0, 8)}`);

      if (crt && crt.not_after && crt.not_after * 1000 > Date.now()) {
        const issuer = crt.issuer?.organizationName || crt.issuer?.commonName || 'GO54 AutoSSL (Sectigo / Let’s Encrypt)';
        const subject = crt.subject?.commonName || params.hostname;
        const validFrom = crt.not_before ? new Date(crt.not_before * 1000).toISOString() : nowIso;
        const expiresAt = new Date(crt.not_after * 1000).toISOString();

        upsertDomainTlsRecord({
          domainId: params.domainId,
          organisationId: params.organisationId,
          hostname: params.hostname,
          tlsProvider: 'go54_autossl',
          tlsStatus: 'ACTIVE',
          tlsIssuer: issuer,
          tlsSubject: subject,
          tlsValidFrom: validFrom,
          tlsExpiresAt: expiresAt,
          tlsOrderRef: orderRef,
          lastTlsError: null,
        });
        metrics.increment('custom_domain_tls_active_total');

        return {
          ok: true,
          provider: 'go54_autossl',
          tlsStatus: 'ACTIVE',
          orderRef,
          issuer,
          subject,
          validFrom,
          expiresAt,
          message: `Active TLS certificate verified on GO54 (${issuer}), valid until ${expiresAt.slice(0, 10)}.`,
        };
      }

      upsertDomainTlsRecord({
        domainId: params.domainId,
        organisationId: params.organisationId,
        hostname: params.hostname,
        tlsProvider: 'go54_autossl',
        tlsStatus: 'ISSUING',
        tlsOrderRef: orderRef,
        lastTlsError: null,
      });

      return {
        ok: true,
        provider: 'go54_autossl',
        tlsStatus: 'ISSUING',
        orderRef,
        issuer: null,
        subject: params.hostname,
        validFrom: null,
        expiresAt: null,
        message: 'GO54 AutoSSL certificate issuance queued. Re-check status in 1–2 minutes once DCV completes.',
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'GO54 AutoSSL request failed.';
      upsertDomainTlsRecord({
        domainId: params.domainId,
        organisationId: params.organisationId,
        hostname: params.hostname,
        tlsStatus: 'FAILED',
        lastTlsError: errMsg,
      });
      return {
        ok: false,
        provider: 'go54_autossl',
        tlsStatus: 'FAILED',
        orderRef: null,
        issuer: null,
        subject: null,
        validFrom: null,
        expiresAt: null,
        message: errMsg,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  // 2. When GO54 cPanel credentials are not set, inspect live HTTPS certificate directly via TLS handshake
  const liveProbe = await inspector.inspectCertificate(params.hostname);
  if (liveProbe.valid && liveProbe.validTo) {
    upsertDomainTlsRecord({
      domainId: params.domainId,
      organisationId: params.organisationId,
      hostname: params.hostname,
      tlsProvider: 'live_edge_tls',
      tlsStatus: 'ACTIVE',
      tlsIssuer: liveProbe.issuer,
      tlsSubject: liveProbe.subject,
      tlsValidFrom: liveProbe.validFrom,
      tlsExpiresAt: liveProbe.validTo,
      tlsOrderRef: `tls_probe_${crypto.randomUUID().slice(0, 8)}`,
      lastTlsError: null,
    });
    metrics.increment('custom_domain_tls_active_total');
    return {
      ok: true,
      provider: 'live_edge_tls',
      tlsStatus: 'ACTIVE',
      orderRef: null,
      issuer: liveProbe.issuer,
      subject: liveProbe.subject,
      validFrom: liveProbe.validFrom,
      expiresAt: liveProbe.validTo,
      message: `Live HTTPS TLS certificate verified (${liveProbe.issuer || 'Trusted CA'}), expires ${liveProbe.validTo.slice(0, 10)}.`,
    };
  }

  upsertDomainTlsRecord({
    domainId: params.domainId,
    organisationId: params.organisationId,
    hostname: params.hostname,
    tlsProvider: 'go54_autossl',
    tlsStatus: 'PENDING_DNS',
    lastTlsError:
      liveProbe.error ||
      'No active HTTPS certificate detected yet. Configure GO54_CPANEL_* credentials for automated AutoSSL or point CNAME to edge.',
  });

  return {
    ok: false,
    provider: 'go54_autossl',
    tlsStatus: 'PENDING_DNS',
    orderRef: null,
    issuer: null,
    subject: null,
    validFrom: null,
    expiresAt: null,
    message:
      'Live TLS probe did not detect a valid certificate yet. Set GO54_CPANEL_HOST/USER/API_TOKEN to trigger automated GO54 AutoSSL issuance, or ensure your domain routes over HTTPS.',
  };
}

export function upsertDomainTlsRecord(params: {
  domainId: string;
  organisationId: string;
  hostname: string;
  dnsTxtVerified?: boolean;
  dnsCnameVerified?: boolean;
  dnsResolvedTargets?: string[];
  lastDnsError?: string | null;
  tlsProvider?: string;
  tlsStatus?: string;
  tlsIssuer?: string | null;
  tlsSubject?: string | null;
  tlsValidFrom?: string | null;
  tlsExpiresAt?: string | null;
  tlsOrderRef?: string | null;
  lastTlsError?: string | null;
  go54SyncStatus?: string;
  go54Nameservers?: string[];
}): void {
  const now = new Date().toISOString();
  const existing = db
    .prepare('SELECT * FROM domain_tls_certificates WHERE domain_id = ?')
    .get(params.domainId) as Record<string, unknown> | undefined;

  if (!existing) {
    db.prepare(
      `INSERT INTO domain_tls_certificates (
        domain_id, organisation_id, hostname, dns_provider,
        dns_txt_verified, dns_cname_verified, dns_resolved_targets_json, last_dns_check_at, last_dns_error,
        tls_provider, tls_status, tls_issuer, tls_subject, tls_valid_from, tls_expires_at, tls_order_ref, last_tls_check_at, last_tls_error,
        go54_sync_status, go54_nameservers_json, updated_at
      ) VALUES (?, ?, ?, 'go54', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.domainId,
      params.organisationId,
      params.hostname,
      params.dnsTxtVerified ? 1 : 0,
      params.dnsCnameVerified ? 1 : 0,
      JSON.stringify(params.dnsResolvedTargets || []),
      params.dnsTxtVerified !== undefined ? now : null,
      params.lastDnsError ?? null,
      params.tlsProvider || 'go54_autossl',
      params.tlsStatus || 'NOT_PROVISIONED',
      params.tlsIssuer ?? null,
      params.tlsSubject ?? null,
      params.tlsValidFrom ?? null,
      params.tlsExpiresAt ?? null,
      params.tlsOrderRef ?? null,
      params.tlsStatus ? now : null,
      params.lastTlsError ?? null,
      params.go54SyncStatus || 'NOT_SYNCED',
      JSON.stringify(params.go54Nameservers || []),
      now
    );
    return;
  }

  db.prepare(
    `UPDATE domain_tls_certificates SET
      dns_txt_verified = COALESCE(?, dns_txt_verified),
      dns_cname_verified = COALESCE(?, dns_cname_verified),
      dns_resolved_targets_json = COALESCE(?, dns_resolved_targets_json),
      last_dns_check_at = COALESCE(?, last_dns_check_at),
      last_dns_error = ?,
      tls_provider = COALESCE(?, tls_provider),
      tls_status = COALESCE(?, tls_status),
      tls_issuer = COALESCE(?, tls_issuer),
      tls_subject = COALESCE(?, tls_subject),
      tls_valid_from = COALESCE(?, tls_valid_from),
      tls_expires_at = COALESCE(?, tls_expires_at),
      tls_order_ref = COALESCE(?, tls_order_ref),
      last_tls_check_at = COALESCE(?, last_tls_check_at),
      last_tls_error = ?,
      go54_sync_status = COALESCE(?, go54_sync_status),
      go54_nameservers_json = COALESCE(?, go54_nameservers_json),
      updated_at = ?
     WHERE domain_id = ?`
  ).run(
    params.dnsTxtVerified === undefined ? null : params.dnsTxtVerified ? 1 : 0,
    params.dnsCnameVerified === undefined ? null : params.dnsCnameVerified ? 1 : 0,
    params.dnsResolvedTargets ? JSON.stringify(params.dnsResolvedTargets) : null,
    params.dnsTxtVerified !== undefined ? now : null,
    params.lastDnsError !== undefined ? params.lastDnsError : (existing.last_dns_error as string | null),
    params.tlsProvider ?? null,
    params.tlsStatus ?? null,
    params.tlsIssuer ?? null,
    params.tlsSubject ?? null,
    params.tlsValidFrom ?? null,
    params.tlsExpiresAt ?? null,
    params.tlsOrderRef ?? null,
    params.tlsStatus ? now : null,
    params.lastTlsError !== undefined ? params.lastTlsError : (existing.last_tls_error as string | null),
    params.go54SyncStatus ?? null,
    params.go54Nameservers ? JSON.stringify(params.go54Nameservers) : null,
    now,
    params.domainId
  );
}
