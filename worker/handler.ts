import type { SundayEventApiResponse, SundayEventNotice } from './nexon.ts';
import { getArchivedNotice, listArchivedNotices, refreshDueArchivedNotices, saveArchivedNotice } from './archive.ts';
import type { InitialPage } from '../src/page-types.ts';
import {
  buildSundayPushPayload,
  deleteSubscription,
  dispatchTestPush,
  isValidPushEndpoint,
  saveSubscription,
  validatePushSubscription,
} from './push.ts';
import type { VapidConfig } from './push.ts';
import type { GeminiConfig } from './gemini.ts';
import {
  attachAiSummary,
  isCachedSundayEventStale,
  readCachedAiSummary,
  readCachedSundayEvent,
  runPeriodicRefresh,
  runScheduledSync,
  syncSundayEventToKv,
  toApiResponse,
} from './sync.ts';
import type { KvStore } from './sync.ts';
import { isLocalDevHost, withSecurityHeaders } from './security.ts';
import { SITE_ORIGIN } from './seo.ts';

export interface WorkerEnv {
  SUNDAY_KV: KvStore;
  ASSETS: {
    fetch(input: Request): Promise<Response>;
  };
  NEXON_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  PUSH_TEST_SECRET?: string;
  SYNC_SECRET?: string;
}

export type RenderPageFn = (
  request: Request,
  env: WorkerEnv,
  page: InitialPage,
  status?: number
) => Promise<Response>;

const MAX_BODY_BYTES = 4096;
const ASSET_LIKE_RE = /\.[a-z0-9]+$/i;

const API_ROUTES = [
  { method: 'GET', path: '/api/health' },
  { method: 'GET', path: '/api/sunday-event' },
  { method: 'GET', path: '/api/sunday-events' },
  { method: 'GET', path: '/api/push/vapid-public-key' },
  { method: 'POST', path: '/api/push/subscribe' },
  { method: 'POST', path: '/api/push/unsubscribe' },
  { method: 'POST', path: '/api/push/test' },
] as const;

function getGeminiConfig(env: WorkerEnv): GeminiConfig | null {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  const model = env.GEMINI_MODEL?.trim();
  return model ? { apiKey, model } : { apiKey };
}

function getVapidConfig(env: WorkerEnv): VapidConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

function isAllowedOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  return origin === url.origin || origin === SITE_ORIGIN;
}

