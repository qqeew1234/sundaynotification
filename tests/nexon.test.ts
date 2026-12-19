import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyParserSanitizer,
  extractFirstImageUrl,
  extractWebNoticeContents,
  extractWebNoticeModifyTime,
  extractWebNoticeTitle,
  fetchSundayEvent,
  filterSundayEvents,
  formatKstDateTime,
  getKstDateString,
  pickLatestSundayEvent,
  sanitizeNoticeHtml,
  sanitizeUrl,
} from '../worker/nexon.ts';
import type { EventNotice, SundayEventApiResponse, SundayEventNotice } from '../worker/nexon.ts';
import { isProbeableImageUrl, parseImageDimensions, probeImageDimensions } from '../worker/image-size.ts';
import {
  KV_LAST_NOTIFIED_KEY,
  PUSH_SUB_PREFIX,
  notifySubscribersIfNewImage,
  saveSubscription,
  validatePushSubscription,
} from '../worker/push.ts';
import type { PushKvStore, VapidConfig } from '../worker/push.ts';
import {
  KV_CACHE_KEY,
  isKstFriday,
  readCachedAiSummary,
  runPeriodicRefresh,
  runScheduledSync,
  syncSundayEventToKv,
  toApiResponse,
} from '../worker/sync.ts';
import type { CachedSundayEvent } from '../worker/sync.ts';
import {
  findPendingNoticeChange,
  markNoticeChangeDispatched,
  noticeChanges,
  noticeHash,
  saveNoticeChange,
  NOTICE_CHANGE_PREFIX,
} from '../worker/change.ts';

const now = new Date('2026-05-25T01:00:00+09:00');
const day = 24 * 60 * 60 * 1000;
const iso = (offset: number) => new Date(now.getTime() + offset).toISOString();

function notice(id: number, title: string, startOffset: number, endOffset: number): EventNotice {
  return {
    title,
    url: `https://example.com/${id}`,
    thumbnail_url: `https://cdn.example.com/thumb-${id}.png`,
    notice_id: id,
    date: iso(startOffset),
    date_event_start: iso(startOffset),
    date_event_end: iso(endOffset),
  };
}

function createMockKv(initial: Record<string, unknown> = {}): PushKvStore {
  const map = new Map<string, string>(
    Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)])
  );
  return {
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
    async list(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? '';
      const keys = Array.from(map.keys())
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

async function generateTestVapid(): Promise<VapidConfig> {
  const kp = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const pubRaw = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url');
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return {
    subject: 'mailto:test@example.com',
    publicKey: pubRaw,
    privateKey: jwk.d ?? '',
  };
}

const sampleSub = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-123456',
  keys: {
    p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  },
};

const notices = [
  notice(1, '[썬데이 메이플] 매주 일요일 특별한 혜택!', -2 * day, -60_000),
  notice(2, '[썬데이 메이플] 매주 일요일 특별한 혜택!', -day, day),
  notice(3, '일요일의 특별 혜택 이벤트', -2 * day, day),
  notice(4, '평일 메가 버닝 이벤트', -day, 5 * day),
];

test('썬데이/일요일 필터링과 만료 제외', () => {
  const filtered = filterSundayEvents(notices, now);
  assert.deepEqual(
    filtered.map((n) => n.notice_id).sort(),
    [2, 3]
  );
});

test('가장 최근 시작한 이벤트 선택', () => {
  assert.equal(pickLatestSundayEvent(notices, now)?.notice_id, 2);
  assert.equal(pickLatestSundayEvent([], now), null);
});

test('공지 변경 감지: 제목·본문·이미지 필드를 각각 판별하고 이력을 저장', async () => {
  const previous: SundayEventNotice = {
    noticeId: 900,
    title: '이전 제목',
    url: 'https://example.com/900',
    imageUrl: 'https://cdn.example.com/old.png',
    startAt: '2026-05-24 10:00',
    endAt: '2026-05-24 23:59',
    dateEventEnd: '2026-05-24T23:59:00+09:00',
    contentsHtml: '<p>이전 내용</p>',
  };
  const current = {
    ...previous,
    title: '새 제목',
    imageUrl: 'https://cdn.example.com/new.png',
    contentsHtml: '<p>새 내용</p>',
  };

  assert.deepEqual(await noticeChanges(previous, current), ['title', 'contentsHtml', 'imageUrl']);
  assert.notEqual(await noticeHash(previous), await noticeHash(current));

  const kv = createMockKv();
  const change = await saveNoticeChange(kv, previous, current, now);
  assert.deepEqual(change?.changedFields, ['title', 'contentsHtml', 'imageUrl']);

  const keys = await kv.list({ prefix: NOTICE_CHANGE_PREFIX });
  assert.equal(keys.keys.length, 1);
});

test('공지 변경 이력: pending 조회와 발송 완료 표시', async () => {
  const previous: SundayEventNotice = {
    noticeId: 901,
    title: '이전 제목',
    url: 'https://example.com/901',
    imageUrl: 'https://cdn.example.com/old.png',
    startAt: '2026-05-24 10:00',
    endAt: '2026-05-24 23:59',
    dateEventEnd: '2026-05-24T23:59:00+09:00',
    contentsHtml: '<p>이전 내용</p>',
  };
  const current = { ...previous, contentsHtml: '<p>수정 내용</p>' };
  const kv = createMockKv();
  const change = await saveNoticeChange(kv, previous, current, now);
  assert.ok(change);

  const pending = await findPendingNoticeChange(kv, 901, change.currentHash);
  assert.equal(pending?.currentHash, change.currentHash);

  await markNoticeChangeDispatched(kv, pending!);
  assert.equal(await findPendingNoticeChange(kv, 901, change.currentHash), null);
});

test('runPeriodicRefresh: 오래된 캐시는 수정본으로 갱신하고 수정 푸시를 1회 발송, 신선하면 건너뜀', async () => {
  const previousNotice: SundayEventNotice = {
    noticeId: 2,
    title: notices[1].title,
    url: 'https://example.com/2',
    imageUrl: 'https://cdn.example.com/old.png',
    startAt: '2026-05-24 01:00',
    endAt: '2026-05-26 01:00',
    dateEventEnd: iso(day),
    contentsHtml: '<p>이전 본문</p><img src="https://cdn.example.com/old.png">',
  };
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: new Date(now.getTime() - 3600_000).toISOString(), notice: previousNotice },
  });
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);

  let nexonCalls = 0;
  let pushCalls = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      nexonCalls++;
      if (url.includes('/detail')) {
        return Response.json({
          contents: '<p>수정된 본문</p><img src="https://cdn.example.com/modified.png">',
        });
      }
      return Response.json({ event_notice: [notices[1]] });
    }
    pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const r1 = await runPeriodicRefresh(kv, 'k', now, mockFetch, { vapid });
  assert.deepEqual(r1, { action: 'refreshed' });
  const cached = await kv.get<CachedSundayEvent>(KV_CACHE_KEY, 'json');
  assert.ok(cached?.notice?.contentsHtml.includes('수정된 본문'));
  assert.equal(cached?.notice?.imageUrl, 'https://cdn.example.com/modified.png');
  assert.equal(pushCalls, 1);

  const changes = await kv.list({ prefix: `${NOTICE_CHANGE_PREFIX}2:` });
  assert.equal(changes.keys.length, 1);
  const record = await kv.get<{ pushDispatched: boolean }>(changes.keys[0].name, 'json');
  assert.equal(record?.pushDispatched, true);

  const callsAfterRefresh = nexonCalls;
  const r2 = await runPeriodicRefresh(kv, 'k', new Date(now.getTime() + 60_000), mockFetch, { vapid });
  assert.deepEqual(r2, { action: 'skipped_fresh' });
  assert.equal(nexonCalls, callsAfterRefresh);
  assert.equal(pushCalls, 1);
});

