import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon, PlusIcon, ShareIcon } from './icons.tsx';

// iOS Safari '홈 화면에 추가' 순서. 알림 안내 모달(iOS 분기)에서도 같은 단계를 쓴다.
export function IosInstallSteps() {
  return (
    <ol className="ios-install-steps">
      <li className="ios-install-step">
        <span className="ios-install-step-num" aria-hidden="true">1</span>
        <span className="ios-install-step-visual" aria-hidden="true">
          <ShareIcon size={20} />
        </span>
        <span className="ios-install-step-text">
          하단(또는 상단)의 공유 아이콘 누르기
          <span className="ios-install-step-sub">
            Safari 아래쪽 도구막대(또는 주소창 옆)의 공유 버튼을 눌러요.
          </span>
        </span>
      </li>
      <li className="ios-install-step">
        <span className="ios-install-step-num" aria-hidden="true">2</span>
        <span className="ios-install-step-visual" aria-hidden="true">
          <PlusIcon size={20} />
        </span>
        <span className="ios-install-step-text">
          메뉴에서 '홈 화면에 추가' 선택
          <span className="ios-install-step-sub">
            공유 메뉴를 아래로 스크롤하면 있어요.
          </span>
        </span>
      </li>
      <li className="ios-install-step">
        <span className="ios-install-step-num" aria-hidden="true">3</span>
        <img
          className="ios-install-step-app-icon"
          src="/icon-maskable-512.png"
          alt=""
          width={42}
          height={42}
        />
        <span className="ios-install-step-text">
          홈 화면에 추가된 '일요일 요정' 앱으로 실행해 알림 켜기
          <span className="ios-install-step-sub">
            추가된 앱을 열어 종 버튼을 켜면 알림을 받아요.
          </span>
        </span>
      </li>
    </ol>
  );
}

interface IosInstallGuideModalProps {
  open: boolean;
  onClose: () => void;
}

export function IosInstallGuideModal({ open, onClose }: IosInstallGuideModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="push-guide-backdrop" onClick={onClose}>
      <section
        className="push-guide ios-install-guide glass-panel-strong"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ios-install-guide-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="push-guide-header">
          <span className="push-guide-title" id="ios-install-guide-title">
            앱으로 설치하기
          </span>
          <button
            type="button"
            className="secret-chat-close"
            aria-label="앱 설치 안내 닫기"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>
        <div className="push-guide-body">
          <p className="push-guide-desc">
            iPhone·iPad Safari에는 설치 버튼이 없어요. 아래 순서대로 하면 홈 화면에서
            '일요일 요정' 앱처럼 열 수 있어요.
          </p>
          <IosInstallSteps />
          <p className="push-guide-note">iOS 16.4 이상에서만 돼요. 브라우저 탭에서는 알림이 오지 않아요.</p>
          <button
            type="button"
            className="glass-btn-primary ios-install-guide-action"
            onClick={onClose}
          >
            확인했어요
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
