import { buildPushPayload } from '@block65/webcrypto-web-push';
import { parseYmd } from './date-format.ts';
import type { SundayEventNotice } from './nexon.ts';
import { SITE_ORIGIN } from './seo.ts';

export const PUSH_SUB_PREFIX = 'push:sub:';
export const KV_LAST_NOTIFIED_KEY = 'sunday:push:last-notified:v1';
export const KV_LAST_UPDATED_NOTIFIED_PREFIX = 'sunday:push:last-updated-notified:v1:';
export const PUSH_SUB_TTL_SECONDS = 60 * 60 * 24 * 365;
export const BATCH_SIZE = 20;
export const PUSH_FETCH_TIMEOUT_MS = 10_000;

const BASE64URL_RE = /^[A-Za-z0-9_-]{16,200}$/;

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface StoredPushSubscription extends PushSubscriptionInput {
  createdAt: string;
  updatedAt: string;
}

export interface LastNotifiedState {
  noticeId: number;
  imageUrl: string;
  notifiedAt: string;
}

export interface VapidConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
}

export interface PushKvStore {
  get<T = unknown>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    cursor?: string;
  }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }>;
}

export interface PushDispatchResult {
  action:
    | 'dispatched'
    | 'skipped_no_image'
    | 'skipped_unconfigured'
    | 'skipped_already_notified';
  sent: number;
  failed: number;
  removed: number;
  subscribers?: number;
  dryRun?: boolean;
}

export interface OutboundPushPayload {
  [key: string]: string;
  title: string;
  body: string;
  image: string;
  url: string;
  noticeUrl: string;
  tag: string;
}

export function isValidPushEndpoint(rawUrl: string): string | null {
  if (rawUrl.length === 0 || rawUrl.length > 2048) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host === '[::1]' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function validatePushSubscription(body: unknown): PushSubscriptionInput | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record.endpoint !== 'string') return null;
  const endpoint = isValidPushEndpoint(record.endpoint.trim());
  if (!endpoint) return null;

  const keys = record.keys;
  if (!keys || typeof keys !== 'object') return null;
  const keysRecord = keys as Record<string, unknown>;
  if (typeof keysRecord.p256dh !== 'string' || typeof keysRecord.auth !== 'string') {
    return null;
  }
  const p256dh = keysRecord.p256dh.trim();
  const auth = keysRecord.auth.trim();
  if (!BASE64URL_RE.test(p256dh) || !BASE64URL_RE.test(auth)) {
    return null;
  }

  return { endpoint, keys: { p256dh, auth } };
}