test('KST 날짜/시간 포맷', () => {
  assert.equal(formatKstDateTime('2026-05-24T15:00:00+00:00'), '2026-05-25 00:00');
  assert.equal(formatKstDateTime('2026-05-24T10:00:00+09:00'), '2026-05-24 10:00');
  assert.equal(getKstDateString(new Date('2026-05-24T15:00:00Z')), '2026-05-25');
});

test('URL 프로토콜 검증 및 본문 이미지 추출', () => {
  assert.equal(sanitizeUrl('https://maplestory.nexon.com/News/Event/1'), 'https://maplestory.nexon.com/News/Event/1');
  assert.equal(sanitizeUrl('javascript:alert(1)'), '');
  assert.equal(
    extractFirstImageUrl('<p>안내</p><img src="https://file.nexon.com/maple/sunday.png?a=1&amp;b=2" />'),
    'https://file.nexon.com/maple/sunday.png?a=1&b=2'
  );
  assert.equal(extractFirstImageUrl('<img src="javascript:alert(1)"><img src="https://cdn.nexon.com/ok.png">'), 'https://cdn.nexon.com/ok.png');
  assert.equal(extractFirstImageUrl('<p>텍스트만 있음</p>'), '');
});

test('강화된 HTML sanitize', () => {
  const out = sanitizeNoticeHtml(
    '<p>hi</p><script>alert(1)</script><svg onload=alert(1)></svg><base href="https://evil.test"><img src="https://a/b.png" onerror="x()"><iframe srcdoc="<script>1</script>"></iframe><a href=javascript:alert(1)>l</a>'
  );
  assert.ok(out.includes('<p>hi</p>'));
  assert.ok(out.includes('<img src="https://a/b.png"'));
  assert.ok(!out.includes('<script'));
  assert.ok(!out.includes('<svg'));
  assert.ok(!out.includes('<base'));
  assert.ok(!out.includes('<iframe'));
  assert.ok(!out.includes('onerror'));
  assert.ok(!out.includes('onload'));
  assert.ok(!out.includes('javascript:'));

  const out2 = sanitizeNoticeHtml(
    '<img src="https://a/b.png" srcset="javascript:alert(1) 1x"><p style="width: expression(alert(1))">x</p><p style="color: red">y</p><a ping="https://evil.test/track" href="https://ok.test">l</a>'
  );
  assert.ok(!out2.includes('srcset="javascript:'));
  assert.ok(!out2.includes('expression('));
  assert.ok(out2.includes('style="color: red"'));
  assert.ok(!out2.includes('ping='));
  assert.ok(out2.includes('href="https://ok.test"'));

  const out3 = sanitizeNoticeHtml('<html><head></head><body><div>본문</div></body></html>');
  assert.equal(out3, '<div>본문</div>');
});

test('본문 이미지 로딩 정책: 첫 이미지 fetchpriority, 이후 lazy + decoding (자체 닫힘 태그 포함)', () => {
  const out = sanitizeNoticeHtml(
    '<img src="https://a/1.png" /><img src="https://a/2.png" loading="eager"><img src="https://a/3.png">'
  );
  assert.ok(out.includes('<img src="https://a/1.png" fetchpriority="high" decoding="async" />'));
  assert.ok(out.includes('<img src="https://a/2.png" loading="eager" decoding="async">'));
  assert.ok(out.includes('<img src="https://a/3.png" loading="lazy" decoding="async">'));
});

test('fetchSundayEvent: 본문 이미지 추출 및 썸네일 폴백', async () => {
  const mock = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.equal((init?.headers as Record<string, string>)['x-nxopen-api-key'], 'k');
    if (url.includes('/detail')) {
      return Response.json({ contents: '<p>본문</p><img src="https://cdn.example.com/detail-2.png">' });
    }
    return Response.json({ event_notice: notices });
  }) as typeof fetch;

  const result = await fetchSundayEvent('k', now, mock);
  assert.equal(result.status, 'ok');
  assert.equal(result.notice?.noticeId, 2);
  assert.equal(result.notice?.imageUrl, 'https://cdn.example.com/detail-2.png');

  const fallbackMock = (async (input: string | URL | Request) => {
    if (String(input).includes('/detail')) {
      return Response.json({ contents: '<p>이미지 없는 본문</p>' });
    }
    return Response.json({ event_notice: notices });
  }) as typeof fetch;

  const fallbackRes = await fetchSundayEvent('k', now, fallbackMock);
  assert.equal(fallbackRes.notice?.imageUrl, 'https://cdn.example.com/thumb-2.png');
});

