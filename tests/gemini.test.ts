import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GEMINI_INTERACTIONS_URL,
  GEMINI_MODEL_CHAIN,
  GEMINI_OTHER_ERROR_RETRIES,
  GEMINI_RETRY_DELAY_MS,
  buildImageParts,
  geminiModelCandidates,
  isGeminiModelLimitResponse,
  mimeTypeForImageUrl,
  parseGeminiSummary,
  summarizeSundayNotice,
  summarizeSundayNoticeWithDiagnostics,
} from '../worker/gemini.ts';
import { extractFirstImageUrl, extractImageUrls } from '../worker/nexon.ts';
import type { EventNotice, SundayEventNotice } from '../worker/nexon.ts';
import {
  KV_LAST_NOTIFIED_KEY,
  buildSundayPushPayload,
  saveSubscription,
} from '../worker/push.ts';
import type { PushKvStore, VapidConfig } from '../worker/push.ts';
import { aiSummaryCacheKey, runScheduledSync, syncSundayEventToKv } from '../worker/sync.ts';
import type { CachedAiSummary } from '../worker/sync.ts';

const now = new Date('2026-05-25T10:00:00+09:00');
const day = 24 * 60 * 60 * 1000;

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

function sundayNotice(overrides: Partial<SundayEventNotice> = {}): SundayEventNotice {
  return {
    noticeId: 777,
    title: '[썬데이 메이플] 매주 일요일 특별한 혜택!',
    url: 'https://example.com/777',
    imageUrl: 'https://cdn.example.com/main.png',
    startAt: '2026-05-24 10:00',
    endAt: '2026-05-25 23:59',
    dateEventEnd: '2026-05-25T23:59:00+09:00',
    contentsHtml: '<img src="https://cdn.example.com/main.png">',
    ...overrides,
  };
}

// ---------- nexon.ts 이미지 추출 ----------

test('extractImageUrls: 전체 이미지 추출, 중복 제거, 잘못된 URL 제외', () => {
  const html =
    '<img src="https://a/1.png"><img src="https://a/1.png">' +
    "<img src='https://a/2.jpg?x=1&amp;y=2'><img src=\"javascript:alert(1)\"><p>텍스트</p>";
  assert.deepEqual(extractImageUrls(html), ['https://a/1.png', 'https://a/2.jpg?x=1&y=2']);
  assert.equal(extractFirstImageUrl(html), 'https://a/1.png');
  assert.deepEqual(extractImageUrls('<p>이미지 없음</p>'), []);
});

test('mimeTypeForImageUrl: 확장자 판정 (쿼리스트링 무시, 대소문자 무시)', () => {
  assert.equal(mimeTypeForImageUrl('https://cdn.example.com/a.PNG?v=1'), 'image/png');
  assert.equal(mimeTypeForImageUrl('https://cdn.example.com/a.jpg'), 'image/jpeg');
  assert.equal(mimeTypeForImageUrl('https://cdn.example.com/a.jpeg'), 'image/jpeg');
  assert.equal(mimeTypeForImageUrl('https://cdn.example.com/a.webp'), 'image/webp');
  assert.equal(mimeTypeForImageUrl('https://cdn.example.com/a.gif'), 'image/gif');
  assert.equal(mimeTypeForImageUrl('https://cdn.example.com/noext'), null);
  assert.equal(mimeTypeForImageUrl('https://cdn.example.com/a.txt'), null);
  assert.equal(mimeTypeForImageUrl('not a url'), null);
});

test('buildImageParts: 확장자 없음은 HEAD content-type으로 판정하고, 실패한 이미지는 제외', async () => {
  const headUrls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    headUrls.push(String(input));
    assert.equal(init?.method, 'HEAD');
    if (String(input).includes('detail')) {
      return new Response(null, { status: 200, headers: { 'content-type': 'image/jpeg; charset=binary' } });
    }
    return new Response(null, { status: 200, headers: { 'content-type': 'text/plain' } });
  }) as typeof fetch;

  const parts = await buildImageParts(
    [
      'https://cdn.example.com/main.png',
      'https://cdn.example.com/main.png',
      'https://cdn.example.com/detail',
      'https://cdn.example.com/readme.txt',
      'javascript:alert(1)',
    ],
    fetchImpl
  );
  assert.deepEqual(parts, [
    { type: 'image', uri: 'https://cdn.example.com/main.png', mime_type: 'image/png' },
    { type: 'image', uri: 'https://cdn.example.com/detail', mime_type: 'image/jpeg' },
  ]);
  assert.deepEqual(headUrls, ['https://cdn.example.com/detail', 'https://cdn.example.com/readme.txt']);
});

