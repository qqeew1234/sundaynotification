import { BellIcon, CloseIcon, DownloadIcon } from './icons.tsx';

interface IosInstallNoticeProps {
  onClose: () => void;
  onInstall?: () => void;
}

export function IosInstallNotice({ onClose, onInstall }: IosInstallNoticeProps) {
  return (
    <section className="ios-install-notice" aria-label="홈 화면 추가 안내">
      <span className="ios-install-icon" aria-hidden="true">
        <BellIcon size={20} />
      </span>
      <div className="ios-install-text">
        <h2 className="ios-install-title">홈 화면에 추가하면 알림을 받을 수 있어요</h2>
        <p className="ios-install-desc">
          iPhone·iPad 브라우저 탭에서는 푸시가 오지 않아요. 공유 버튼 → 홈 화면에 추가 후, 설치된 앱에서 종 버튼을 켜 주세요.
          아래 버튼을 누르면 순서를 보여드려요.
        </p>
        {onInstall && (
          <button type="button" className="glass-btn ios-install-notice-action" onClick={onInstall}>
            <DownloadIcon size={16} />
            앱으로 설치
          </button>
        )}
      </div>
      <button
        type="button"
        className="ios-install-close"
        aria-label="홈 화면 추가 안내 닫기"
        onClick={onClose}
      >
        <CloseIcon size={16} />
      </button>
    </section>
  );
}