test('toApiResponse: 만료된 캐시 공지 자동 숨김', () => {
  const cached: CachedSundayEvent = {
    fetchedAt: '2026-05-24T01:00:00.000Z',
    notice: {
      noticeId: 2,
      title: '[썬데이 메이플]',
      url: 'https://example.com/2',
      imageUrl: 'https://cdn.example.com/2.png',
      startAt: '2026-05-24 00:00',
      endAt: '2026-05-25 00:00',
      dateEventEnd: '2026-05-25T00:00:00+09:00',
      contentsHtml: '<p>내용</p>',
    },
  };
  assert.ok(toApiResponse(cached, new Date('2026-05-24T23:59:59+09:00')).notice !== null);
  assert.equal(toApiResponse(cached, new Date('2026-05-25T00:00:00+09:00')).notice, null);
});

test('validatePushSubscription 검증', () => {
  assert.ok(validatePushSubscription(sampleSub) !== null);
  assert.equal(validatePushSubscription({ ...sampleSub, endpoint: 'http://insecure.example/push' }), null);
  assert.equal(validatePushSubscription({ ...sampleSub, endpoint: 'https://localhost/push' }), null);
  assert.equal(validatePushSubscription({ endpoint: sampleSub.endpoint, keys: { p256dh: 'bad', auth: 'bad' } }), null);
});

// ---------- 대표 이미지 크기 조회 (러너 전용) ----------

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

test('parseImageDimensions: PNG·GIF·JPEG·WebP(VP8/VP8L/VP8X) 헤더에서 가로·세로를 읽는다', () => {
  assert.deepEqual(parseImageDimensions(pngHeader(876, 2339)), { width: 876, height: 2339 });
  assert.deepEqual(parseImageDimensions(pngHeader(1, 1)), { width: 1, height: 1 });
  assert.equal(parseImageDimensions(pngHeader(0, 10)), null); // 0 크기는 받지 않는다

  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x03, 0x58, 0x02, 0, 0, 0, 0]);
  assert.deepEqual(parseImageDimensions(gif), { width: 800, height: 600 });

  // JPEG: APP0·DQT 세그먼트 뒤 SOF0 (높이 0x0923=2339 가 먼저, 너비 0x036C=876 이 나중)
  const jpeg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xdb, 0x00, 0x05, 0, 0, 0,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x09, 0x23, 0x03, 0x6c, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  assert.deepEqual(parseImageDimensions(jpeg), { width: 876, height: 2339 });

  const riff = (kind: string, payload: number[]) => {
    const bytes = new Uint8Array(20 + payload.length);
    bytes.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    for (let i = 0; i < 4; i++) bytes[12 + i] = kind.charCodeAt(i);
    bytes.set(payload, 20);
    return bytes;
  };
  // VP8(손실): 프레임 태그 3바이트 + 시작 코드 9D 01 2A + 너비·높이(14비트 리틀엔디안)
  const vp8 = riff('VP8 ', [0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x6c, 0x03, 0x23, 0x09, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseImageDimensions(vp8), { width: 876, height: 2339 });
  // VP8L(무손실): 시그니처 0x2F 뒤 14비트 (너비-1=0x36B, 높이-1=0x922)
  const vp8l = riff('VP8L', [0x2f, 0x6b, 0x83, 0x48, 0x02, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseImageDimensions(vp8l), { width: 876, height: 2339 });
  // VP8X(확장): 플래그 1바이트 + 예약 3바이트 + 너비-1, 높이-1 (24비트 리틀엔디안)
  const vp8x = riff('VP8X', [0, 0, 0, 0, 0x6b, 0x03, 0x00, 0x22, 0x09, 0x00, 0, 0, 0, 0, 0]);
  assert.deepEqual(parseImageDimensions(vp8x), { width: 876, height: 2339 });

  assert.equal(parseImageDimensions(new Uint8Array([1, 2, 3, 4])), null);
  assert.equal(parseImageDimensions(new Uint8Array(0)), null);
});

test('probeImageDimensions: 넥슨 CDN https 주소만 Range 로 앞 64KB 조회, 그 외 주소는 조회하지 않는다', async () => {
  assert.equal(isProbeableImageUrl('https://lwi.nexon.com/a.png'), true);
  assert.equal(isProbeableImageUrl('https://nexon.com/a.png'), true);
  assert.equal(isProbeableImageUrl('http://lwi.nexon.com/a.png'), false);
  assert.equal(isProbeableImageUrl('https://lwi.nexon.com.evil.example/a.png'), false);
  assert.equal(isProbeableImageUrl('https://cdn.example.com/a.png'), false);
  assert.equal(isProbeableImageUrl('not a url'), false);

  const calls: Array<{ url: string; range: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), range: new Headers(init?.headers).get('range') });
    return new Response(pngHeader(876, 2339), { status: 206 });
  }) as typeof fetch;

  assert.deepEqual(await probeImageDimensions('https://lwi.nexon.com/poster.png', fetchImpl), {
    width: 876,
    height: 2339,
  });
  assert.deepEqual(calls, [{ url: 'https://lwi.nexon.com/poster.png', range: 'bytes=0-65535' }]);

  // 조회 대상이 아닌 주소는 fetch 자체를 하지 않는다
  calls.length = 0;
  assert.equal(await probeImageDimensions('https://evil.example/a.png', fetchImpl), null);
  assert.equal(calls.length, 0);

  // 실패 응답·알 수 없는 형식·예외는 null (던지지 않는다)
  assert.equal(
    await probeImageDimensions(
      'https://lwi.nexon.com/x',
      (async () => new Response(null, { status: 404 })) as typeof fetch
    ),
    null
  );
  assert.equal(
    await probeImageDimensions('https://lwi.nexon.com/x', (async () => new Response('junk')) as typeof fetch),
    null
  );
  assert.equal(
    await probeImageDimensions(
      'https://lwi.nexon.com/x',
      (async () => {
        throw new Error('boom');
      }) as typeof fetch
    ),
    null
  );
});