// ---------- gemini.ts 파싱 ----------

test('parseGeminiSummary: 검증 + 길이 클램프 + 앞뒤 잡음 JSON 폴백', () => {
  const summary = parseGeminiSummary(
    JSON.stringify({
      summary: '가'.repeat(400),
      highlights: Array.from({ length: 7 }, () => '나'.repeat(100)),
    })
  );
  assert.ok(summary);
  assert.equal(summary.summary.length, 300);
  assert.ok(summary.summary.endsWith('…'));
  assert.equal(summary.highlights.length, 5);
  assert.ok(summary.highlights.every((h) => h.length <= 80));

  assert.equal(parseGeminiSummary(''), null);
  assert.equal(parseGeminiSummary('{}'), null);
  assert.equal(parseGeminiSummary('{"summary":"  ","highlights":[]}'), null);
  assert.equal(parseGeminiSummary('not json'), null);
  assert.deepEqual(parseGeminiSummary('prefix {"summary":"코 인","highlights":["a"]} suffix'), {
    summary: '코 인',
    highlights: ['a'],
  });
});

// ---------- gemini.ts 호출 ----------

test('summarizeSundayNotice: Helium Interactions 요청 형식 + output_text 파싱', async () => {
  const captured: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(input), init });
    if (init?.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    return Response.json({
      output_text: JSON.stringify({
        summary: '일요일 접속 시 코인 100개와 경험치 쿠폰을 받을 수 있어요.',
        highlights: ['코인 100개 지급', '경험치 쿠폰 2장'],
      }),
    });
  }) as typeof fetch;

  const result = await summarizeSundayNotice({ apiKey: 'gemini-test-key' }, sundayNotice(), [
    'https://cdn.example.com/main.png',
    'https://cdn.example.com/detail',
  ], fetchImpl);

  assert.deepEqual(result, {
    summary: '일요일 접속 시 코인 100개와 경험치 쿠폰을 받을 수 있어요.',
    highlights: ['코인 100개 지급', '경험치 쿠폰 2장'],
    model: 'gemini-helium',
  });

  const post = captured.find((c) => c.init?.method !== 'HEAD');
  assert.ok(post);
  assert.equal(post.url, GEMINI_INTERACTIONS_URL);
  const headers = post.init?.headers as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'gemini-test-key');
  assert.equal(headers['Api-Revision'], '2026-05-20');

  const body = JSON.parse(String(post.init?.body)) as Record<string, unknown>;
  assert.equal(body.model, 'gemini-helium');
  assert.deepEqual(body.generation_config, { thinking_level: 'low' });
  const bodyText = JSON.stringify(body);
  assert.ok(!bodyText.includes('"temperature"'));
  assert.ok(!bodyText.includes('"top_p"'));
  assert.ok(!bodyText.includes('"top_k"'));

  const responseFormat = body.response_format as { schema: { required: string[] } };
  assert.deepEqual(responseFormat.schema.required, ['summary', 'highlights']);

  const input = body.input as Array<Record<string, unknown>>;
  assert.equal(input[0]?.type, 'text');
  assert.match(String(input[0]?.text), /썬데이 메이플/);
  assert.deepEqual(input.slice(1), [
    { type: 'image', uri: 'https://cdn.example.com/main.png', mime_type: 'image/png' },
    { type: 'image', uri: 'https://cdn.example.com/detail', mime_type: 'image/jpeg' },
  ]);
});

test('summarizeSundayNotice: output_text가 없으면 steps의 model_output 텍스트를 결합', async () => {
  const fetchImpl = (async () =>
    Response.json({
      status: 'completed',
      steps: [
        { type: 'thought', content: [{ type: 'text', text: 'IGNORED' }] },
        {
          type: 'model_output',
          content: [
            { type: 'text', text: '{"summary":"요약 문장",' },
            { type: 'text', text: '"highlights":["항목1"]}' },
          ],
        },
      ],
    })) as typeof fetch;

  const result = await summarizeSundayNotice(
    { apiKey: 'k' },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    fetchImpl
  );
  assert.deepEqual(result, { summary: '요약 문장', highlights: ['항목1'], model: 'gemini-helium' });
});

