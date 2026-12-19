#!/usr/bin/env node
// 푸시 테스트 알림 발송 (운영 워커의 POST /api/push/test 호출).
// 구독자 조회·발송은 워커 안에서 끝나므로 로컬에서 wrangler로 KV를 뒤질 필요가 없다.
// PUSH_TEST_SECRET은 .dev.vars에 두고 운영 시크릿과 같은 값을 쓴다.
//
// 기본은 드라이런(대상 구독자 수만 확인)이다. 실제 발송은 --send 를 붙여야 하고,
// 그 경우에도 먼저 드라이런으로 대상 수를 보여 준 뒤 확인(y)을 받아야 보낸다.
//
// 사용법:
//   npm run push:test                      드라이런: 대상 구독자 수만 확인 (발송 없음)
//   npm run push:test -- "보낼 문구"        문구를 담아 드라이런
//   npm run push:test-sunday               실제 썬데이 알림과 같은 페이로드로 드라이런
//   npm run push:test -- --send            테스트 알림 실제 발송 (전 구독자, 확인 프롬프트)
//   npm run push:test-sunday -- --send     썬데이 페이로드로 실제 발송
//   npm run push:test -- --send --yes      확인 프롬프트 없이 실제 발송 (비대화형 환경)
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT = 'https://sundaynotification.yunyun.page/api/push/test';
const FLAGS = new Set(['--send', '--dry-run', '--yes', '--sunday']);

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

async function callTest(secret, send) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-push-test-secret': secret },
    body: JSON.stringify({
      ...(sundayMode ? { mode: 'sunday' } : customBody ? { message: customBody } : {}),
      send,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${data.error ?? ''}`.trim());
  }
  return data;
}

const args = process.argv.slice(2);
const unknownFlags = args.filter((arg) => arg.startsWith('--') && !FLAGS.has(arg));
if (unknownFlags.length > 0) {
  console.error(`알 수 없는 옵션: ${unknownFlags.join(' ')}\n사용 가능한 옵션: ${[...FLAGS].join(' ')}`);
  process.exit(1);
}
// --dry-run 을 --send 와 함께 쓰면 드라이런이 이긴다.
const sendRequested = args.includes('--send') && !args.includes('--dry-run');
const skipConfirm = args.includes('--yes');
const sundayMode = args.includes('--sunday');
const customBody = args.filter((arg) => !FLAGS.has(arg)).join(' ').trim();

const secret = readSecret();
if (!secret) {
  console.error('.dev.vars에 PUSH_TEST_SECRET이 필요합니다. (운영에도 같은 값으로 wrangler secret put 필요)');
  process.exit(1);
}

try {
  // 항상 드라이런을 먼저 호출해 시크릿·대상 구독자 수·페이로드를 발송 없이 확인한다.
  const preview = await callTest(secret, false);
  if (sundayMode && preview.title) {
    console.log(`썬데이 페이로드:\n  제목: ${preview.title}\n  본문: ${preview.body}`);
  }
  if (!sendRequested) {
    console.log(`드라이런 완료: 대상 ${preview.subscribers}명 (실제 발송 없음). 보내려면 --send 를 붙여 주세요.`);
    process.exit(0);
  }

  if (!skipConfirm) {
    if (!process.stdin.isTTY) {
      console.error('실제 발송에는 확인이 필요해요. 대화형 터미널에서 실행하거나 --yes 를 붙여 주세요.');
      process.exit(1);
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`구독자 ${preview.subscribers}명에게 실제로 발송할까요? (y/N) `);
    rl.close();
    if (answer.trim().toLowerCase() !== 'y') {
      console.log('발송을 취소했어요.');
      process.exit(0);
    }
  }

  const result = await callTest(secret, true);
  console.log(
    `발송 완료: 구독자 ${result.subscribers}명 중 성공 ${result.sent}, 만료 정리 ${result.removed}, 실패 ${result.failed}`
  );
} catch (err) {
  console.error(`발송 실패: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
