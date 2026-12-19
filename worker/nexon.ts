import { probeImageDimensions } from './image-size.ts';

const API_BASE = 'https://open.api.nexon.com/maplestory/v1';
const DETAIL_FALLBACK = '상세 내용을 불러올 수 없습니다.';
const FETCH_TIMEOUT_MS = 15_000;

export interface EventNotice {
  title: string;
  url: string;
  thumbnail_url?: string;
  notice_id: number;
  date: string;
  date_event_start: string;
  date_event_end: string;
}

export interface EventNoticeResponse {
  event_notice?: EventNotice[];
}

export interface EventDetailResponse {
  title?: string;
  contents?: string;
  date?: string;
}

export interface SundayEventNotice {
  noticeId: number;
  title: string;
  url: string;
  imageUrl: string;
  startAt: string;
  endAt: string;
  dateEventEnd: string;
  contentsHtml: string;
  // 대표 이미지(imageUrl)의 가로·세로 픽셀. 스케줄 러너가 이미지 앞부분을 조회해 채운다 (없을 수 있다).
  // 렌더 시점에 첫 <img>의 width/height 로 싣는다 — 본문(contentsHtml)은 건드리지 않으므로
  // 수정 감지(noticeChanges)에 영향이 없다.
  imageWidth?: number;
  imageHeight?: number;
  // contentsHtml 이 러너의 파서 기반 새니타이저(DOMPurify)까지 거쳤다는 표시. 없으면 정규식 필터본이다.
  htmlSanitized?: boolean;
  // KV(sunday:ai-summary:v1:{noticeId})에 저장된 AI 요약. API/SSR 응답 조립 시점에만
  // 채워 넣는 읽기 전용 필드이며, 원본 공지(KV 캐시/아카이브)에는 저장하지 않는다.
  summary?: string;
}

export interface SundayEventApiResponse {
  status: 'ok' | 'unconfigured' | 'error';
  notice: SundayEventNotice | null;
  // notice와 동일한 AI 요약의 최상위 미러. 공지 없음/요약 없음이면 null.
  summary: string | null;
  fetchedAt: string;
  error?: string;
}

export function filterSundayEvents(notices: EventNotice[], now: Date): EventNotice[] {
  return notices.filter(
    (n) =>
      (n.title.includes('썬데이') || n.title.includes('일요일')) &&
      Date.parse(n.date_event_end) > now.getTime()
  );
}

export function pickLatestSundayEvent(notices: EventNotice[], now: Date): EventNotice | null {
  let latest: EventNotice | null = null;
  for (const n of filterSundayEvents(notices, now)) {
    if (!latest || Date.parse(n.date_event_start) > Date.parse(latest.date_event_start)) {
      latest = n;
    }
  }
  return latest;
}