test('summarizeSundayNotice: 5xx 등 나머지 오류는 10초 간격 3회 재시도', async () => {
  assert.equal(GEMINI_RETRY_DELAY_MS, 10_000);
  assert.equal(GEMINI_OTHER_ERROR_RETRIES, 3);

  let calls503 = 0;
  const flaky503 = (async () => {
    calls503++;
    if (calls503 <= 3) return new Response('overloaded', { status: 503 });
    return Response.json({
      output_text: JSON.stringify({ summary: '재시도 성공 요약', highlights: ['항목'] }),
    });
  }) as typeof fetch;
  const recovered = await summarizeSundayNotice(
    { apiKey: 'k', retryDelayMs: 0 },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    flaky503
  );
  assert.deepEqual(recovered, {
    summary: '재시도 성공 요약',
    highlights: ['항목'],
    model: 'gemini-helium',
  });
  assert.equal(calls503, 4); // 최초 1회 + 재시도 3회

  let calls500 = 0;
  const always500 = (async () => {
    calls500++;
    return new Response('err', { status: 500 });
  }) as typeof fetch;
  assert.equal(
    await summarizeSundayNotice(
      { apiKey: 'k', retryDelayMs: 0 },
      sundayNotice(),
      ['https://cdn.example.com/main.png'],
      always500
    ),
    null
  );
  assert.equal(calls500, 16); // 모델 4개 × (최초 1회 + 재시도 3회)
});

test('summarizeSundayNotice: 모델이 503(high demand)로 계속 실패하면 재시도 뒤 다음 모델로 폴백', async () => {
  // 2026-12-19 운영: 첫 모델이 "currently experiencing high demand" 503 을 반복해
  // 같은 모델만 4회 시도하다 실패했고 다음 모델은 시도조차 하지 않아 푸시가 보류됐다.
  const requestedModels: string[] = [];
  const highDemand = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    requestedModels.push(body.model);
    if (body.model === 'gemini-helium') {
      return Response.json(
        {
          error: {
            message: 'gemini-helium is currently experiencing high demand, spikes in demand are usual for this model.',
          },
        },
        { status: 503 }
      );
    }
    return Response.json({
      output_text: JSON.stringify({ summary: '하이드로젠 모델 요약', highlights: ['혜택'] }),
    });
  }) as typeof fetch;

  const result = await summarizeSundayNotice(
    { apiKey: 'k', retryDelayMs: 0 },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    highDemand
  );
  assert.deepEqual(result, { summary: '하이드로젠 모델 요약', highlights: ['혜택'], model: 'gemini-4-hydrogen' });
  assert.deepEqual(requestedModels, [
    'gemini-helium',
    'gemini-helium',
    'gemini-helium',
    'gemini-helium',
    'gemini-4-hydrogen',
  ]);
});

test('isGeminiModelLimitResponse: 429/quota·RESOURCE_EXHAUSTED만 모델 한도 메시지로 판정', () => {
  assert.equal(isGeminiModelLimitResponse(429, ''), true);
  assert.equal(isGeminiModelLimitResponse(400, '{"error":{"status":"RESOURCE_EXHAUSTED"}}'), true);
  assert.equal(isGeminiModelLimitResponse(403, 'Quota exceeded for quota metric'), true);
  assert.equal(isGeminiModelLimitResponse(503, 'The model is overloaded. Please try again later.'), false);
  assert.equal(isGeminiModelLimitResponse(500, 'internal error'), false);
});

test('geminiModelCandidates: 기본 helium→4-hydrogen→3.8-flash→3.6-flash (무료 티어), GEMINI_MODEL 지정 시 그 모델부터', () => {
  const expected = ['gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'];
  assert.deepEqual([...GEMINI_MODEL_CHAIN], expected);
  assert.deepEqual(geminiModelCandidates(null), expected);
  assert.deepEqual(geminiModelCandidates({ apiKey: 'k', model: 'gemini-3.8-flash' }), [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
  ]);
  assert.deepEqual(geminiModelCandidates({ apiKey: 'k', model: 'gemini-3.6-flash' }), ['gemini-3.6-flash']);
  assert.deepEqual(geminiModelCandidates({ apiKey: 'k', model: 'custom-model' }), [
    'custom-model',
    ...expected,
  ]);
});

