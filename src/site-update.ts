// 빌드 에셋 경로 추출 (순수 함수 — 단위 테스트 가능하게 분리).
// 프로덕션 번들의 JS 파일명 해시가 빌드마다 바뀌므로, 서버 HTML과 현재 로드된
// 스크립트 경로를 비교해 새 배포가 있는지 판정한다.
export function extractBundleAssetPath(html: string): string | null {
  const match = /\/assets\/index-[^"]+\.js/.exec(html);
  return match ? match[0] : null;
}
