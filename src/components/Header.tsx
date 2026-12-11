import { useEffect, useRef, useState } from 'react';
import { nextHeaderVisible } from '../scroll-progress.ts';
import { BellIcon, BellRingIcon, CloseIcon, MoonIcon, SunIcon } from './icons.tsx';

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
}: HeaderProps) {
  const [pushGuideOpen, setPushGuideOpen] = useState(false);
  const [floatingHidden, setFloatingHidden] = useState(false);
  const pushRef = useRef<HTMLDivElement>(null);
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
    const onPointerDown = (e: PointerEvent) => {
      if (!pushRef.current?.contains(e.target as Node)) setPushGuideOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPushGuideOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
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

  return (
    <div
      ref={headerRef}
      className={`header-wrapper${floatingHidden ? ' is-floating-hidden' : ''}`}
    >
    <header className="glass-header pill-navbar glass-panel">
      <div className="header-top-row">
        <div className="brand-group">
          <button
            type="button"
            className="brand-mark top-left-icon"
            aria-label="숨겨진 메시지 보기"
            onClick={showSecretMessage}
          >
            <img src="/favicon.png?v=2" alt="" className="brand-mark-img" width={44} height={44} />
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
            이번 주 이벤트
          </a>
          <a
            className={`nav-item${navCurrent === 'archive' ? ' active' : ''}`}
            href="/events"
            aria-current={navCurrent === 'archive' ? 'page' : undefined}
          >
            이벤트 모아보기
          </a>
        </nav>

        <div className="header-actions">
          {showPushButton && (
            <div className="push-anchor" ref={pushRef}>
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

              {pushGuideOpen && (
                <section className="push-guide glass-panel-strong" role="dialog" aria-label="썬데이 메이플 알림 안내">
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
                        <ol className="push-guide-steps">
                          <li>
                            <span className="push-guide-step-num" aria-hidden="true">1</span>
                            아래쪽 공유 버튼을 눌러요
                          </li>
                          <li>
                            <span className="push-guide-step-num" aria-hidden="true">2</span>
                            홈 화면에 추가를 선택해요
                          </li>
                          <li>
                            <span className="push-guide-step-num" aria-hidden="true">3</span>
                            설치된 앱을 열어 종 버튼을 켜요
                          </li>
                        </ol>
                        <p className="push-guide-note">iOS 16.4 이상에서만 돼요. 브라우저 탭에서는 알림이 오지 않아요.</p>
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
                      </>
                    )}
                  </div>
                </section>
              )}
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
  );
}
