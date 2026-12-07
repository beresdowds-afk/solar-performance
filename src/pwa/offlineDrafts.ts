/**
 * PWA-007 & PWA-009: IndexedDB Offline Draft Case Queue, Evidence Attachments,
 * Background Sync API Registration & Logout Private State Purge
 *
 * Security & Safety Invariants:
 * - Stored in IndexedDB (removing the 5 MB text-only localStorage bottleneck) with binary/photo attachment support.
 * - Only non-destructive case drafts may be queued offline and synced with Idempotency-Key.
 * - Remote inverter configuration commands are NEVER queued offline (Section 6.6 / PWA-009).
 * - On logout, clearUserLocalState() deletes the IndexedDB database, localStorage sp_* keys,
 *   sessionStorage, and non-shell CacheStorage buckets (PWA-007).
 */

export interface OfflineDraftAttachment {
  id: string;
  name: string;
  type: string;
  size: number;
  dataUrl: string;
}

export interface OfflineCaseDraft {
  idempotencyKey: string;
  installation_id: string;
  installation_name: string;
  channel: 'web' | 'whatsapp';
  title: string;
  symptom_description: string;
  savedAt: string;
  attachments?: OfflineDraftAttachment[];
  retryCount?: number;
  lastAttemptAt?: string;
  syncError?: string;
}

export interface OfflineStorageEstimate {
  usageBytes: number;
  quotaBytes: number;
  backend: 'indexeddb' | 'memory_fallback';
  backgroundSyncSupported: boolean;
}

const LEGACY_LOCALSTORAGE_KEY = 'sp_offline_case_drafts_v1';
const IDB_NAME = 'solar_intelligence_offline_v2';
const IDB_VERSION = 1;
const STORE_NAME = 'case_drafts';
export const BACKGROUND_SYNC_TAG = 'sp-offline-case-sync';
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB per file
export const MAX_DRAFT_ATTACHMENTS = 5;

let memoryFallbackDrafts: OfflineCaseDraft[] = [];
let migrationAttempted = false;

function hasIndexedDb(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'idempotencyKey' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

async function migrateLegacyLocalStorageOnce(): Promise<void> {
  if (migrationAttempted || typeof window === 'undefined') return;
  migrationAttempted = true;
  try {
    const raw = window.localStorage.getItem(LEGACY_LOCALSTORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0 && hasIndexedDb()) {
      const db = await openOfflineDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const item of parsed as OfflineCaseDraft[]) {
          if (item?.idempotencyKey) {
            store.put(item);
          }
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }
    window.localStorage.removeItem(LEGACY_LOCALSTORAGE_KEY);
  } catch {
    // Best-effort one-time migration
  }
}

export function generateDraftIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `draft_${crypto.randomUUID()}`;
  }
  return `draft_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function listOfflineCaseDrafts(): Promise<OfflineCaseDraft[]> {
  await migrateLegacyLocalStorageOnce();
  if (!hasIndexedDb()) {
    return [...memoryFallbackDrafts];
  }
  try {
    const db = await openOfflineDb();
    const rows = await new Promise<OfflineCaseDraft[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as OfflineCaseDraft[]) : []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return rows.sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
  } catch {
    return [...memoryFallbackDrafts];
  }
}

export async function saveOfflineCaseDraft(draft: OfflineCaseDraft): Promise<OfflineCaseDraft[]> {
  await migrateLegacyLocalStorageOnce();
  const normalized: OfflineCaseDraft = {
    ...draft,
    attachments: (draft.attachments || []).slice(0, MAX_DRAFT_ATTACHMENTS),
    retryCount: draft.retryCount ?? 0,
  };

  if (!hasIndexedDb()) {
    memoryFallbackDrafts = [
      normalized,
      ...memoryFallbackDrafts.filter((d) => d.idempotencyKey !== normalized.idempotencyKey),
    ];
    return [...memoryFallbackDrafts];
  }

  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(normalized);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();

  await requestBackgroundSync();
  return listOfflineCaseDrafts();
}

export async function removeOfflineCaseDraft(idempotencyKey: string): Promise<OfflineCaseDraft[]> {
  if (!hasIndexedDb()) {
    memoryFallbackDrafts = memoryFallbackDrafts.filter((d) => d.idempotencyKey !== idempotencyKey);
    return [...memoryFallbackDrafts];
  }

  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(idempotencyKey);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return listOfflineCaseDrafts();
}

export async function updateOfflineCaseDraftError(
  idempotencyKey: string,
  syncError: string
): Promise<OfflineCaseDraft[]> {
  const drafts = await listOfflineCaseDrafts();
  const target = drafts.find((d) => d.idempotencyKey === idempotencyKey);
  if (!target) return drafts;
  return saveOfflineCaseDraft({
    ...target,
    syncError,
    retryCount: (target.retryCount || 0) + 1,
    lastAttemptAt: new Date().toISOString(),
  });
}

export async function readFileAsAttachment(file: File): Promise<OfflineDraftAttachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Attachment "${file.name}" exceeds the 5 MB per-file limit.`);
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Unable to read attachment "${file.name}".`));
    reader.readAsDataURL(file);
  });
  return {
    id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name: file.name,
    type: file.type || 'application/octet-stream',
    size: file.size,
    dataUrl,
  };
}

/**
 * Request browser Background Sync API registration when available so queued drafts replay
 * automatically even after the app tab closes.
 */
export async function requestBackgroundSync(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
    const reg = (await navigator.serviceWorker.ready) as ServiceWorkerRegistration & {
      sync?: { register: (tag: string) => Promise<void> };
    };
    if (reg?.sync && typeof reg.sync.register === 'function') {
      await reg.sync.register(BACKGROUND_SYNC_TAG);
      return true;
    }
  } catch {
    // Background Sync API not supported in Safari/Firefox; foreground online/visibility sync handles fallback
  }
  return false;
}

export async function estimateOfflineStorage(): Promise<OfflineStorageEstimate> {
  const backgroundSyncSupported =
    typeof window !== 'undefined' && 'SyncManager' in window && 'serviceWorker' in navigator;
  let usageBytes = 0;
  let quotaBytes = 0;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      usageBytes = est.usage || 0;
      quotaBytes = est.quota || 0;
    }
  } catch {
    // Ignore storage estimate restrictions
  }
  return {
    usageBytes,
    quotaBytes,
    backend: hasIndexedDb() ? 'indexeddb' : 'memory_fallback',
    backgroundSyncSupported,
  };
}

/**
 * PWA-007: Purge all user-specific IndexedDB drafts, local storage, session storage,
 * and non-shell caches on logout. Preserves only anonymous static app shell precaches.
 */
export async function clearUserLocalState(): Promise<void> {
  memoryFallbackDrafts = [];
  migrationAttempted = false;

  if (hasIndexedDb()) {
    try {
      await new Promise<void>((resolve) => {
        const req = window.indexedDB.deleteDatabase(IDB_NAME);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    } catch {
      // Ignore IDB deletion errors
    }
  }

  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key && (key === LEGACY_LOCALSTORAGE_KEY || key.startsWith('sp_'))) {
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
