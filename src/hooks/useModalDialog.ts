import { useCallback, useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, RefObject } from 'react';
import { focusableIn, isBackdropClick, nextTrapFocus } from '../modal-focus.ts';

interface ModalDialogOptions {
  open: boolean;
  onClose: () => void;
  // 닫힐 때 포커스를 돌려줄 요소(보통 모달을 연 트리거 버튼). 없으면 열릴 당시 포커스가 있던 요소.
  returnFocusTo?: RefObject<HTMLElement | null>;
}

export interface ModalDialogController {
  dialogRef: RefObject<HTMLDialogElement | null>;
  // Escape·닫기 버튼·배경 클릭이 모두 이 한 경로로 닫는다 (포커스 복귀 보장).
  close: () => void;
  // 브라우저가 스스로 닫은 경우(닫기 이벤트) React 상태를 맞춘다.
  onNativeClose: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDialogElement>) => void;
  onClick: (event: ReactMouseEvent<HTMLDialogElement>) => void;
}

// 네이티브 <dialog>.showModal()을 쓰는 모달의 포커스 관리.
// - 열릴 때 첫 포커스 가능 요소로 이동, Tab/Shift+Tab 은 모달 안에서 순환
// - Escape·닫기 버튼·배경 클릭으로 닫고, 닫히면 연 트리거로 포커스 복귀
// showModal 을 쓰면 top layer·배경 차단(모달 밖 inert)은 브라우저가 처리하고, 없는 구형 브라우저는
// open 속성만 켠 뒤 포커스·Escape 를 같은 JS 경로로 처리한다.
export function useModalDialog({ open, onClose, returnFocusTo }: ModalDialogOptions): ModalDialogController {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const focusRestoredRef = useRef(false);
  // 최신 콜백·복귀 대상을 ref에 두어 이펙트를 다시 실행하지 않는다.
  const onCloseRef = useRef(onClose);
  const returnFocusRef = useRef(returnFocusTo);
  useEffect(() => {
    onCloseRef.current = onClose;
    returnFocusRef.current = returnFocusTo;
  });

  const restoreFocus = useCallback(() => {
    if (focusRestoredRef.current) return;
    focusRestoredRef.current = true;
    const target = returnFocusRef.current?.current ?? previouslyFocused.current;
    target?.focus({ preventScroll: true });
  }, []);

  const close = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
    onCloseRef.current();
    restoreFocus();
  }, [restoreFocus]);

  useEffect(() => {
    const dialog = dialogRef.current;
    // StrictMode 등으로 이펙트가 다시 실행돼도 이미 열린 모달은 건드리지 않는다.
    if (!open || !dialog || dialog.open) return;
    focusRestoredRef.current = false;
    previouslyFocused.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    const first = focusableIn(dialog)[0];
    (first ?? dialog).focus({ preventScroll: true });
  }, [open]);

  // Escape 는 브라우저 기본 취소 동작에 기대지 않고 close() 로 통일한다.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  const onNativeClose = useCallback(() => {
    onCloseRef.current();
    restoreFocus();
  }, [restoreFocus]);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Tab') return;
    const dialog = event.currentTarget;
    const target = nextTrapFocus(focusableIn(dialog), document.activeElement, dialog, event.shiftKey);
    if (target) {
      event.preventDefault();
      target.focus();
    }
  }, []);

  const onClick = useCallback((event: ReactMouseEvent<HTMLDialogElement>) => {
    if (isBackdropClick(event.target, event.currentTarget)) close();
  }, [close]);

  return { dialogRef, close, onNativeClose, onKeyDown, onClick };
}