test('fetchSundayEvent: probeImage 옵션을 켠 러너는 대표 이미지 크기를 공지에 싣는다 (기본은 이미지를 조회하지 않음)', async () => {
  const detailHtml = '<p>본문</p><img src="https://lwi.nexon.com/maplestory/poster.png" alt="포스터">';
  let imageCalls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/notice-event/detail')) return Response.json({ contents: detailHtml });
    if (url.includes('open.api.nexon.com')) {
      return Response.json({ event_notice: [notice(7, '[썬데이 메이플] 이번 주', -day, day)] });
    }
    if (url === 'https://lwi.nexon.com/maplestory/poster.png') {
      imageCalls++;
      assert.equal(new Headers(init?.headers).get('range'), 'bytes=0-65535');
      return new Response(pngHeader(876, 2339), { status: 206 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const probed: SundayEventApiResponse = await fetchSundayEvent('key', now, fetchImpl, false, {
    probeImage: true,
  });
  assert.equal(imageCalls, 1);
  assert.equal(probed.notice?.imageWidth, 876);
  assert.equal(probed.notice?.imageHeight, 2339);
  // 크기는 별도 필드로만 담는다 — 본문(contentsHtml)은 건드리지 않으므로 수정 감지에 영향이 없다
  assert.equal(probed.notice?.contentsHtml, sanitizeNoticeHtml(detailHtml));

  const plain: SundayEventApiResponse = await fetchSundayEvent('key', now, fetchImpl);
  assert.equal(imageCalls, 1);
  assert.equal(plain.notice?.imageWidth, undefined);
  assert.equal(plain.notice?.contentsHtml, probed.notice?.contentsHtml);
});

// ---------- 파서 기반 새니타이즈 적용 규칙 (러너 전용) ----------

test('applyParserSanitizer: 처음 저장하는 공지와 이미 정리된 공지에만 적용, 기존 정규식 필터본은 그대로 둔다', () => {
  const marker = (html: string) => `${html}<!--parser-->`;
  const base: SundayEventNotice = {
    noticeId: 7,
    title: '제목',
    url: 'https://example.com/7',
    imageUrl: '',
    startAt: '2026-05-24 10:00',
    endAt: '2026-05-24 23:59',
    dateEventEnd: '2099-01-01T23:59:00+09:00',
    contentsHtml: '<p>본문</p>',
  };

  // 처음 저장하는 공지(이전 캐시 없음)
  const fresh = applyParserSanitizer(base, null, marker);
  assert.equal(fresh.contentsHtml, '<p>본문</p><!--parser-->');
  assert.equal(fresh.htmlSanitized, true);
  // 다른 공지에서 넘어온 경우도 새 공지다
  assert.equal(applyParserSanitizer(base, { noticeId: 6 }, marker).htmlSanitized, true);
  // 이미 파서로 정리된 공지는 다시 정리한다
  assert.equal(applyParserSanitizer(base, { noticeId: 7, htmlSanitized: true }, marker).htmlSanitized, true);

  // 정규식 필터본으로 저장돼 있던 같은 공지에는 뒤늦게 적용하지 않는다
  // (본문이 달라져 수정으로 오감지되고, 구독자에게 내용이 같은 수정 푸시가 나가는 것을 막는다)
  const legacy = applyParserSanitizer(base, { noticeId: 7 }, marker);
  assert.equal(legacy, base);
  assert.equal(legacy.htmlSanitized, undefined);
  // 새니타이저가 없으면 아무것도 하지 않는다
  assert.equal(applyParserSanitizer(base, null, undefined), base);
  // 빈 결과·예외는 정규식 필터본으로 폴백한다
  assert.equal(applyParserSanitizer(base, null, () => ''), base);
  assert.equal(
    applyParserSanitizer(base, null, () => {
      throw new Error('boom');
    }),
    base
  );
});

test('notifySubscribersIfNewImage: 암호화 푸시 발송, 중복 방지 및 410 만료 구독 정리', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);
  await saveSubscription(
    kv,
    { ...sampleSub, endpoint: 'https://fcm.googleapis.com/fcm/send/gone-token-123456' },
    now
  );

  const sentRequests: Array<{ url: string; headers: Headers; bodyLen: number }> = [];
  const pushFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const bodyBytes = init?.body as Uint8Array;
    sentRequests.push({
      url,
      headers: new Headers(init?.headers),
      bodyLen: bodyBytes.byteLength,
    });
    if (url.includes('gone-token')) return new Response(null, { status: 410 });
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const activeNotice: SundayEventNotice = {
    noticeId: 2,
    title: '[썬데이 메이플] 테스트',
    url: 'https://example.com/2',
    imageUrl: 'https://cdn.example.com/sunday-2.png',
    startAt: '2026-05-24 00:00',
    endAt: '2026-05-26 00:00',
    dateEventEnd: '2026-05-26T00:00:00+09:00',
    contentsHtml: '<img src="https://cdn.example.com/sunday-2.png">',
  };

  const r1 = await notifySubscribersIfNewImage(kv, vapid, activeNotice, now, pushFetch);
  assert.deepEqual(r1, { action: 'dispatched', sent: 1, failed: 0, removed: 1 });
  assert.equal(sentRequests.length, 2);
  assert.equal(sentRequests[0]?.headers.get('content-encoding'), 'aes128gcm');
  assert.ok(sentRequests[0]?.headers.get('authorization')?.startsWith('vapid '));
  assert.ok((sentRequests[0]?.bodyLen ?? 0) > 0);

  // 만료(410) 구독 삭제 확인
  const remaining = await kv.list({ prefix: PUSH_SUB_PREFIX });
  assert.equal(remaining.keys.length, 1);

  // 동일 공지+이미지 중복 발송 차단 확인
  const r2 = await notifySubscribersIfNewImage(kv, vapid, activeNotice, now, pushFetch);
  assert.deepEqual(r2, { action: 'skipped_already_notified', sent: 0, failed: 0, removed: 0 });
  assert.ok((await kv.get(KV_LAST_NOTIFIED_KEY, 'json')) !== null);
});

test('notifySubscribersIfNewImage: 발송 fetch 타임아웃 시 failed 로 집계하고 멈추지 않음', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);

  const hangingFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }) as typeof fetch;

  const activeNotice: SundayEventNotice = {
    noticeId: 3,
    title: '[썬데이 메이플] 타임아웃 테스트',
    url: 'https://example.com/3',
    imageUrl: 'https://cdn.example.com/sunday-3.png',
    startAt: '2026-05-24 00:00',
    endAt: '2026-05-26 00:00',
    dateEventEnd: '2026-05-26T00:00:00+09:00',
    contentsHtml: '<img src="https://cdn.example.com/sunday-3.png">',
  };

  const result = await notifySubscribersIfNewImage(kv, vapid, activeNotice, now, hangingFetch, 20);
  assert.deepEqual(result, { action: 'dispatched', sent: 0, failed: 1, removed: 0 });
});