test('summarizeSundayNotice: 모델 한도 메시지는 다음 모델로 폴백', async () => {
  const requestedModels: string[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    requestedModels.push(body.model);
    if (body.model === 'gemini-helium') {
      return Response.json(
        {
          error: {
            code: 429,
            message: 'You exceeded your current quota, please check your plan and billing details.',
            status: 'RESOURCE_EXHAUSTED',
          },
        },
        { status: 429 }
      );
    }
    return Response.json({
      output_text: JSON.stringify({ summary: '하이드로젠 모델 요약', highlights: ['혜택'] }),
    });
  }) as typeof fetch;

  const result = await summarizeSundayNotice(
    { apiKey: 'k' },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    fetchImpl
  );
  assert.deepEqual(result, { summary: '하이드로젠 모델 요약', highlights: ['혜택'], model: 'gemini-4-hydrogen' });
  assert.deepEqual(requestedModels, ['gemini-helium', 'gemini-4-hydrogen']);
});

test('summarizeSundayNotice: 모든 모델이 한도 메시지면 null 반환', async () => {
  const requestedModels: string[] = [];
  const limited = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    requestedModels.push(body.model);
    return new Response('{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}', {
      status: 429,
    });
  }) as typeof fetch;

  assert.equal(
    await summarizeSundayNotice({ apiKey: 'k' }, sundayNotice(), ['https://cdn.example.com/main.png'], limited),
    null
  );
  assert.deepEqual(requestedModels, [
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
  ]);
});

test('summarizeSundayNoticeWithDiagnostics: 모든 모델 한도 소진 시 원인·시도 모델을 남긴다', async () => {
  const requestedModels: string[] = [];
  const limited = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    requestedModels.push(body.model);
    return new Response('{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}', {
      status: 429,
    });
  }) as typeof fetch;

  const outcome = await summarizeSundayNoticeWithDiagnostics(
    { apiKey: 'k' },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    limited
  );
  assert.equal(outcome.summary, null);
  assert.ok(outcome.failure);
  assert.equal(outcome.failure.code, 'model_limit_exhausted');
  assert.deepEqual(outcome.failure.modelsTried, [
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
  ]);
  assert.equal(outcome.failure.model, 'gemini-3.6-flash');
  assert.equal(outcome.failure.status, 429);
  assert.match(outcome.failure.message, /모든 Gemini 모델이 한도\/할당량 초과로 실패했습니다/);
  assert.match(outcome.failure.message, /gemini-3\.6-flash=429/);
  assert.equal(requestedModels.length, 4);
});

test('summarizeSundayNoticeWithDiagnostics: HTTP 503 반복 실패 시 모든 모델을 시도하고 마지막 모델·상태·시도 횟수를 남긴다', async () => {
  const always503 = (async () => new Response('overloaded', { status: 503 })) as typeof fetch;
  const outcome = await summarizeSundayNoticeWithDiagnostics(
    { apiKey: 'k', retryDelayMs: 0 },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    always503
  );
  assert.equal(outcome.summary, null);
  assert.equal(outcome.failure?.code, 'http_error');
  assert.equal(outcome.failure?.model, 'gemini-3.6-flash');
  assert.equal(outcome.failure?.status, 503);
  assert.equal(outcome.failure?.attempts, 4);
  assert.deepEqual(outcome.failure?.modelsTried, [
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
  ]);
  assert.match(
    outcome.failure?.message ?? '',
    /gemini-3\.6-flash 요청 실패 \(HTTP 503, 4회 시도\): overloaded \(시도한 모델: gemini-helium, gemini-4-hydrogen, gemini-3\.8-flash, gemini-3\.6-flash\)/
  );
});

