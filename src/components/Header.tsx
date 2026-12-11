import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { nextHeaderVisible } from '../scroll-progress.ts';
import { IosInstallSteps } from './InstallGuideModal.tsx';
import { BellIcon, BellRingIcon, CloseIcon, DownloadIcon, MoonIcon, SunIcon } from './icons.tsx';

const SECRET_MESSAGES = ['♥유진님 사랑해♥', '♥정말루 사랑해♥', '♥세상에서 제일 사랑해♥'];

interface HeaderProps {
  isDark: boolean;
  onToggleTheme: () => void;
  navCurrent: 'home' | 'archive' | null;
  showToast: (message: string) => void;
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
  showToast,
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

  useEffect(() => {
    if (!pushGuideOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPushGuideOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [pushGuideOpen]);

  // 히든 메시지: 상단 팝업 대신 하단 중앙 토스트로 표시
  const showSecretMessage = () => {
    setPushGuideOpen(false);
    showToast(SECRET_MESSAGES[Math.floor(Math.random() * SECRET_MESSAGES.length)] ?? '');
  };

  const togglePushGuide = () => {
    setPushGuideOpen((v) => !v);
  };

  const handleTogglePush = () => {
    onTogglePush();
    setPushGuideOpen(false);
  };

  // 알림 모달을 닫고 설치를 실행한다 (Chromium 네이티브 프롬프트 / iOS 안내 모달).
  // 같은 클릭 핸들러에서 동기 호출하므로 prompt()의 사용자 활성화 조건을 충족한다.
  const handleInstall = () => {
    setPushGuideOpen(false);
    onInstall?.();
  };

  const installAction = showInstallButton && onInstall ? (
    <button type="button" className="glass-btn push-guide-action" onClick={handleInstall}>
      <DownloadIcon size={16} />
      앱으로 설치
    </button>
  ) : null;

  return (
    <>
    <div
      ref={headerRef}
      className={`header-wrapper${floatingHidden ? ' is-floating-hidden' : ''}`}
    >
    <header className="glass-header pill-navbar glass-panel">
      <div className="header-top-row">
        <div className="brand-group">
          <span className="hub-brand">
            <a className="hub-brand-link" href="https://yunyun.page" aria-label="윤윤 서비스 허브로 이동">
              <img
                src={isDark ? 'https://yunyun.page/logo-mark.svg' : 'https://yunyun.page/favicon.svg'}
                alt=""
                width={22}
                height={22}
                className="hub-brand-img"
                decoding="async"
              />
            </a>
            <span className="hub-brand-separator" aria-hidden="true">/</span>
          </span>
          <button
            type="button"
            className="brand-mark top-left-icon"
            aria-label="숨겨진 메시지 보기"
            onClick={showSecretMessage}
          >
            <img src="/favicon.svg" alt="" className="brand-mark-img" width={44} height={44} />
          </button>
          <div className="brand-text">
            <p className="brand-title">일요일 요정</p>
          </div>
        </div>

        <nav className="site-nav" aria-label="주요 메뉴">
          <a
            className={`nav-item${navCurrent === 'home' ? ' active' : ''}`}
            href="/"
            aria-current={navCurrent === 'home' ? 'page' : undefined}
          >
            이번 주 썬데이
          </a>
          <a
            className={`nav-item${navCurrent === 'archive' ? ' active' : ''}`}
            href="/events"
            aria-current={navCurrent === 'archive' ? 'page' : undefined}
          >
            지난 썬데이
          </a>
        </nav>

        <div className="header-actions">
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
                type="button"
                className={`glass-btn theme-toggle-btn push-toggle-btn icon-btn ${isPushSubscribed ? 'is-active' : ''}`}
                onClick={togglePushGuide}
                disabled={isPushLoading}
                aria-haspopup="dialog"
                aria-expanded={pushGuideOpen}
                aria-pressed={isPushSubscribed}
                aria-label={isPushSubscribed ? '썬데이 메이플 푸시 알림 설정 열기' : '썬데이 메이플 푸시 알림 안내 열기'}
                title="썬데이 메이플 알림 안내"
              >
                {isPushSubscribed ? <BellRingIcon size={19} /> : <BellIcon size={19} />}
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
            {isDark ? <SunIcon size={19} /> : <MoonIcon size={19} />}
          </button>
        </div>
      </div>
    </header>
    </div>

    {/* 헤더의 backdrop-filter/transform 스태킹 컨텍스트에서 분리해 body에 렌더링 */}
    {pushGuideOpen &&
      createPortal(
        <div className="push-guide-backdrop" onClick={() => setPushGuideOpen(false)}>
          <section
            className="push-guide glass-panel-strong"
            role="dialog"
            aria-modal="true"
            aria-label="썬데이 메이플 알림 안내"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="push-guide-header">
              <span className="push-guide-title">
                {isPushSubscribed ? <BellRingIcon size={16} /> : <BellIcon size={16} />}
                썬데이 메이플 알림
              </span>
              <button
                type="button"
                className="secret-chat-close"
                aria-label="알림 안내 닫기"
                onClick={() => setPushGuideOpen(false)}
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
                </>
              ) : isPushSubscribed ? (
                <>
                  <p className="push-guide-desc">
                    새 썬데이 메이플 공지가 올라오면 핵심 요약과 함께 바로 알려드려요.
                  </p>
                  <p className="push-guide-status">
                    지금 <strong>알림이 켜져 있어요</strong>
                  </p>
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
        </div>,
        document.body,
      )}
    </>
  );
}