async function readBoundedJson(request: Request): Promise<unknown | null> {
  const contentLength = Number(request.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return null;
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function emptyBody(
  status: SundayEventApiResponse['status'],
  error: string,
  now: Date
): SundayEventApiResponse {
  return {
    status,
    notice: null,
    summary: null,
    fetchedAt: now.toISOString(),
    error,
  };
}

// 지난 썬데이 페이지에는 진행 중인 이번 주 공지를 제외하고 종료된 공지만 표시한다.
function isEndedNotice(notice: SundayEventNotice, now: Date): boolean {
  const endMs = Date.parse(notice.dateEventEnd);
  return Number.isFinite(endMs) && endMs <= now.getTime();
}

function isKnownPagePath(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname === '/events' ||
    pathname === '/events/' ||
    pathname === '/robots.txt' ||
    pathname === '/sitemap.xml' ||
    /^\/events\/\d+\/?$/.test(pathname) ||
    pathname.startsWith('/events/')
  );
}

const LIVE_DATA_ORIGIN = 'https://sundaynotification.yunyun.page';

// 로컬 dev(localhost)에서만 운영 데이터를 실시간으로 가져온다.
// (스냅샷 pull과 달리 매 요청 최신 운영 응답을 쓰고, 실패하면 로컬 KV로 폴백한다.)
async function fetchLiveJson<T>(path: string): Promise<{ data: T; status: number } | null> {
  try {
    const res = await fetch(`${LIVE_DATA_ORIGIN}${path}`, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    return { data: (await res.json()) as T, status: res.status };
  } catch {
    return null;
  }
}

export function createHandler(deps: { renderPage: RenderPageFn }) {
  // 캐시 응답 경로에서 아카이빙을 매 요청 KV get+put 으로 반복하지 않기 위한 isolate 메모리 메모
  let lastArchivedCacheKey: string | null = null;

  async function handleSundayEvent(env: WorkerEnv, live = false): Promise<Response> {
    if (live) {
      const liveRes = await fetchLiveJson<SundayEventApiResponse>('/api/sunday-event');
      if (liveRes) {
        return Response.json(liveRes.data, {
          status: liveRes.status,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
    }
    const now = new Date();
    const cached = await readCachedSundayEvent(env.SUNDAY_KV);
    if (cached && isCachedSundayEventStale(cached, now)) {
      // 캐시가 오래됐으면 넥슨에서 수정본을 다시 가져와 반영한다.
      // 실패하면 아래에서 기존 캐시를 그대로 서빙한다 (상세 실패 시 캐시를 덮어쓰지 않음).
      const revalidateKey = env.NEXON_API_KEY?.trim();
      if (revalidateKey) {
        try {
          const body = await syncSundayEventToKv(env.SUNDAY_KV, revalidateKey, now, fetch, {
            vapid: getVapidConfig(env),
            gemini: getGeminiConfig(env),
            throwOnDetailError: true,
          });
          return Response.json(body, {
            status: 200,
            headers: {
              'Cache-Control': 'no-cache',
              'CDN-Cache-Control': 'public, max-age=60',
            },
          });
        } catch (err) {
          console.error(JSON.stringify({
            message: 'notice_revalidate_failed_serving_cache',
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      }
    }
    if (cached) {
      if (cached.notice) {
        const archiveKey = `${cached.notice.noticeId}:${cached.fetchedAt}`;
        if (archiveKey !== lastArchivedCacheKey) {
          lastArchivedCacheKey = archiveKey;
          await saveArchivedNotice(env.SUNDAY_KV, cached.notice, new Date(cached.fetchedAt), now);
        }
      }
      const summaryText = cached.notice
        ? (await readCachedAiSummary(env.SUNDAY_KV, cached.notice))?.summary ?? null
        : null;
      return Response.json(toApiResponse(cached, now, summaryText), {
        status: 200,
        headers: {
          'Cache-Control': 'no-cache',
          'CDN-Cache-Control': 'public, max-age=60',
        },
      });
    }

    const apiKey = env.NEXON_API_KEY?.trim();
    if (!apiKey) {
      return Response.json(emptyBody('unconfigured', 'NEXON_API_KEY 시크릿이 설정되지 않았습니다.', now), {
        status: 503,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    try {
      const body = await syncSundayEventToKv(env.SUNDAY_KV, apiKey, now, fetch, {
        vapid: getVapidConfig(env),
        gemini: getGeminiConfig(env),
      });
      return Response.json(body, {
        status: 200,
        headers: {
          'Cache-Control': 'no-cache',
          'CDN-Cache-Control': 'public, max-age=60',
        },
      });
    } catch (err) {
      console.error(
        JSON.stringify({
          message: 'nexon_api_error',
          error: err instanceof Error ? err.message : String(err),
        })
      );
      return Response.json(
        emptyBody('error', '메이플스토리 이벤트 공지를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.', now),
        { status: 502, headers: { 'Cache-Control': 'no-store' } }
      );
    }
  }

  async function handlePageRequest(
    request: Request,
    env: WorkerEnv,
    url: URL
  ): Promise<Response | null> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return null;
    const now = new Date();
    const live = isLocalDevHost(url.hostname);
    if (url.pathname === '/robots.txt') {
      return new Response(`User-agent: *\nAllow: /\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      });
    }
    if (url.pathname === '/sitemap.xml') {
      if (live) {
        try {
          const liveRes = await fetch(`${LIVE_DATA_ORIGIN}/sitemap.xml`, { cache: 'no-store' });
          if (liveRes.ok) {
            return new Response(await liveRes.text(), {
              headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' },
            });
          }
        } catch {
          // 로컬 폴백
        }
      }
      const [records, cached] = await Promise.all([
        listArchivedNotices(env.SUNDAY_KV, now),
        readCachedSundayEvent(env.SUNDAY_KV),
      ]);
      const latestRefreshedAt = records[0]?.refreshedAt;
      const urls = [
        `<url><loc>${SITE_ORIGIN}/</loc>${cached ? `<lastmod>${cached.fetchedAt.slice(0, 10)}</lastmod>` : ''}</url>`,
        `<url><loc>${SITE_ORIGIN}/events</loc>${latestRefreshedAt ? `<lastmod>${latestRefreshedAt.slice(0, 10)}</lastmod>` : ''}</url>`,
        ...records.map((record) => `<url><loc>${SITE_ORIGIN}/events/${record.notice.noticeId}</loc><lastmod>${record.refreshedAt.slice(0, 10)}</lastmod></url>`),
      ];
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join('')}</urlset>`, {
        headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
      });
    }
    if (url.pathname === '/events' || url.pathname === '/events/') {
      if (live) {
        const liveList = await fetchLiveJson<{ events: SundayEventNotice[] }>('/api/sunday-events');
        if (liveList) {
          const pastEvents = liveList.data.events.filter((event) => isEndedNotice(event, now));
          return deps.renderPage(request, env, { kind: 'archive', events: pastEvents });
        }
      }
      const records = await listArchivedNotices(env.SUNDAY_KV, now);
      const pastRecords = records.filter((record) => isEndedNotice(record.notice, now));
      const events = await Promise.all(pastRecords.map((record) => attachAiSummary(env.SUNDAY_KV, record.notice)));
      return deps.renderPage(request, env, { kind: 'archive', events });
    }
    const eventMatch = /^\/events\/(\d+)\/?$/.exec(url.pathname);
    if (eventMatch) {
      if (live) {
        const liveList = await fetchLiveJson<{ events: SundayEventNotice[] }>('/api/sunday-events');
        if (liveList) {
          const liveEvent = liveList.data.events.find(
            (event) => event.noticeId === Number(eventMatch[1])
          );
          if (!liveEvent) return deps.renderPage(request, env, { kind: 'not-found' }, 404);
          return deps.renderPage(request, env, {
            kind: 'event',
            event: liveEvent,
            refreshedAt: new Date().toISOString(),
          });
        }
      }
      const record = await getArchivedNotice(env.SUNDAY_KV, Number(eventMatch[1]), now);
      if (!record) return deps.renderPage(request, env, { kind: 'not-found' }, 404);
      const event = await attachAiSummary(env.SUNDAY_KV, record.notice);
      return deps.renderPage(request, env, { kind: 'event', event, refreshedAt: record.refreshedAt });
    }
    if (url.pathname.startsWith('/events/')) {
      return deps.renderPage(request, env, { kind: 'not-found' }, 404);
    }
    if (url.pathname === '/') {
      let response: SundayEventApiResponse;
      let pageStatus = 200;
      try {
        const apiResponse = await handleSundayEvent(env, live);
        pageStatus = apiResponse.status;
        response = (await apiResponse.json()) as SundayEventApiResponse;
      } catch {
        response = emptyBody('error', '서버에 연결할 수 없습니다.', now);
      }
      return deps.renderPage(request, env, { kind: 'home', data: response }, pageStatus);
    }
    // Vite dev 내부 모듈 경로(/@vite/client, /@react-refresh, /src/...)는
    // 워커가 아닌 Vite/ASSETS 미들웨어가 처리해야 한다. 여기서 404 SSR로 가로채면
    // dev에서 클라이언트 JS/CSS가 로드되지 않아 페이지가 무스타일로 깨진다.
    if (
      isLocalDevHost(url.hostname) &&
      (url.pathname.startsWith('/@') || url.pathname.startsWith('/src/'))
    ) {
      return null;
    }
    // 정적 자산처럼 보이는 경로(.js/.png 등)는 ASSETS 위임, 그 외 알 수 없는 페이지 경로는 소프트 404 방지
    if (ASSET_LIKE_RE.test(url.pathname)) return null;
    return deps.renderPage(request, env, { kind: 'not-found' }, 404);
  }

  async function handleSubscribe(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
    if (!isAllowedOrigin(request, url)) {
      return Response.json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const body = await readBoundedJson(request);
    const sub = validatePushSubscription(body);
    if (!sub) {
      return Response.json(
        { error: '유효하지 않은 푸시 구독 정보입니다.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    await saveSubscription(env.SUNDAY_KV, sub);
    return Response.json(
      { status: 'subscribed' },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  async function handleUnsubscribe(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
    if (!isAllowedOrigin(request, url)) {
      return Response.json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const body = await readBoundedJson(request);
    const rawEndpoint =
      body && typeof body === 'object' ? (body as Record<string, unknown>).endpoint : undefined;
    const endpoint = typeof rawEndpoint === 'string' ? isValidPushEndpoint(rawEndpoint.trim()) : null;
    if (!endpoint) {
      return Response.json(
        { error: '유효하지 않은 엔드포인트입니다.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    await deleteSubscription(env.SUNDAY_KV, endpoint);
    return Response.json(
      { status: 'unsubscribed' },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  // 테스트 알림 발송: PUSH_TEST_SECRET 헤더 인증이 있을 때만 연다 (미설정 시 fail-closed 403).
  async function handleTestPush(request: Request, env: WorkerEnv): Promise<Response> {
    const secret = env.PUSH_TEST_SECRET?.trim();
    const provided = request.headers.get('x-push-test-secret')?.trim();
    if (!secret || !provided || provided !== secret) {
      return Response.json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const vapid = getVapidConfig(env);
    if (!vapid) {
      return Response.json(
        { error: 'VAPID가 설정되지 않았습니다.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const body = (await readBoundedJson(request)) ?? {};
    const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const message =
      typeof record.message === 'string' && record.message.trim()
        ? record.message.trim().slice(0, 200)
        : '푸시 테스트 알림입니다. 이 알림이 보이면 테스트 성공이에요.';
    const dryRun = record.dry_run === true || record.dryRun === true;
    const sundayMode = record.mode === 'sunday';
    let payloadData: ReturnType<typeof buildSundayPushPayload>;
    if (sundayMode) {
      // 실제 발송과 같은 페이로드: 캐시된 공지 + AI 요약을 운영 빌더로 조립한다.
      // 테스트 발송은 last-notified를 건드리지 않으므로 정규 발송을 막지 않는다.
      const cached = await readCachedSundayEvent(env.SUNDAY_KV);
      if (!cached?.notice) {
        return Response.json(
          { error: '캐시된 썬데이 공지가 없습니다.' },
          { status: 409, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const summaryText = (await readCachedAiSummary(env.SUNDAY_KV, cached.notice))?.summary ?? null;
      payloadData = buildSundayPushPayload(cached.notice, summaryText);
    } else {
      payloadData = {
        title: '썬데이 메이플 테스트',
        body: message,
        image: '',
        url: `${SITE_ORIGIN}/`,
        noticeUrl: '',
        tag: `push-test-${Date.now()}`,
      };
    }
    const result = await dispatchTestPush(env.SUNDAY_KV, vapid, payloadData, { dryRun });
    return Response.json(
      {
        status: dryRun ? 'dry-run' : 'dispatched',
        dryRun,
        ...(sundayMode ? { mode: 'sunday', title: payloadData.title, body: payloadData.body } : {}),
        subscribers: result.subscribers ?? 0,
        sent: result.sent,
        failed: result.failed,
        removed: result.removed,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  // GitHub Actions schedule(.github/workflows/scheduled-sync.yml)이 15분마다 호출하는 내부 동기화 트리거.
  // Workers Cron은 사용하지 않는다 (AGENTS.md 참고). SYNC_SECRET 미설정 시 fail-closed 403.
  async function handleInternalSync(request: Request, env: WorkerEnv): Promise<Response> {
    const secret = env.SYNC_SECRET?.trim();
    const provided = request.headers.get('x-sync-secret')?.trim();
    if (!secret || !provided || provided !== secret) {
      return Response.json({ error: 'Forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const apiKey = env.NEXON_API_KEY?.trim();
    if (!apiKey) {
      console.error(JSON.stringify({ message: 'internal_sync_missing_api_key' }));
      return Response.json(
        { error: 'NEXON_API_KEY 시크릿이 설정되지 않았습니다.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const now = new Date();
    const syncOptions = {
      vapid: getVapidConfig(env),
      gemini: getGeminiConfig(env),
    };
    // 순차 실행: 당일 1회 동기화가 이미 실행(성공/대기/실패)됐으면
    // 같은 요청 안에서 periodic이 중복 sync/Gemini 호출을 반복하지 않도록 건너뛴다.
    const scheduled = await runScheduledSync(env.SUNDAY_KV, apiKey, now, fetch, syncOptions);
    const periodic =
      scheduled.action === 'skipped_success' || scheduled.action === 'skipped_exhausted'
        ? await runPeriodicRefresh(env.SUNDAY_KV, apiKey, now, fetch, syncOptions)
        : scheduled.action === 'failed'
          ? ({ action: 'skipped_after_scheduled' } as const)
          : ({ action: 'skipped_fresh' } as const);
    await refreshDueArchivedNotices(env.SUNDAY_KV, apiKey, now, fetch);
    // 한쪽만 성공해도 성공으로 보고하면 스케줄 실패가 GitHub Actions UI에 가려진다.
    const ok = scheduled.action !== 'failed' && periodic.action !== 'failed';
    return Response.json(
      { status: ok ? 'ok' : 'error', scheduled, periodic },
      { status: ok ? 200 : 502, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  async function handleApiRequest(request: Request, env: WorkerEnv, url: URL): Promise<Response> {
    const path = url.pathname;
    const route = API_ROUTES.find((r) => r.path === path);
    if (!route) {
      return Response.json({ error: 'Not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const methodOk = request.method === route.method || (request.method === 'HEAD' && route.method === 'GET');
    if (!methodOk) {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { 'Cache-Control': 'no-store', Allow: route.method } }
      );
    }

    let response: Response;
    if (path === '/api/health') {
      const cached = await readCachedSundayEvent(env.SUNDAY_KV);
      response = Response.json(
        {
          status: 'ok',
          service: 'sundaynotification',
          lastSyncAt: cached?.fetchedAt ?? null,
          summaryPending: Boolean(cached?.summaryPendingSince),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } else if (path === '/api/sunday-event') {
      response = await handleSundayEvent(env, isLocalDevHost(url.hostname));
    } else if (path === '/api/sunday-events') {
      const liveList = isLocalDevHost(url.hostname)
        ? await fetchLiveJson<{ events: SundayEventNotice[] }>('/api/sunday-events')
        : null;
      if (liveList) {
        response = Response.json(liveList.data, {
          status: liveList.status,
          headers: { 'Cache-Control': 'no-store' },
        });
      } else {
        const records = await listArchivedNotices(env.SUNDAY_KV);
        const events = await Promise.all(records.map((record) => attachAiSummary(env.SUNDAY_KV, record.notice)));
        response = Response.json({ events }, { headers: { 'Cache-Control': 'public, max-age=60' } });
      }
    } else if (path === '/api/push/vapid-public-key') {
      const publicKey = env.VAPID_PUBLIC_KEY?.trim();
      response = publicKey
        ? Response.json({ publicKey }, { status: 200, headers: { 'Cache-Control': 'public, max-age=3600' } })
        : Response.json(
            { error: 'VAPID_PUBLIC_KEY가 설정되지 않았습니다.' },
            { status: 503, headers: { 'Cache-Control': 'no-store' } }
          );
    } else if (path === '/api/push/subscribe') {
      response = await handleSubscribe(request, env, url);
    } else if (path === '/api/push/test') {
      response = await handleTestPush(request, env);
    } else {
      response = await handleUnsubscribe(request, env, url);
    }

    if (request.method === 'HEAD') {
      return new Response(null, { status: response.status, headers: response.headers });
    }
    return response;
  }

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;
      const applyHeaders = (res: Response) =>
        withSecurityHeaders(res, { dev: isLocalDevHost(url.hostname) });

      try {
        if (path === '/internal/sync') {
          if (request.method !== 'POST') {
            return applyHeaders(
              Response.json({ error: 'Method not allowed' }, { status: 405, headers: { 'Cache-Control': 'no-store', Allow: 'POST' } })
            );
          }
          return applyHeaders(await handleInternalSync(request, env));
        }
        if (path.startsWith('/api/')) {
          return applyHeaders(await handleApiRequest(request, env, url));
        }
        const pageResponse = await handlePageRequest(request, env, url);
        if (pageResponse) {
          if (request.method === 'HEAD') {
            return applyHeaders(new Response(null, { status: pageResponse.status, headers: pageResponse.headers }));
          }
          return applyHeaders(pageResponse);
        }
        if (request.method !== 'GET' && request.method !== 'HEAD' && isKnownPagePath(path)) {
          return applyHeaders(
            Response.json({ error: 'Method not allowed' }, { status: 405, headers: { 'Cache-Control': 'no-store', Allow: 'GET, HEAD' } })
          );
        }
        const assetResponse = await env.ASSETS.fetch(request);
        // SPA 폴백이 확장자 경로(없는 .js/.png 등)에 index.html 을 200으로 반환하는 경우를 404로 교정
        if (
          ASSET_LIKE_RE.test(path) &&
          /text\/html/i.test(assetResponse.headers.get('Content-Type') ?? '')
        ) {
          return applyHeaders(
            new Response('Not found', {
              status: 404,
              headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
            })
          );
        }
        return applyHeaders(assetResponse);
      } catch (err) {
        console.error(
          JSON.stringify({
            message: 'worker_unhandled_error',
            path,
            error: err instanceof Error ? err.message : String(err),
          })
        );
        return applyHeaders(
          Response.json({ error: 'Internal server error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
        );
      }
    },
  };
}
