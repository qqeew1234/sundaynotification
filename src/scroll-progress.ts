// 전역 네비게이션 바 표시 여부 (단순 스크롤 방향 로직):
// 최상단이면 항상 표시, 아래로 스크롤하면 숨기고, 위로 스크롤하면 다시 표시.
export function nextHeaderVisible(prevScrollY: number, scrollY: number, isVisible: boolean): boolean {
  if (scrollY <= 24) return true;
  if (scrollY > prevScrollY + 4) return false;
  if (scrollY < prevScrollY - 4) return true;
  return isVisible;
}
