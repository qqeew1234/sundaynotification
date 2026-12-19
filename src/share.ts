import type { SundayEventNotice } from '../worker/nexon.ts';
import { SITE_ORIGIN, sundayTitle } from '../worker/seo.ts';

// 공유 링크는 페이지 종류에 따라 두 형식으로 나뉜다.
// - 홈(이번 주): ?notice={noticeId}. 카카오톡이 OG 미리보기를 URL 단위로 캐시하므로, 매주 공지 ID가
//   바뀔 때마다 새로운 캐시 키가 되어 최신 요약/포스터로 다시 긁어 온다.
// - 아카이브 상세: /events/{noticeId}. 서버는 '/' 에서 notice 쿼리를 읽지 않고 현재 주 공지를
//   렌더링하므로, 지난 공지를 ?notice= 로 공유하면 공유 문구와 도착 내용이 어긋난다.
export function shareUrlForNotice(noticeId: number, options: { archived?: boolean } = {}): string {
  return options.archived
    ? `${SITE_ORIGIN}/events/${noticeId}`
    : `${SITE_ORIGIN}/?notice=${noticeId}`;
}

// navigator.share와 클립보드 복사용 공유 문구 (3단 구성).
// 안드로이드 카카오톡은 share 인자에서 url을 분리해 넘기면 text를 무시하고,
// title이 있으면 "title - text"로 강제 결합해 제목이 중복되므로
// 호출 시 { text }만 전달하고 url/요약은 본문에 합친다.
export function buildShareText(
  notice: SundayEventNotice,
  options: { archived?: boolean } = {}
): string {
  const summary =
    notice.summary?.trim() ||
    `${notice.startAt}부터 ${notice.endAt}까지 진행하는 ${notice.title} 이벤트 내용과 공식 공지를 확인하세요.`;
  return `${sundayTitle(notice.startAt)}\n${summary}\n\n${shareUrlForNotice(notice.noticeId, options)}`;
}
