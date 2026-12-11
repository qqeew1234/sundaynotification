import { useCallback, useEffect, useRef, useState } from 'react';
import { isIosNonStandaloneDevice } from '../ios-install.ts';
import {
  isAndroidMobileBrowserDevice,
  isStandaloneDisplay,
  resolvePwaInstallAvailability,
} from '../pwa-install.ts';
import type { BeforeInstallPromptEventLike } from '../pwa-install.ts';

declare global {
  interface Window {
    // /pwa-install-init.js(헤드 스크립트)가 번들보다 먼저 캡처해 보관하는 이벤트
    __pwaDeferredPrompt?: BeforeInstallPromptEventLike | null;
  }
}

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
//   이벤트가 번들보다 먼저 올 수 있어(특히 모바일) 헤드 스크립트(pwa-install-init.js)가
//   먼저 낚아채 window.__pwaDeferredPrompt에 보관하면 여기서 채택한다.
// - iOS Safari: beforeinstallprompt가 없으므로, 버튼 클릭 시 '홈 화면에 추가' 안내 모달을 연다.
// - Android 모바일 브라우저: 이벤트가 늦게/안 올 수 있어 캡처 전에도 버튼을 노출하고,
//   클릭 시 캡처된 이벤트가 있으면 네이티브 프롬프트, 없으면 메뉴 설치 안내 모달을 연다.
export type InstallGuidePlatform = 'ios' | 'android';

export function usePwaInstall() {
  const [isStandalone, setIsStandalone] = useState(false);
  const [isIosNonStandalone, setIsIosNonStandalone] = useState(false);
  const [isAndroidMobileBrowser, setIsAndroidMobileBrowser] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEventLike | null>(null);
  const [installGuide, setInstallGuide] = useState<InstallGuidePlatform | null>(null);

  const deferredPromptRef = useRef<BeforeInstallPromptEventLike | null>(null);
  const isStandaloneRef = useRef(false);
  const isIosNonStandaloneRef = useRef(false);
  const isAndroidMobileBrowserRef = useRef(false);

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

    const androidMobile = isAndroidMobileBrowserDevice(window.navigator.userAgent);
    isAndroidMobileBrowserRef.current = androidMobile;
    setIsAndroidMobileBrowser(androidMobile);

    const clearDeferredPrompt = () => {
      deferredPromptRef.current = null;
      setDeferredPrompt(null);
      window.__pwaDeferredPrompt = null;
    };

    const adoptDeferredPrompt = () => {
      if (isStandaloneRef.current) {
        clearDeferredPrompt();
        return;
      }
      const stored = window.__pwaDeferredPrompt;
      if (!stored) return;
      deferredPromptRef.current = stored;
      setDeferredPrompt(stored);
    };

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      if (isStandaloneRef.current) return;
      const promptEvent = event as BeforeInstallPromptEventLike;
      window.__pwaDeferredPrompt = promptEvent;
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

    // 헤드 스크립트가 먼저 낚아챈 이벤트가 있으면 바로 채택 (모바일 레이스 방지)
    adoptDeferredPrompt();

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('pwa:prompt-available', adoptDeferredPrompt);
    window.addEventListener('appinstalled', onAppInstalled);
    window.addEventListener('pwa:app-installed', onAppInstalled);
    media?.addEventListener?.('change', onDisplayModeChange);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('pwa:prompt-available', adoptDeferredPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      window.removeEventListener('pwa:app-installed', onAppInstalled);
      media?.removeEventListener?.('change', onDisplayModeChange);
    };
  }, []);

  const availability = resolvePwaInstallAvailability({
    isStandalone,
    isIosNonStandalone,
    isAndroidMobileBrowser,
    hasDeferredPrompt: deferredPrompt !== null,
  });

  const promptInstall = useCallback(async () => {
    if (isStandaloneRef.current) return;
    // iOS Safari는 네이티브 설치 프롬프트가 없으므로 안내 모달을 연다.
    if (isIosNonStandaloneRef.current) {
      setInstallGuide('ios');
      return;
    }
    const deferred = deferredPromptRef.current;
    if (!deferred) {
      // Android 모바일에서 이벤트가 아직 안 왔으면 메뉴 설치 안내를 연다.
      if (isAndroidMobileBrowserRef.current) setInstallGuide('android');
      return;
    }
    try {
      await deferred.prompt();
      await deferred.userChoice;
    } catch {
      // prompt()는 한 번만 쓸 수 있다. 실패해도 보관하지 않고 버튼을 숨긴다.
    } finally {
      deferredPromptRef.current = null;
      setDeferredPrompt(null);
      if (typeof window !== 'undefined') window.__pwaDeferredPrompt = null;
    }
  }, []);

  const closeInstallGuide = useCallback(() => setInstallGuide(null), []);

  return {
    isStandalone,
    isIosNonStandalone,
    isAndroidMobileBrowser,
    availability,
    canInstall: availability !== 'hidden',
    installGuide,
    closeInstallGuide,
    promptInstall,
  };
}
