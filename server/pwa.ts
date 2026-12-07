import crypto from 'node:crypto';
import { resolveRequiredSecret } from './config.ts';
import { db } from './db.ts';

function getPushEncryptionKey(): Buffer {
  return crypto.createHash('sha256').update(resolveRequiredSecret('PUSH_ENCRYPTION_KEY')).digest();
}

export function encryptSensitivePushField(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getPushEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSensitivePushField(ciphertext: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 3) {
    throw new Error('INVALID_ENCRYPTED_PUSH_FIELD');
  }
  const [ivHex, tagHex, encHex] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', getPushEncryptionKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
}

export interface ResolvedPwaConfig {
  mode: 'central' | 'tenant_branded';
  organisation_id: string | null;
  hostname: string;
  verified_domain: boolean;
  brand_name: string;
  short_name: string;
  theme_color: string;
  background_color: string;
  logo_url: string;
  description: string;
}

/**
 * Section 7.1 & PWA-003/004: Resolve branding strictly from verified hostname mapping.
 * Unverified or unknown hostnames ALWAYS receive safe central platform fallback.
 */
export function resolvePwaConfigForHost(hostnameInput: string, previewOrgId?: string | null): ResolvedPwaConfig {
  const cleanHost = hostnameInput.split(':')[0].trim().toLowerCase();

  // Check verified custom domain first
  const domainRow = db
    .prepare(
      `SELECT td.organisation_id, td.hostname, bp.brand_name, bp.short_name, bp.theme_color, bp.background_color, bp.logo_url
       FROM tenant_domains td
       JOIN tenant_brand_profiles bp ON bp.organisation_id = td.organisation_id
       WHERE td.hostname = ? AND td.verification_status = 'VERIFIED' AND bp.status = 'ACTIVE'`
    )
    .get(cleanHost) as
    | {
        organisation_id: string;
        hostname: string;
        brand_name: string;
        short_name: string;
        theme_color: string;
        background_color: string;
        logo_url: string;
      }
    | undefined;

  if (domainRow) {
    return {
      mode: 'tenant_branded',
      organisation_id: domainRow.organisation_id,
      hostname: cleanHost,
      verified_domain: true,
      brand_name: domainRow.brand_name,
      short_name: domainRow.short_name.slice(0, 12),
      theme_color: domainRow.theme_color,
      background_color: domainRow.background_color,
      logo_url: domainRow.logo_url,
      description: `${domainRow.brand_name} — Powered by Solar Performance Intelligence`,
    };
  }

  // Explicit verified-org preview only when organisation has an active brand profile + verified domain
  if (previewOrgId) {
    const brand = db
      .prepare(
        `SELECT bp.*, EXISTS(
           SELECT 1 FROM tenant_domains td WHERE td.organisation_id = bp.organisation_id AND td.verification_status = 'VERIFIED'
         ) as has_verified_domain
         FROM tenant_brand_profiles bp
         WHERE bp.organisation_id = ? AND bp.status = 'ACTIVE'`
      )
      .get(previewOrgId) as
      | {
          organisation_id: string;
          brand_name: string;
          short_name: string;
          theme_color: string;
          background_color: string;
          logo_url: string;
          has_verified_domain: number;
        }
      | undefined;

    if (brand && brand.has_verified_domain === 1) {
      return {
        mode: 'tenant_branded',
        organisation_id: brand.organisation_id,
        hostname: cleanHost || 'localhost',
        verified_domain: true,
        brand_name: brand.brand_name,
        short_name: brand.short_name.slice(0, 12),
        theme_color: brand.theme_color,
        background_color: brand.background_color,
        logo_url: brand.logo_url,
        description: `${brand.brand_name} — Powered by Solar Performance Intelligence`,
      };
    }
  }

  return {
    mode: 'central',
    organisation_id: null,
    hostname: cleanHost || 'localhost',
    verified_domain: false,
    brand_name: 'Solar Performance Intelligence',
    short_name: 'SolarIntel',
    theme_color: '#0f172a',
    background_color: '#f8fafc',
    logo_url: '/pwa-192x192.png',
    description:
      'Understand. Diagnose. Optimise. Evidence-driven solar performance diagnostics, digital twins, and asset operations.',
  };
}

export function buildDynamicManifest(config: ResolvedPwaConfig) {
  return {
    id: '/',
    name: config.brand_name,
    short_name: config.short_name.slice(0, 12),
    description: config.description,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    theme_color: config.theme_color,
    background_color: config.background_color,
    icons: [
      {
        src: '/pwa-192x192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa-maskable-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
