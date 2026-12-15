import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
// @ts-expect-error 타입 선언이 없는 .mjs 스크립트를 그대로 임포트한다
import { createRemoteKvStore, runScheduledSyncJob } from '../scripts/scheduled-sync.mjs';
import { KV_CACHE_KEY, KV_SYNC_STATE_KEY } from '../worker/sync.ts';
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
  const state = JSON.parse(kv.map.get(KV_SYNC_STATE_KEY) ?? '{}') as { status?: string };
  assert.equal(state.status, 'failed');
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
      notice: sampleNotice(1425),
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
});
