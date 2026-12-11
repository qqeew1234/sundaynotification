#!/usr/bin/env node
// 푸시 테스트 알림 발송 (운영 워커의 POST /api/push/test 호출).
// 구독자 조회·발송은 워커 안에서 끝나므로 로컬에서 wrangler로 KV를 뒤질 필요가 없다.
// PUSH_TEST_SECRET은 .dev.vars에 두고 운영 시크릿과 같은 값을 쓴다.
//
// 사용법:
//   npm run push:test                      테스트 알림 실제 발송
//   npm run push:test -- "보낼 문구"        문구를 바꿔 발송
//   npm run push:test-sunday               실제 썬데이 알림과 같은 페이로드로 발송
//   npm run push:test -- --dry-run        보내지 않고 대상 수만 확인
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT = 'https://sundaynotification.yunyun.page/api/push/test';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const sundayMode = args.includes('--sunday');
const customBody = args.filter((a) => a !== '--dry-run' && a !== '--sunday').join(' ').trim();

function readSecret() {
  try {
    for (const line of readFileSync(join(ROOT, '.dev.vars'), 'utf8').split(/\r?\n/)) {
      const match = /^\s*PUSH_TEST_SECRET\s*=\s*(.*)\s*$/.exec(line);
      if (match) return match[1].replace(/^["']|["']$/g, '');
    }
  } catch {
    // .dev.vars 없음
  }
  return '';
}

const secret = readSecret();
if (!secret) {
  console.error('.dev.vars에 PUSH_TEST_SECRET이 필요합니다. (운영에도 같은 값으로 wrangler secret put 필요)');
  process.exit(1);
}

const res = await fetch(ENDPOINT, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-push-test-secret': secret },
  body: JSON.stringify({
    ...(sundayMode ? { mode: 'sunday' } : customBody ? { message: customBody } : {}),
    dry_run: dryRun,
  }),
});
const data = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`발송 실패: HTTP ${res.status} ${data.error ?? ''}`.trim());
  process.exit(1);
}
if (sundayMode && data.title) {
  console.log(`썬데이 페이로드:\n  제목: ${data.title}\n  본문: ${data.body}`);
}
console.log(
  dryRun
    ? `드라이런 완료: 대상 ${data.subscribers}명 (실제 발송 없음)`
    : `발송 완료: 구독자 ${data.subscribers}명 중 성공 ${data.sent}, 만료 정리 ${data.removed}, 실패 ${data.failed}`,
);
