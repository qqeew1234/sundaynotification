// iOS/iPadOS 판정 순수 헬퍼 (DOM 참조 없음 — 단위 테스트 가능하게 분리).
// 설치된 홈 화면 웹앱(standalone)이면 false, 브라우저 탭에서 열렸으면 true.
export function isIosNonStandaloneDevice(
  userAgent: string,
  maxTouchPoints: number,
  isStandalone: boolean
): boolean {
  if (isStandalone) return false;
  if (/iPad|iPhone|iPod/.test(userAgent)) return true;
  // iPadOS 13+ Safari는 Macintosh UA로 위장한다. 터치가 있는 "Mac"은 iPad로 간주.
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}