export function formatKstDateTime(iso: string): string {
  const kst = new Date(Date.parse(iso) + 9 * 60 * 60 * 1000);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${kst.getUTCFullYear()}-${p(kst.getUTCMonth() + 1)}-${p(kst.getUTCDate())} ${p(kst.getUTCHours())}:${p(kst.getUTCMinutes())}`;
}

export function getKstDateString(now: Date): string {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const p = (v: number) => String(v).padStart(2, '0');
  return `${kst.getUTCFullYear()}-${p(kst.getUTCMonth() + 1)}-${p(kst.getUTCDate())}`;
}

export function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // invalid URL
  }
  return '';
}

export function extractImageUrls(html: string): string[] {
  const imgRegex = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  const seen = new Set<string>();
  const urls: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = imgRegex.exec(html)) !== null) {
    const rawSrc = (match[1] ?? match[2] ?? match[3] ?? '').replace(/&amp;/gi, '&');
    const safe = sanitizeUrl(rawSrc);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      urls.push(safe);
    }
  }
  return urls;
}

export function extractFirstImageUrl(html: string): string {
  return extractImageUrls(html)[0] ?? '';
}

function isDangerousUriScheme(raw: string): boolean {
  const normalized = raw.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:text/html') ||
    normalized.startsWith('data:image/svg+xml')
  );
}

export function sanitizeNoticeHtml(html: string): string {
  const sanitized = html
    .replace(
      /<(script|style|iframe|object|embed|form|svg|math|template|noscript|applet)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
      ''
    )
    .replace(
      /<\/?(script|style|iframe|object|embed|form|svg|math|template|noscript|applet|base|meta|link|input|button|textarea|select|html|head|body)\b[^>]*>/gi,
      ''
    )
    .replace(/\s+srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\b(href|src|action|formaction|xlink:href|srcset|ping|poster|background|cite|dynsrc|lowsrc)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (_match, attr: string, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
        const val = dq ?? sq ?? uq ?? '';
        if (attr.toLowerCase() === 'ping') return '';
        if (isDangerousUriScheme(val)) {
          return `${attr}="#"`;
        }
        if (dq !== undefined) return `${attr}="${dq}"`;
        if (sq !== undefined) return `${attr}='${sq}'`;
        return `${attr}=${val}`;
      }
    )
    .replace(
      /\s+style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (match, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
        const val = dq ?? sq ?? uq ?? '';
        const compact = val.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
        if (
          compact.includes('javascript:') ||
          compact.includes('vbscript:') ||
          compact.includes('expression(') ||
          /url\(['"]?data:text\/html/.test(compact)
        ) {
          return '';
        }
        return match;
      }
    );

  // 본문 이미지 성능 정책: 첫 이미지는 LCP 후보로 우선 로드, 나머지는 lazy 로딩
  let imgIndex = 0;
  return sanitized.replace(/<img\b([^>]*?)(\s*\/?)>/gi, (match, attrs: string, close: string) => {
    let extra = '';
    if (imgIndex === 0) {
      if (!/\bfetchpriority\s*=/i.test(attrs)) extra += ' fetchpriority="high"';
    } else if (!/\bloading\s*=/i.test(attrs)) {
      extra += ' loading="lazy"';
    }
    if (!/\bdecoding\s*=/i.test(attrs)) extra += ' decoding="async"';
    imgIndex++;
    return extra ? `<img${attrs}${extra}${close}>` : match;
  });
}

// 대표 이미지에 저장해 둔 가로·세로 크기를 width/height 속성으로 싣는다. 브라우저는 이 값으로
// 로드 전에 종횡비를 계산해 공간을 확보한다 (CSS 의 width:100%; height:auto 와 함께 동작).
// 첫 <img>의 src 가 imageUrl 과 다르면(썸네일만 있는 경우 등) 아무것도 바꾸지 않는다.
// SSR 과 클라이언트가 같은 입력에서 같은 결과를 내야 하므로 순수 함수로 둔다.
export function withLeadImageSize(
  html: string,
  notice: { imageUrl: string; imageWidth?: number; imageHeight?: number }
): string {
  const { imageUrl, imageWidth, imageHeight } = notice;
  if (
    !imageUrl ||
    !Number.isInteger(imageWidth) ||
    !Number.isInteger(imageHeight) ||
    !imageWidth ||
    !imageHeight
  ) {
    return html;
  }
  let seen = false;
  return html.replace(/<img\b([^>]*?)(\s*\/?)>/gi, (match, attrs: string, close: string) => {
    if (seen) return match;
    seen = true;
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const rawSrc = (src?.[1] ?? src?.[2] ?? src?.[3] ?? '').replace(/&amp;/gi, '&');
    if (sanitizeUrl(rawSrc) !== sanitizeUrl(imageUrl)) return match;
    let next = attrs;
    if (!/\bwidth\s*=/i.test(attrs)) next += ` width="${imageWidth}"`;
    if (!/\bheight\s*=/i.test(attrs)) next += ` height="${imageHeight}"`;
    return next === attrs ? match : `<img${next}${close}>`;
  });
}

// 러너 전용 후처리 옵션. Worker 런타임(방문자 요청)에서는 쓰지 않는다.
export interface NoticePostProcessOptions {
  // 대표 이미지 앞부분을 조회해 가로·세로 크기를 구한다.
  probeImage?: boolean;
  // 정규식 필터 뒤에 한 번 더 적용하는 파서 기반 새니타이저(DOMPurify).
  sanitizeHtml?: (html: string) => string;
}

async function probeLeadImage(
  notice: Pick<SundayEventNotice, 'imageUrl'>,
  fetchImpl: typeof fetch
): Promise<Pick<SundayEventNotice, 'imageWidth' | 'imageHeight'>> {
  const dimensions = await probeImageDimensions(notice.imageUrl, fetchImpl);
  return dimensions ? { imageWidth: dimensions.width, imageHeight: dimensions.height } : {};
}

// 파서 기반 새니타이즈는 "처음 저장하는 공지" 또는 "이미 파서로 정리된 공지"에만 적용한다.
// 정규식 필터본으로 저장돼 있던 공지에 뒤늦게 적용하면 본문이 달라져 수정으로 오감지되고,
// 그 결과 구독자에게 내용이 같은 수정 푸시가 나갈 수 있다. 실패하면 정규식 필터본을 그대로 쓴다.
export function applyParserSanitizer(
  current: SundayEventNotice,
  previous: Pick<SundayEventNotice, 'noticeId' | 'htmlSanitized'> | null | undefined,
  sanitizeHtml: ((html: string) => string) | undefined
): SundayEventNotice {
  if (!sanitizeHtml) return current;
  const isNewNotice = !previous || previous.noticeId !== current.noticeId;
  if (!isNewNotice && previous?.htmlSanitized !== true) return current;
  try {
    const cleaned = sanitizeHtml(current.contentsHtml);
    if (typeof cleaned !== 'string' || !cleaned.trim()) return current;
    return { ...current, contentsHtml: cleaned, htmlSanitized: true };
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'notice_parser_sanitize_failed',
        noticeId: current.noticeId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return current;
  }
}

const WEB_NOTICE_HOST = 'maplestory.nexon.com';

function normalizeNoticeHtmlForCompare(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function extractDivInnerHtml(html: string, className: string): string | null {
  const openRe = new RegExp(
    `<div\\b[^>]*\\bclass\\s*=\\s*(?:"[^"]*\\b${className}\\b[^"]*"|'[^']*\\b${className}\\b[^']*')[^>]*>`,
    'i'
  );
  const open = openRe.exec(html);
  if (!open) return null;
  const innerStart = open.index + open[0].length;
  const tagRe = /<div\b[^>]*>|<\/div\s*>/gi;
  tagRe.lastIndex = innerStart;
  let depth = 1;
  let tag: RegExpExecArray | null;
  while ((tag = tagRe.exec(html)) !== null) {
    if (tag[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return html.slice(innerStart, tag.index);
    } else if (!tag[0].endsWith('/>')) {
      depth += 1;
    }
  }
  return null;
}

export function extractWebNoticeContents(html: string): string | null {
  const contents = extractDivInnerHtml(html, 'new_board_con') ?? extractDivInnerHtml(html, 'qs_text');
  return contents?.trim() ? contents : null;
}

export function extractWebNoticeTitle(html: string): string | null {
  const block =
    /<p\b[^>]*\bclass\s*=\s*(?:"[^"]*\bqs_title\b[^"]*"|'[^']*\bqs_title\b[^']*')[^>]*>([\s\S]*?)<\/p>/i.exec(
      html
    );
  const raw = block?.[1];
  if (!raw) return null;
  const text = raw
    .replace(/<em\b[^>]*>[\s\S]*?<\/em\s*>/gi, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return text || null;
}

export function extractWebNoticeModifyTime(html: string): string | null {
  const block =
    /<p\b[^>]*\bclass\s*=\s*(?:"[^"]*\bqs_title\b[^"]*"|'[^']*\bqs_title\b[^']*')[^>]*>([\s\S]*?)<\/p>/i.exec(
      html
    );
  // 페이지 하단 다른 공지 목록의 data-modifytime으로 오염되지 않도록 qs_title 내부만 검사한다.
  if (!block?.[1]) return null;
  return /data-modifytime\s*=\s*["']([^"']+)["']/i.exec(block[1])?.[1] ?? null;
}

function parseWebModifyTimeMs(value: string | null): number | null {
  if (!value) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/.exec(value.trim());
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3] ?? '00'}+09:00`);
  return Number.isFinite(ms) ? ms : null;
}

