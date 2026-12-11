// 상단 스크롤 인디케이터 진행률 계산 (순수 함수 — 단위 테스트 가능하게 분리).
// 스크롤이 필요 없는 페이지(콘텐츠가 뷰포트보다 짧음)는 진행률 0(빈 게이지)으로 본다.
export function computeScrollProgress(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number
): number {
  const max = scrollHeight - clientHeight;
  if (!Number.isFinite(max) || max <= 0) return 0;
  return Math.min(1, Math.max(0, scrollTop / max));
}

// 전역 네비게이션 바 표시 여부 (단순 스크롤 방향 로직):
// 최상단이면 항상 표시, 아래로 스크롤하면 숨기고, 위로 스크롤하면 다시 표시.
export function nextHeaderVisible(prevScrollY: number, scrollY: number, isVisible: boolean): boolean {
  if (scrollY <= 24) return true;
  if (scrollY > prevScrollY + 4) return false;
  if (scrollY < prevScrollY - 4) return true;
  return isVisible;
}