test('summarizeSundayNoticeWithDiagnostics: 모델마다 실패 사유가 달라도 끝까지 시도하고 원인을 함께 적는다', async () => {
  // helium 한도(429) → 4-hydrogen 오류(503) → 3.8-flash/3.6-flash 한도(429)
  const mixedLimit = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    if (body.model === 'gemini-4-hydrogen') return new Response('overloaded', { status: 503 });
    return new Response('{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}', {
      status: 429,
    });
  }) as typeof fetch;

  const outcome = await summarizeSundayNoticeWithDiagnostics(
    { apiKey: 'k', retryDelayMs: 0 },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    mixedLimit
  );
  assert.equal(outcome.summary, null);
  assert.equal(outcome.failure?.code, 'model_limit_exhausted');
  assert.equal(outcome.failure?.model, 'gemini-3.6-flash');
  assert.equal(outcome.failure?.status, 429);
  assert.deepEqual(outcome.failure?.modelsTried, [
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
  ]);
  assert.match(
    outcome.failure?.message ?? '',
    /한도\/할당량 초과: gemini-helium=429, gemini-3\.8-flash=429, gemini-3\.6-flash=429/
  );
  assert.match(outcome.failure?.message ?? '', /오류: gemini-4-hydrogen\(http_error 503\)/);

  // 마지막 모델이 한도 외 오류(503)로 끝나도 앞선 한도(429) 이력을 함께 적는다 (순서 대칭성).
  const endingWith503 = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    if (body.model === 'gemini-3.6-flash') return new Response('overloaded', { status: 503 });
    return new Response('{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}', {
      status: 429,
    });
  }) as typeof fetch;

  const outcome2 = await summarizeSundayNoticeWithDiagnostics(
    { apiKey: 'k', retryDelayMs: 0 },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    endingWith503
  );
  assert.equal(outcome2.summary, null);
  assert.equal(outcome2.failure?.code, 'http_error');
  assert.equal(outcome2.failure?.model, 'gemini-3.6-flash');
  assert.equal(outcome2.failure?.status, 503);
  assert.match(
    outcome2.failure?.message ?? '',
    /한도\/할당량 초과: gemini-helium=429, gemini-4-hydrogen=429, gemini-3\.8-flash=429/
  );
  assert.match(outcome2.failure?.message ?? '', /오류: gemini-3\.6-flash\(http_error 503\)/);
});

test('summarizeSundayNoticeWithDiagnostics: 타임아웃은 timeout 원인과 시도 횟수를 남긴다', async () => {
  const hanging = (async (_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')));
    });
  }) as typeof fetch;
  const outcome = await summarizeSundayNoticeWithDiagnostics(
    { apiKey: 'k', fetchTimeoutMs: 20, retryDelayMs: 0 },
    sundayNotice(),
    ['https://cdn.example.com/main.png'],
    hanging
  );
  assert.equal(outcome.summary, null);
  assert.equal(outcome.failure?.code, 'timeout');
  assert.equal(outcome.failure?.attempts, 4);
  assert.match(outcome.failure?.message ?? '', /요청 타임아웃 \(4회 시도\)/);
});

test('summarizeSundayNoticeWithDiagnostics: 401/403 인증·권한 오류는 재시도·폴백 없이 즉시 실패한다', async () => {
  for (const status of [401, 403]) {
    const requestedModels: string[] = [];
    const authFail = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requestedModels.push(body.model);
      return new Response('API key not valid', { status });
    }) as typeof fetch;

    const outcome = await summarizeSundayNoticeWithDiagnostics(
      { apiKey: 'bad-key', retryDelayMs: 0 },
      sundayNotice(),
      ['https://cdn.example.com/main.png'],
      authFail
    );
    assert.equal(outcome.summary, null);
    assert.equal(outcome.failure?.code, 'http_error');
    assert.equal(outcome.failure?.status, status);
    assert.equal(outcome.failure?.attempts, 1);
    assert.deepEqual(requestedModels, ['gemini-helium']);
  }
});

test('summarizeSundayNotice: 400/404 등 비재시도 4xx는 모델별 재시도 없이 즉시 다음 모델로 폴백한다', async () => {
  for (const status of [400, 404]) {
    const requestedModels: string[] = [];
    const clientFail = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requestedModels.push(body.model);
      return new Response('bad request or model not found', { status });
    }) as typeof fetch;

    const outcome = await summarizeSundayNoticeWithDiagnostics(
      { apiKey: 'k', retryDelayMs: 0 },
      sundayNotice(),
      ['https://cdn.example.com/main.png'],
      clientFail
    );
    assert.equal(outcome.summary, null);
    assert.equal(outcome.failure?.code, 'http_error');
    assert.equal(outcome.failure?.status, status);
    assert.equal(outcome.failure?.attempts, 1);
    assert.deepEqual(requestedModels, [
      'gemini-helium',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.6-flash',
    ]);
  }
});

