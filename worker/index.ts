import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToString } from 'react-dom/server';
import App from '../src/App.tsx';
import type { AppProps } from '../src/App.tsx';
import type { InitialPage } from '../src/page-types.ts';
import { createHandler } from './handler.ts';
import type { WorkerEnv } from './handler.ts';
import { applyMeta, applyOgTagsViaRewriter, featuredEventForPage, ogTagsForPage, pageMetadata, renderSeoData } from './seo.ts';
import { readCachedAiSummary } from './sync.ts';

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
    () =>
      `<div id="root" data-server-rendered="true">${renderToString(
        createElement(App as FunctionComponent<AppProps>, { initialPage: page })
      )}</div>`
  );
  const injectedScripts = `${renderSeoData(page, meta.canonical)}<script type="application/json" id="initial-page">${initialJson}</script>`;
  const lastBodyClose = output.lastIndexOf('</body>');
  if (lastBodyClose < 0) return `${output}${injectedScripts}`;
  return `${output.slice(0, lastBodyClose)}${injectedScripts}${output.slice(lastBodyClose)}`;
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
      // 여기에 no-transform 을 붙이면 Cloudflare 의 gzip/brotli 압축도 함께 꺼져 HTML 전송량이
      // 5~7배 늘기 때문에 쓰지 않는다 (Cloudflare 주입 스크립트 대응은 README 의 운영 노트 참고).
      'Cache-Control': status >= 500 ? 'no-store' : 'public, max-age=60',
    },
  });
  // 최신 이벤트 + AI 요약 기준 동적 OG 주입 (요약/데이터 없으면 템플릿·정적 태그 폴백)
  // AI 요약은 공유 시점이 아니라 넥슨 동기화 시점에 생성·캐시된 것만 사용한다.
  // handler가 이미 공지에 요약을 채웠으면 ogTagsForPage가 그 값을 우선하므로 KV 재조회는 생략한다.
  const featured = featuredEventForPage(page);
  const needsSummaryLookup = Boolean(featured && !featured.summary?.trim());
  const aiSummary = needsSummaryLookup && featured ? await readCachedAiSummary(env.SUNDAY_KV, featured) : null;
  return applyOgTagsViaRewriter(response, ogTagsForPage(page, aiSummary));
}

const handler = createHandler({ renderPage });

// 스케줄링은 GitHub Actions(.github/workflows/scheduled-sync.yml)가 담당하며 KV에 직접 기록한다. Workers Cron은 사용하지 않는다.
export default {
  fetch: (request: Request, env: Env) => handler.fetch(request, env),
} satisfies ExportedHandler<Env>;