function strippedTextLength(html: string): number {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length;
}

interface WebNoticeContent {
  contentsHtml: string;
  title: string | null;
  modifyTimeMs: number | null;
}

// 넥슨 웹페이지 본문 조회. 웹에서 수정한 공지는 Open API 상세에 한동안(또는 전혀)
// 반영되지 않을 수 있어, API 본문과 웹 본문이 다르면 웹을 우선하기 위한 폴백이다.
async function fetchWebNoticeContent(
  fetchImpl: typeof fetch,
  rawUrl: string
): Promise<WebNoticeContent | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== WEB_NOTICE_HOST) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url.toString(), {
      signal: controller.signal,
      headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0' },
    });
    if (!res.ok) {
      console.error(
        JSON.stringify({
          message: 'nexon_web_notice_fetch_failed',
          url: url.toString(),
          status: res.status,
        })
      );
      return null;
    }
    const html = await res.text();
    const contentsHtml = extractWebNoticeContents(html);
    if (!contentsHtml) return null;
    return {
      contentsHtml,
      title: extractWebNoticeTitle(html),
      modifyTimeMs: parseWebModifyTimeMs(extractWebNoticeModifyTime(html)),
    };
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'nexon_web_notice_fetch_failed',
        url: url.toString(),
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveWebNoticePreference(
  fetchImpl: typeof fetch,
  noticeId: number,
  webUrl: string,
  apiContentsRaw: string | null,
  apiRefTimeMs: number | null = null
): Promise<{ contentsHtml: string; webTitle: string | null }> {
  const apiSanitized = apiContentsRaw ? sanitizeNoticeHtml(apiContentsRaw) : '';
  const web = await fetchWebNoticeContent(fetchImpl, webUrl);
  if (!web) return { contentsHtml: apiSanitized || DETAIL_FALLBACK, webTitle: null };

  const webSanitized = sanitizeNoticeHtml(web.contentsHtml);
  // 부분 추출/봇 페이지 등 의미 없는 웹 본문은 API를 덮지 않는다.
  const webHasImage = /<img\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(webSanitized);
  if (!webSanitized.trim() || (strippedTextLength(webSanitized) < 10 && !webHasImage)) {
    return { contentsHtml: apiSanitized || DETAIL_FALLBACK, webTitle: null };
  }
  if (
    apiSanitized &&
    normalizeNoticeHtmlForCompare(apiSanitized) === normalizeNoticeHtmlForCompare(webSanitized)
  ) {
    return { contentsHtml: apiSanitized, webTitle: null };
  }
  // 버전 기준: 웹 수정 시각이 API 기준 시각보다 오래됐으면 API를 정본으로 본다.
  // (수정 시각이 없는 공지는 기존처럼 내용 차이로 웹을 우선한다.)
  const webIsOlder =
    web.modifyTimeMs !== null && apiRefTimeMs !== null && web.modifyTimeMs <= apiRefTimeMs;
  if (webIsOlder && apiSanitized) {
    console.log(
      JSON.stringify({
        message: 'nexon_web_notice_older_than_api',
        noticeId,
        webModifyTimeMs: web.modifyTimeMs,
        apiRefTimeMs,
      })
    );
    return { contentsHtml: apiSanitized, webTitle: null };
  }
  if (apiSanitized) {
    console.log(
      JSON.stringify({
        message: 'nexon_web_notice_differs_from_api',
        noticeId,
        apiLength: apiSanitized.length,
        webLength: webSanitized.length,
        webModifyTimeMs: web.modifyTimeMs,
        apiRefTimeMs,
      })
    );
  }
  return { contentsHtml: webSanitized, webTitle: web.title };
}

