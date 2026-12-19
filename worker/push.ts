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
    // 푸시 서비스는 모두 기본 포트(443)만 쓴다. 사용자정보·다른 포트가 붙으면 받지 않는다.
    if (parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      isBlockedIpAddress(host)
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

// ---------- 구독 등록용 푸시 서비스 화이트리스트 ----------
// 구독 등록은 주요 Web Push 서비스 호스트만 받는다: 인증 없는 엔드포인트라 이걸로 임의 공인 호스트로의
// 요청(SSRF 성 가짜 구독)과 KV 쓰기 남용을 막는다. 발송·해제는 저장된 구독을 그대로 쓰므로 여기서
// 다시 걸러내지 않는다. 목록에 없는 브라우저의 푸시 서비스는 PUSH_ALLOWED_ENDPOINT_HOSTS 로 추가한다.
export const DEFAULT_PUSH_SERVICE_HOSTS: readonly string[] = [
  'fcm.googleapis.com', // Google FCM: Chrome·Edge·Firefox(Android)·삼성 인터넷 등
  'updates.push.services.mozilla.com', // Mozilla Autopush: Firefox
  'web.push.apple.com', // Apple Web Push: Safari, iOS·iPadOS 홈 화면 앱
  'notify.windows.com', // Microsoft WNS: Windows의 Edge
];

const PUSH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

// 환경변수(PUSH_ALLOWED_ENDPOINT_HOSTS, 쉼표·공백 구분)의 추가 호스트를 기본 목록에 합친다.
export function resolveAllowedPushHosts(extra?: string | null): readonly string[] {
  const custom = (extra ?? '')
    .split(/[,\s]+/)
    .map((raw) => raw.trim().toLowerCase().replace(/^\*\./, ''))
    // 호스트명만 받는다: URL·IP 리터럴·사설 주소는 추가 호스트로 인정하지 않는다.
    .filter((host) => host.length > 0 && PUSH_HOST_RE.test(host) && !isIpLiteralHost(host));
  return Array.from(new Set([...DEFAULT_PUSH_SERVICE_HOSTS, ...custom]));
}

function isIpLiteralHost(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || isBlockedIpAddress(host);
}

export function isAllowedPushServiceEndpoint(
  endpoint: string,
  allowedHosts: readonly string[] = DEFAULT_PUSH_SERVICE_HOSTS
): boolean {
  let host: string;
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:') return false;
    host = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  return allowedHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

// ---------- 사설·예약 IP 대역 차단 ----------
// WHATWG URL 파서가 호스트를 정규화하므로(0x7f.1, 2130706433 등은 127.0.0.1로 바뀜) 결과 형태만 검사한다.
// IPv6 리터럴은 "[" 로 감싸져 들어온다.

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [base: string, bits: number]> = [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

function isBlockedIpv4Number(value: number): boolean {
  return BLOCKED_IPV4_RANGES.some(([base, bits]) => {
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    const network = ipv4ToInt(base) ?? 0;
    return ((value & mask) >>> 0) === ((network & mask) >>> 0);
  });
}

// IPv6 리터럴을 16바이트로 펼친다 ("::" 축약과 끝의 IPv4 표기 포함).
function ipv6ToBytes(input: string): number[] | null {
  const halves = input.replace(/^\[|\]$/g, '').split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const bytes: number[] = [];
    const groups = part.split(':');
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i] ?? '';
      if (group.includes('.')) {
        if (i !== groups.length - 1) return null;
        const value = ipv4ToInt(group);
        if (value === null) return null;
        bytes.push(
          Math.floor(value / 0x1000000) & 0xff,
          Math.floor(value / 0x10000) & 0xff,
          Math.floor(value / 0x100) & 0xff,
          value & 0xff
        );
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
        const value = parseInt(group, 16);
        bytes.push((value >> 8) & 0xff, value & 0xff);
      }
    }
    return bytes;
  };
  const head = parsePart(halves[0] ?? '');
  const tail = halves.length === 2 ? parsePart(halves[1] ?? '') : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 16 ? head : null;
  if (head.length + tail.length > 16) return null;
  return [...head, ...new Array<number>(16 - head.length - tail.length).fill(0), ...tail];
}

