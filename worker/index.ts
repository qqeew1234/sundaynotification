import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToString } from 'react-dom/server';
import App from '../src/App.tsx';
import type { AppProps } from '../src/App.tsx';
import type { InitialPage } from '../src/page-types.ts';
import { createHandler } from './handler.ts';
import type { WorkerEnv } from './handler.ts';
import { applyMeta, applyOgTagsViaRewriter, featuredEventForPage, ogTagsForPage, pageMetadata, renderSeoData } from './seo.ts';
import { ensureAiSummary, readCachedAiSummary } from './sync.ts';

// 배포 버전당 불변이므로 isolate 내에서 HTML 셸을 1회만 조회해 재사용한다.
let shellPromise: Promise<string> | null = null;

async function getShell(env: WorkerEnv, request: Request): Promise<string> {
  if (!shellPromise) {
    shellPromise = env.ASSETS.fetch(new Request(new URL('/', request.url))).then(
      (res) => res.text(),
      (err) => {
        shellPromise = null;
        throw err;
      }
    );
  }
  return shellPromise;
}

function withMeta(html: string, page: InitialPage): string {
  const meta = pageMetadata(page);
  let output = applyMeta(html, page);
  const initialJson = JSON.stringify(page).replace(/</g, '\\u003c').replace(/&/g, '\\u0026');
  output = output.replace(
    '<div id="root"></div>',
    `<div id="root" data-server-rendered="true">${renderToString(
      createElement(App as FunctionComponent<AppProps>, { initialPage: page })
    )}</div>`
  );
  return output.replace('</body>', `${renderSeoData(page, meta.canonical)}<script type="application/json" id="initial-page">${initialJson}</script></body>`);
}

async function renderPage(
  request: Request,
  env: WorkerEnv,
  page: InitialPage,
  status = 200
): Promise<Response> {
  const shell = await getShell(env, request);
  const response = new Response(withMeta(shell, page), {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': status >= 500 ? 'no-store' : 'public, max-age=60',
    },
  });
  // 최신 이벤트 + AI 요약 기준 동적 OG 주입 (요약/데이터 없으면 템플릿·정적 태그 폴백)
  const featured = featuredEventForPage(page);
  let aiSummary = featured ? await readCachedAiSummary(env.SUNDAY_KV, featured) : null;
  if (!aiSummary && featured && env.GEMINI_API_KEY?.trim()) {
    // 캐시 미스 시 이 요청에서 요약을 생성해 캐시한다 (이후 요청은 캐시 사용).
    // 공유 미리보기 수집기의 타임아웃을 고려해 OG 경로에서는 짧은 타임아웃을 쓴다.
    const model = env.GEMINI_MODEL?.trim();
    aiSummary = await ensureAiSummary(
      env.SUNDAY_KV,
      featured,
      {
        apiKey: env.GEMINI_API_KEY.trim(),
        ...(model ? { model } : {}),
        fetchTimeoutMs: 6000,
      },
      fetch,
      new Date()
    );
  }
  return applyOgTagsViaRewriter(response, ogTagsForPage(page, aiSummary));
}

const handler = createHandler({ renderPage });

export default {
  fetch: (request: Request, env: Env) => handler.fetch(request, env),
  scheduled: (controller: ScheduledController, env: Env, ctx: ExecutionContext) =>
    handler.scheduled(controller, env, ctx),
} satisfies ExportedHandler<Env>;
