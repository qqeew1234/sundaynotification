import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalDialog } from '../hooks/useModalDialog.ts';
import { nextHeaderVisible } from '../scroll-progress.ts';
import { IosInstallSteps } from './InstallGuideModal.tsx';
import { PushPrivacyNote } from './PrivacyPolicy.tsx';
import {
  ArrowLeftIcon,
  BellIcon,
  BellRingIcon,
  ClockIcon,
  CloseIcon,
  DownloadIcon,
  MoonIcon,
  SunIcon,
} from './icons.tsx';

interface HeaderProps {
  isDark: boolean;
  onToggleTheme: () => void;
  navCurrent: 'home' | 'archive' | null;
  showPushButton: boolean;
  needsIosInstall: boolean;
  isPushSubscribed: boolean;
  isPushLoading: boolean;
  onTogglePush: () => void;
  // PWA 설치 가능(Chromium 프롬프트 준비 완료)하거나 iOS/Android 모바일일 때만 노출한다.
  showInstallButton?: boolean;
  onInstall?: () => void;
}

export function Header({
  isDark,
  onToggleTheme,
  navCurrent,
  showPushButton,
  needsIosInstall,
  isPushSubscribed,
  isPushLoading,
  onTogglePush,
  showInstallButton = false,
  onInstall,
}: HeaderProps) {
  const [pushGuideOpen, setPushGuideOpen] = useState(false);
  const [floatingHidden, setFloatingHidden] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);
  const hiddenRef = useRef(false);
  const pushButtonRef = useRef<HTMLButtonElement>(null);
  // 알림 모달의 포커스 관리: 열릴 때 안쪽으로 이동, Tab 순환, 닫히면 종 버튼으로 복귀.
  const pushGuide = useModalDialog({
    open: pushGuideOpen,
    onClose: () => setPushGuideOpen(false),
    returnFocusTo: pushButtonRef,
  });

  // 전역 네비게이션 바: 아래로 스크롤하면 올라가서 사라지고, 위로 스크롤하면 다시 표시.
  // transform/opacity만 애니메이션해 60fps를 유지한다.
  useEffect(() => {
    let prevY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const visible = nextHeaderVisible(prevY, y, !hiddenRef.current);
      prevY = y;
      if (visible === hiddenRef.current) {
        hiddenRef.current = !visible;
        setFloatingHidden(!visible);
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const togglePushGuide = () => {
    if (pushGuideOpen) pushGuide.close();
    else setPushGuideOpen(true);
  };

  const handleTogglePush = () => {
    onTogglePush();
    pushGuide.close();
  };

  // 알림 모달을 닫고 설치를 실행한다 (Chromium 네이티브 프롬프트 / iOS 안내 모달).
  // 같은 클릭 핸들러에서 동기 호출하므로 prompt()의 사용자 활성화 조건을 충족한다.
  const handleInstall = () => {
    pushGuide.close();
    onInstall?.();
  };

  const installAction = showInstallButton && onInstall ? (
    <button type="button" className="glass-btn push-guide-action" onClick={handleInstall}>
      <DownloadIcon size={16} />
      앱으로 설치
    </button>
  ) : null;

  const isArchive = navCurrent === 'archive';

  return (
    <>
    <div
      ref={headerRef}
      className={`header-wrapper${floatingHidden ? ' is-floating-hidden' : ''}`}
    >
    <header className={`site-header${isArchive ? ' is-archive' : ''}`}>
      <div className="header-top-row">
        {isArchive ? (
          <a className="header-back-link" href="/" aria-label="지난 썬데이에서 홈으로 돌아가기">
            <ArrowLeftIcon size={20} />
            <span className="header-page-title">지난 썬데이</span>
          </a>
        ) : (
          <div className="brand-group">
            <a
              className="hub-brand-link"
              href="https://yunyun.page"
              aria-label="윤윤 서비스 허브로 이동"
              draggable={false}
            >
              <img
                src="https://yunyun.page/logo-mark.svg?v=sky"
                alt=""
                width={28}
                height={28}
                className="hub-brand-img"
                draggable={false}
                decoding="async"
              />
            </a>
            <span className="hub-brand-divider" aria-hidden="true" />
            <a className="brand-link" href="/" draggable={false}>
              <img
                src="/favicon.svg"
                alt=""
                className="brand-mark-img"
                width={28}
                height={28}
                draggable={false}
              />
              <span className="brand-title">일요일 요정</span>
            </a>
          </div>
        )}

        <div className="header-actions">
          <a
            className={`header-archive-link${isArchive ? ' is-active' : ''}`}
            href="/events"
            aria-label="지난 썬데이 보기"
            aria-current={isArchive ? 'page' : undefined}
            title="지난 썬데이"
          >
            <ClockIcon size={18} />
            <span>지난</span>
          </a>
          {showInstallButton && onInstall && (
            <button
              type="button"
              className="glass-btn install-btn"
              onClick={handleInstall}
              aria-label="앱으로 설치"
              title="앱으로 설치"
            >
              <DownloadIcon size={18} />
              <span className="install-btn-label">앱으로 설치</span>
            </button>
          )}
          {showPushButton && (
            <div className="push-anchor">
              <button
                ref={pushButtonRef}
                type="button"
                className={`glass-btn theme-toggle-btn push-toggle-btn icon-btn ${isPushSubscribed ? 'is-active' : ''}`}
                onClick={togglePushGuide}
                disabled={isPushLoading}
                aria-haspopup="dialog"
                aria-expanded={pushGuideOpen}
                aria-label={isPushSubscribed ? '썬데이 메이플 푸시 알림 설정 열기' : '썬데이 메이플 푸시 알림 안내 열기'}
                title="썬데이 메이플 알림 안내"
              >
                {isPushSubscribed ? <BellRingIcon size={20} /> : <BellIcon size={20} />}
              </button>
            </div>
          )}
          <button
            type="button"
            className="glass-btn theme-toggle-btn icon-btn"
            onClick={onToggleTheme}
            aria-label={isDark ? '라이트 모드로 전환' : '다크 모드로 전환'}
            title={isDark ? '라이트 모드로 전환' : '다크 모드로 전환'}
          >
            {isDark ? <SunIcon size={20} /> : <MoonIcon size={20} />}
          </button>
        </div>
      </div>
    </header>
    </div>

    {/* 헤더의 backdrop-filter/transform 스태킹 컨텍스트에서 분리해 body에 렌더링한다.
        네이티브 <dialog>(showModal)가 top layer·배경 차단을 맡고, dialog 자체는 배경 클릭 영역,
        안쪽 .push-guide 가 패널이다. */}
    {pushGuideOpen &&
      createPortal(
        <dialog
          ref={pushGuide.dialogRef}
          className="push-guide-backdrop"
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label="썬데이 메이플 알림 안내"
          onClose={pushGuide.onNativeClose}
          onClick={pushGuide.onClick}
          onKeyDown={pushGuide.onKeyDown}
        >
          <section className="push-guide glass-panel-strong">
            <div className="push-guide-header">
              <span className="push-guide-title">
                {isPushSubscribed ? <BellRingIcon size={16} /> : <BellIcon size={16} />}
                썬데이 메이플 알림
              </span>
              <button
                type="button"
                className="secret-chat-close"
                aria-label="알림 안내 닫기"
                onClick={pushGuide.close}
              >
                <CloseIcon size={16} />
              </button>
            </div>
            <div className="push-guide-body">
              {needsIosInstall ? (
                <>
                  <p className="push-guide-desc">
                    iPhone·iPad에서는 홈 화면에 추가한 뒤에만 알림을 받을 수 있어요.
                  </p>
                  <IosInstallSteps />
                  <p className="push-guide-note">아이폰/아이패드는 브라우저 탭에서 알림이 오지 않아요. 홈 화면에 추가한 앱으로 열어 알림을 켜 주세요.</p>
                  <PushPrivacyNote />
                </>
              ) : isPushSubscribed ? (
                <>
                  <p className="push-guide-desc">
                    새 썬데이 메이플 공지가 올라오면 핵심 요약과 함께 바로 알려드려요.
                  </p>
                  <p className="push-guide-status">
                    지금 <strong>알림이 켜져 있어요</strong>
                  </p>
                  <PushPrivacyNote />
                  <button
                    type="button"
                    className="glass-btn push-guide-action"
                    onClick={handleTogglePush}
                    disabled={isPushLoading}
                  >
                    알림 끄기
                  </button>
                  {installAction}
                </>
              ) : (
                <>
                  <p className="push-guide-desc">
                    매주 금요일 새 공지가 올라오면, 긴 이미지 대신 핵심 혜택만 요약해 푸시로 보내드려요.
                  </p>
                  <ul className="push-guide-benefits">
                    <li>새 공지 즉시 알림</li>
                    <li>이미지 속 핵심 혜택 요약</li>
                    <li>언제든 끌 수 있어요</li>
                  </ul>
                  <PushPrivacyNote />
                  <button
                    type="button"
                    className="glass-btn-primary push-guide-action"
                    onClick={handleTogglePush}
                    disabled={isPushLoading}
                  >
                    알림 받기
                  </button>
                  {installAction}
                </>
              )}
            </div>
          </section>
        </dialog>,
        document.body,
      )}
    </>
  );
}
