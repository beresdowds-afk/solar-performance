/* Service Worker Background Sync Handler for Solar Performance Intelligence (PWA-009)
 * Replays non-destructive offline support case drafts from IndexedDB when connectivity returns,
 * even if the browser tab has been closed. Remote inverter commands are NEVER queued here.
 */

const SP_IDB_NAME = 'solar_intelligence_offline_v2';
const SP_IDB_VERSION = 1;
const SP_STORE_NAME = 'case_drafts';
const SP_SYNC_TAG = 'sp-offline-case-sync';

function openOfflineDbFromSw() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SP_IDB_NAME, SP_IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SP_STORE_NAME)) {
        db.createObjectStore(SP_STORE_NAME, { keyPath: 'idempotencyKey' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readAllDraftsFromSw(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SP_STORE_NAME, 'readonly');
    const req = tx.objectStore(SP_STORE_NAME).getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = () => reject(req.error);
  });
}

async function deleteDraftFromSw(db, idempotencyKey) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SP_STORE_NAME, 'readwrite');
    tx.objectStore(SP_STORE_NAME).delete(idempotencyKey);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function putDraftFromSw(db, draft) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SP_STORE_NAME, 'readwrite');
    tx.objectStore(SP_STORE_NAME).put(draft);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function flushOfflineCaseDraftsFromSw() {
  let db;
  try {
    db = await openOfflineDbFromSw();
  } catch {
    return;
  }

  const drafts = await readAllDraftsFromSw(db);
  let syncedCount = 0;

  for (const draft of drafts) {
    try {
      const res = await fetch('/api/cases', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': draft.idempotencyKey,
          'X-Requested-With': 'SolarIntel-SW',
        },
        body: JSON.stringify({
          installation_id: draft.installation_id,
          channel: draft.channel,
          title: draft.title,
          symptom_description: draft.symptom_description,
          run_lyra_immediately: true,
          attachments: Array.isArray(draft.attachments)
            ? draft.attachments.map((a) => ({ name: a.name, type: a.type, size: a.size }))
            : [],
        }),
      });

      if (res.ok) {
        await deleteDraftFromSw(db, draft.idempotencyKey);
        syncedCount += 1;
      } else if (res.status >= 400 && res.status < 500) {
        await putDraftFromSw(db, {
          ...draft,
          retryCount: (draft.retryCount || 0) + 1,
          lastAttemptAt: new Date().toISOString(),
          syncError: `Server rejected draft (${res.status}). Sign in and retry manually.`,
        });
      }
    } catch {
      // Network still unavailable — leave in IndexedDB for next background sync
      throw new Error('NETWORK_STILL_OFFLINE');
    }
  }

  db.close();

  if (syncedCount > 0 && self.clients && typeof self.clients.matchAll === 'function') {
    const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
    for (const client of clients) {
      client.postMessage({ type: 'OFFLINE_DRAFTS_SYNCED', syncedCount });
    }
  }
}

self.addEventListener('sync', (event) => {
  if (event.tag === SP_SYNC_TAG) {
    event.waitUntil(flushOfflineCaseDraftsFromSw());
  }
});

/* VAPID Web Push Notification Receiver & Click Router */
function sanitizePushTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '/';
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return '/';
  }
  return trimmed.slice(0, 240);
}

self.addEventListener('push', (event) => {
  let data = {
    title: 'Solar Performance Intelligence',
    body: 'A new solar telemetry or diagnostic update is available.',
    url: '/',
    tag: 'sp-alert',
    severity: 'info',
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        data = { ...data, ...parsed };
      }
    } catch {
      const text = event.data.text();
      if (text) {
        data.body = text.slice(0, 320);
      }
    }
  }

  const targetUrl = sanitizePushTargetUrl(data.url);
  const options = {
    body: String(data.body || '').slice(0, 320),
    icon: typeof data.icon === 'string' && data.icon.startsWith('/') ? data.icon : '/pwa-192x192.png',
    badge: typeof data.badge === 'string' && data.badge.startsWith('/') ? data.badge : '/pwa-192x192.png',
    tag: String(data.tag || 'sp-alert').slice(0, 64),
    requireInteraction: data.severity === 'critical',
    vibrate: data.severity === 'critical' ? [200, 100, 200, 100, 200] : [120, 60, 120],
    data: {
      url: targetUrl,
      category: data.category || 'solar_alert',
      severity: data.severity || 'info',
    },
  };

  event.waitUntil(
    self.registration.showNotification(String(data.title || 'Solar Performance Intelligence').slice(0, 120), options)
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = sanitizePushTargetUrl(event.notification?.data?.url || '/');

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      const targetAbsolute = new URL(targetUrl, self.location.origin).href;
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          client.focus();
          if ('navigate' in client && typeof client.navigate === 'function') {
            return client.navigate(targetAbsolute).catch(() => client);
          }
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetAbsolute);
      }
      return undefined;
    })
  );
});