test('notifySubscribersIfNewImage: 구독자 0명이면 발송 완료로 표시하지 않아 이후 구독도 받을 수 있음', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  const activeNotice: SundayEventNotice = {
    noticeId: 4,
    title: '[썬데이 메이플] 구독자 없음 테스트',
    url: 'https://example.com/4',
    imageUrl: 'https://cdn.example.com/sunday-4.png',
    startAt: '2026-05-24 00:00',
    endAt: '2026-05-26 00:00',
    dateEventEnd: '2026-05-26T00:00:00+09:00',
    contentsHtml: '<img src="https://cdn.example.com/sunday-4.png">',
  };

  const noFetch = (async () => {
    throw new Error('no subscribers: fetch must not be called');
  }) as typeof fetch;
  const r1 = await notifySubscribersIfNewImage(kv, vapid, activeNotice, now, noFetch);
  assert.deepEqual(r1, { action: 'dispatched', sent: 0, failed: 0, removed: 0 });
  assert.equal(await kv.get(KV_LAST_NOTIFIED_KEY, 'json'), null);

  await saveSubscription(kv, sampleSub, now);
  const okFetch = (async () => new Response(null, { status: 201 })) as typeof fetch;
  const r2 = await notifySubscribersIfNewImage(kv, vapid, activeNotice, now, okFetch);
  assert.deepEqual(r2, { action: 'dispatched', sent: 1, failed: 0, removed: 0 });
  assert.ok((await kv.get(KV_LAST_NOTIFIED_KEY, 'json')) !== null);
});

test('runScheduledSync: 상세 이미지 조회 실패 시 1분 후 재시도 후 즉시 푸시 발송', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);

  let detailAttempt = 0;
  let pushCalls = 0;

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) {
        detailAttempt++;
        if (detailAttempt === 1) return new Response('err', { status: 500 });
        return Response.json({ contents: '<img src="https://cdn.example.com/sunday-live.png">' });
      }
      return Response.json({ event_notice: notices });
    }
    pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const r1 = await runScheduledSync(kv, 'k', new Date('2026-05-25T10:00:00+09:00'), mockFetch, { vapid });
  assert.equal(r1.action, 'failed');
  assert.ok('error' in r1);
  assert.equal(r1.attempts, 1);
  assert.match(r1.error, /Nexon API responded 500/);
  assert.equal(pushCalls, 0);

  const r2 = await runScheduledSync(kv, 'k', new Date('2026-05-25T10:01:00+09:00'), mockFetch, { vapid });
  assert.deepEqual(r2, { action: 'synced', attempts: 2 });
  assert.equal(pushCalls, 1);
  assert.equal((await kv.get<CachedSundayEvent>(KV_CACHE_KEY, 'json'))?.notice?.imageUrl, 'https://cdn.example.com/sunday-live.png');
});

test('runScheduledSync: 10:00 KST 성공 시 10:01 재시도 생략 & 4회 실패 후 중단', async () => {
  const kv = createMockKv();
  const okFetch = (async () => Response.json({ event_notice: [] })) as typeof fetch;

  assert.deepEqual(
    await runScheduledSync(kv, 'k', new Date('2026-05-25T10:00:00+09:00'), okFetch),
    { action: 'synced', attempts: 1 }
  );
  assert.deepEqual(
    await runScheduledSync(kv, 'k', new Date('2026-05-25T10:01:00+09:00'), okFetch),
    { action: 'skipped_success', attempts: 1 }
  );

  const kvFail = createMockKv();
  const failFetch = (async () => new Response('err', { status: 500 })) as typeof fetch;
  for (let i = 0; i < 4; i++) {
    const result = await runScheduledSync(
      kvFail,
      'k',
      new Date(`2026-05-25T10:0${i}:00+09:00`),
      failFetch
    );
    assert.equal(result.action, 'failed');
    assert.ok('error' in result);
    assert.equal(result.attempts, i + 1);
    assert.match(result.error, /Nexon API responded 500/);
  }
  assert.deepEqual(
    await runScheduledSync(kvFail, 'k', new Date('2026-05-25T10:04:00+09:00'), failFetch),
    { action: 'skipped_exhausted', attempts: 4 }
  );
});

