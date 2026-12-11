import type { SundayEventNotice } from '../worker/nexon.ts';
import { SITE_ORIGIN, sundayTitle } from '../worker/seo.ts';

// 공유 링크는 항상 ?notice={noticeId}를 붙인다.
// 카카오톡이 OG 미리보기를 URL 단위로 캐시하므로, 매주 공지 ID가 바뀔 때마다
// 새로운 캐시 키가 되어 최신 요약/포스터로 다시 긁어 온다.
export function shareUrlForNotice(noticeId: number): string {
  return `${SITE_ORIGIN}/?notice=${noticeId}`;
}

// navigator.share와 클립보드 복사용 공유 문구 (3단 구성).
// 안드로이드 카카오톡은 share 인자에서 url을 분리해 넘기면 text를 무시하고,
// title이 있으면 "title - text"로 강제 결합해 제목이 중복되므로
// 호출 시 { text }만 전달하고 url/요약은 본문에 합친다.
export function buildShareText(notice: SundayEventNotice): string {
  const summary =
    notice.summary?.trim() ||
    `${notice.startAt}부터 ${notice.endAt}까지 진행하는 ${notice.title} 이벤트 내용과 공식 공지를 확인하세요.`;
  return `${sundayTitle(notice.startAt)}\n${summary}\n\n${shareUrlForNotice(notice.noticeId)}`;
}
