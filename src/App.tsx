import { useCallback, useEffect, useState } from 'react';
import { formatKstDateTime } from '../worker/nexon.ts';
import type { SundayEventApiResponse, SundayEventNotice } from '../worker/nexon.ts';
import { buildShareText } from './share.ts';
import type { InitialPage } from './page-types.ts';
import { EmptyState } from './components/EmptyState.tsx';
import { EventCard } from './components/EventCard.tsx';
import { Header } from './components/Header.tsx';
import { InstallGuideModal } from './components/InstallGuideModal.tsx';
import { IosInstallNotice } from './components/IosInstallNotice.tsx';
import { PrivacyPolicy } from './components/PrivacyPolicy.tsx';
import { AlertCircleIcon, RefreshIcon } from './components/icons.tsx';
import { usePwaInstall } from './hooks/usePwaInstall.ts';
import { usePushNotification } from './hooks/usePushNotification.ts';
import { useTheme } from './hooks/useTheme.ts';
import { useToast } from './hooks/useToast.ts';
import { useSiteUpdate } from './hooks/useSiteUpdate.ts';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'done'; data: SundayEventApiResponse }
  | { kind: 'failed'; message: string };

function formatFooterCheckedAt(iso: string): string | null {
  const match = /^\d{4}-(\d{2})-(\d{2}) (\d{2}:\d{2})/.exec(formatKstDateTime(iso));
  return match ? `${match[1]}.${match[2]} ${match[3]}` : null;
}

export interface AppProps {
  initialPage?: InitialPage;
}