test('runScheduledSync: 금요일 공지 지연 시 대기 후 공지·이미지 수신 즉시 푸시 발송', async () => {
  const friday1000 = new Date('2026-11-27T10:00:00+09:00');
  assert.equal(isKstFriday(friday1000), true);
  assert.equal(isKstFriday(new Date('2026-11-26T10:00:00+09:00')), false);

  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, friday1000);

  let step = 0;
  let pushCalls = 0;
  const delayedNotice: EventNotice = {
    title: '썬데이 메이플',
    url: 'https://maplestory.nexon.com/News/Event/1421',
    thumbnail_url: 'https://cdn.example.com/thumb-1421.png',
    notice_id: 1421,
    date: '2026-11-27T10:00+09:00',
    date_event_start: '2026-11-29T10:00+09:00',
    date_event_end: '2026-11-29T23:59+09:00',
  };

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      if (step < 3) {
        return Response.json({ event_notice: [] });
      }
      if (url.includes('/detail')) {
        return Response.json({ contents: '<img src="https://lwi.nexon.com/sunday.png">' });
      }
      return Response.json({ event_notice: [delayedNotice] });
    }
    if (url.includes('maplestory.nexon.com')) {
      // 웹 본문 확인 요청은 푸시 발송으로 세지 않는다 (본문 없음 → API 폴백).
      return new Response('<html></html>', { status: 200 });
    }
    pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  step = 1;
  assert.deepEqual(
    await runScheduledSync(kv, 'k', new Date('2026-11-27T10:00:00+09:00'), mockFetch, { vapid }),
    { action: 'waiting_notice', attempts: 1 }
  );
  step = 2;
  assert.deepEqual(
    await runScheduledSync(kv, 'k', new Date('2026-11-27T10:01:00+09:00'), mockFetch, { vapid }),
    { action: 'waiting_notice', attempts: 2 }
  );
  assert.equal(pushCalls, 0);

  step = 3;
  assert.deepEqual(
    await runScheduledSync(kv, 'k', new Date('2026-11-27T10:02:00+09:00'), mockFetch, { vapid }),
    { action: 'synced', attempts: 3 }
  );
  assert.equal(pushCalls, 1);

  step = 4;
  assert.deepEqual(
    await runScheduledSync(kv, 'k', new Date('2026-11-27T10:03:00+09:00'), mockFetch, { vapid }),
    { action: 'skipped_success', attempts: 3 }
  );
  assert.equal(pushCalls, 1);
});

function webNoticeHtml(title: string, contentsHtml: string): string {
  return [
    '<html><body>',
    `<p class="qs_title"><img src="https://ssl.nexon.com/title.png" alt="" /><span><em class="modify_common withoutTooltip" data-modifytime="2026-12-12 19:00">수정</em> ${title}</span></p>`,
    `<div class="qs_text"><div class="new_board_con">${contentsHtml}</div></div>`,
    '<div>뒤에 오는 내용</div></body></html>',
  ].join('');
}

test('extractWebNoticeContents/Title: 중첩 div 본문을 균형 있게 추출하고 수정 배지는 제목에서 제거', () => {
  const html = webNoticeHtml(
    '썬데이 메이플',
    '<style>.b_srch{opacity:0}</style><div class="gen_container"><div><img src="https://lwi.nexon.com/new.png"></div><p>본문</p></div>'
  );
  const contents = extractWebNoticeContents(html);
  assert.ok(contents?.includes('gen_container'));
  assert.ok(contents?.includes('본문'));
  assert.ok(!contents?.includes('뒤에 오는 내용'));
  assert.equal(extractWebNoticeTitle(html), '썬데이 메이플');
  assert.equal(extractWebNoticeModifyTime(html), '2026-12-12 19:00');
  assert.equal(extractWebNoticeContents('<html><body>없음</body></html>'), null);
});

test('fetchSundayEvent: API 상세는 구본이어도 웹 수정본이 있으면 웹 본문·이미지·제목을 우선', async () => {
  const webNotice: EventNotice = {
    title: '썬데이 메이플',
    url: 'https://maplestory.nexon.com/News/Event/1425',
    thumbnail_url: 'https://cdn.example.com/thumb-1425.png',
    notice_id: 1425,
    date: iso(-day),
    date_event_start: iso(-60_000),
    date_event_end: iso(day),
  };
  const mock = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('maplestory.nexon.com')) {
      return new Response(
        webNoticeHtml(
          '썬데이 메이플 수정 제목',
          '<div class="gen_container"><img src="https://lwi.nexon.com/modified.png"><p>웹 수정본 큐브 내용</p></div>'
        ),
        { headers: { 'Content-Type': 'text/html' } }
      );
    }
    if (url.includes('/detail')) {
      return Response.json({
        contents: '<div class="gen_container"><img src="https://lwi.nexon.com/old.png"><p>SELECTION 티저</p></div>',
      });
    }
    return Response.json({ event_notice: [webNotice] });
  }) as typeof fetch;

  const result = await fetchSundayEvent('k', now, mock);
  assert.equal(result.notice?.noticeId, 1425);
  assert.equal(result.notice?.title, '썬데이 메이플 수정 제목');
  assert.equal(result.notice?.imageUrl, 'https://lwi.nexon.com/modified.png');
  assert.ok(result.notice?.contentsHtml.includes('웹 수정본 큐브 내용'));
  assert.ok(!result.notice?.contentsHtml.includes('old.png'));
});

test('fetchSundayEvent: 웹 본문 조회 실패 시 API 본문으로 폴백', async () => {
  const webNotice: EventNotice = {
    title: '썬데이 메이플',
    url: 'https://maplestory.nexon.com/News/Event/1425',
    thumbnail_url: 'https://cdn.example.com/thumb-1425.png',
    notice_id: 1425,
    date: iso(-day),
    date_event_start: iso(-60_000),
    date_event_end: iso(day),
  };
  const mock = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('maplestory.nexon.com')) return new Response('err', { status: 500 });
    if (url.includes('/detail')) {
      return Response.json({ contents: '<img src="https://cdn.example.com/detail.png">' });
    }
    return Response.json({ event_notice: [webNotice] });
  }) as typeof fetch;

  const result = await fetchSundayEvent('k', now, mock);
  assert.equal(result.notice?.imageUrl, 'https://cdn.example.com/detail.png');
});

