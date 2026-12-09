import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToString } from 'react-dom/server';
import App from '../src/App.tsx';
import type { AppProps } from '../src/App.tsx';
import type { InitialPage } from '../src/page-types.ts';
import { createHandler } from './handler.ts';
import type { WorkerEnv } from './handler.ts';
import { applyMeta, pageMetadata, renderSeoData } from './seo.ts';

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
  return new Response(withMeta(shell, page), {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': status >= 500 ? 'no-store' : 'public, max-age=60',
    },
  });
}

const handler = createHandler({ renderPage });

export default {
  fetch: (request: Request, env: Env) => handler.fetch(request, env),
  scheduled: (controller: ScheduledController, env: Env, ctx: ExecutionContext) =>
    handler.scheduled(controller, env, ctx),
} satisfies ExportedHandler<Env>;
