import React, { useState } from 'react';
import { Download, Share, PlusSquare, X, CheckCircle2, Smartphone } from 'lucide-react';
import { usePWAInstall } from '../pwa/usePWAInstall';

interface Props {
  brandName?: string;
  variant?: 'compact' | 'card';
}

export const PWAInstallButton: React.FC<Props> = ({
  brandName = 'Solar Performance Intelligence',
  variant = 'compact',
}) => {
  const { canInstall, isInstalled, isIOS, browser, platform, lastOutcome, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    if (variant === 'card') {
      return (
        <div className="flex items-center gap-2 text-xs text-emerald-700 font-medium">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>Installed as standalone app</span>
        </div>
      );
    }
    return null;
  }

  const handleClick = async () => {
    if (canInstall) {
      await install();
    } else {
      setShowGuide(true);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className={
          variant === 'card'
            ? 'inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0'
            : 'inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0'
        }
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span>{canInstall ? 'Install App' : isIOS ? 'Add to Home Screen' : 'Download App'}</span>
      </button>

      {lastOutcome === 'accepted' && variant === 'card' && (
        <span className="text-xs text-emerald-700 font-medium">Install prompt accepted.</span>
      )}

      {showGuide && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-slate-200 rounded-lg max-w-md w-full p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-slate-700 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-900">Install {brandName}</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="p-1 text-slate-400 hover:text-slate-700"
                aria-label="Close install instructions"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isIOS ? (
              <div className="space-y-3 text-xs text-slate-700">
                <p>
                  iOS Safari requires manual Home Screen installation so the app opens full-screen from this verified origin:
                </p>
                <ol className="space-y-2 list-decimal pl-4">
                  <li className="flex items-center gap-2">
                    <span>Tap the</span>
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded font-medium">
                      <Share className="w-3 h-3" /> Share
                    </span>
                    <span>button in Safari.</span>
                  </li>
                  <li className="flex items-center gap-2">
                    <span>Scroll and select</span>
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded font-medium">
                      <PlusSquare className="w-3 h-3" /> Add to Home Screen
                    </span>
                    <span>.</span>
                  </li>
                  <li>Confirm the app name and tap Add. Launch from your Home Screen icon.</li>
                </ol>
              </div>
            ) : (
              <div className="space-y-3 text-xs text-slate-700">
                <p>
                  Detected <span className="font-mono font-medium">{browser}</span> on{' '}
                  <span className="font-mono font-medium">{platform}</span>. If the browser did not trigger a direct install prompt yet:
                </p>
                <ul className="space-y-1.5 list-disc pl-4">
                  <li>
                    In Chrome / Edge desktop: click the install icon on the right side of the address bar or open Browser Menu -&gt; Cast, save, and share -&gt; Install page as app.
                  </li>
                  <li>
                    In Android Chrome: open the three-dot browser menu and tap Install app / Add to Home screen.
                  </li>
                  <li>
                    Ensure the site is served directly over HTTPS or localhost (embedded preview iframes restrict the browser&apos;s native install prompt).
                  </li>
                </ul>
              </div>
            )}

            <div className="pt-2 border-t border-slate-200 flex justify-end">
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
