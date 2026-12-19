import type { InitialPage } from '../src/page-types.ts';
import { parseYmd } from './date-format.ts';
import type { SundayEventNotice } from './nexon.ts';

export const SITE_ORIGIN = 'https://sundaynotification.yunyun.page';

export interface PageMetadata {
  title: string;
  description: string;
  canonical: string;
  image?: string;
  // 공유 미리보기 이미지의 대체 텍스트. 이미지가 공지 포스터로 바뀔 때만 채운다.
  imageAlt?: string;
}

const ARCHIVE_PAGE_DESCRIPTION = '지난 썬데이 메이플 공지, 진행 기간과 상세 내용을 모아 확인하세요.';
// 아카이브 목록은 공지 날짜 제목을 쓰지 않는다: 상세 페이지(/events/{id})와 제목이 겹치지 않도록 분리한다.
const ARCHIVE_PAGE_TITLE = '지난 썬데이 아카이브 - 일요일 요정';
const PRIVACY_PAGE_TITLE = '개인정보 처리방침 - 일요일 요정';
const PRIVACY_PAGE_DESCRIPTION =
  '일요일 요정의 개인정보 처리방침입니다. 웹 푸시 알림을 위한 구독 정보의 수집 목적·항목, 보관 기간, 거부 권리, 처리 위탁과 문의처를 안내합니다.';

// 공유 문구 첫 줄 / OG 제목 / 문서 제목 공용 형식.
// 날짜가 유효하면 "{M}월 {D}일({요일}) 썬데이 메이플 - 일요일 요정", 없으면 기본값.
export const SUNDAY_TITLE_DEFAULT = '썬데이 메이플 - 일요일 요정';

export function sundayTitle(startAt?: string | null): string {
  const parsed = parseYmd(startAt);
  if (!parsed) return SUNDAY_TITLE_DEFAULT;
  return `${parsed.month}월 ${parsed.day}일(${parsed.weekday}) 썬데이 메이플 - 일요일 요정`;
}

// 포스터 이미지의 대체 텍스트: "12월 13일(일) 썬데이 메이플 이벤트 포스터"
export function posterImageAlt(startAt?: string | null): string {
  return `${sundayTitle(startAt).replace(/ - 일요일 요정$/, '')} 이벤트 포스터`;
}

export function pageMetadata(page: InitialPage): PageMetadata {
  if (page.kind === 'privacy') {
    return {
      title: PRIVACY_PAGE_TITLE,
      description: PRIVACY_PAGE_DESCRIPTION,
      canonical: `${SITE_ORIGIN}/privacy`,
    };
  }
  // <title>/og:title 공통 제목: 대표 공지 날짜 기준 통일 형식, 없으면 기본값.
  const title = sundayTitle(featuredEventForPage(page)?.startAt);
  if (page.kind === 'event' && page.event) {
    const summary = page.event.summary?.trim();
    return {
      title,
      // 메타 설명(정규식 주입 경로)도 HTMLRewriter 경로와 동일하게 AI 요약을 최우선으로 쓴다.
      description: summary
        ? clampOgDescription(summary)
        : `${page.event.startAt}부터 ${page.event.endAt}까지 진행하는 ${page.event.title} 이벤트 내용과 공식 공지를 확인하세요.`,
      canonical: `${SITE_ORIGIN}/events/${page.event.noticeId}`,
      image: page.event.imageUrl || undefined,
      imageAlt: page.event.imageUrl ? posterImageAlt(page.event.startAt) : undefined,
    };
  }
  if (page.kind === 'archive') {
    return {
      title: ARCHIVE_PAGE_TITLE,
      description: ARCHIVE_PAGE_DESCRIPTION,
      canonical: `${SITE_ORIGIN}/events`,
    };
  }
  if (page.kind === 'not-found') {
    return { title, description: '요청한 썬데이 메이플 이벤트를 찾을 수 없습니다.', canonical: `${SITE_ORIGIN}/` };
  }
  const homeSummary = page.kind === 'home' ? page.data.notice?.summary?.trim() : undefined;
  return {
    title,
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
      ? '지난 썬데이'
      : page.kind === 'privacy'
        ? '개인정보 처리방침'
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
  if (meta.image && meta.imageAlt) {
    // 기본 대체 텍스트(로고)는 이미지가 공지 포스터로 바뀔 때 함께 바꾼다.
    output = output
      .replace(
        /(<meta\s+property="og:image:alt"\s+content=")[^"]*(")/i,
        `$1${escapeAttr(meta.imageAlt)}$2`
      )
      .replace(
        /(<meta\s+name="twitter:image:alt"\s+content=")[^"]*(")/i,
        `$1${escapeAttr(meta.imageAlt)}$2`
      );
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
  imageAlt?: string;
  url: string;
}

// 공유 미리보기의 대표 이벤트: 홈 최신 공지 / 상세 이벤트 / 지난 썬데이 최신 1건.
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
// 단, 지난 썬데이 아카이브는 meta description과 동일하게 정적 설명을 사용한다.
// 대표 이벤트 자체가 없으면 null을 반환해 정적 기본 OG 태그(index.html)로 폴백한다.
export function ogTagsForPage(
  page: InitialPage,
  aiSummary?: { summary: string; highlights?: string[] } | null
): OgTags | null {
  const featured = featuredEventForPage(page);
  if (!featured) return null;
  // 이미지 대체 텍스트: 목록과 상세 구분 없이 대표 공지의 날짜를 붙인다.
  const imageAlt = featured.imageUrl ? posterImageAlt(featured.startAt) : undefined;
  if (page.kind === 'archive') {
    return {
      title: ARCHIVE_PAGE_TITLE,
      description: ARCHIVE_PAGE_DESCRIPTION,
      image: featured.imageUrl || undefined,
      imageAlt,
      url: pageMetadata(page).canonical,
    };
  }
  const aiText = featured.summary?.trim() || aiSummary?.summary?.trim();
  return {
    title: sundayTitle(featured.startAt),
    description: aiText
      ? clampOgDescription(aiText)
      : `${featured.startAt}부터 ${featured.endAt}까지 진행하는 ${featured.title} 이벤트 내용과 공식 공지를 확인하세요.`,
    image: featured.imageUrl || undefined,
    imageAlt,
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
    if (og.imageAlt) {
      rewriter = rewriter
        .on('meta[property="og:image:alt"]', setContent(og.imageAlt))
        .on('meta[name="twitter:image:alt"]', setContent(og.imageAlt));
    }
    return rewriter.transform(response);
  } catch {
    return response;
  }
}
