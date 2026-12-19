import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error 타입 선언이 없는 .mjs 스크립트를 그대로 임포트한다
import { buildScheduledSyncFailureMarkdown, createRemoteKvStore, isRetryableWranglerError, reportActionFailure, runScheduledSyncJob, summarizeScheduledSyncFailure } from '../scripts/scheduled-sync.mjs';
// @ts-expect-error 타입 선언이 없는 .mjs 스크립트를 그대로 임포트한다
import { createNoticeSanitizer } from '../scripts/sanitize-notice.mjs';
import { KV_CACHE_KEY, KV_SYNC_STATE_KEY, runScheduledSync } from '../worker/sync.ts';
import { getKstDateString } from '../worker/nexon.ts';
import type { SundayEventNotice } from '../worker/nexon.ts';

interface MockKv {
  map: Map<string, string>;
  get<T>(key: string, type?: string): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

function createMockKv(initial: Record<string, unknown> = {}): MockKv {
  const map = new Map<string, string>(
    Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)])
  );
  return {
    map,
    async get<T>(key: string): Promise<T | null> {
      const raw = map.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    },
    async put(key: string, value: string): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    async list(options?: { prefix?: string; cursor?: string }) {
      const prefix = options?.prefix ?? '';
      const keys = Array.from(map.keys())
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function sampleNotice(id = 1425): SundayEventNotice {
  return {
    noticeId: id,
    title: '[썬데이 메이플] 테스트',
    url: 'https://maplestory.nexon.com/News/Event/1425',
    imageUrl: 'https://cdn.example.com/sunday.png',
    startAt: '2026-05-24 10:00',
    endAt: '2026-05-24 23:59',
    dateEventEnd: '2099-01-01T23:59:00+09:00',
    contentsHtml: '<p>공지 내용</p><img src="https://cdn.example.com/sunday.png">',
  };
}

// 가짜 wrangler 러너: 인메모리 원격 KV를 흉내 낸다.
function createFakeWrangler(initial: Record<string, string> = {}) {
  const remote = new Map<string, string>(Object.entries(initial));
  const calls: string[][] = [];
  const bulkPuts: Array<Array<Record<string, unknown>>> = [];
  const bulkDeletes: string[][] = [];

  function runWrangler(args: string[]) {
    calls.push(args);
    const [ns, op, sub] = args;
    assert.equal(ns, 'kv');
    if (op === 'key' && sub === 'get') {
      const key = args[3];
      const value = remote.get(key);
      if (value === undefined) return { status: 1, stdout: '', stderr: '404 Not Found' };
      return { status: 0, stdout: `${value}\n`, stderr: '' };
    }
    if (op === 'key' && sub === 'list') {
      const prefixIndex = args.indexOf('--prefix');
      const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] : '';
      const entries = [...remote.keys()]
        .filter((name) => name.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { status: 0, stdout: JSON.stringify(entries), stderr: '' };
    }
    if (op === 'bulk' && sub === 'put') {
      const entries = JSON.parse(readFileSync(args[3], 'utf8')) as Array<Record<string, unknown>>;
      bulkPuts.push(entries);
      for (const entry of entries) remote.set(String(entry.key), String(entry.value));
      return { status: 0, stdout: '', stderr: '' };
    }
    if (op === 'bulk' && sub === 'delete') {
      const keys = JSON.parse(readFileSync(args[3], 'utf8')) as string[];
      bulkDeletes.push(keys);
      for (const key of keys) remote.delete(key);
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected wrangler args: ${args.join(' ')}`);
  }

  return { remote, calls, bulkPuts, bulkDeletes, runWrangler };
}

test('createRemoteKvStore: 원격 get/404→null, put 버퍼 우선 읽기, list 오버레이', async () => {
  const fake = createFakeWrangler({
    'sunday:event:v1': JSON.stringify({ fetchedAt: '2026-05-25T00:00:00.000Z', notice: null }),
    'sunday:archive:v1:1': JSON.stringify({ noticeId: 1 }),
  });
  const kv = createRemoteKvStore({ runWrangler: fake.runWrangler });

  assert.deepEqual(await kv.get('sunday:event:v1', 'json'), {
    fetchedAt: '2026-05-25T00:00:00.000Z',
    notice: null,
  });
  assert.equal(await kv.get('sunday:missing:v1', 'json'), null);

  await kv.put('sunday:event:v1', JSON.stringify({ fetchedAt: '2026-05-25T01:00:00.000Z', notice: null }));
  await kv.put('sunday:ai-summary:v1:1425', JSON.stringify({ noticeId: 1425 }));
  await kv.delete('sunday:archive:v1:1');

  // 버퍼가 원격보다 먼저 보인다
  assert.deepEqual(await kv.get('sunday:event:v1', 'json'), {
    fetchedAt: '2026-05-25T01:00:00.000Z',
    notice: null,
  });
  assert.equal(await kv.get('sunday:archive:v1:1', 'json'), null);

  const listed = await kv.list({ prefix: 'sunday:' });
  assert.equal(listed.list_complete, true);
  assert.deepEqual(
    listed.keys.map((k: { name: string }) => k.name),
    ['sunday:ai-summary:v1:1425', 'sunday:event:v1']
  );
});

test('createRemoteKvStore.flush: bulk put/delete 일괄 반영, TTL 60초 클램프, 재flush 무동작', async () => {
  const fake = createFakeWrangler({
    'sunday:archive:v1:1': JSON.stringify({ noticeId: 1 }),
  });
  const kv = createRemoteKvStore({ runWrangler: fake.runWrangler });

  await kv.put('sunday:event:v1', '{"fetchedAt":"x"}', { expirationTtl: 5 });
  await kv.put('sunday:sync-state:v1', '{"status":"success"}', { expirationTtl: 3600 });
  await kv.put('sunday:push:last-notified:v1', '{"noticeId":1}');
  await kv.delete('sunday:archive:v1:1');
  await kv.flush();

  assert.equal(fake.bulkDeletes.length, 1);
  assert.deepEqual(fake.bulkDeletes[0], ['sunday:archive:v1:1']);
  assert.equal(fake.bulkPuts.length, 1);
  const byKey = new Map(fake.bulkPuts[0].map((e) => [String(e.key), e]));
  assert.equal(byKey.get('sunday:event:v1')?.expiration_ttl, 60);
  assert.equal(byKey.get('sunday:sync-state:v1')?.expiration_ttl, 3600);
  assert.equal('expiration_ttl' in (byKey.get('sunday:push:last-notified:v1') ?? {}), false);

  assert.equal(fake.remote.get('sunday:event:v1'), '{"fetchedAt":"x"}');
  assert.equal(fake.remote.has('sunday:archive:v1:1'), false);

  const callCount = fake.calls.length;
  await kv.flush();
  assert.equal(fake.calls.length, callCount);
});

test('isRetryableWranglerError: 일시 오류만 재시도 대상으로 판정', () => {
  for (const retryable of [
    '503 Service Unavailable',
    '429 Too Many Requests',
    'Cloudflare API error 522',
    'connect ETIMEDOUT 104.16.0.1:443',
    'read ECONNRESET',
    'TypeError: fetch failed',
  ]) {
    assert.equal(isRetryableWranglerError(retryable), true, retryable);
  }
  for (const nonRetryable of [
    'Authentication error [code: 10000]',
    '404 Not Found',
    'Unknown argument: --foo',
    '',
  ]) {
    assert.equal(isRetryableWranglerError(nonRetryable), false, nonRetryable);
  }
});

test('createRemoteKvStore: 일시 오류(503/ECONNRESET)는 지수 백오프로 재시도해 복구한다', async () => {
  const fake = createFakeWrangler({
    'sunday:event:v1': JSON.stringify({ fetchedAt: '2026-05-25T00:00:00.000Z', notice: null }),
  });
  let getFailures = 2;
  let putFailures = 2;
  const delays: number[] = [];

  const kv = createRemoteKvStore({
    maxAttempts: 3,
    retryDelayMs: 10,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
    runWrangler(args: string[]) {
      if (args[1] === 'key' && args[2] === 'get' && getFailures > 0) {
        getFailures--;
        return { status: 1, stdout: '', stderr: '503 Service Unavailable' };
      }
      if (args[1] === 'bulk' && args[2] === 'put' && putFailures > 0) {
        putFailures--;
        return { status: 1, stdout: '', stderr: 'read ECONNRESET' };
      }
      return fake.runWrangler(args);
    },
  });

  const fetched = await kv.get('sunday:event:v1', 'json');
  assert.deepEqual(fetched, { fetchedAt: '2026-05-25T00:00:00.000Z', notice: null });
  assert.deepEqual(delays, [10, 20]);

  delays.length = 0;
  await kv.put('sunday:sync-state:v1', '{"status":"success"}', { expirationTtl: 3600 });
  await kv.flush();
  assert.deepEqual(delays, [10, 20]);
  assert.equal(fake.remote.get('sunday:sync-state:v1'), '{"status":"success"}');
});

test('createRemoteKvStore: 인증 오류 등 비재시도 오류와 404는 재시도하지 않는다', async () => {
  let authCalls = 0;
  const authDelays: number[] = [];
  const authKv = createRemoteKvStore({
    maxAttempts: 3,
    retryDelayMs: 10,
    sleep: async (ms: number) => {
      authDelays.push(ms);
    },
    runWrangler() {
      authCalls++;
      return { status: 1, stdout: '', stderr: 'Authentication error [code: 10000]' };
    },
  });

  await authKv.put('sunday:event:v1', '{"x":1}');
  await assert.rejects(() => authKv.flush(), /Authentication error \[code: 10000\]/);
  assert.equal(authCalls, 1);
  assert.deepEqual(authDelays, []);

  let getCalls = 0;
  const notFoundDelays: number[] = [];
  const notFoundKv = createRemoteKvStore({
    maxAttempts: 3,
    retryDelayMs: 10,
    sleep: async (ms: number) => {
      notFoundDelays.push(ms);
    },
    runWrangler() {
      getCalls++;
      return { status: 1, stdout: '', stderr: '404 Not Found' };
    },
  });

  assert.equal(await notFoundKv.get('sunday:missing:v1', 'json'), null);
  assert.equal(getCalls, 1);
  assert.deepEqual(notFoundDelays, []);
});

test('createRemoteKvStore: 최대 재시도 소진 시 백오프 후 예외를 던진다', async () => {
  let attempts = 0;
  const delays: number[] = [];
  const kv = createRemoteKvStore({
    maxAttempts: 3,
    retryDelayMs: 10,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
    runWrangler() {
      attempts++;
      return { status: 1, stdout: '', stderr: '502 Bad Gateway' };
    },
  });

  await assert.rejects(() => kv.list({ prefix: 'sunday:' }), /502 Bad Gateway/);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 20]);
});

// 2026-05-25(월) KST. 금요일 대기 분기가 타지 않는 날짜를 고정한다.
const JOB_NOW = new Date('2026-05-25T01:00:00+09:00');

test('runScheduledSyncJob: 성공 시 scheduled=synced, periodic=skipped_fresh, ok=true', async () => {
  const kv = createMockKv();
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      return Response.json({ event_notice: [] });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const result = await runScheduledSyncJob({ kv, apiKey: 'test-key', now: JOB_NOW, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.scheduled.action, 'synced');
  assert.equal(result.periodic.action, 'skipped_fresh');
  assert.ok(kv.map.has(KV_CACHE_KEY));
  assert.ok(kv.map.has(KV_SYNC_STATE_KEY));
});

// 넥슨 목 응답: 공지 1건(1425) + 상세 본문 + 넥슨 CDN 포스터(876x2339 PNG 헤더만)
function createNexonMock(detailHtml: string) {
  const imageCalls = { count: 0 };
  const pngHeader = new Uint8Array(33);
  pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  pngHeader.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  new DataView(pngHeader.buffer).setUint32(16, 876);
  new DataView(pngHeader.buffer).setUint32(20, 2339);
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/notice-event/detail')) return Response.json({ contents: detailHtml });
    if (url.includes('open.api.nexon.com')) {
      return Response.json({
        event_notice: [
          {
            title: '[썬데이 메이플] 테스트',
            url: 'https://maplestory.nexon.com/News/Event/1425',
            notice_id: 1425,
            date: '2026-05-24T01:00:00.000Z',
            date_event_start: '2026-05-24T01:00:00.000Z',
            date_event_end: '2099-01-01T14:59:00.000Z',
          },
        ],
      });
    }
    // 공지 웹 페이지 조회(수정본 확인용)는 본문 없는 페이지로 응답해 API 본문을 쓰게 한다
    if (url.startsWith('https://maplestory.nexon.com/')) {
      return new Response('<html><body></body></html>', { status: 200 });
    }
    if (url === 'https://lwi.nexon.com/poster.png') {
      imageCalls.count++;
      return new Response(pngHeader, { status: 206 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  return { fetchImpl, imageCalls };
}

test('runScheduledSyncJob: 러너 후처리 — 새 공지는 파서 새니타이즈 표시와 대표 이미지 크기가 함께 저장된다', async () => {
  const kv = createMockKv();
  const { fetchImpl, imageCalls } = createNexonMock(
    '<p onclick="steal()">본문</p><img src="https://lwi.nexon.com/poster.png">'
  );
  const seen: string[] = [];
  const result = await runScheduledSyncJob({
    kv,
    apiKey: 'test-key',
    now: JOB_NOW,
    fetchImpl,
    sanitizeHtml: (html: string) => {
      seen.push(html);
      return `${html}<!--parser-->`;
    },
  });
  assert.equal(result.ok, true);
  const expectedHtml =
    '<p>본문</p><img src="https://lwi.nexon.com/poster.png" fetchpriority="high" decoding="async"><!--parser-->';
  // 파서 새니타이저는 정규식 필터가 끝난 본문을 받는다
  assert.deepEqual(seen, [
    '<p>본문</p><img src="https://lwi.nexon.com/poster.png" fetchpriority="high" decoding="async">',
  ]);
  const cached = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? '{}') as {
    notice: { contentsHtml: string; htmlSanitized?: boolean; imageWidth?: number; imageHeight?: number };
  };
  assert.equal(cached.notice.contentsHtml, expectedHtml);
  assert.equal(cached.notice.htmlSanitized, true);
  assert.equal(cached.notice.imageWidth, 876);
  assert.equal(cached.notice.imageHeight, 2339);
  assert.equal(imageCalls.count, 1);
  // 아카이브 기록에도 같은 본문·표시가 남는다
  const archived = JSON.parse(kv.map.get('sunday:archive:v1:1425') ?? '{}') as {
    notice: { contentsHtml: string; htmlSanitized?: boolean };
  };
  assert.equal(archived.notice.contentsHtml, expectedHtml);
  assert.equal(archived.notice.htmlSanitized, true);
});

test('runScheduledSyncJob: 새니타이저가 없거나 실패하면 정규식 필터본으로 저장하고 동기화는 계속된다', async () => {
  const legacyHtml =
    '<p>본문</p><img src="https://lwi.nexon.com/poster.png" fetchpriority="high" decoding="async">';
  const sanitizers: Array<((html: string) => string) | undefined> = [
    undefined,
    () => '',
    () => {
      throw new Error('boom');
    },
  ];
  for (const sanitizeHtml of sanitizers) {
    const kv = createMockKv();
    const { fetchImpl } = createNexonMock('<p>본문</p><img src="https://lwi.nexon.com/poster.png">');
    const result = await runScheduledSyncJob({
      kv,
      apiKey: 'test-key',
      now: JOB_NOW,
      fetchImpl,
      ...(sanitizeHtml ? { sanitizeHtml } : {}),
    });
    assert.equal(result.ok, true);
    const cached = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? '{}') as {
      notice: { contentsHtml: string; htmlSanitized?: boolean };
    };
    assert.equal(cached.notice.contentsHtml, legacyHtml);
    assert.equal(cached.notice.htmlSanitized, undefined);
  }
});

test('runScheduledSync: 정규식 필터본으로 저장된 기존 공지에는 파서 새니타이즈를 뒤늦게 적용하지 않는다 (수정 오감지 방지)', async () => {
  const legacyHtml =
    '<p>본문</p><img src="https://cdn.example.com/sunday.png" fetchpriority="high" decoding="async">';
  const kv = createMockKv({
    [KV_CACHE_KEY]: {
      fetchedAt: '2026-05-24T01:00:00.000Z',
      notice: {
        ...sampleNotice(1425),
        endAt: '2099-01-01 23:59',
        dateEventEnd: '2099-01-01T14:59:00.000Z',
        contentsHtml: legacyHtml,
      },
    },
  });
  const { fetchImpl } = createNexonMock('<p>본문</p><img src="https://cdn.example.com/sunday.png">');
  const seen: string[] = [];
  const result = await runScheduledSync(kv, 'test-key', JOB_NOW, fetchImpl, {
    sanitizeHtml: (html) => {
      seen.push(html);
      return `${html}<!--parser-->`;
    },
  });
  assert.equal(result.action, 'synced');
  // 같은 공지를 다시 받아도 본문은 그대로다 → 수정 이력이 남지 않고 수정 푸시도 나가지 않는다
  const cached = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? '{}') as {
    notice: { contentsHtml: string; htmlSanitized?: boolean };
  };
  assert.equal(cached.notice.contentsHtml, legacyHtml);
  assert.equal(cached.notice.htmlSanitized, undefined);
  assert.equal(seen.length, 0);
  assert.equal([...kv.map.keys()].filter((key) => key.startsWith('sunday:notice-change:v1:')).length, 0);

  // 반면 이미 파서로 정리된 공지는 다시 정리한다
  const cleanedKv = createMockKv({
    [KV_CACHE_KEY]: {
      fetchedAt: '2026-05-24T01:00:00.000Z',
      notice: {
        ...sampleNotice(1425),
        endAt: '2099-01-01 23:59',
        dateEventEnd: '2099-01-01T14:59:00.000Z',
        contentsHtml: `${legacyHtml}<!--parser-->`,
        htmlSanitized: true,
      },
    },
  });
  await runScheduledSync(cleanedKv, 'test-key', JOB_NOW, fetchImpl, {
    sanitizeHtml: (html) => `${html}<!--parser-->`,
  });
  const recleaned = JSON.parse(cleanedKv.map.get(KV_CACHE_KEY) ?? '{}') as {
    notice: { contentsHtml: string; htmlSanitized?: boolean };
  };
  assert.equal(recleaned.notice.contentsHtml, `${legacyHtml}<!--parser-->`);
  assert.equal(recleaned.notice.htmlSanitized, true);
});

test('createNoticeSanitizer: DOMPurify(jsdom) 파서로 스크립트·이벤트 핸들러·폼을 걷어내고 멱등이다', async () => {
  const sanitize = await createNoticeSanitizer();
  assert.ok(sanitize, 'jsdom·DOMPurify 가 있으면 새니타이저를 만들 수 있어야 한다');
  if (!sanitize) return;
  const dirty = [
    '<div class="gen_container"><p onclick="steal()">안내 <a href="https://maplestory.nexon.com/News/Event/1">링크</a></p>',
    '<script>alert(1)</script><style>body{display:none}</style>',
    '<img src="https://lwi.nexon.com/a.png" onerror="alert(1)">',
    '<form action="https://evil.example"><input name="q"><button>go</button></form>',
    '<iframe src="https://evil.example"></iframe><svg onload="alert(1)"><circle /></svg><p>끝</p></div>',
  ].join('');
  const clean = sanitize(dirty);
  assert.doesNotMatch(clean, /<script|<style|<form|<input|<button|<iframe|<svg|onclick|onerror|onload/i);
  assert.match(clean, /<a href="https:\/\/maplestory\.nexon\.com\/News\/Event\/1">링크<\/a>/);
  assert.match(clean, /<img src="https:\/\/lwi\.nexon\.com\/a\.png" fetchpriority="high" decoding="async">/);
  assert.match(clean, /<p>끝<\/p>/);
  // 클라이언트의 DOMPurify 와 같은 설정이라 다시 정리해도 결과가 같다
  assert.equal(sanitize(clean), clean);
});

test('runScheduledSyncJob: scheduled 실패 시 periodic 중복 실행 없이 ok=false', async () => {
  const kv = createMockKv();
  let nexonCalls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      nexonCalls++;
      return new Response('err', { status: 500 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const result = await runScheduledSyncJob({ kv, apiKey: 'test-key', now: JOB_NOW, fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.scheduled.action, 'failed');
  assert.equal(result.periodic.action, 'skipped_after_scheduled');
  assert.equal(nexonCalls, 1);
  // 실패해도 동기화 상태는 기록되어 다음 실행이 재시도 횟수를 이어받는다
  const state = JSON.parse(kv.map.get(KV_SYNC_STATE_KEY) ?? '{}') as {
    status?: string;
    lastError?: string | null;
  };
  assert.equal(state.status, 'failed');
  assert.match(state.lastError ?? '', /Nexon API responded 500/);
  assert.match(summarizeScheduledSyncFailure(result), /예약 동기화 실패 \(시도 1회\): .*Nexon API responded 500/);
});

test('runScheduledSyncJob: scheduled가 skipped_success여도 periodic이 실패하면 ok=false', async () => {
  const kv = createMockKv({
    [KV_SYNC_STATE_KEY]: {
      dateKst: getKstDateString(JOB_NOW),
      status: 'success',
      attempts: 1,
      lastAttemptAt: JOB_NOW.toISOString(),
      lastSuccessAt: JOB_NOW.toISOString(),
      lastError: null,
    },
    [KV_CACHE_KEY]: {
      fetchedAt: new Date(JOB_NOW.getTime() - 3600_000).toISOString(),
      // 이벤트가 끝난 공지여야 주기 갱신(periodic)이 실행된다 (진행 중이면 갱신 중단).
      notice: { ...sampleNotice(1425), dateEventEnd: '2020-01-01T23:59:00+09:00' },
    },
  });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      return new Response('err', { status: 500 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const result = await runScheduledSyncJob({ kv, apiKey: 'test-key', now: JOB_NOW, fetchImpl });
  assert.equal(result.ok, false);
  assert.equal(result.scheduled.action, 'skipped_success');
  assert.equal(result.periodic.action, 'failed');
  assert.match(result.periodic.error, /Nexon API responded 500/);
  assert.match(summarizeScheduledSyncFailure(result), /주기 갱신 실패: .*Nexon API responded 500/);
});

// 넥슨 목록/상세/웹/제미니 응답을 상황별로 흉내 내는 fetch 스텁.
function nexonFetchMock(handlers: {
  list?: () => Response | Promise<Response>;
  detail?: () => Response | Promise<Response>;
  web?: () => Response | Promise<Response>;
  gemini?: () => Promise<Response>;
}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) return handlers.detail ? handlers.detail() : Response.json({});
      return handlers.list ? handlers.list() : Response.json({ event_notice: [] });
    }
    if (url.includes('maplestory.nexon.com')) {
      return handlers.web ? handlers.web() : new Response('<html></html>', { status: 200 });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      if (!handlers.gemini) throw new Error(`unexpected gemini fetch: ${url}`);
      return handlers.gemini();
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

const SUNDAY_NOTICE_API = {
  event_notice: [
    {
      title: '[썬데이 메이플] 테스트',
      url: 'https://maplestory.nexon.com/News/Event/1425',
      thumbnail_url: 'https://cdn.example.com/sunday.png',
      notice_id: 1425,
      date: '2026-05-25T01:00:00+09:00',
      date_event_start: '2026-05-24T10:00:00+09:00',
      date_event_end: '2099-01-01T23:59:00+09:00',
    },
  ],
};

const SUNDAY_DETAIL_API = {
  title: '[썬데이 메이플] 테스트',
  contents: '<p>공지 내용</p><img src="https://cdn.example.com/sunday.png">',
  date: '2026-05-25T01:00:00+09:00',
};

test('runScheduledSyncJob: 넥슨 조회가 실패해도 1분 간격 재시도로 공지를 받아온다', async () => {
  const kv = createMockKv();
  let listCalls = 0;
  const fetchImpl = nexonFetchMock({
    list: () => {
      listCalls++;
      return listCalls < 3 ? new Response('err', { status: 503 }) : Response.json(SUNDAY_NOTICE_API);
    },
    detail: () => Response.json(SUNDAY_DETAIL_API),
  });

  const result = await runScheduledSyncJob({
    kv,
    apiKey: 'test-key',
    now: JOB_NOW,
    fetchImpl,
    retry: { attempts: 3, delayMs: 0 },
  });

  assert.equal(result.ok, true);
  assert.equal(result.scheduled.action, 'synced');
  assert.equal(listCalls, 3);
  const cached = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? 'null') as { notice?: SundayEventNotice } | null;
  assert.equal(cached?.notice?.imageUrl, 'https://cdn.example.com/sunday.png');
});

test('runScheduledSyncJob: 공지가 없으면 3회까지만 시도하고 마지막 결과를 유지한다', async () => {
  const kv = createMockKv();
  let listCalls = 0;
  const fetchImpl = nexonFetchMock({
    list: () => {
      listCalls++;
      return Response.json({ event_notice: [] });
    },
  });

  const result = await runScheduledSyncJob({
    kv,
    apiKey: 'test-key',
    now: JOB_NOW,
    fetchImpl,
    retry: { attempts: 3, delayMs: 0 },
  });

  assert.equal(listCalls, 3);
  assert.equal(result.ok, true);
  const cached = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? 'null') as { notice?: unknown } | null;
  assert.equal(cached?.notice, null);
});

test('runScheduledSyncJob: 이번 주 공지를 받아왔으면 일요일 종료 전까지 넥슨 조회를 멈춘다', async () => {
  const kv = createMockKv({
    [KV_CACHE_KEY]: {
      fetchedAt: new Date(JOB_NOW.getTime() - 3600_000).toISOString(),
      notice: sampleNotice(1425),
    },
    [KV_SYNC_STATE_KEY]: {
      dateKst: getKstDateString(JOB_NOW),
      status: 'success',
      attempts: 2,
      lastAttemptAt: JOB_NOW.toISOString(),
      lastSuccessAt: JOB_NOW.toISOString(),
      lastError: null,
    },
  });
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    throw new Error('공지가 진행 중이면 조회하면 안 됨');
  }) as typeof fetch;

  const result = await runScheduledSyncJob({
    kv,
    apiKey: 'test-key',
    now: JOB_NOW,
    fetchImpl,
    retry: { attempts: 3, delayMs: 0 },
  });

  assert.equal(calls, 0);
  assert.equal(result.ok, true);
  assert.equal(result.scheduled.action, 'skipped_active_notice');
  assert.equal(result.scheduled.attempts, 2);
  assert.equal(result.periodic.action, 'skipped_active_notice');
});

test('runScheduledSyncJob: 진행 중 공지에 이미지 크기가 없으면 이미지만 1회 조회해 캐시·아카이브에 덧붙인다 (본문·fetchedAt 유지)', async () => {
  const fetchedAt = new Date(JOB_NOW.getTime() - 3600_000).toISOString();
  const notice = {
    ...sampleNotice(1450),
    imageUrl: 'https://lwi.nexon.com/maplestory/2026/1217_sundaymaple/poster.png',
  };
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt, notice },
    'sunday:archive:v1:1450': { notice, archivedAt: fetchedAt, refreshedAt: fetchedAt },
  });
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  png.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  new DataView(png.buffer).setUint32(16, 876);
  new DataView(png.buffer).setUint32(20, 2339);
  let imageCalls = 0;
  let apiCalls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    if (String(input).startsWith('https://lwi.nexon.com/')) {
      imageCalls++;
      return new Response(png, { status: 200 });
    }
    apiCalls++;
    throw new Error('진행 중인 공지는 넥슨 API 를 조회하면 안 됨');
  }) as typeof fetch;

  const result = await runScheduledSyncJob({ kv, apiKey: 'test-key', now: JOB_NOW, fetchImpl });

  assert.equal(apiCalls, 0);
  assert.equal(imageCalls, 1);
  assert.equal(result.ok, true);
  assert.equal(result.scheduled.action, 'skipped_active_notice');
  const cached = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? 'null') as {
    fetchedAt: string;
    notice: SundayEventNotice;
  };
  assert.equal(cached.fetchedAt, fetchedAt);
  assert.equal(cached.notice.imageWidth, 876);
  assert.equal(cached.notice.imageHeight, 2339);
  assert.equal(cached.notice.contentsHtml, notice.contentsHtml);

  const archived = JSON.parse(kv.map.get('sunday:archive:v1:1450') ?? 'null') as {
    refreshedAt: string;
    notice: SundayEventNotice;
  };
  assert.equal(archived.refreshedAt, fetchedAt);
  assert.equal(archived.notice.imageWidth, 876);
  assert.equal(archived.notice.imageHeight, 2339);
  assert.equal(archived.notice.contentsHtml, notice.contentsHtml);

  // 크기가 이미 있으면 다시 조회하지 않는다
  await runScheduledSyncJob({ kv, apiKey: 'test-key', now: JOB_NOW, fetchImpl });
  assert.equal(imageCalls, 1);
  assert.equal(apiCalls, 0);
});

test('runScheduledSyncJob: 공지가 끝난 뒤에는 다시 넥슨 조회를 재개한다', async () => {
  const endedNotice = { ...sampleNotice(1424), dateEventEnd: '2020-01-01T23:59:00+09:00' };
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: '2020-01-01T00:00:00.000Z', notice: endedNotice },
  });
  let listCalls = 0;
  const fetchImpl = nexonFetchMock({
    list: () => {
      listCalls++;
      return Response.json({ event_notice: [] });
    },
  });

  const result = await runScheduledSyncJob({ kv, apiKey: 'test-key', now: JOB_NOW, fetchImpl });
  assert.equal(listCalls, 1);
  assert.equal(result.scheduled.action, 'synced');
});

test('runScheduledSyncJob: 요약이 진행 중이어도 사진 정보는 먼저 KV에 기록된다', async () => {
  const kv = createMockKv();
  let resolveGemini: ((res: Response) => void) | null = null;
  const fetchImpl = nexonFetchMock({
    list: () => Response.json(SUNDAY_NOTICE_API),
    detail: () => Response.json(SUNDAY_DETAIL_API),
    gemini: () =>
      new Promise<Response>((resolve) => {
        resolveGemini = resolve;
      }),
  });

  const jobPromise = runScheduledSyncJob({
    kv,
    apiKey: 'test-key',
    gemini: { apiKey: 'gemini-key' },
    now: JOB_NOW,
    fetchImpl,
  });

  // 요약 응답이 오기 전(대기 중)에도 공지/사진 정보는 기록되어 있어야 한다.
  for (let i = 0; i < 10 && !kv.map.has(KV_CACHE_KEY); i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const during = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? 'null') as
    | { notice?: SundayEventNotice; summaryPendingSince?: string }
    | null;
  assert.equal(during?.notice?.imageUrl, 'https://cdn.example.com/sunday.png');
  assert.ok(during?.summaryPendingSince, '요약이 끝나기 전에는 보류 표시가 있어야 함');

  for (let i = 0; i < 10 && !resolveGemini; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const resolve = resolveGemini as ((res: Response) => void) | null;
  assert.ok(resolve, '요약 요청이 시작되어야 함');
  resolve(
    Response.json({ output_text: JSON.stringify({ summary: '핵심 요약', highlights: ['보상'] }) })
  );

  const result = await jobPromise;
  assert.equal(result.ok, true);
  const after = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? 'null') as
    | { summaryPendingSince?: string }
    | null;
  assert.equal(after?.summaryPendingSince, undefined);
});

test('runScheduledSyncJob: 요약이 실패해도 사진 정보는 남고 다음 갱신을 위해 보류 표시를 유지한다', async () => {
  const kv = createMockKv();
  const fetchImpl = nexonFetchMock({
    list: () => Response.json(SUNDAY_NOTICE_API),
    detail: () => Response.json(SUNDAY_DETAIL_API),
    gemini: async () => new Response('err', { status: 500 }),
  });

  const result = await runScheduledSyncJob({
    kv,
    apiKey: 'test-key',
    gemini: { apiKey: 'gemini-key', retryDelayMs: 0 },
    now: JOB_NOW,
    fetchImpl,
  });

  assert.equal(result.ok, true);
  const cached = JSON.parse(kv.map.get(KV_CACHE_KEY) ?? 'null') as
    | { notice?: SundayEventNotice; summaryPendingSince?: string }
    | null;
  assert.equal(cached?.notice?.imageUrl, 'https://cdn.example.com/sunday.png');
  assert.ok(cached?.summaryPendingSince);
});

test('summarizeScheduledSyncFailure·buildScheduledSyncFailureMarkdown: 원인과 조치 힌트를 명확히 표시', () => {
  const failed = {
    ok: false,
    scheduled: {
      action: 'failed',
      attempts: 4,
      error: 'ai_summary_unavailable: gemini-4-hydrogen 요청 실패 (HTTP 503, 4회 시도): overloaded',
    },
    periodic: { action: 'skipped_after_scheduled' },
  };

  const summary = summarizeScheduledSyncFailure(failed);
  assert.match(summary, /예약 동기화 실패 \(시도 4회\)/);
  assert.match(summary, /ai_summary_unavailable: gemini-4-hydrogen 요청 실패 \(HTTP 503, 4회 시도\): overloaded/);

  const markdown = buildScheduledSyncFailureMarkdown(failed, JOB_NOW);
  assert.match(markdown, /^## ❌ Scheduled Sync 실패/);
  assert.match(markdown, /- 실행 시각: /);
  assert.match(markdown, /- 예약 동기화: 실패 — ai_summary_unavailable:/);
  assert.match(markdown, /- 주기 갱신: 예약 동기화 실패로 생략/);
  assert.match(markdown, /gemini_summary_\*/);

  const periodicFailed = {
    ok: false,
    scheduled: { action: 'skipped_success', attempts: 1 },
    periodic: { action: 'failed', error: 'Nexon API responded 500' },
  };
  assert.match(
    summarizeScheduledSyncFailure(periodicFailed),
    /^주기 갱신 실패: Nexon API responded 500$/
  );
  assert.match(
    buildScheduledSyncFailureMarkdown(periodicFailed, JOB_NOW),
    /- 주기 갱신: 실패 — Nexon API responded 500/
  );
});

test('reportActionFailure: Actions 오류 어노테이션과 GITHUB_STEP_SUMMARY 기록', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scheduled-sync-report-'));
  const summaryPath = join(dir, 'summary.md');
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    reportActionFailure({
      message: '예약 동기화 실패 (시도 4회): ai_summary_unavailable: HTTP 503',
      markdown: '## ❌ Scheduled Sync 실패\n\n- 테스트 요약\n',
      result: {
        scheduled: { action: 'failed', attempts: 4, error: 'ai_summary_unavailable: HTTP 503' },
        periodic: { action: 'skipped_after_scheduled' },
      },
      summaryPath,
    });

    const summaryFile = readFileSync(summaryPath, 'utf8');
    assert.match(summaryFile, /## ❌ Scheduled Sync 실패/);
    assert.match(summaryFile, /- 테스트 요약/);

    const payloadLine = logged.find((line) => line.startsWith('{"status":"error"'));
    assert.ok(payloadLine, '실패 JSON 로그가 있어야 함');
    const payload = JSON.parse(payloadLine) as {
      status: string;
      message: string;
      scheduled?: { action?: string; error?: string };
      periodic?: { action?: string };
    };
    assert.equal(payload.status, 'error');
    assert.match(payload.message, /예약 동기화 실패/);
    assert.equal(payload.scheduled?.action, 'failed');
    assert.equal(payload.periodic?.action, 'skipped_after_scheduled');
    assert.ok(
      logged.some((line) =>
        line.startsWith('::error title=Scheduled Sync 실패::예약 동기화 실패 (시도 4회)')
      ),
      'GitHub Actions 오류 어노테이션이 출력되어야 함'
    );
  } finally {
    console.error = originalError;
    rmSync(dir, { recursive: true, force: true });
  }
});