test('summarizeSundayNotice: 실패 케이스 모두 null 반환 (던지지 않음)', async () => {
  const notice = sundayNotice();
  const png = ['https://cdn.example.com/main.png'];

  // 키 없음 / 빈 키: fetch 호출 없이 null
  let calls = 0;
  const countingFetch = (async () => {
    calls++;
    return Response.json({});
  }) as typeof fetch;
  assert.equal(await summarizeSundayNotice(null, notice, png, countingFetch), null);
  assert.equal(await summarizeSundayNotice({ apiKey: '   ' }, notice, png, countingFetch), null);
  assert.equal(calls, 0);

  // 이미지 없음: fetch 호출 없이 null
  assert.equal(await summarizeSundayNotice({ apiKey: 'k' }, notice, [], countingFetch), null);
  assert.equal(calls, 0);

  // HTTP 500
  const serverError = (async () => new Response('err', { status: 500 })) as typeof fetch;
  assert.equal(
    await summarizeSundayNotice({ apiKey: 'k', retryDelayMs: 0 }, notice, png, serverError),
    null
  );

  // 잘못된 JSON 응답
  const badJson = (async () => Response.json({ output_text: 'not json' })) as typeof fetch;
  assert.equal(
    await summarizeSundayNotice({ apiKey: 'k', retryDelayMs: 0 }, notice, png, badJson),
    null
  );

  // fetch 자체가 던짐
  const throwing = (async () => {
    throw new Error('network down');
  }) as typeof fetch;
  assert.equal(
    await summarizeSundayNotice({ apiKey: 'k', retryDelayMs: 0 }, notice, png, throwing),
    null
  );

  // 타임아웃
  const hanging = (async (_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }) as typeof fetch;
  assert.equal(
    await summarizeSundayNotice(
      { apiKey: 'k', fetchTimeoutMs: 20, retryDelayMs: 0 },
      notice,
      png,
      hanging
    ),
    null
  );
});

// ---------- push.ts 본문 조합 ----------

test('buildSundayPushPayload: 요약 유무에 따른 body 조합', () => {
  const notice = sundayNotice();
  const fallback = '새로운 썬데이 메이플 이벤트가 도착했어요!';

  assert.equal(buildSundayPushPayload(notice).body, fallback);
  assert.equal(buildSundayPushPayload(notice, null).body, fallback);
  assert.equal(buildSundayPushPayload(notice, '   ').body, fallback);
  assert.equal(buildSundayPushPayload(notice, '  코인 100개 지급  ').body, '코인 100개 지급');
  assert.equal(buildSundayPushPayload(notice).image, notice.imageUrl);
  assert.equal(buildSundayPushPayload(notice).title, '5월 24일(일) 썬데이 메이플');
  assert.equal('icon' in buildSundayPushPayload(notice), false);
  assert.equal('badge' in buildSundayPushPayload(notice), false);
});

// ---------- sync.ts 통합 ----------

const nexonNotice: EventNotice = {
  title: '[썬데이 메이플] 매주 일요일 특별한 혜택!',
  url: 'https://example.com/777',
  thumbnail_url: 'https://cdn.example.com/thumb-777.png',
  notice_id: 777,
  date: new Date(now.getTime() - day).toISOString(),
  date_event_start: new Date(now.getTime() - day).toISOString(),
  date_event_end: new Date(now.getTime() + day).toISOString(),
};

const DETAIL_CONTENTS =
  '<p>안내</p><img src="https://cdn.example.com/main.png"><img src="https://cdn.example.com/detail">';

interface RoutingState {
  geminiCalls: number;
  pushCalls: number;
  headCalls: number;
  geminiStatus: number;
  pushStatusQueue: number[];
}

function createRoutingFetch(state: RoutingState): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      state.geminiCalls++;
      if (state.geminiStatus !== 200) return new Response('err', { status: state.geminiStatus });
      return Response.json({
        output_text: JSON.stringify({
          summary: '일요일 접속 시 코인 100개를 받을 수 있어요.',
          highlights: ['코인 100개 지급'],
        }),
      });
    }
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) return Response.json({ contents: DETAIL_CONTENTS });
      return Response.json({ event_notice: [nexonNotice] });
    }
    if (init?.method === 'HEAD') {
      state.headCalls++;
      return new Response(null, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    state.pushCalls++;
    const status = state.pushStatusQueue.shift() ?? 201;
    return new Response(null, { status });
  }) as typeof fetch;
}

