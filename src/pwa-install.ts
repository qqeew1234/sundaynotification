// PWA 설치 가능 여부 판정 순수 헬퍼 (DOM 참조 없음 — 단위 테스트 가능하게 분리).
// 실제 beforeinstallprompt 캡처와 standalone 감지는 usePwaInstall 훅이 담당한다.

export type PwaInstallAvailability = 'hidden' | 'chromium' | 'ios' | 'fallback';

// Chromium 계열의 설치 프롬프트 이벤트 중 필요한 최소 구조만 구조화해 둔다.
// (TS DOM lib에 BeforeInstallPromptEvent가 없을 수 있어 직접 정의)
export interface BeforeInstallPromptEventLike extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

// 이미 PWA로 실행 중인지: display-mode: standalone(설치된 앱/브라우저) 또는
// iOS Safari의 navigator.standalone === true.
export function isStandaloneDisplay(
  displayStandalone: boolean,
  navigatorStandalone: boolean | undefined
): boolean {
  return displayStandalone || navigatorStandalone === true;
}

// Android 모바일 브라우저 판정 (fallback 안내 노출용).
// Android Chrome/삼성 인터넷 등은 beforeinstallprompt가 데스크탑과 달리 늦게 오거나
// 아예 오지 않는 경우가 있어, 캡처 여부와 무관하게 설치 버튼을 보여줘야 한다.
// 앱 내 웹뷰(; wv)는 브라우저 메뉴가 없어 안내가 맞지 않으므로 제외한다.
export function isAndroidMobileBrowserDevice(userAgent: string): boolean {
  if (!/Android/.test(userAgent)) return false;
  if (/; wv\)/.test(userAgent)) return false;
  return /Chrome\/|SamsungBrowser\/|EdgA\/|WhaleBrowser\/|NaverBrowser|Firefox\//.test(userAgent);
}

// 설치 UI 노출 판정:
// - standalone이면 어떤 경로든 숨긴다.
// - Chromium에서 beforeinstallprompt를 잡았으면 네이티브 프롬프트('chromium').
// - 아니면 iOS Safari(standalone 아님)면 '홈 화면에 추가' 안내('ios').
// - 아니면 Android 모바일 브라우저면 메뉴 설치 안내('fallback').
// - 그 외에는 숨긴다.
export function resolvePwaInstallAvailability(input: {
  isStandalone: boolean;
  isIosNonStandalone: boolean;
  isAndroidMobileBrowser: boolean;
  hasDeferredPrompt: boolean;
}): PwaInstallAvailability {
  if (input.isStandalone) return 'hidden';
  if (input.hasDeferredPrompt) return 'chromium';
  if (input.isIosNonStandalone) return 'ios';
  if (input.isAndroidMobileBrowser) return 'fallback';
  return 'hidden';
}