test('runPeriodicRefresh: API는 구본이어도 웹 수정본을 감지해 캐시 갱신·수정 푸시 1회 발송', async () => {
  const previousNotice: SundayEventNotice = {
    noticeId: 1425,
    title: '썬데이 메이플',
    url: 'https://maplestory.nexon.com/News/Event/1425',
    imageUrl: 'https://lwi.nexon.com/old.png',
    startAt: '2026-05-24 01:00',
    endAt: '2026-05-26 01:00',
    dateEventEnd: iso(day),
    contentsHtml: '<p>이전 본문</p><img src="https://lwi.nexon.com/old.png">',
  };
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: new Date(now.getTime() - 3600_000).toISOString(), notice: previousNotice },
  });
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);

  let pushCalls = 0;
  const listNotice: EventNotice = {
    title: '썬데이 메이플',
    url: 'https://maplestory.nexon.com/News/Event/1425',
    thumbnail_url: 'https://cdn.example.com/thumb-1425.png',
    notice_id: 1425,
    date: iso(-day),
    date_event_start: iso(-60_000),
    date_event_end: iso(day),
  };
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('maplestory.nexon.com')) {
      return new Response(
        webNoticeHtml(
          '썬데이 메이플',
          '<div class="gen_container"><img src="https://lwi.nexon.com/modified.png"><p>웹 수정본 본문</p></div>'
        ),
        { headers: { 'Content-Type': 'text/html' } }
      );
    }
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) {
        // API는 아직 구본을 반환하는 상황.
        return Response.json({ contents: previousNotice.contentsHtml });
      }
      return Response.json({ event_notice: [listNotice] });
    }
    pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const r1 = await runPeriodicRefresh(kv, 'k', now, mockFetch, { vapid });
  assert.deepEqual(r1, { action: 'refreshed' });
  const cached = await kv.get<CachedSundayEvent>(KV_CACHE_KEY, 'json');
  assert.ok(cached?.notice?.contentsHtml.includes('웹 수정본 본문'));
  assert.equal(cached?.notice?.imageUrl, 'https://lwi.nexon.com/modified.png');
  assert.equal(pushCalls, 1);

  const changes = await kv.list({ prefix: `${NOTICE_CHANGE_PREFIX}1425:` });
  assert.equal(changes.keys.length, 1);
  const record = await kv.get<{ pushDispatched: boolean }>(changes.keys[0].name, 'json');
  assert.equal(record?.pushDispatched, true);
});

test('fetchSundayEvent: 웹 수정 시각이 API date보다 오래되면 웹이 달라도 API 본문·제목을 우선', async () => {
  const listNotice: EventNotice = {
    title: '썬데이 메이플 API 제목',
    url: 'https://maplestory.nexon.com/News/Event/1425',
    thumbnail_url: 'https://cdn.example.com/thumb-1425.png',
    notice_id: 1425,
    date: '2026-12-13T10:00+09:00',
    date_event_start: iso(-60_000),
    date_event_end: iso(day),
  };
  const mock = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('maplestory.nexon.com')) {
      return new Response(
        webNoticeHtml(
          '썬데이 메이플 웹 제목',
          '<div class="gen_container"><img src="https://lwi.nexon.com/web-old.png"><p>웹 구버전 본문 내용입니다</p></div>'
        ),
        { headers: { 'Content-Type': 'text/html' } }
      );
    }
    if (url.includes('/detail')) {
      return Response.json({
        title: '썬데이 메이플 API 제목',
        date: '2026-12-13T10:00+09:00',
        contents: '<div class="gen_container"><img src="https://lwi.nexon.com/api-new.png"><p>API 최신 본문 내용입니다</p></div>',
      });
    }
    return Response.json({ event_notice: [listNotice] });
  }) as typeof fetch;

  const result = await fetchSundayEvent('k', now, mock);
  assert.equal(result.notice?.title, '썬데이 메이플 API 제목');
  assert.equal(result.notice?.imageUrl, 'https://lwi.nexon.com/api-new.png');
  assert.ok(result.notice?.contentsHtml.includes('API 최신 본문'));
});

test('fetchSundayEvent: 웹 본문이 의미 없는 짧은 추출이면 API 본문으로 폴백', async () => {
  const listNotice: EventNotice = {
    title: '썬데이 메이플',
    url: 'https://maplestory.nexon.com/News/Event/1425',
    thumbnail_url: 'https://cdn.example.com/thumb-1425.png',
    notice_id: 1425,
    date: iso(-day),
    date_event_start: iso(-60_000),
    date_event_end: iso(day),
  };
  const mock = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('maplestory.nexon.com')) {
      return new Response(webNoticeHtml('썬데이 메이플', '<p>짧</p>'), {
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (url.includes('/detail')) {
      return Response.json({ contents: '<img src="https://cdn.example.com/detail.png"><p>정상적인 길이의 API 본문 내용</p>' });
    }
    return Response.json({ event_notice: [listNotice] });
  }) as typeof fetch;

  const result = await fetchSundayEvent('k', now, mock);
  assert.equal(result.notice?.imageUrl, 'https://cdn.example.com/detail.png');
  assert.ok(result.notice?.contentsHtml.includes('정상적인 길이의 API 본문'));
});

test('runPeriodicRefresh: Gemini 실패 시 summaryPending으로 남기고 본문이 신선해도 복구·푸시 1회', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);

  let geminiPhase: 'fail' | 'ok' = 'fail';
  let geminiCalls = 0;
  let pushCalls = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      geminiCalls++;
      if (geminiPhase === 'fail') return new Response('overloaded', { status: 503 });
      return Response.json({
        output_text: JSON.stringify({ summary: '복구된 요약 문장', highlights: ['혜택 항목'] }),
      });
    }
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) {
        return Response.json({
          contents: '<p>본문 내용입니다</p><img src="https://cdn.example.com/sunday.png">',
        });
      }
      return Response.json({ event_notice: [notices[1]] });
    }
    pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  const gemini = { apiKey: 'gk', retryDelayMs: 0 };

  const r1 = await runPeriodicRefresh(kv, 'k', now, mockFetch, { vapid, gemini });
  assert.equal(r1.action, 'failed');
  assert.ok('error' in r1);
  assert.match(
    r1.error,
    /^ai_summary_unavailable: gemini-3\.6-flash 요청 실패 \(HTTP 503, 4회 시도\): overloaded \(시도한 모델: gemini-helium, gemini-4-hydrogen, gemini-3\.8-flash, gemini-3\.6-flash\)/
  );
  assert.equal(pushCalls, 0);
  const pendingCache = await kv.get<CachedSundayEvent>(KV_CACHE_KEY, 'json');
  assert.equal(pendingCache?.notice?.imageUrl, 'https://cdn.example.com/sunday.png');
  assert.equal(pendingCache?.summaryPendingSince, now.toISOString());

  geminiPhase = 'ok';
  const r2 = await runPeriodicRefresh(kv, 'k', new Date(now.getTime() + 60_000), mockFetch, { vapid, gemini });
  assert.deepEqual(r2, { action: 'refreshed' });
  assert.equal(pushCalls, 1);
  const recoveredCache = await kv.get<CachedSundayEvent>(KV_CACHE_KEY, 'json');
  assert.equal(recoveredCache?.summaryPendingSince, undefined);
  const summary = recoveredCache?.notice
    ? await readCachedAiSummary(kv, recoveredCache.notice)
    : null;
  assert.equal(summary?.summary, '복구된 요약 문장');

  const geminiCallsAfterRecovery = geminiCalls;
  const r3 = await runPeriodicRefresh(kv, 'k', new Date(now.getTime() + 120_000), mockFetch, { vapid, gemini });
  assert.deepEqual(r3, { action: 'skipped_fresh' });
  assert.equal(geminiCalls, geminiCallsAfterRecovery);
  assert.equal(pushCalls, 1);
});

