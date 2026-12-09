import type { InitialPage } from '../src/page-types.ts';

export const SITE_ORIGIN = 'https://sundaynotification.yunyun.page';

export interface PageMetadata {
  title: string;
  description: string;
  canonical: string;
  image?: string;
}

export function pageMetadata(page: InitialPage): PageMetadata {
  if (page.kind === 'event' && page.event) {
    return {
      title: `${page.event.title} | 일요일 요정`,
      description: `${page.event.startAt}부터 ${page.event.endAt}까지 진행하는 ${page.event.title} 이벤트 내용과 공식 공지를 확인하세요.`,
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
  return {
    title: '일요일 요정 - 썬데이 메이플 알리미',
    description: '이번 주 썬데이 메이플 이벤트 일정과 공지 내용을 확인하고 알림을 받아보세요.',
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