function hasIpv6Prefix(bytes: number[], prefixHex: string, bits: number): boolean {
  for (let i = 0; i * 8 < bits; i++) {
    const remainingBits = bits - i * 8;
    const mask = remainingBits >= 8 ? 0xff : (0xff << (8 - remainingBits)) & 0xff;
    const prefixByte = parseInt(prefixHex.slice(i * 2, i * 2 + 2), 16);
    if (((bytes[i] ?? 0) & mask) !== (prefixByte & mask)) return false;
  }
  return true;
}

function isBlockedIpv6Bytes(bytes: number[]): boolean {
  // IPv4를 품은 형태(mapped·NAT64·6to4)는 그 IPv4 주소를 검사한다.
  const embedded = (offset: number) => {
    const value =
      (bytes[offset] ?? 0) * 0x1000000 +
      (bytes[offset + 1] ?? 0) * 0x10000 +
      (bytes[offset + 2] ?? 0) * 0x100 +
      (bytes[offset + 3] ?? 0);
    return isBlockedIpv4Number(value);
  };
  if (hasIpv6Prefix(bytes, '00000000000000000000000000000000', 128)) return true; // ::
  if (hasIpv6Prefix(bytes, '00000000000000000000000000000001', 128)) return true; // ::1
  if (hasIpv6Prefix(bytes, '00000000000000000000ffff', 96)) return embedded(12); // IPv4-mapped
  if (hasIpv6Prefix(bytes, '0064ff9b000000000000000000000000', 96)) return embedded(12); // NAT64 64:ff9b::/96
  if (hasIpv6Prefix(bytes, '0064ff9b0001', 48)) return true; // 64:ff9b:1::/48
  if (hasIpv6Prefix(bytes, '0100000000000000', 64)) return true; // 100::/64 discard-only
  if (hasIpv6Prefix(bytes, '200100', 23)) return true; // IETF 프로토콜 할당(Teredo·벤치마크·ORCHID)
  if (hasIpv6Prefix(bytes, '20010db8', 32)) return true; // 문서용
  if (hasIpv6Prefix(bytes, '2002', 16)) return embedded(2); // 6to4
  if (hasIpv6Prefix(bytes, 'fc', 7)) return true; // ULA fc00::/7
  if (hasIpv6Prefix(bytes, 'fe80', 10)) return true; // link-local
  if (hasIpv6Prefix(bytes, 'ff', 8)) return true; // multicast
  return false;
}

export function isBlockedIpAddress(host: string): boolean {
  if (host.startsWith('[')) {
    const bytes = ipv6ToBytes(host);
    return bytes ? isBlockedIpv6Bytes(bytes) : true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const value = ipv4ToInt(host);
    return value === null ? true : isBlockedIpv4Number(value);
  }
  return false;
}

export function validatePushSubscription(
  body: unknown,
  options: { allowedHosts?: readonly string[] } = {}
): PushSubscriptionInput | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record.endpoint !== 'string') return null;
  const endpoint = isValidPushEndpoint(record.endpoint.trim());
  if (!endpoint) return null;
  if (!isAllowedPushServiceEndpoint(endpoint, options.allowedHosts)) return null;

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

// ---------- 구독 수 상한 ----------
// 구독 등록은 인증 없이 열려 있어 요청 폭주로 KV Free 플랜의 일일 쓰기 한도(1,000회)가 소진될 수 있다.
// 상한 판정은 구독마다 목록을 조회하지 않고 카운터 키 1회 읽기로 끝내고, 카운터가 없거나 상한에
// 근접했을 때만 실제 키 수로 재집계해 오차(러너의 만료 구독 정리는 카운터를 갱신하지 않음)를 바로잡는다.
// 카운터 키는 구독 목록 접두사(push:sub:) 밖에 둬야 발송 대상으로 집계되지 않는다.
export const PUSH_SUB_COUNT_KEY = 'push:stats:subscription-count:v1';
export const DEFAULT_MAX_PUSH_SUBSCRIPTIONS = 500;
// 같은 구독 정보가 이 기간(30일) 안에 갱신돼 있으면 재등록 요청은 KV에 쓰지 않는다.
const PUSH_SUB_REFRESH_SKIP_MS = 30 * 24 * 60 * 60 * 1000;

export function resolveMaxSubscriptions(raw?: string | null): number {
  const parsed = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_PUSH_SUBSCRIPTIONS;
}