test('runPeriodicRefresh: 동시 호출은 singleflight로 합쳐져 Nexon 조회·푸시가 1회만 실행', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);

  let listCalls = 0;
  let pushCalls = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) {
        return Response.json({ contents: '<img src="https://cdn.example.com/sunday.png">' });
      }
      listCalls++;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Response.json({ event_notice: [notices[1]] });
    }
    pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const [r1, r2] = await Promise.all([
    runPeriodicRefresh(kv, 'k', now, mockFetch, { vapid }),
    runPeriodicRefresh(kv, 'k', now, mockFetch, { vapid }),
  ]);
  assert.deepEqual(r1, { action: 'refreshed' });
  assert.deepEqual(r2, { action: 'refreshed' });
  assert.equal(listCalls, 1);
  assert.equal(pushCalls, 1);
});

test('extractWebNoticeModifyTime: qs_title이 없으면 하단 다른 공지의 data-modifytime으로 오염되지 않음', () => {
  const html = [
    '<html><body>',
    '<div class="new_board_con"><p>본문 내용</p></div>',
    '<ul class="other_events"><li><em class="modify_common" data-modifytime="2026-11-19 10:00">수정</em> VIP 사우나</li></ul>',
    '</body></html>',
  ].join('');
  assert.equal(extractWebNoticeModifyTime(html), null);
});

test('runPeriodicRefresh: 이미 발송한 공지의 본문만 수정(이미지 동일) 시 요약 실패하면 수정 푸시를 보류하고 복구 후 1회 발송', async () => {
  const sameImage = 'https://cdn.example.com/same-sunday.png';
  const previousNotice: SundayEventNotice = {
    noticeId: 2,
    title: '썬데이 메이플 - 2주차',
    url: 'https://example.com/2',
    imageUrl: sameImage,
    startAt: '2026-05-24 01:00',
    endAt: '2026-05-26 01:00',
    dateEventEnd: iso(day),
    contentsHtml: `<p>이전 본문</p><img src="${sameImage}" fetchpriority="high" decoding="async">`,
  };
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: new Date(now.getTime() - 3600_000).toISOString(), notice: previousNotice },
    [KV_LAST_NOTIFIED_KEY]: {
      noticeId: 2,
      imageUrl: sameImage,
      notifiedAt: new Date(now.getTime() - 7200_000).toISOString(),
    },
  });
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);

  let geminiPhase: 'fail' | 'ok' = 'fail';
  let pushCalls = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      if (geminiPhase === 'fail') return new Response('overloaded', { status: 500 });
      return Response.json({
        output_text: JSON.stringify({ summary: '수정된 혜택 요약', highlights: ['수정 항목'] }),
      });
    }
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) {
        return Response.json({
          contents: `<p>수정된 본문</p><img src="${sameImage}">`,
        });
      }
      return Response.json({ event_notice: [notices[1]] });
    }
    pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const gemini = { apiKey: 'gk', retryDelayMs: 0 };
  const r1 = await runPeriodicRefresh(kv, 'k', now, mockFetch, { vapid, gemini });
  assert.equal(r1.action, 'failed');
  assert.ok('error' in r1);
  assert.match(
    r1.error,
    /^ai_summary_unavailable: gemini-3\.6-flash 요청 실패 \(HTTP 500, 4회 시도\): overloaded \(시도한 모델: gemini-helium, gemini-4-hydrogen, gemini-3\.8-flash, gemini-3\.6-flash\)/
  );
  assert.equal(pushCalls, 0);

  geminiPhase = 'ok';
  const r2 = await runPeriodicRefresh(kv, 'k', new Date(now.getTime() + 60_000), mockFetch, { vapid, gemini });
  assert.deepEqual(r2, { action: 'refreshed' });
  assert.equal(pushCalls, 1);

  const r3 = await runPeriodicRefresh(kv, 'k', new Date(now.getTime() + 3600_000), mockFetch, { vapid, gemini });
  assert.deepEqual(r3, { action: 'refreshed' });
  assert.equal(pushCalls, 1);
});

test('syncSundayEventToKv: 이미지가 없는 공지는 Gemini 설정 시에도 summaryPendingSince를 남기지 않음', async () => {
  const kv = createMockKv();
  const noImageNotice: EventNotice = {
    title: '썬데이 텍스트 공지',
    url: 'https://example.com/text-only',
    notice_id: 99,
    date: iso(-day),
    date_event_start: iso(-60_000),
    date_event_end: iso(day),
  };
  let geminiCalls = 0;
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      geminiCalls++;
      return new Response('err', { status: 500 });
    }
    if (url.includes('/detail')) {
      return Response.json({ contents: '<p>이미지가 없는 텍스트 공지입니다.</p>' });
    }
    return Response.json({ event_notice: [noImageNotice] });
  }) as typeof fetch;

  await syncSundayEventToKv(kv, 'k', now, mockFetch, { gemini: { apiKey: 'gk' } });
  const cached = await kv.get<CachedSundayEvent>(KV_CACHE_KEY, 'json');
  assert.equal(cached?.notice?.noticeId, 99);
  assert.equal(cached?.summaryPendingSince, undefined);
  assert.equal(geminiCalls, 0);
});