export async function hashEndpoint(endpoint: string): Promise<string> {
  const bytes = new TextEncoder().encode(endpoint);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function saveSubscription(
  kv: PushKvStore,
  sub: PushSubscriptionInput,
  now: Date = new Date()
): Promise<string> {
  const key = `${PUSH_SUB_PREFIX}${await hashEndpoint(sub.endpoint)}`;
  const existing = await kv.get<StoredPushSubscription>(key, 'json');
  const nowIso = now.toISOString();
  const record: StoredPushSubscription = {
    endpoint: sub.endpoint,
    keys: sub.keys,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  await kv.put(key, JSON.stringify(record), { expirationTtl: PUSH_SUB_TTL_SECONDS });
  return key;
}

export async function deleteSubscription(kv: PushKvStore, endpoint: string): Promise<void> {
  const key = `${PUSH_SUB_PREFIX}${await hashEndpoint(endpoint)}`;
  await kv.delete(key);
}

export async function listAllSubscriptionKeys(kv: PushKvStore): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const res = await kv.list({ prefix: PUSH_SUB_PREFIX, cursor });
    for (const entry of res.keys) {
      keys.push(entry.name);
    }
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  return keys;
}

export async function isAlreadyNotified(
  kv: PushKvStore,
  notice: SundayEventNotice | null
): Promise<boolean> {
  if (!notice?.imageUrl) return false;
  try {
    const last = await kv.get<LastNotifiedState>(KV_LAST_NOTIFIED_KEY, 'json');
    return last?.noticeId === notice.noticeId && last.imageUrl === notice.imageUrl;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'push_last_notified_read_failed',
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return false;
  }
}

export async function isUpdateAlreadyNotified(
  kv: PushKvStore,
  noticeId: number,
  updateKey: string
): Promise<boolean> {
  try {
    const existingUpdate = await kv.get<{ changeHash: string }>(
      `${KV_LAST_UPDATED_NOTIFIED_PREFIX}${noticeId}:${updateKey}`,
      'json'
    );
    return existingUpdate?.changeHash === updateKey;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'push_last_updated_notified_read_failed',
        noticeId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return false;
  }
}

function formatPushTitle(startAt: string): string {
  const parsed = parseYmd(startAt);
  if (!parsed) return '썬데이 메이플';
  return `${parsed.month}월 ${parsed.day}일(${parsed.weekday}) 썬데이 메이플`;
}

export function buildSundayPushPayload(notice: SundayEventNotice, summaryText?: string | null) {
  const summary = summaryText?.trim();
  return {
    title: formatPushTitle(notice.startAt),
    body: summary || '새로운 썬데이 메이플 이벤트가 도착했어요!',
    image: notice.imageUrl,
    url: `${SITE_ORIGIN}/`,
    noticeUrl: notice.url,
    tag: `sunday-maple-${notice.noticeId}`,
  };
}

async function sendPayloadToSubscription(
  sub: StoredPushSubscription,
  payloadData: OutboundPushPayload,
  vapid: VapidConfig,
  topic: string,
  fetchImpl: typeof fetch,
  fetchTimeoutMs: number
): Promise<'sent' | 'expired' | 'failed'> {
  try {
    const built = await buildPushPayload(
      {
        data: payloadData,
        options: {
          ttl: 60 * 60 * 12,
          urgency: 'high',
          topic,
        },
      },
      {
        endpoint: sub.endpoint,
        expirationTime: null,
        keys: sub.keys,
      },
      vapid
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(sub.endpoint, {
        method: built.method,
        headers: built.headers,
        body: built.body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 404 || res.status === 410) return 'expired';
    return res.ok ? 'sent' : 'failed';
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'push_send_error',
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return 'failed';
  }
}

export async function notifySubscribersIfNewImage(
  kv: PushKvStore,
  vapid: VapidConfig | null,
  notice: SundayEventNotice | null,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  fetchTimeoutMs: number = PUSH_FETCH_TIMEOUT_MS,
  summaryText?: string | null,
  updateKey?: string
): Promise<PushDispatchResult> {
  if (!notice || !notice.imageUrl) {
    return { action: 'skipped_no_image', sent: 0, failed: 0, removed: 0 };
  }

  if (!vapid) {
    console.warn(JSON.stringify({ message: 'push_skipped_unconfigured' }));
    return { action: 'skipped_unconfigured', sent: 0, failed: 0, removed: 0 };
  }

  if (updateKey) {
    if (await isUpdateAlreadyNotified(kv, notice.noticeId, updateKey)) {
      return { action: 'skipped_already_notified', sent: 0, failed: 0, removed: 0 };
    }
  } else if (await isAlreadyNotified(kv, notice)) {
    return { action: 'skipped_already_notified', sent: 0, failed: 0, removed: 0 };
  }

  const keys = await listAllSubscriptionKeys(kv);
  const payloadData = buildSundayPushPayload(notice, summaryText);

  let sent = 0;
  let failed = 0;
  let removed = 0;

  for (let i = 0; i < keys.length; i += BATCH_SIZE) {
    const batch = keys.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async (key) => {
        const sub = await kv.get<StoredPushSubscription>(key, 'json');
        if (!sub) return;
        const outcome = await sendPayloadToSubscription(
          sub,
          payloadData,
          vapid,
          `sunday-${notice.noticeId}`,
          fetchImpl,
          fetchTimeoutMs
        );
        if (outcome === 'expired') {
          await kv.delete(key);
          removed++;
        } else if (outcome === 'sent') {
          sent++;
        } else {
          failed++;
        }
      })
    );
  }

  // 구독자 0명인 경우를 발송 완료로 표시하면 이후 구독자는 같은 공지 알림을 영원히 받지 못한다.
  if (sent > 0 || (failed === 0 && removed > 0)) {
    const state: LastNotifiedState = {
      noticeId: notice.noticeId,
      imageUrl: notice.imageUrl,
      notifiedAt: now.toISOString(),
    };
    await kv.put(KV_LAST_NOTIFIED_KEY, JSON.stringify(state), {
      expirationTtl: PUSH_SUB_TTL_SECONDS,
    });
    if (updateKey) {
      await kv.put(
        `${KV_LAST_UPDATED_NOTIFIED_PREFIX}${notice.noticeId}:${updateKey}`,
        JSON.stringify({ noticeId: notice.noticeId, changeHash: updateKey, notifiedAt: now.toISOString() }),
        { expirationTtl: PUSH_SUB_TTL_SECONDS }
      );
    }
  }

  console.log(
    JSON.stringify({
      message: 'push_dispatch_completed',
      noticeId: notice.noticeId,
      totalSubscribers: keys.length,
      sent,
      failed,
      removed,
    })
  );

  return { action: 'dispatched', sent, failed, removed };
}

// 테스트 알림 전용 발송: 워커 안에서 KV를 바로 조회하므로 외부에서 구독자마다
// 조회할 필요가 없다. dryRun이면 실제 발송 없이 대상 수만 센다.
export async function dispatchTestPush(
  kv: PushKvStore,
  vapid: VapidConfig | null,
  payloadData: OutboundPushPayload,
  options: { dryRun?: boolean; fetchImpl?: typeof fetch; fetchTimeoutMs?: number } = {}
): Promise<PushDispatchResult> {
  const dryRun = options.dryRun === true;
  if (!vapid) {
    return { action: 'skipped_unconfigured', sent: 0, failed: 0, removed: 0, subscribers: 0, dryRun };
  }

  const keys = await listAllSubscriptionKeys(kv);
  if (dryRun) {
    return { action: 'dispatched', sent: 0, failed: 0, removed: 0, subscribers: keys.length, dryRun: true };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? PUSH_FETCH_TIMEOUT_MS;
  let sent = 0;
  let failed = 0;
  let removed = 0;

  for (let i = 0; i < keys.length; i += BATCH_SIZE) {
    const batch = keys.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async (key) => {
        const sub = await kv.get<StoredPushSubscription>(key, 'json');
        if (!sub) return;
        const outcome = await sendPayloadToSubscription(sub, payloadData, vapid, 'sunday-test', fetchImpl, fetchTimeoutMs);
        if (outcome === 'expired') {
          await kv.delete(key);
          removed++;
        } else if (outcome === 'sent') {
          sent++;
        } else {
          failed++;
        }
      })
    );
  }

  console.log(
    JSON.stringify({
      message: 'push_test_dispatched',
      subscribers: keys.length,
      sent,
      failed,
      removed,
    })
  );

  return { action: 'dispatched', sent, failed, removed, subscribers: keys.length, dryRun: false };
}