test('syncSundayEventToKv(Gemini): 요약 생성→캐시 저장, 푸시 실패 후 재시도시 캐시 재사용', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);
  const state: RoutingState = { geminiCalls: 0, pushCalls: 0, headCalls: 0, geminiStatus: 200, pushStatusQueue: [500, 201] };
  const fetchImpl = createRoutingFetch(state);
  const options = { vapid, gemini: { apiKey: 'gemini-test-key' } };

  const r1 = await syncSundayEventToKv(kv, 'nexon-k', now, fetchImpl, options);
  assert.equal(r1.notice?.noticeId, 777);
  assert.equal(state.geminiCalls, 1);
  assert.equal(state.pushCalls, 1);

  const cached = await kv.get<CachedAiSummary>(aiSummaryCacheKey(777), 'json');
  assert.equal(cached?.summary, '일요일 접속 시 코인 100개를 받을 수 있어요.');
  assert.equal(cached?.imageUrl, 'https://cdn.example.com/main.png');
  assert.equal(cached?.model, 'gemini-helium');

  // 푸시 실패(500)라 last-notified가 남지 않았고, 재시도해도 Gemini는 다시 부르지 않음
  const r2 = await syncSundayEventToKv(kv, 'nexon-k', new Date(now.getTime() + 60_000), fetchImpl, options);
  assert.equal(r2.notice?.noticeId, 777);
  assert.equal(state.geminiCalls, 1);
  assert.equal(state.pushCalls, 2);
  assert.ok((await kv.get(KV_LAST_NOTIFIED_KEY, 'json')) !== null);
});

test('syncSundayEventToKv(Gemini): 이미 알린 공지여도 OG용 요약은 생성하고 푸시는 보내지 않음', async () => {
  const kv = createMockKv({
    [KV_LAST_NOTIFIED_KEY]: {
      noticeId: 777,
      imageUrl: 'https://cdn.example.com/main.png',
      notifiedAt: now.toISOString(),
    },
  });
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);
  const state: RoutingState = { geminiCalls: 0, pushCalls: 0, headCalls: 0, geminiStatus: 200, pushStatusQueue: [] };

  await syncSundayEventToKv(kv, 'nexon-k', now, createRoutingFetch(state), {
    vapid,
    gemini: { apiKey: 'gemini-test-key' },
  });
  assert.equal(state.geminiCalls, 1);
  assert.equal(state.pushCalls, 0);
  assert.ok((await kv.get<CachedAiSummary>(aiSummaryCacheKey(777), 'json'))?.summary);
});

test('syncSundayEventToKv(Gemini): 푸시 설정이 없어도 넥슨 수신 시점에 AI 요약 생성·캐시', async () => {
  const kv = createMockKv();
  const state: RoutingState = { geminiCalls: 0, pushCalls: 0, headCalls: 0, geminiStatus: 200, pushStatusQueue: [] };

  await syncSundayEventToKv(kv, 'nexon-k', now, createRoutingFetch(state), {
    gemini: { apiKey: 'gemini-test-key' },
  });
  assert.equal(state.geminiCalls, 1);
  assert.equal(state.pushCalls, 0);
  assert.ok((await kv.get<CachedAiSummary>(aiSummaryCacheKey(777), 'json'))?.summary);
});

test('syncSundayEventToKv(Gemini): 모든 모델이 500이면 각 4회씩 시도 뒤 동기화는 완료하되 푸시는 보류 (요약 전 발송 금지)', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);
  const state: RoutingState = { geminiCalls: 0, pushCalls: 0, headCalls: 0, geminiStatus: 500, pushStatusQueue: [201] };

  const result = await syncSundayEventToKv(kv, 'nexon-k', now, createRoutingFetch(state), {
    vapid,
    gemini: { apiKey: 'gemini-test-key', retryDelayMs: 0 },
  });
  assert.equal(result.notice?.noticeId, 777);
  assert.equal(state.geminiCalls, 16); // 모델 4개 × (최초 1회 + 10초 간격 재시도 3회)
  assert.equal(state.pushCalls, 0);
  assert.equal(await kv.get(aiSummaryCacheKey(777), 'json'), null);
  assert.equal(await kv.get(KV_LAST_NOTIFIED_KEY, 'json'), null);
});

