import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../api';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

function detectBrowserAndPlatform(): { browser: string; platform: string; isIOS: boolean } {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) && !('MSStream' in window);
  const isAndroid = /Android/i.test(ua);
  const platform = isIOS ? 'ios' : isAndroid ? 'android' : 'desktop';

  let browser = 'other';
  if (/Edg\//.test(ua)) browser = 'edge';
  else if (/Chrome|CriOS/.test(ua)) browser = 'chrome';
  else if (/Safari/.test(ua) && !/Chrome|CriOS/.test(ua)) browser = 'safari';
  else if (/Firefox|FxiOS/.test(ua)) browser = 'firefox';

  return { browser, platform, isIOS };
}

function checkIsStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const standaloneMedia = window.matchMedia?.('(display-mode: standalone)')?.matches;
  const navStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  return Boolean(standaloneMedia || navStandalone);
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(() => checkIsStandalone());
  const [lastOutcome, setLastOutcome] = useState<'accepted' | 'dismissed' | null>(null);
  const [{ browser, platform, isIOS }] = useState(() => detectBrowserAndPlatform());

  const recordInstallEvent = useCallback(
    async (eventType: string) => {
      try {
        await apiFetch('/api/v1/pwa/install-events', {
          method: 'POST',
          body: JSON.stringify({ event_type: eventType, browser, platform }),
        });
      } catch {
        // Telemetry best-effort; never interrupt user install UX
      }
    },
    [browser, platform]
  );

  useEffect(() => {
    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
      void recordInstallEvent('prompt_available');
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
      setLastOutcome('accepted');
      void recordInstallEvent('app_installed');
    };

    const mediaQuery = window.matchMedia?.('(display-mode: standalone)');
    const handleDisplayModeChange = (e: MediaQueryListEvent) => {
      if (e.matches) setIsInstalled(true);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    mediaQuery?.addEventListener?.('change', handleDisplayModeChange);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      mediaQuery?.removeEventListener?.('change', handleDisplayModeChange);
    };
  }, [recordInstallEvent]);

  const install = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    if (!deferredPrompt) return 'unavailable';
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    setLastOutcome(outcome);
    setDeferredPrompt(null);
    void recordInstallEvent(outcome === 'accepted' ? 'prompt_accepted' : 'prompt_dismissed');
    if (outcome === 'accepted') {
      setIsInstalled(true);
    }
    return outcome;
  }, [deferredPrompt, recordInstallEvent]);

  return {
    canInstall: Boolean(deferredPrompt) && !isInstalled,
    isInstalled,
    isIOS,
    browser,
    platform,
    lastOutcome,
    install,
  };
}