function parseApiRefTimeMs(value: string | undefined | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

async function getJson<T>(fetchImpl: typeof fetch, url: string, apiKey: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'x-nxopen-api-key': apiKey },
    });
    if (!res.ok) {
      throw new Error(`Nexon API responded ${res.status}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSundayEvent(
  apiKey: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  throwOnDetailError: boolean = false,
  options: NoticePostProcessOptions = {}
): Promise<SundayEventApiResponse> {
  const list = await getJson<EventNoticeResponse>(fetchImpl, `${API_BASE}/notice-event`, apiKey);
  const latest = pickLatestSundayEvent(list.event_notice ?? [], now);

  let notice: SundayEventNotice | null = null;
  if (latest) {
    let apiContents: string | null = null;
    let apiRefTimeMs = parseApiRefTimeMs(latest.date);
    let detailError: unknown = null;
    try {
      const detail = await getJson<EventDetailResponse>(
        fetchImpl,
        `${API_BASE}/notice-event/detail?notice_id=${latest.notice_id}`,
        apiKey
      );
      apiContents = detail.contents ?? null;
      apiRefTimeMs = parseApiRefTimeMs(detail.date) ?? apiRefTimeMs;
    } catch (err) {
      console.error(
        JSON.stringify({
          message: 'nexon_detail_error',
          noticeId: latest.notice_id,
          error: err instanceof Error ? err.message : String(err),
        })
      );
      detailError = err;
    }
    // 웹 수정본이 API 상세보다 최신일 수 있어 웹 본문을 확인한다.
    // 웹 조회에 성공하면 상세 실패를 복구하며, 실패하면 기존 API 폴백/throw 동작을 유지한다.
    const resolved = await resolveWebNoticePreference(
      fetchImpl,
      latest.notice_id,
      sanitizeUrl(latest.url),
      apiContents,
      apiRefTimeMs
    );
    if (detailError && throwOnDetailError && resolved.contentsHtml === DETAIL_FALLBACK) {
      throw detailError;
    }
    const contents = resolved.contentsHtml;
    const imageUrl = extractFirstImageUrl(contents) || sanitizeUrl(latest.thumbnail_url ?? '');
    const baseNotice: SundayEventNotice = {
      noticeId: latest.notice_id,
      title: resolved.webTitle?.trim() || latest.title,
      url: sanitizeUrl(latest.url),
      imageUrl,
      startAt: formatKstDateTime(latest.date_event_start),
      endAt: formatKstDateTime(latest.date_event_end),
      dateEventEnd: latest.date_event_end,
      contentsHtml: contents,
    };
    // 러너 전용: 대표 이미지 크기를 조회해 싣는다 (기본은 끄짐 — 조회가 늘어나므로).
    notice =
      options.probeImage && imageUrl
        ? { ...baseNotice, ...(await probeLeadImage(baseNotice, fetchImpl)) }
        : baseNotice;
  }

  return {
    status: 'ok',
    notice,
    // Nexon 응답에는 요약이 없다. sync가 KV 캐시의 AI 요약을 채워 넣는다.
    summary: null,
    fetchedAt: now.toISOString(),
  };
}

export async function refreshSundayEventNotice(
  notice: SundayEventNotice,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  options: NoticePostProcessOptions = {}
): Promise<SundayEventNotice> {
  let detail: EventDetailResponse | null = null;
  let detailError: unknown = null;
  try {
    detail = await getJson<EventDetailResponse>(
      fetchImpl,
      `${API_BASE}/notice-event/detail?notice_id=${notice.noticeId}`,
      apiKey
    );
  } catch (err) {
    detailError = err;
  }
  const resolved = await resolveWebNoticePreference(
    fetchImpl,
    notice.noticeId,
    notice.url,
    detail?.contents ?? null,
    parseApiRefTimeMs(detail?.date)
  );
  if (detailError && resolved.contentsHtml === DETAIL_FALLBACK) {
    throw detailError;
  }
  const contentsHtml = resolved.contentsHtml;
  const leadImageUrl = extractFirstImageUrl(contentsHtml);
  // 대표 이미지가 바뀌었거나 크기를 모르는 공지만 다시 조회한다. 이미 알고 있으면 그대로 유지한다.
  const imageChanged = Boolean(leadImageUrl) && leadImageUrl !== notice.imageUrl;
  const probed =
    options.probeImage && leadImageUrl && (imageChanged || !notice.imageWidth)
      ? await probeImageDimensions(leadImageUrl, fetchImpl)
      : null;
  return {
    ...notice,
    title: resolved.webTitle?.trim() || detail?.title?.trim() || notice.title,
    contentsHtml,
    imageUrl: leadImageUrl || notice.imageUrl,
    // 바뀐 이미지의 크기를 못 구하면 옛 크기가 잘못 싣히지 않도록 비운다.
    ...(imageChanged && !probed ? { imageWidth: undefined, imageHeight: undefined } : {}),
    ...(probed ? { imageWidth: probed.width, imageHeight: probed.height } : {}),
  };
}
