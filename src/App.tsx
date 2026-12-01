import { useCallback, useEffect, useState } from 'react';
import type { SundayEventApiResponse } from '../worker/nexon.ts';
import type { InitialPage } from './page-types.ts';
import { AmbientBackground } from './components/AmbientBackground.tsx';
import { EmptyState } from './components/EmptyState.tsx';
import { EventCard } from './components/EventCard.tsx';
import { Header } from './components/Header.tsx';
import { AlertCircleIcon, RefreshIcon } from './components/icons.tsx';
import { usePushNotification } from './hooks/usePushNotification.ts';
import { useTheme } from './hooks/useTheme.ts';
import { useToast } from './hooks/useToast.ts';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'done'; data: SundayEventApiResponse }
  | { kind: 'failed'; message: string };

export interface AppProps {
  initialPage?: InitialPage;
}

function formatChecked(iso: string): string {
  const kst = new Date(Date.parse(iso) + 9 * 60 * 60 * 1000);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${kst.getUTCFullYear()}-${p(kst.getUTCMonth() + 1)}-${p(kst.getUTCDate())} ${p(kst.getUTCHours())}:${p(kst.getUTCMinutes())}`;
}

export default function App({ initialPage }: AppProps = {}) {
  const { isDark, toggleTheme } = useTheme();
  const { message, showToast } = useToast();
  const push = usePushNotification(showToast);
  const [state, setState] = useState<LoadState>(() =>
    initialPage?.kind === 'home' ? { kind: 'done', data: initialPage.data } : { kind: 'loading' }
  );
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(
    async (manual: boolean) => {
      setRefreshing(true);
      try {
        const res = await fetch('/api/sunday-event', manual ? { cache: 'no-store' } : undefined);
        const data = (await res.json()) as SundayEventApiResponse;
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
    <button type="button" className="glass-btn" onClick={() => void load(true)}>
      <RefreshIcon size={16} />
      다시 시도
    </button>
  );

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      showToast('링크를 복사했어요');
    } catch {
      showToast('복사에 실패했어요');
    }
  };

  let body;
  let checkedAt: string | null = null;
  if (initialPage?.kind === 'archive') {
    body = (
      <section className="archive-page">
        <p className="eyebrow">MAPLESTORY · SUNDAY EVENT</p>
        <h1 className="section-title">썬데이 메이플 이벤트 모아보기</h1>
        <p className="section-lead">현재와 지난 이벤트의 진행 기간, 공지 내용을 확인하세요.</p>
        {initialPage.events.length ? (
          <ol className="archive-list">
            {initialPage.events.map((event) => (
              <li className="archive-item" key={event.noticeId}>
                <a href={`/events/${event.noticeId}`}>
                  <span className="archive-period">{event.startAt} — {event.endAt}</span>
                  <h3>{event.title}</h3>
                  <span className="archive-link-label">이벤트 내용 보기 <span aria-hidden="true">↗</span></span>
                </a>
              </li>
            ))}
          </ol>
        ) : (
          <p className="archive-empty">새 이벤트 공지를 확인하면 이곳에 모아 보여드릴게요.</p>
        )}
      </section>
    );
  } else if (initialPage?.kind === 'event') {
    body = (
      <>
        <nav className="breadcrumbs" aria-label="현재 위치">
          <a href="/">홈</a><span aria-hidden="true">/</span><a href="/events">이벤트 모아보기</a>
        </nav>
        <p className="eyebrow">썬데이 메이플 이벤트</p>
        <EventCard
          notice={initialPage.event}
          showShowcase={false}
          showcase={{ title: '', dateText: '' }}
          onCopy={(url) => void copyLink(url)}
          headingLevel={1}
        />
        <p className="source-note">공식 안내 내용은 <a href={initialPage.event.url} target="_blank" rel="noopener noreferrer">넥슨 공지</a>에서 확인하세요. Data based on NEXON Open API.</p>
      </>
    );
  } else if (initialPage?.kind === 'not-found') {
    body = (
      <section className="state-card">
        <p className="eyebrow">404 · NOT FOUND</p>
        <h1 className="section-title">이벤트를 찾을 수 없습니다.</h1>
        <p className="section-lead">주소가 잘못되었거나 더 이상 제공되지 않는 이벤트입니다.</p>
        <a className="text-link" href="/events">이벤트 모아보기로 이동 <span aria-hidden="true">↗</span></a>
      </section>
    );
  } else if (state.kind === 'loading') {
    body = (
      <section className="state-card glass-card">
        <div className="loading-spinner" />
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
          showShowcase={data.showShowcase}
          showcase={data.showcase}
          onCopy={(url) => void copyLink(url)}
        />
      );
    } else {
      body = (
        <EmptyState
          title="진행 중인 썬데이 메이플 이벤트가 없습니다."
          description="매주 금요일 오전 10시에 발표 됩니다"
          showShowcase={data.showShowcase}
          showcase={data.showcase}
        />
      );
    }
  }

  return (
    <>
      <AmbientBackground />
      <div className="app-shell">
        <div className="app-container">
          <Header
            isDark={isDark}
            onToggleTheme={toggleTheme}
            onRefresh={() => {
              if (initialPage?.kind === 'home' || !initialPage) void load(true);
              else window.location.reload();
            }}
            isRefreshing={refreshing && (initialPage?.kind === 'home' || !initialPage)}
            isPushSupported={push.isSupported}
            isPushSubscribed={push.isSubscribed}
            isPushLoading={push.isLoading}
            onTogglePush={() => void push.togglePush()}
          />
          <nav className="site-nav" aria-label="주요 메뉴">
            <a href="/" aria-current={initialPage?.kind === 'home' ? 'page' : undefined}>이번 주 이벤트</a>
            <a href="/events" aria-current={initialPage?.kind === 'archive' || initialPage?.kind === 'event' ? 'page' : undefined}>이벤트 모아보기</a>
          </nav>
          <main className={`main-column page-${initialPage?.kind ?? 'home'}`}>
            {initialPage?.kind === 'home' && <><p className="eyebrow">MAPLESTORY · SUNDAY EVENT</p><h1 className="section-title">이번 주 썬데이 메이플</h1><p className="section-lead">진행 중인 일요일 이벤트와 공식 공지를 확인하세요.</p></>}
            {body}
          </main>
        </div>
        <footer className="app-footer">
          <div className="footer-glass-box">
            <span>매일 오전 10시(KST) 자동 갱신 · Data based on NEXON Open API</span>
            {checkedAt && <p className="footer-data-meta">마지막 동기화 (KST): {formatChecked(checkedAt)}</p>}
          </div>
        </footer>
      </div>
      {message && (
        <div className="glass-toast" role="status">
          {message}
        </div>
      )}
    </>
  );
}