export default function App({ initialPage }: AppProps = {}) {
  const { isDark, toggleTheme } = useTheme();
  const { message, toastKey, showToast } = useToast();
  const updateAvailable = useSiteUpdate();
  // beforeinstallprompt 리스너를 서비스워커 등록(푸시 훅)보다 먼저 붙인다.
  const pwaInstall = usePwaInstall();
  const push = usePushNotification(showToast);
  const [state, setState] = useState<LoadState>(() =>
    initialPage?.kind === 'home' ? { kind: 'done', data: initialPage.data } : { kind: 'loading' }
  );
  const [refreshing, setRefreshing] = useState(false);
  const [iosNoticeDismissed, setIosNoticeDismissed] = useState(false);

  const load = useCallback(
    async (manual: boolean) => {
      setRefreshing(true);
      try {
        const res = await fetch('/api/sunday-event', manual ? { cache: 'no-store' } : undefined);
        const raw: unknown = await res.json();
        if (
          !raw || typeof raw !== 'object' ||
          !('status' in raw) || !('fetchedAt' in raw) || !('notice' in raw)
        ) {
          throw new Error('invalid_response_shape');
        }
        const data = raw as SundayEventApiResponse;
        setState({ kind: 'done', data });
        if (manual) showToast('최신 정보를 확인했어요');
      } catch {
        setState({ kind: 'failed', message: '서버에 연결할 수 없습니다.' });
      } finally {
        setRefreshing(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    if (initialPage) return;
    void load(false);
  }, [initialPage, load]);

  const retry = (
    <button type="button" className="glass-btn" onClick={() => void load(true)} disabled={refreshing}>
      <RefreshIcon size={16} />
      다시 시도
    </button>
  );

  // AI 요약 + 공유 주소를 합친 공유 문구를 만든다 — 공식 공지 주소가 아니다.
  // 안드로이드 카카오톡은 url을 분리해 넘기면 text를 무시하고, title이 있으면
  // "title - text"로 강제 결합해 중복되므로 { text }만 전달한다.
  const shareLink = async (notice: SundayEventNotice, options: { archived?: boolean } = {}) => {
    const text = buildShareText(notice, options);
    if (navigator.share) {
      try {
        await navigator.share({ text });
        return;
      } catch (err) {
        // 사용자가 시트를 닫은 경우(AbortError)는 조용히 종료, 그 외 실패는 복사로 폴백
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast('공유 문구를 복사했어요');
    } catch {
      showToast('공유에 실패했어요');
    }
  };

  let body;
  let checkedAt: string | null = null;
  if (initialPage?.kind === 'archive') {
    body = (
      <section className="archive-page">
        {/* 페이지 제목: 항목별 제목(h2)과 겹치지 않게 화면에서는 숨기고 스크린리더·검색용으로만 둔다 */}
        <h1 className="sr-only">지난 썬데이</h1>
        {initialPage.events.length ? (
          <ol className="archive-list">
            {initialPage.events.map((event) => (
              <li className="archive-item" key={event.noticeId}>
                <a href={`/events/${event.noticeId}`}>
                  <span className="archive-period">{event.startAt} — {event.endAt}</span>
                  <h2>{event.title}</h2>
                  <span className="archive-link-label">이벤트 내용 보기 <span aria-hidden="true">→</span></span>
                </a>
              </li>
            ))}
          </ol>
        ) : (
          <p className="archive-empty">지난 썬데이가 아직 없어요. 새 공지를 확인하면 이곳에 모아 보여드릴게요.</p>
        )}
      </section>
    );
  } else if (initialPage?.kind === 'event') {
    body = (
      <>
        <EventCard
          notice={initialPage.event}
          archived
          referenceTime={initialPage.refreshedAt}
          onShare={(notice) => void shareLink(notice, { archived: true })}
        />
        <p className="source-note">공식 안내 내용은 <a href={initialPage.event.url} target="_blank" rel="noopener noreferrer">넥슨 공지</a>에서 확인하세요. Data based on NEXON Open API.</p>
      </>
    );
  } else if (initialPage?.kind === 'privacy') {
    body = <PrivacyPolicy />;
  } else if (initialPage?.kind === 'not-found') {
    body = (
      <section className="state-card">
        <p className="eyebrow">404 · NOT FOUND</p>
        <h1 className="section-title">이벤트를 찾을 수 없습니다.</h1>
        <p className="section-lead">주소가 잘못되었거나 더 이상 제공되지 않는 이벤트입니다.</p>
        <a className="text-link" href="/events">지난 썬데이로 이동 <span aria-hidden="true">→</span></a>
      </section>
    );
  } else if (state.kind === 'loading') {
    body = (
      <section className="state-card glass-card" role="status">
        <div className="loading-spinner" aria-hidden="true" />
        <p className="state-desc">이벤트를 불러오는 중...</p>
      </section>
    );
  } else if (state.kind === 'failed') {
    body = (
      <EmptyState
        icon={<AlertCircleIcon size={28} />}
        title="불러오지 못했어요"
        description={state.message}
        action={retry}
      />
    );
  } else {
    const { data } = state;
    checkedAt = data.fetchedAt;
    if (data.status !== 'ok') {
      body = (
        <EmptyState
          icon={<AlertCircleIcon size={28} />}
          title={data.status === 'unconfigured' ? '서버 설정이 필요해요' : '불러오지 못했어요'}
          description={data.error}
          action={retry}
        />
      );
    } else if (data.notice) {
      body = (
        <EventCard
          notice={data.notice}
          // 서버가 그린 데이터일 때만 그 시점(renderedAt)을 첫 렌더 기준으로 넘긴다.
          referenceTime={initialPage?.kind === 'home' && initialPage.data === data ? initialPage.renderedAt : null}
          onShare={(notice) => void shareLink(notice)}
        />
      );
    } else {
      body = (
        <EmptyState
          title="진행 중인 썬데이 메이플 이벤트가 없습니다."
          description="매주 금요일 오전 10시에 발표됩니다."
        />
      );
    }
  }

  return (
    <>
      <div className="app-shell">
        <div className="app-container">
          <Header
            isDark={isDark}
            onToggleTheme={toggleTheme}
            navCurrent={
              initialPage?.kind === 'archive' || initialPage?.kind === 'event'
                ? 'archive'
                : initialPage?.kind === 'not-found' || initialPage?.kind === 'privacy'
                  ? null
                  : 'home'
            }
            showPushButton={push.isSupported || push.needsIosInstall}
            needsIosInstall={push.needsIosInstall}
            isPushSubscribed={push.isSubscribed}
            isPushLoading={push.isLoading}
            onTogglePush={() => void push.togglePush()}
            showInstallButton={pwaInstall.canInstall}
            onInstall={() => void pwaInstall.promptInstall()}
          />
          <main className={`main-column page-${initialPage?.kind ?? 'home'}`}>
            {(!initialPage || initialPage.kind === 'home') && push.needsIosInstall && !iosNoticeDismissed && (
              <IosInstallNotice
                onClose={() => setIosNoticeDismissed(true)}
                onInstall={() => void pwaInstall.promptInstall()}
              />
            )}
            {body}
          </main>
        </div>
        <footer className="app-footer">
          <div className="footer-bar">
            <p className="footer-source">
              Data based on NEXON Open API
              <span className="footer-sep" aria-hidden="true">·</span>
              <a className="footer-link" href="/privacy">개인정보 처리방침</a>
            </p>
            <p className="footer-status">
              <span className="footer-dot" aria-hidden="true" />
              <span>매일 오전 자동 갱신</span>
              {checkedAt && formatFooterCheckedAt(checkedAt) && (
                <>
                  <span className="footer-sep" aria-hidden="true">·</span>
                  <span>최근 {formatFooterCheckedAt(checkedAt)}</span>
                </>
              )}
            </p>
          </div>
        </footer>
      </div>
      {updateAvailable && (
        <div className="update-banner" role="alert">
          <span>새 버전이 있어요</span>
          <button
            type="button"
            className="update-banner-btn"
            onClick={() => window.location.reload()}
          >
            새로고침
          </button>
        </div>
      )}
      <InstallGuideModal platform={pwaInstall.installGuide} onClose={pwaInstall.closeInstallGuide} />
      {message && (
        <div key={toastKey} className="glass-toast" role="status">
          {message}
        </div>
      )}
    </>
  );
}