test('runScheduledSync(Gemini): 요약 실패 시 실패 처리 후 다음 시도에서 요약 확보해 발송', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);
  const state: RoutingState = { geminiCalls: 0, pushCalls: 0, headCalls: 0, geminiStatus: 500, pushStatusQueue: [201] };
  const fetchImpl = createRoutingFetch(state);
  const options = { vapid, gemini: { apiKey: 'gemini-test-key', retryDelayMs: 0 } };

  const r1 = await runScheduledSync(kv, 'nexon-k', now, fetchImpl, options);
  assert.equal(r1.action, 'failed');
  assert.ok('error' in r1);
  assert.equal(r1.attempts, 1);
  assert.match(
    r1.error,
    /^ai_summary_unavailable: gemini-3\.6-flash 요청 실패 \(HTTP 500, 4회 시도\): err \(시도한 모델: gemini-helium, gemini-4-hydrogen, gemini-3\.8-flash, gemini-3\.6-flash\)/
  );
  assert.equal(state.geminiCalls, 16);
  assert.equal(state.pushCalls, 0);
  assert.equal(await kv.get(aiSummaryCacheKey(777), 'json'), null);

  state.geminiStatus = 200;
  const r2 = await runScheduledSync(kv, 'nexon-k', new Date(now.getTime() + 60_000), fetchImpl, options);
  assert.deepEqual(r2, { action: 'synced', attempts: 2 });
  assert.equal(state.geminiCalls, 17);
  assert.equal(state.pushCalls, 1);
  assert.ok((await kv.get<CachedAiSummary>(aiSummaryCacheKey(777), 'json'))?.summary);
  assert.ok((await kv.get(KV_LAST_NOTIFIED_KEY, 'json')) !== null);
});

test('syncSundayEventToKv(Gemini): 모델 한도 폴백 시 캐시에 실제 사용한 모델을 기록', async () => {
  const kv = createMockKv();
  const requestedModels: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      const body = JSON.parse(String(init?.body)) as { model: string };
      requestedModels.push(body.model);
      if (body.model === 'gemini-helium') {
        return new Response('{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}', { status: 429 });
      }
      return Response.json({
        output_text: JSON.stringify({ summary: '하이드로젠 폴백 요약', highlights: ['혜택'] }),
      });
    }
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) return Response.json({ contents: DETAIL_CONTENTS });
      return Response.json({ event_notice: [nexonNotice] });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  await syncSundayEventToKv(kv, 'nexon-k', now, fetchImpl, {
    gemini: { apiKey: 'gemini-test-key' },
  });
  assert.deepEqual(requestedModels, ['gemini-helium', 'gemini-4-hydrogen']);
  const cached = await kv.get<CachedAiSummary>(aiSummaryCacheKey(777), 'json');
  assert.equal(cached?.summary, '하이드로젠 폴백 요약');
  assert.equal(cached?.model, 'gemini-4-hydrogen');
});

test('syncSundayEventToKv(Gemini): 첫 모델이 503(high demand)로 실패하면 다음 모델 요약으로 푸시를 보낸다', async () => {
  const kv = createMockKv();
  const vapid = await generateTestVapid();
  await saveSubscription(kv, sampleSub, now);
  const state: RoutingState = { geminiCalls: 0, pushCalls: 0, headCalls: 0, geminiStatus: 200, pushStatusQueue: [] };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      const body = JSON.parse(String(init?.body)) as { model: string };
      state.geminiCalls++;
      if (body.model === 'gemini-helium') {
        return Response.json(
          { error: { message: 'gemini-helium is currently experiencing high demand' } },
          { status: 503 }
        );
      }
      return Response.json({
        output_text: JSON.stringify({ summary: '하이드로젠 폴백 요약', highlights: ['혜택'] }),
      });
    }
    if (url.includes('open.api.nexon.com')) {
      if (url.includes('/detail')) return Response.json({ contents: DETAIL_CONTENTS });
      return Response.json({ event_notice: [nexonNotice] });
    }
    if (init?.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    state.pushCalls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;

  const result = await syncSundayEventToKv(kv, 'nexon-k', now, fetchImpl, {
    vapid,
    gemini: { apiKey: 'gemini-test-key', retryDelayMs: 0 },
  });
  assert.equal(result.summary, '하이드로젠 폴백 요약');
  assert.equal(state.geminiCalls, 5); // helium 최초 1회 + 재시도 3회, 4-hydrogen 1회
  assert.equal(state.pushCalls, 1);
  assert.equal((await kv.get<CachedAiSummary>(aiSummaryCacheKey(777), 'json'))?.model, 'gemini-4-hydrogen');
  assert.ok((await kv.get(KV_LAST_NOTIFIED_KEY, 'json')) !== null);
});
