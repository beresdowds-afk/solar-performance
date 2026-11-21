import React from 'react';
import { WifiOff, RefreshCw, X } from 'lucide-react';
import { useRegisterSW } from 'virtual:pwa-register/react';
import { useOnlineStatus } from '../pwa/useOnlineStatus';

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisterError(err) {
      console.warn('Service worker registration skipped or failed:', err);
    },
  });

  if (isOnline && !needRefresh) return null;

  return (
    <div className="space-y-0">
      {!isOnline && (
        <div
          role="status"
          className="bg-amber-50 border-b border-amber-200 px-6 py-2 flex items-center justify-between gap-4 text-xs text-amber-900"
        >
          <div className="flex items-center gap-2">
            <WifiOff className="w-3.5 h-3.5 shrink-0" />
            <span>
              Offline mode — static shell cached locally. Live telemetry, LYRA diagnostics, billing, and auth APIs are NetworkOnly and require reconnection.
            </span>
          </div>
        </div>
      )}

      {needRefresh && (
        <div
          role="alert"
          className="bg-slate-900 text-white px-6 py-2 flex items-center justify-between gap-4 text-xs"
        >
          <div className="flex items-center gap-2">
            <RefreshCw className="w-3.5 h-3.5 shrink-0 text-amber-400" />
            <span>A new application build is ready. Reload when you finish any unsaved edits.</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => updateServiceWorker(true)}
              className="px-2.5 py-1 bg-amber-500 text-slate-950 font-semibold rounded hover:bg-amber-400 whitespace-nowrap"
            >
              Update Now
            </button>
            <button
              type="button"
              onClick={() => setNeedRefresh(false)}
              className="p-1 text-slate-300 hover:text-white"
              aria-label="Dismiss update notification"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
