import { SHOWCASE_INFO, shouldShowShowcase } from './nexon.ts';
import type { SundayEventApiResponse } from './nexon.ts';
import { getArchivedNotice, listArchivedNotices, refreshDueArchivedNotices, saveArchivedNotice } from './archive.ts';
import type { InitialPage } from '../src/page-types.ts';
import {
  deleteSubscription,
  isValidPushEndpoint,
  saveSubscription,
  validatePushSubscription,
} from './push.ts';
import type { VapidConfig } from './push.ts';
import {
  readCachedSundayEvent,
  runScheduledSync,
  syncSundayEventToKv,
  toApiResponse,
} from './sync.ts';
import type { KvStore } from './sync.ts';
import { withSecurityHeaders } from './security.ts';
import { SITE_ORIGIN } from './seo.ts';

export interface WorkerEnv {
  SUNDAY_KV: KvStore;
  ASSETS: {
    fetch(input: Request): Promise<Response>;
  };
  NEXON_API_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

export interface ScheduledLike {
  scheduledTime: number;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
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
] as const;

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
    showShowcase: shouldShowShowcase(now),
    showcase: SHOWCASE_INFO,
    fetchedAt: now.toISOString(),
    error,
  };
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

export function createHandler(deps: { renderPage: RenderPageFn }) {
  // 캐시 응답 경로에서 아카이빙을 매 요청 KV get+put 으로 반복하지 않기 위한 isolate 메모리 메모
  let lastArchivedCacheKey: string | null = null;

  async function handleSundayEvent(env: WorkerEnv): Promise<Response> {
    const now = new Date();
    const cached = await readCachedSundayEvent(env.SUNDAY_KV);
    if (cached) {
      if (cached.notice) {
        const archiveKey = `${cached.notice.noticeId}:${cached.fetchedAt}`;
        if (archiveKey !== lastArchivedCacheKey) {
          lastArchivedCacheKey = archiveKey;
          await saveArchivedNotice(env.SUNDAY_KV, cached.notice, new Date(cached.fetchedAt), now);
        }
      }
      return Response.json(toApiResponse(cached, now), {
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
    if (url.pathname === '/robots.txt') {
      return new Response(`User-agent: *\nAllow: /\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      });
    }
    if (url.pathname === '/sitemap.xml') {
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
      const records = await listArchivedNotices(env.SUNDAY_KV, now);
      return deps.renderPage(request, env, { kind: 'archive', events: records.map((record) => record.notice) });
    }
    const eventMatch = /^\/events\/(\d+)\/?$/.exec(url.pathname);
    if (eventMatch) {
      const record = await getArchivedNotice(env.SUNDAY_KV, Number(eventMatch[1]), now);
      if (!record) return deps.renderPage(request, env, { kind: 'not-found' }, 404);
      return deps.renderPage(request, env, { kind: 'event', event: record.notice, refreshedAt: record.refreshedAt });
    }
    if (url.pathname.startsWith('/events/')) {
      return deps.renderPage(request, env, { kind: 'not-found' }, 404);
    }
    if (url.pathname === '/') {
      let response: SundayEventApiResponse;
      let pageStatus = 200;
      try {
        const apiResponse = await handleSundayEvent(env);
        pageStatus = apiResponse.status;
        response = (await apiResponse.json()) as SundayEventApiResponse;
      } catch {
        response = emptyBody('error', '서버에 연결할 수 없습니다.', now);
      }
      return deps.renderPage(request, env, { kind: 'home', data: response }, pageStatus);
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
      response = Response.json(
        { status: 'ok', service: 'sundaynotification' },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } else if (path === '/api/sunday-event') {
      response = await handleSundayEvent(env);
    } else if (path === '/api/sunday-events') {
      const events = (await listArchivedNotices(env.SUNDAY_KV)).map((record) => record.notice);
      response = Response.json({ events }, { headers: { 'Cache-Control': 'public, max-age=60' } });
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

      try {
        if (path.startsWith('/api/')) {
          return withSecurityHeaders(await handleApiRequest(request, env, url));
        }
        const pageResponse = await handlePageRequest(request, env, url);
        if (pageResponse) {
          if (request.method === 'HEAD') {
            return withSecurityHeaders(new Response(null, { status: pageResponse.status, headers: pageResponse.headers }));
          }
          return withSecurityHeaders(pageResponse);
        }
        if (request.method !== 'GET' && request.method !== 'HEAD' && isKnownPagePath(path)) {
          return withSecurityHeaders(
            Response.json({ error: 'Method not allowed' }, { status: 405, headers: { 'Cache-Control': 'no-store', Allow: 'GET, HEAD' } })
          );
        }
        const assetResponse = await env.ASSETS.fetch(request);
        // SPA 폴백이 확장자 경로(없는 .js/.png 등)에 index.html 을 200으로 반환하는 경우를 404로 교정
        if (
          ASSET_LIKE_RE.test(path) &&
          /text\/html/i.test(assetResponse.headers.get('Content-Type') ?? '')
        ) {
          return withSecurityHeaders(
            new Response('Not found', {
              status: 404,
              headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
            })
          );
        }
        return withSecurityHeaders(assetResponse);
      } catch (err) {
        console.error(
          JSON.stringify({
            message: 'worker_unhandled_error',
            path,
            error: err instanceof Error ? err.message : String(err),
          })
        );
        return withSecurityHeaders(
          Response.json({ error: 'Internal server error' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
        );
      }
    },

    async scheduled(controller: ScheduledLike, env: WorkerEnv, ctx: ExecutionContextLike): Promise<void> {
      const apiKey = env.NEXON_API_KEY?.trim();
      if (!apiKey) {
        console.error(JSON.stringify({ message: 'scheduled_sync_missing_api_key' }));
        return;
      }
      const scheduledAt = new Date(controller.scheduledTime);
      ctx.waitUntil(
        Promise.all([
          runScheduledSync(env.SUNDAY_KV, apiKey, scheduledAt, fetch, {
            vapid: getVapidConfig(env),
          }),
          refreshDueArchivedNotices(env.SUNDAY_KV, apiKey, scheduledAt, fetch),
        ])
      );
    },
  };
}
