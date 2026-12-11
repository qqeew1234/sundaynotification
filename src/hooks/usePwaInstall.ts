import { useCallback, useEffect, useRef, useState } from 'react';
import { isIosNonStandaloneDevice } from '../ios-install.ts';
import { isStandaloneDisplay, resolvePwaInstallAvailability } from '../pwa-install.ts';
import type { BeforeInstallPromptEventLike } from '../pwa-install.ts';

function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const navStandalone = (window.navigator as Navigator & { standalone?: boolean }).standalone;
  const displayStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches ?? false;
  return isStandaloneDisplay(displayStandalone, navStandalone);
}

// PWA 설치 상태 감지:
// - 이미 standalone으로 실행 중이면 설치 UI를 숨긴다.
// - Chromium: beforeinstallprompt를 캡처(기본 미니바 방지)해 두고, promptInstall() 때 prompt()를 호출한다.
// - iOS Safari: beforeinstallprompt가 없으므로, 버튼 클릭 시 '홈 화면에 추가' 안내 모달을 연다.
export function usePwaInstall() {
  const [isStandalone, setIsStandalone] = useState(false);
  const [isIosNonStandalone, setIsIosNonStandalone] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEventLike | null>(null);
  const [isIosGuideOpen, setIsIosGuideOpen] = useState(false);

  const deferredPromptRef = useRef<BeforeInstallPromptEventLike | null>(null);
  const isStandaloneRef = useRef(false);
  const isIosNonStandaloneRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const standalone = detectStandalone();
    isStandaloneRef.current = standalone;
    setIsStandalone(standalone);

    const ios = isIosNonStandaloneDevice(
      window.navigator.userAgent,
      window.navigator.maxTouchPoints ?? 0,
      standalone
    );
    isIosNonStandaloneRef.current = ios;
    setIsIosNonStandalone(ios);

    const clearDeferredPrompt = () => {
      deferredPromptRef.current = null;
      setDeferredPrompt(null);
    };

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      if (isStandaloneRef.current) return;
      const promptEvent = event as BeforeInstallPromptEventLike;
      deferredPromptRef.current = promptEvent;
      setDeferredPrompt(promptEvent);
    };

    const onAppInstalled = () => {
      clearDeferredPrompt();
      isStandaloneRef.current = true;
      setIsStandalone(true);
    };

    const media = window.matchMedia?.('(display-mode: standalone)');
    const onDisplayModeChange = () => {
      const nowStandalone = detectStandalone();
      isStandaloneRef.current = nowStandalone;
      setIsStandalone(nowStandalone);
      if (nowStandalone) clearDeferredPrompt();
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);
    media?.addEventListener?.('change', onDisplayModeChange);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      media?.removeEventListener?.('change', onDisplayModeChange);
    };
  }, []);

  const availability = resolvePwaInstallAvailability({
    isStandalone,
    isIosNonStandalone,
    hasDeferredPrompt: deferredPrompt !== null,
  });

  const promptInstall = useCallback(async () => {
    if (isStandaloneRef.current) return;
    // iOS Safari는 네이티브 설치 프롬프트가 없으므로 안내 모달을 연다.
    if (isIosNonStandaloneRef.current) {
      setIsIosGuideOpen(true);
      return;
    }
    const deferred = deferredPromptRef.current;
    if (!deferred) return;
    try {
      await deferred.prompt();
      await deferred.userChoice;
    } catch {
      // prompt()는 한 번만 쓸 수 있다. 실패해도 보관하지 않고 버튼을 숨긴다.
    } finally {
      deferredPromptRef.current = null;
      setDeferredPrompt(null);
    }
  }, []);

  const closeIosGuide = useCallback(() => setIsIosGuideOpen(false), []);

  return {
    isStandalone,
    isIosNonStandalone,
    availability,
    canInstall: availability !== 'hidden',
    isIosGuideOpen,
    closeIosGuide,
    promptInstall,
  };
}
