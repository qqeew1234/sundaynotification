// 모달 키보드 포커스 순환의 순수 로직 (훅과 테스트가 공용한다).
// 이 파일은 DOM 타입 없이 타입 검사되는 테스트 환경에서도 불러오므로 DOM 타입 대신 최소 구조만 선언한다.

export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// 포커스를 옮길 수 있는 요소의 최소 구조 (HTMLElement 도 이 구조를 만족한다).
export interface FocusTarget {
  hasAttribute(name: string): boolean;
  focus(options?: { preventScroll?: boolean }): void;
}

// 모달 안에서 Tab 으로 이동할 수 있는 요소를 문서 순서로 모은다.
export function focusableIn(container: {
  querySelectorAll(selector: string): ArrayLike<FocusTarget>;
}): FocusTarget[] {
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.hasAttribute('disabled')
  );
}

// Tab / Shift+Tab 이 모달 밖으로 나가려 하는 경우 순환시켜 돌아갈 요소를 돌려준다.
// 모달 안에서의 평범한 이동(예: 첫 요소 → 두 번째 요소)은 null 을 돌려줘 브라우저 기본 동작에 맡긴다.
export function nextTrapFocus(
  focusable: FocusTarget[],
  active: object | null,
  container: FocusTarget,
  shiftKey: boolean
): FocusTarget | null {
  if (focusable.length === 0) return container;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const atEdge = shiftKey
    ? active === first || active === container
    : active === last || active === container;
  if (!atEdge) return null;
  return (shiftKey ? last : first) ?? null;
}

// dialog 요소 자체가 클릭 대상이면 배경 클릭이다 (패널 안쪽 클릭은 자식 요소가 대상).
export function isBackdropClick(target: object | null, dialog: object | null): boolean {
  return target !== null && target === dialog;
}
