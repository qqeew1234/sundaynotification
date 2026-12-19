// 러너 전용 파서 기반 새니타이저 (S4-04 1차 방어).
// 넥슨 본문은 저장 전에 정규식 필터(worker/nexon.ts sanitizeNoticeHtml)를 거치는데, 정규식은 HTML
// 구조를 이해하지 못하므로 여기서 실제 HTML 파서(DOMPurify + jsdom)로 한 번 더 정리한 뒤
// 기존 정규식 필터 정책을 다시 적용한다. 클라이언트(EventCard)가 쓰는 DOMPurify 설정과 같아
// 저장본과 하이드레이션 결과가 서로 어긋나지 않는다.
//
// Worker 번들에는 들어가지 않는다: 이 파일은 scripts/scheduled-sync.mjs 만 불러오고, Worker 런타임은
// KV에 저장된 본문을 읽어 서빙하기만 한다. jsdom·DOMPurify 를 불러오지 못하면 null 을 돌려
// 정규식 필터만 사용한다(동기화를 막지 않는다).
import { sanitizeNoticeHtml } from '../worker/nexon.ts';

const SANITIZE_CONFIG = { USE_PROFILES: { html: true }, ADD_ATTR: ['fetchpriority'] };

export async function createNoticeSanitizer({ logger = console } = {}) {
  let DOMPurify;
  try {
    const [{ JSDOM }, { default: createDOMPurify }] = await Promise.all([
      import('jsdom'),
      import('dompurify'),
    ]);
    DOMPurify = createDOMPurify(new JSDOM('').window);
  } catch (err) {
    logger.error(
      JSON.stringify({
        message: 'notice_sanitizer_unavailable',
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
  if (!DOMPurify.isSupported) {
    logger.error(
      JSON.stringify({ message: 'notice_sanitizer_unavailable', error: 'DOMPurify not supported' })
    );
    return null;
  }
  return (html) => sanitizeNoticeHtml(DOMPurify.sanitize(html, SANITIZE_CONFIG));
}
