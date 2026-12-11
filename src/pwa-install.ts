// PWA 설치 가능 여부 판정 순수 헬퍼 (DOM 참조 없음 — 단위 테스트 가능하게 분리).
// 실제 beforeinstallprompt 캡처와 standalone 감지는 usePwaInstall 훅이 담당한다.

export type PwaInstallAvailability = 'hidden' | 'chromium' | 'ios';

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

// 설치 UI 노출 판정:
// - standalone이면 어떤 경로든 숨긴다.
// - Chromium에서 beforeinstallprompt를 잡았으면 네이티브 프롬프트('chromium').
// - 아니면 iOS Safari(standalone 아님)면 '홈 화면에 추가' 안내('ios').
// - 그 외에는 숨긴다.
export function resolvePwaInstallAvailability(input: {
  isStandalone: boolean;
  isIosNonStandalone: boolean;
  hasDeferredPrompt: boolean;
}): PwaInstallAvailability {
  if (input.isStandalone) return 'hidden';
  if (input.hasDeferredPrompt) return 'chromium';
  if (input.isIosNonStandalone) return 'ios';
  return 'hidden';
}
