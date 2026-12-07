import crypto from 'node:crypto';
import { db, recordAuditEvent } from '../db.ts';
import { decryptSensitivePushField, encryptSensitivePushField } from '../pwa.ts';
import type { ManufacturerId, UserRole } from '../types.ts';
import { getManufacturerDefinition, validateManufacturerCloudHost } from './registry.ts';

export type VendorAuthMethod =
  | 'oauth2'
  | 'api_key'
  | 'access_token'
  | 'refresh_token'
  | 'hmac_signed_app'
  | 'northbound_credentials'
  | 'device_local_token';

export interface VendorAccountCredentials {
  accessToken?: string;
  refreshToken?: string;
  apiKey?: string;
  appId?: string;
  appSecret?: string;
  keyId?: string;
  keySecret?: string;
  username?: string;
  systemCode?: string;
  email?: string;
  passwordSha256?: string;
}

export interface RedactedVendorCloudAccount {
  id: string;
  tenant_id: string;
  manufacturer_id: ManufacturerId;
  account_label: string;
  auth_method: VendorAuthMethod;
  cloud_base_url: string;
  has_credentials: boolean;
  has_access_token: boolean;
  has_refresh_token: boolean;
  token_expires_at: string | null;
  token_expired: boolean;
  status: 'active' | 'expired' | 'auth_failed' | 'revoked' | 'reauth_required';
  last_auth_check_at: string | null;
  last_error: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface VendorCloudAccountRow {
  id: string;
  tenant_id: string;
  manufacturer_id: ManufacturerId;
  account_label: string;
  auth_method: VendorAuthMethod;
  cloud_base_url: string;
  credentials_encrypted: string;
  access_token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_expires_at: string | null;
  status: 'active' | 'expired' | 'auth_failed' | 'revoked' | 'reauth_required';
  last_auth_check_at: string | null;
  last_error: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

function redactRow(row: VendorCloudAccountRow): RedactedVendorCloudAccount {
  const expired = Boolean(row.token_expires_at && Date.parse(row.token_expires_at) <= Date.now());
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    manufacturer_id: row.manufacturer_id,
    account_label: row.account_label,
    auth_method: row.auth_method,
    cloud_base_url: row.cloud_base_url,
    has_credentials: Boolean(row.credentials_encrypted),
    has_access_token: Boolean(row.access_token_encrypted),
    has_refresh_token: Boolean(row.refresh_token_encrypted),
    token_expires_at: row.token_expires_at,
    token_expired: expired,
    status: expired && row.status === 'active' ? 'expired' : row.status,
    last_auth_check_at: row.last_auth_check_at,
    last_error: row.last_error,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createVendorCloudAccount(params: {
  tenantId: string;
  manufacturerId: ManufacturerId;
  accountLabel: string;
  authMethod: VendorAuthMethod;
  cloudBaseUrl?: string;
  credentials: VendorAccountCredentials;
  tokenExpiresAt?: string | null;
  actorUserId: string;
  actorRole: UserRole;
}): RedactedVendorCloudAccount {
  const def = getManufacturerDefinition(params.manufacturerId);
  if (!def) {
    throw new Error(`UNKNOWN_MANUFACTURER: "${params.manufacturerId}" is not registered.`);
  }
  if (!def.auth_methods.includes(params.authMethod)) {
    throw new Error(
      `UNSUPPORTED_AUTH_METHOD: ${def.name} supports [${def.auth_methods.join(', ')}], not "${params.authMethod}".`
    );
  }

  let validatedBaseUrl = def.cloud_endpoints.default_base_url || 'local://mqtt-gateway';
  if (params.authMethod !== 'device_local_token') {
    const targetUrl = params.cloudBaseUrl?.trim() || def.cloud_endpoints.default_base_url || '';
    const check = validateManufacturerCloudHost(params.manufacturerId, targetUrl);
    if (!check.ok) {
      throw new Error(`INVALID_VENDOR_CLOUD_URL: ${check.error}`);
    }
    validatedBaseUrl = check.baseUrl;
  }

  const sanitizedCreds = Object.fromEntries(
    Object.entries(params.credentials || {}).filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
  ) as VendorAccountCredentials;
  if (Object.keys(sanitizedCreds).length === 0) {
    throw new Error('EMPTY_VENDOR_CREDENTIALS: At least one authentication credential field is required.');
  }

  const id = `vca_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const credentialsEncrypted = encryptSensitivePushField(JSON.stringify(sanitizedCreds));
  const accessTokenEncrypted = sanitizedCreds.accessToken
    ? encryptSensitivePushField(sanitizedCreds.accessToken)
    : null;
  const refreshTokenEncrypted = sanitizedCreds.refreshToken
    ? encryptSensitivePushField(sanitizedCreds.refreshToken)
    : null;

  db.prepare(
    `INSERT INTO vendor_cloud_accounts (
      id, tenant_id, manufacturer_id, account_label, auth_method, cloud_base_url,
      credentials_encrypted, access_token_encrypted, refresh_token_encrypted,
      token_expires_at, status, last_auth_check_at, last_error, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?, ?)`
  ).run(
    id,
    params.tenantId,
    params.manufacturerId,
    params.accountLabel.trim() || `${def.name} Cloud Account`,
    params.authMethod,
    validatedBaseUrl,
    credentialsEncrypted,
    accessTokenEncrypted,
    refreshTokenEncrypted,
    params.tokenExpiresAt || null,
    now,
    params.actorUserId,
    now,
    now
  );

  recordAuditEvent({
    tenant_id: params.tenantId,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: 'VENDOR_CLOUD_ACCOUNT_CREATED',
    resource_type: 'vendor_cloud_account',
    resource_id: id,
    details: {
      manufacturer_id: params.manufacturerId,
      auth_method: params.authMethod,
      cloud_base_url: validatedBaseUrl,
      credential_keys: Object.keys(sanitizedCreds),
    },
  });

  const created = db
    .prepare('SELECT * FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ?')
    .get(id, params.tenantId) as unknown as VendorCloudAccountRow;
  return redactRow(created);
}

export function listVendorCloudAccounts(tenantId: string, manufacturerId?: string): RedactedVendorCloudAccount[] {
  const rows = manufacturerId
    ? (db
        .prepare('SELECT * FROM vendor_cloud_accounts WHERE tenant_id = ? AND manufacturer_id = ? ORDER BY created_at DESC')
        .all(tenantId, manufacturerId) as unknown as VendorCloudAccountRow[])
    : (db
        .prepare('SELECT * FROM vendor_cloud_accounts WHERE tenant_id = ? ORDER BY created_at DESC')
        .all(tenantId) as unknown as VendorCloudAccountRow[]);
  return rows.map(redactRow);
}

export function getDecryptedVendorAccount(
  tenantId: string,
  manufacturerId: ManufacturerId,
  accountId?: string
): {
  account: RedactedVendorCloudAccount;
  credentials: VendorAccountCredentials;
} | null {
  const row = accountId
    ? (db
        .prepare('SELECT * FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ? AND status != ?')
        .get(accountId, tenantId, 'revoked') as unknown as VendorCloudAccountRow | undefined)
    : (db
        .prepare(
          `SELECT * FROM vendor_cloud_accounts
           WHERE tenant_id = ? AND manufacturer_id = ? AND status IN ('active', 'expired')
           ORDER BY updated_at DESC LIMIT 1`
        )
        .get(tenantId, manufacturerId) as unknown as VendorCloudAccountRow | undefined);

  if (!row) return null;
  try {
    const creds = JSON.parse(decryptSensitivePushField(row.credentials_encrypted)) as VendorAccountCredentials;
    if (row.access_token_encrypted) {
      creds.accessToken = decryptSensitivePushField(row.access_token_encrypted);
    }
    if (row.refresh_token_encrypted) {
      creds.refreshToken = decryptSensitivePushField(row.refresh_token_encrypted);
    }
    return { account: redactRow(row), credentials: creds };
  } catch {
    return null;
  }
}

export function updateVendorAccountTokenState(params: {
  accountId: string;
  tenantId: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: string | null;
  status: 'active' | 'expired' | 'auth_failed' | 'reauth_required';
  errorMessage?: string | null;
}): void {
  const now = new Date().toISOString();
  const row = db
    .prepare('SELECT id, access_token_encrypted, refresh_token_encrypted FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ?')
    .get(params.accountId, params.tenantId) as
    | { id: string; access_token_encrypted: string | null; refresh_token_encrypted: string | null }
    | undefined;
  if (!row) return;

  const encAccess = params.accessToken ? encryptSensitivePushField(params.accessToken) : row.access_token_encrypted;
  const encRefresh = params.refreshToken ? encryptSensitivePushField(params.refreshToken) : row.refresh_token_encrypted;

  db.prepare(
    `UPDATE vendor_cloud_accounts
     SET access_token_encrypted = ?, refresh_token_encrypted = ?, token_expires_at = COALESCE(?, token_expires_at),
         status = ?, last_auth_check_at = ?, last_error = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ?`
  ).run(
    encAccess,
    encRefresh,
    params.tokenExpiresAt ?? null,
    params.status,
    now,
    params.errorMessage ?? null,
    now,
    params.accountId,
    params.tenantId
  );
}

export function revokeVendorCloudAccount(params: {
  accountId: string;
  tenantId: string;
  actorUserId: string;
  actorRole: UserRole;
  reason?: string;
}): RedactedVendorCloudAccount | null {
  const row = db
    .prepare('SELECT * FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ?')
    .get(params.accountId, params.tenantId) as unknown as VendorCloudAccountRow | undefined;
  if (!row) return null;

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE vendor_cloud_accounts
     SET status = 'revoked', access_token_encrypted = NULL, refresh_token_encrypted = NULL,
         last_error = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ?`
  ).run(params.reason || 'Revoked by authorized administrator', now, row.id, params.tenantId);

  recordAuditEvent({
    tenant_id: params.tenantId,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: 'VENDOR_CLOUD_ACCOUNT_REVOKED',
    resource_type: 'vendor_cloud_account',
    resource_id: row.id,
    details: { manufacturer_id: row.manufacturer_id, reason: params.reason || 'Revoked' },
  });

  const updated = db
    .prepare('SELECT * FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ?')
    .get(row.id, params.tenantId) as unknown as VendorCloudAccountRow;
  return redactRow(updated);
}

export function reauthorizeVendorCloudAccount(params: {
  accountId: string;
  tenantId: string;
  credentials: VendorAccountCredentials;
  tokenExpiresAt?: string | null;
  actorUserId: string;
  actorRole: UserRole;
}): RedactedVendorCloudAccount | null {
  const row = db
    .prepare('SELECT * FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ?')
    .get(params.accountId, params.tenantId) as unknown as VendorCloudAccountRow | undefined;
  if (!row) return null;

  const existingCreds = JSON.parse(decryptSensitivePushField(row.credentials_encrypted)) as VendorAccountCredentials;
  const merged = {
    ...existingCreds,
    ...Object.fromEntries(
      Object.entries(params.credentials || {}).filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
    ),
  } as VendorAccountCredentials;

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE vendor_cloud_accounts
     SET credentials_encrypted = ?,
         access_token_encrypted = ?,
         refresh_token_encrypted = ?,
         token_expires_at = ?,
         status = 'active',
         last_auth_check_at = ?,
         last_error = NULL,
         updated_at = ?
     WHERE id = ? AND tenant_id = ?`
  ).run(
    encryptSensitivePushField(JSON.stringify(merged)),
    merged.accessToken ? encryptSensitivePushField(merged.accessToken) : row.access_token_encrypted,
    merged.refreshToken ? encryptSensitivePushField(merged.refreshToken) : row.refresh_token_encrypted,
    params.tokenExpiresAt ?? row.token_expires_at,
    now,
    now,
    row.id,
    params.tenantId
  );

  recordAuditEvent({
    tenant_id: params.tenantId,
    actor_user_id: params.actorUserId,
    actor_role: params.actorRole,
    action: 'VENDOR_CLOUD_ACCOUNT_REAUTHORIZED',
    resource_type: 'vendor_cloud_account',
    resource_id: row.id,
    details: { manufacturer_id: row.manufacturer_id },
  });

  const updated = db
    .prepare('SELECT * FROM vendor_cloud_accounts WHERE id = ? AND tenant_id = ?')
    .get(row.id, params.tenantId) as unknown as VendorCloudAccountRow;
  return redactRow(updated);
}