function readCount(counter: unknown): number | null {
  const count = (counter as { count?: unknown } | null)?.count;
  return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null;
}

// 상한 미만이면 현재 구독 수, 상한에 도달했으면 null.
async function resolveSubscriptionCount(
  kv: PushKvStore,
  maxSubscriptions: number,
  nowIso: string
): Promise<number | null> {
  const count = readCount(await kv.get(PUSH_SUB_COUNT_KEY, 'json'));
  if (count !== null && count < maxSubscriptions) return count;
  const actual = (await listAllSubscriptionKeys(kv)).length;
  if (actual >= maxSubscriptions) {
    // 카운터가 없거나 실제보다 작을 때만 동기화해, 이후 요청마다 목록을 반복 조회하지 않는다.
    if (count === null || count < maxSubscriptions) {
      try {
        await kv.put(PUSH_SUB_COUNT_KEY, JSON.stringify({ count: actual, updatedAt: nowIso }));
      } catch (err) {
        console.error(
          JSON.stringify({
            message: 'push_sub_count_update_failed',
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }
    return null;
  }
  return actual;
}

export type SaveSubscriptionResult =
  | { outcome: 'created' | 'refreshed' | 'unchanged'; key: string }
  | { outcome: 'limit_reached'; key: string };

export async function saveSubscription(
  kv: PushKvStore,
  sub: PushSubscriptionInput,
  now: Date = new Date(),
  options: { maxSubscriptions?: number } = {}
): Promise<SaveSubscriptionResult> {
  const key = `${PUSH_SUB_PREFIX}${await hashEndpoint(sub.endpoint)}`;
  const existing = await kv.get<StoredPushSubscription>(key, 'json');
  const nowIso = now.toISOString();
  const updatedAtMs = Date.parse(existing?.updatedAt ?? '');
  if (
    existing &&
    existing.keys.p256dh === sub.keys.p256dh &&
    existing.keys.auth === sub.keys.auth &&
    Number.isFinite(updatedAtMs) &&
    now.getTime() - updatedAtMs < PUSH_SUB_REFRESH_SKIP_MS
  ) {
    return { outcome: 'unchanged', key };
  }

  let nextCount: number | null = null;
  if (!existing) {
    const count = await resolveSubscriptionCount(
      kv,
      options.maxSubscriptions ?? DEFAULT_MAX_PUSH_SUBSCRIPTIONS,
      nowIso
    );
    if (count === null) return { outcome: 'limit_reached', key };
    nextCount = count + 1;
  }

  const record: StoredPushSubscription = {
    endpoint: sub.endpoint,
    keys: sub.keys,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  await kv.put(key, JSON.stringify(record), { expirationTtl: PUSH_SUB_TTL_SECONDS });
  // 카운터 갱신은 최선 노력: 동시 구독으로 KV 단일 키 쓰기 제한(초당 1회)에 걸려도
  // 구독 등록 자체는 실패시키지 않고, 오차는 상한 근처의 실제 수 재집계로 바로잡는다.
  if (nextCount !== null) {
    try {
      await kv.put(PUSH_SUB_COUNT_KEY, JSON.stringify({ count: nextCount, updatedAt: nowIso }));
    } catch (err) {
      console.error(
        JSON.stringify({
          message: 'push_sub_count_update_failed',
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }
  return { outcome: existing ? 'refreshed' : 'created', key };
}

export async function deleteSubscription(kv: PushKvStore, endpoint: string): Promise<void> {
  const key = `${PUSH_SUB_PREFIX}${await hashEndpoint(endpoint)}`;
  // 저장되지 않은 엔드포인트는 삭제 요청을 보내지 않는다 (KV 삭제 한도 보호).
  const existing = await kv.get<StoredPushSubscription>(key, 'json');
  if (!existing) return;
  await kv.delete(key);
  // 카운터 감소는 최선 노력: 실패해도 삭제는 끝난 것으로 응답하고 오차는 상한 판정 때 바로잡힌다.
  try {
    const count = readCount(await kv.get(PUSH_SUB_COUNT_KEY, 'json'));
    if (count !== null) {
      await kv.put(
        PUSH_SUB_COUNT_KEY,
        JSON.stringify({ count: Math.max(0, count - 1), updatedAt: new Date().toISOString() })
      );
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'push_sub_count_update_failed',
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }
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
