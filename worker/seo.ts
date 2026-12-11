import type { InitialPage } from '../src/page-types.ts';
import type { SundayEventNotice } from './nexon.ts';

export const SITE_ORIGIN = 'https://sundaynotification.yunyun.page';

export interface PageMetadata {
  title: string;
  description: string;
  canonical: string;
  image?: string;
}

export function pageMetadata(page: InitialPage): PageMetadata {
  if (page.kind === 'event' && page.event) {
    const summary = page.event.summary?.trim();
    return {
      title: `${page.event.title} | 일요일 요정`,
      // 메타 설명(정규식 주입 경로)도 HTMLRewriter 경로와 동일하게 AI 요약을 최우선으로 쓴다.
      description: summary
        ? clampOgDescription(summary)
        : `${page.event.startAt}부터 ${page.event.endAt}까지 진행하는 ${page.event.title} 이벤트 내용과 공식 공지를 확인하세요.`,
      canonical: `${SITE_ORIGIN}/events/${page.event.noticeId}`,
      image: page.event.imageUrl || undefined,
    };
  }
  if (page.kind === 'archive') {
    return {
      title: '썬데이 메이플 이벤트 모아보기 | 일요일 요정',
      description: '현재와 지난 썬데이 메이플 이벤트 공지, 진행 기간과 상세 내용을 모아 확인하세요.',
      canonical: `${SITE_ORIGIN}/events`,
    };
  }
  if (page.kind === 'not-found') {
    return { title: '이벤트를 찾을 수 없습니다 | 일요일 요정', description: '요청한 썬데이 메이플 이벤트를 찾을 수 없습니다.', canonical: `${SITE_ORIGIN}/` };
  }
  const homeSummary = page.kind === 'home' ? page.data.notice?.summary?.trim() : undefined;
  return {
    title: '일요일 요정 - 썬데이 메이플 알리미',
    description: homeSummary
      ? clampOgDescription(homeSummary)
      : '이번 주 썬데이 메이플 이벤트 일정과 공지 내용을 확인하고 알림을 받아보세요.',
    canonical: `${SITE_ORIGIN}/`,
  };
}

export function renderSeoData(page: InitialPage, canonical: string): string {
  const name = page.kind === 'event'
    ? page.event.title
    : page.kind === 'archive'
      ? '썬데이 메이플 이벤트 모아보기'
      : '일요일 요정';
  const json = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name,
    url: canonical,
    inLanguage: 'ko-KR',
    isPartOf: { '@type': 'WebSite', name: '일요일 요정', url: `${SITE_ORIGIN}/` },
  }).replace(/</g, '\\u003c');
  return `<script type="application/ld+json">${json}</script>`;
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function applyMeta(html: string, page: InitialPage): string {
  const meta = pageMetadata(page);
  let output = html
    .replace(/<title>[^<]*<\/title>/i, `<title>${escapeAttr(meta.title)}</title>`)
    .replace(/(<meta\s+name="description"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.description)}$2`)
    .replace(/(<link\s+rel="canonical"\s+href=")[^"]*(")/i, `$1${escapeAttr(meta.canonical)}$2`)
    .replace(/(<meta\s+property="og:url"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.canonical)}$2`)
    .replace(/(<meta\s+property="og:title"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.title)}$2`)
    .replace(/(<meta\s+property="og:description"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.description)}$2`)
    .replace(/(<meta\s+name="twitter:title"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.title)}$2`)
    .replace(/(<meta\s+name="twitter:description"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.description)}$2`);
  if (meta.image) {
    output = output
      .replace(/(<meta\s+property="og:image"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.image)}$2`)
      .replace(/(<meta\s+name="twitter:image"\s+content=")[^"]*(")/i, `$1${escapeAttr(meta.image)}$2`);
  }
  if (page.kind === 'not-found') {
    output = output.replace(/<link\s+rel="canonical"[^>]*>/i, '');
    output = output.replace('</head>', '<meta name="robots" content="noindex,follow" /></head>');
  }
  return output;
}

export interface OgTags {
  title: string;
  description: string;
  image?: string;
  url: string;
}

// 공유 미리보기의 대표 이벤트: 홈 최신 공지 / 상세 이벤트 / 모아보기 최신 1건.
export function featuredEventForPage(page: InitialPage): SundayEventNotice | null {
  if (page.kind === 'event') return page.event;
  if (page.kind === 'home') return page.data.notice ?? null;
  if (page.kind === 'archive') return page.events[0] ?? null;
  return null;
}

const OG_DESCRIPTION_MAX_CHARS = 200;

function clampOgDescription(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= OG_DESCRIPTION_MAX_CHARS
    ? trimmed
    : `${trimmed.slice(0, OG_DESCRIPTION_MAX_CHARS - 1).trimEnd()}…`;
}

// 공유 미리보기(OG/Twitter Card)용 동적 태그 값.
// 대표 이벤트가 있으면 제목·포스터와 함께, AI 요약이 있으면 그 요약문을 설명으로 사용한다.
// 요약 출처 우선순위: 공지에 실린 summary(handler가 KV 캐시에서 채움) → aiSummary 인자(KV 직접 조회) → 기간 템플릿.
// 대표 이벤트 자체가 없으면 null을 반환해 정적 기본 OG 태그(index.html)로 폴백한다.
export function ogTagsForPage(
  page: InitialPage,
  aiSummary?: { summary: string; highlights?: string[] } | null
): OgTags | null {
  const featured = featuredEventForPage(page);
  if (!featured) return null;
  const aiText = featured.summary?.trim() || aiSummary?.summary?.trim();
  return {
    title: `${featured.title} | 일요일 요정`,
    description: aiText
      ? clampOgDescription(aiText)
      : `${featured.startAt}부터 ${featured.endAt}까지 진행하는 ${featured.title} 이벤트 내용과 공식 공지를 확인하세요.`,
    image: featured.imageUrl || undefined,
    url: pageMetadata(page).canonical,
  };
}

interface OgRewriterElement {
  setAttribute(name: string, value: string): void;
}

interface OgRewriterInstance {
  on(
    selector: string,
    handlers: { element(element: OgRewriterElement): void }
  ): OgRewriterInstance;
  transform(response: Response): Response;
}

// Cloudflare Workers HTMLRewriter로 OG/Twitter 태그를 동적 주입한다.
// HTMLRewriter를 쓸 수 없는 환경(테스트 등)에서는 원본 응답을 그대로 반환한다.
export function applyOgTagsViaRewriter(response: Response, og: OgTags | null): Response {
  if (!og) return response;
  const Rewriter = (
    globalThis as { HTMLRewriter?: new () => OgRewriterInstance }
  ).HTMLRewriter;
  if (!Rewriter) return response;
  const setContent = (value: string) => ({
    element(element: OgRewriterElement) {
      element.setAttribute('content', value);
    },
  });
  try {
    let rewriter = new Rewriter()
      .on('meta[name="twitter:card"]', setContent('summary_large_image'))
      .on('meta[property="og:title"]', setContent(og.title))
      .on('meta[property="og:description"]', setContent(og.description))
      .on('meta[property="og:url"]', setContent(og.url))
      .on('meta[name="twitter:title"]', setContent(og.title))
      .on('meta[name="twitter:description"]', setContent(og.description));
    if (og.image) {
      rewriter = rewriter
        .on('meta[property="og:image"]', setContent(og.image))
        .on('meta[name="twitter:image"]', setContent(og.image));
    }
    return rewriter.transform(response);
  } catch {
    return response;
  }
}
