/**
 * PWA-007 & PWA-009: Offline Draft Case Queue & Logout Private State Purge
 *
 * Security & Safety Invariants:
 * - Only non-destructive case drafts may be queued offline and synced with Idempotency-Key.
 * - Remote inverter configuration commands are NEVER queued offline (Section 6.6 / PWA-009).
 * - On logout, clearUserLocalState() purges all user-scoped drafts, session keys, and dynamic caches (PWA-007).
 */

export interface OfflineCaseDraft {
  idempotencyKey: string;
  installation_id: string;
  installation_name: string;
  channel: 'web' | 'whatsapp';
  title: string;
  symptom_description: string;
  savedAt: string;
  syncError?: string;
}

const OFFLINE_DRAFTS_KEY = 'sp_offline_case_drafts_v1';

export function generateDraftIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `draft_${crypto.randomUUID()}`;
  }
  return `draft_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function listOfflineCaseDrafts(): OfflineCaseDraft[] {
  try {
    const raw = window.localStorage.getItem(OFFLINE_DRAFTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as OfflineCaseDraft[]) : [];
  } catch {
    return [];
  }
}

function writeOfflineCaseDrafts(drafts: OfflineCaseDraft[]): void {
  try {
    window.localStorage.setItem(OFFLINE_DRAFTS_KEY, JSON.stringify(drafts));
  } catch {
    // Ignore storage quota errors in restricted environments
  }
}

export function saveOfflineCaseDraft(draft: OfflineCaseDraft): OfflineCaseDraft[] {
  const existing = listOfflineCaseDrafts().filter((d) => d.idempotencyKey !== draft.idempotencyKey);
  const next = [draft, ...existing];
  writeOfflineCaseDrafts(next);
  return next;
}

export function removeOfflineCaseDraft(idempotencyKey: string): OfflineCaseDraft[] {
  const next = listOfflineCaseDrafts().filter((d) => d.idempotencyKey !== idempotencyKey);
  writeOfflineCaseDrafts(next);
  return next;
}

export function updateOfflineCaseDraftError(idempotencyKey: string, syncError: string): OfflineCaseDraft[] {
  const next = listOfflineCaseDrafts().map((d) =>
    d.idempotencyKey === idempotencyKey ? { ...d, syncError } : d
  );
  writeOfflineCaseDrafts(next);
  return next;
}

/**
 * PWA-007: Purge all user-specific local storage, session storage, and non-shell caches on logout.
 * Preserves only anonymous static app shell precaches.
 */
export async function clearUserLocalState(): Promise<void> {
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key && (key === OFFLINE_DRAFTS_KEY || key.startsWith('sp_'))) {
        keysToRemove.push(key);
      }
    }
    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage access errors
  }

  try {
    window.sessionStorage.clear();
  } catch {
    // Ignore sessionStorage errors
  }

  try {
    if (typeof caches !== 'undefined') {
      const cacheNames = await caches.keys();
      await Promise.all(
        cacheNames
          .filter((name) => !name.startsWith('workbox-precache'))
          .map((name) => caches.delete(name))
      );
    }
  } catch {
    // Ignore CacheStorage errors in non-secure contexts
  }
}
