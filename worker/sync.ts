import {
  applyParserSanitizer,
  extractImageUrls,
  fetchSundayEvent,
  getKstDateString,
} from './nexon.ts';
import type { NoticePostProcessOptions, SundayEventApiResponse, SundayEventNotice } from './nexon.ts';
import { saveArchivedNotice } from './archive.ts';
import { isAlreadyNotified, isUpdateAlreadyNotified, notifySubscribersIfNewImage } from './push.ts';
import type { PushKvStore, VapidConfig } from './push.ts';
import { summarizeSundayNoticeWithDiagnostics } from './gemini.ts';
import type { GeminiConfig, GeminiSummaryFailure } from './gemini.ts';
import {
  findPendingNoticeChange,
  markNoticeChangeDispatched,
  noticeHash,
  saveNoticeChange,
} from './change.ts';
import type { NoticeChangeRecord } from './change.ts';

export const KV_CACHE_KEY = 'sunday:event:v1';
export const KV_SYNC_STATE_KEY = 'sunday:sync-state:v1';
export const AI_SUMMARY_PREFIX = 'sunday:ai-summary:v1:';
export const AI_SUMMARY_TTL_SECONDS = 60 * 60 * 24 * 30;
export const KV_TTL_SECONDS = 60 * 60 * 24 * 14;
export const MAX_ATTEMPTS_PER_DAY = 4; // 한국 시각 09~12시(매 시 07분) 실행 중 최대 4회(일 1회 성공 후 생략)
// 캐시 fetchedAt이 이 시간보다 오래되면 넥슨 원본을 다시 조회해 수정본을 반영한다.
export const NOTICE_REVALIDATE_MS = 15 * 60 * 1000;

export interface FetchRetryOptions {
  attempts: number;
  delayMs: number;
}

// 스케줄 러너 기본값: 공지를 받아올 때까지 1분 간격으로 최대 3회 시도한다.
export const DEFAULT_NOTICE_FETCH_RETRY: FetchRetryOptions = { attempts: 3, delayMs: 60_000 };

// 이번 주 공지를 이미 받아왔으면 일요일(이벤트 종료)까지 원본 갱신을 멈춘다.
// AI 요약 보류 중일 때는 예외로 두어 요약 확보 재시도는 계속한다.
export function isNoticeEventActive(
  notice: SundayEventNotice | null | undefined,
  now: Date
): boolean {
  if (!notice?.dateEventEnd) return false;
  const endMs = Date.parse(notice.dateEventEnd);
  return Number.isFinite(endMs) && endMs > now.getTime();
}

export interface CachedAiSummary {
  noticeId: number;
  imageUrl: string;
  contentsHash: string;
  summary: string;
  highlights: string[];
  model: string;
  createdAt: string;
}

export interface CachedSundayEvent {
  notice: SundayEventNotice | null;
  fetchedAt: string;
  // Gemini 요약이 아직 확보되지 못한 본문이라는 표시. 본문 신선도와 분리해
  // 주기 갱신이 신선한 캐시에서도 요약 확보를 재시도하게 한다.
  summaryPendingSince?: string;
}

export interface SyncState {
  dateKst: string;
  status: 'success' | 'waiting_notice' | 'failed';
  attempts: number;
  lastAttemptAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
}

export interface KvStore {
  get<T = unknown>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

export type ScheduledSyncResult =
  | { action: 'synced'; attempts: number }
  | { action: 'waiting_notice'; attempts: number }
  | { action: 'failed'; attempts: number; error: string }
  | { action: 'skipped_success'; attempts: number }
  | { action: 'skipped_exhausted'; attempts: number }
  | { action: 'skipped_active_notice'; attempts: number };

export interface SyncOptions {
  vapid?: VapidConfig | null;
  pushKv?: PushKvStore;
  gemini?: GeminiConfig | null;
  throwOnDetailError?: boolean;
  // 스케줄 러너 전용: 공지를 받아올 때까지 넥슨 조회를 재시도한다.
  fetchRetry?: FetchRetryOptions;
  // 스케줄 러너 전용(아래 둘 다 기본 꺼짐). 대표 이미지 크기 조회, 파서 기반 새니타이즈.
  probeImage?: boolean;
  sanitizeHtml?: (html: string) => string;
}

export function aiSummaryCacheKey(noticeId: number): string {
  return `${AI_SUMMARY_PREFIX}${noticeId}`;
}

export async function readCachedAiSummary(
  kv: KvStore,
  notice: SundayEventNotice
): Promise<CachedAiSummary | null> {
  try {
    const cached = await kv.get<CachedAiSummary>(aiSummaryCacheKey(notice.noticeId), 'json');
    if (!cached) return null;
    if (
      cached.noticeId !== notice.noticeId ||
      cached.imageUrl !== notice.imageUrl ||
      cached.contentsHash !== await noticeHash(notice) ||
      typeof cached.summary !== 'string' ||
      !cached.summary.trim() ||
      !Array.isArray(cached.highlights) ||
      !cached.highlights.every((item) => typeof item === 'string')
    ) {
      return null;
    }
    return cached;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'ai_summary_cache_read_failed',
        noticeId: notice.noticeId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
}

interface PushSummaryResolution {
  // Gemini가 설정된 경우 요약이 확보될 때까지 발송을 보류한다 (shouldSend=false).
  // Gemini 미설정 시에는 기존 폴백 본문으로 발송한다 (shouldSend=true, summaryText=null).
  shouldSend: boolean;
  summaryText: string | null;
  failureMessage?: string | null;
}

interface EnsuredAiSummary {
  summary: CachedAiSummary | null;
  failure: GeminiSummaryFailure | null;
}

function formatAiSummaryFailure(failure: GeminiSummaryFailure | null | undefined): string {
  const detail = failure?.message?.trim();
  return `ai_summary_unavailable: ${detail || 'AI 요약을 확보하지 못해 푸시를 보류했습니다.'}`;
}

// AI 요약 확보(캐시 우선, 없으면 Gemini 생성 후 캐시 저장).
// 푸시 발송 여부와 무관하게 공유 미리보기(OG)에도 쓰이므로,
// 이미 발송된 공지여도 캐시가 없으면 여기서 생성한다.
async function ensureAiSummary(
  pushKv: PushKvStore,
  notice: SundayEventNotice,
  gemini: GeminiConfig | null | undefined,
  fetchImpl: typeof fetch,
  now: Date
): Promise<EnsuredAiSummary> {
  if (!gemini?.apiKey?.trim()) return { summary: null, failure: null };

  const cached = await readCachedAiSummary(pushKv, notice);
  if (cached) {
    console.log(JSON.stringify({ message: 'gemini_summary_cache_hit', noticeId: notice.noticeId }));
    return { summary: cached, failure: null };
  }

  const imageUrls = extractImageUrls(notice.contentsHtml);
  if (imageUrls.length === 0 && notice.imageUrl) imageUrls.push(notice.imageUrl);

  const outcome = await summarizeSundayNoticeWithDiagnostics(gemini, notice, imageUrls, fetchImpl);
  if (!outcome.summary) return { summary: null, failure: outcome.failure };

  const record: CachedAiSummary = {
    noticeId: notice.noticeId,
    imageUrl: notice.imageUrl,
    contentsHash: await noticeHash(notice),
    summary: outcome.summary.summary,
    highlights: outcome.summary.highlights,
    model: outcome.summary.model,
    createdAt: now.toISOString(),
  };
  try {
    await pushKv.put(aiSummaryCacheKey(notice.noticeId), JSON.stringify(record), {
      expirationTtl: AI_SUMMARY_TTL_SECONDS,
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'ai_summary_cache_write_failed',
        noticeId: notice.noticeId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }
  return { summary: record, failure: null };
}

async function resolvePushSummaryText(
  pushKv: PushKvStore,
  notice: SundayEventNotice,
  gemini: GeminiConfig | null | undefined,
  fetchImpl: typeof fetch,
  now: Date,
  ensuredSummary?: EnsuredAiSummary | null,
  updateKey?: string
): Promise<PushSummaryResolution> {
  if (!gemini?.apiKey?.trim()) return { shouldSend: true, summaryText: null };

  const ensuredOutcome =
    ensuredSummary !== undefined
      ? ensuredSummary
      : await ensureAiSummary(pushKv, notice, gemini, fetchImpl, now);
  const ensured = ensuredOutcome?.summary ?? null;

  // 이미 알린 공지/수정 해시면 발송은 건너뛰지만(notify가 중복 차단),
  // 위에서 OG용 요약을 이미 확보했으므로 그 결과를 그대로 넘긴다.
  // 단, 본문 수정(updateKey)은 이미지가 같아도 신규 발송 대상이므로 수정 키 기준으로 확인한다.
  const alreadyNotified = updateKey
    ? await isUpdateAlreadyNotified(pushKv, notice.noticeId, updateKey)
    : await isAlreadyNotified(pushKv, notice);
  if (alreadyNotified) {
    return { shouldSend: true, summaryText: ensured?.summary ?? null };
  }

  if (!ensured) {
    console.error(
      JSON.stringify({
        message: 'push_blocked_waiting_ai_summary',
        noticeId: notice.noticeId,
        reason: 'summary_unavailable',
        cause: ensuredOutcome?.failure?.code ?? 'unknown',
        detail: ensuredOutcome?.failure?.message ?? null,
      })
    );
    return {
      shouldSend: false,
      summaryText: null,
      failureMessage: formatAiSummaryFailure(ensuredOutcome?.failure),
    };
  }

  return { shouldSend: true, summaryText: ensured.summary };
}

export function isKstFriday(now: Date): boolean {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).getUTCDay() === 5;
}

function isPushKvStore(kv: KvStore): kv is PushKvStore {
  const candidate = kv as Partial<PushKvStore>;
  return typeof candidate.delete === 'function' && typeof candidate.list === 'function';
}

function isValidCachedNotice(notice: unknown): boolean {
  if (notice === null) return true;
  if (!notice || typeof notice !== 'object') return false;
  const record = notice as Partial<SundayEventNotice>;
  return (
    typeof record.noticeId === 'number' &&
    typeof record.title === 'string' &&
    typeof record.contentsHtml === 'string' &&
    typeof record.dateEventEnd === 'string'
  );
}

export async function readCachedSundayEvent(kv: KvStore): Promise<CachedSundayEvent | null> {
  try {
    const cached = await kv.get<CachedSundayEvent>(KV_CACHE_KEY, 'json');
    if (cached && typeof cached.fetchedAt === 'string' && isValidCachedNotice(cached.notice)) {
      return cached;
    }
    return null;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'kv_cache_read_failed',
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
}

export function isCachedSundayEventStale(
  cached: CachedSundayEvent,
  now: Date,
  thresholdMs: number = NOTICE_REVALIDATE_MS
): boolean {
  const fetchedMs = Date.parse(cached.fetchedAt);
  return !Number.isFinite(fetchedMs) || now.getTime() - fetchedMs >= thresholdMs;
}

// 하루 동기화 창(09~12시)이 슬롯 지연을 감안해도 통째로 비었음을 뜻하는 기준.
export const SYNC_STALE_MS = 30 * 60 * 60 * 1000;

// 러너 정체 감지: 캐시가 없거나 마지막 동기화가 기준 시간을 넘으면 true.
// 이번 주 공지를 받아온 뒤에는 러너가 일요일 종료까지 fetchedAt 갱신을 멈추므로,
// 마지막 동기화 시각과 공지 종료 시각 중 늦은 쪽에서부터 잰다.
// 단, AI 요약 보류 중(summaryPendingSince)이면 러너가 계속 재시도해야 하므로 종료 시각 유예를 두지 않는다.
export function isSyncStale(
  cached: CachedSundayEvent | null,
  now: Date,
  thresholdMs: number = SYNC_STALE_MS
): boolean {
  if (!cached) return true;
  const lastSyncMs = Date.parse(cached.fetchedAt);
  if (!Number.isFinite(lastSyncMs)) return true;
  const summaryPending = Boolean(cached.summaryPendingSince);
  const endMs =
    !summaryPending && cached.notice?.dateEventEnd ? Date.parse(cached.notice.dateEventEnd) : Number.NaN;
  const referenceMs = Number.isFinite(endMs) && endMs > lastSyncMs ? endMs : lastSyncMs;
  return now.getTime() - referenceMs > thresholdMs;
}

export async function readSyncState(kv: KvStore): Promise<SyncState | null> {
  try {
    const state = await kv.get<SyncState>(KV_SYNC_STATE_KEY, 'json');
    return state ?? null;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'kv_sync_state_read_failed',
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
}

async function writeSyncState(kv: KvStore, state: SyncState): Promise<void> {
  try {
    await kv.put(KV_SYNC_STATE_KEY, JSON.stringify(state), {
      expirationTtl: KV_TTL_SECONDS,
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'kv_sync_state_write_failed',
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }
}

// KV에 캐시된 AI 요약을 공지 복사본에 실어 반환한다 (원본 객체는 변형하지 않음).
// 요약이 없으면 원본 공지를 그대로 반환한다.
export async function attachAiSummary(
  kv: KvStore,
  notice: SundayEventNotice
): Promise<SundayEventNotice> {
  const cached = await readCachedAiSummary(kv, notice);
  const summary = cached?.summary?.trim();
  return summary ? { ...notice, summary } : notice;
}

export function toApiResponse(
  cached: CachedSundayEvent,
  now: Date,
  summaryText?: string | null
): SundayEventApiResponse {
  let activeNotice = cached.notice;
  if (activeNotice?.dateEventEnd) {
    const endMs = Date.parse(activeNotice.dateEventEnd);
    if (Number.isFinite(endMs) && endMs <= now.getTime()) {
      activeNotice = null;
    }
  }
  const summary = activeNotice ? summaryText?.trim() || null : null;
  return {
    status: 'ok',
    notice: summary && activeNotice ? { ...activeNotice, summary } : activeNotice,
    summary,
    fetchedAt: cached.fetchedAt,
  };
}

// 동시 sync 호출(스케줄/수동 동기화 경합)을 KV 인스턴스 단위로 하나의 실행으로 합친다.
// 서로 다른 isolate 사이의 경합은 KV 일관성 한계로 강한 보장이 안 되므로,
// 푸시 멱등성 키가 최종 방어선 역할을 한다.
const inFlightSyncs = new WeakMap<KvStore, Promise<SundayEventApiResponse>>();

export function syncSundayEventToKv(
  kv: KvStore,
  apiKey: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  options?: SyncOptions
): Promise<SundayEventApiResponse> {
  const existing = inFlightSyncs.get(kv);
  if (existing) return existing;
  let pending: Promise<SundayEventApiResponse> | null = null;
  pending = (async () => {
    try {
      return await syncSundayEventToKvInternal(kv, apiKey, now, fetchImpl, options);
    } finally {
      if (inFlightSyncs.get(kv) === pending) inFlightSyncs.delete(kv);
    }
  })();
  inFlightSyncs.set(kv, pending);
  return pending;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 공지 정보를 받아올 때까지(또는 시도 한도까지) 일정 간격으로 넥슨 조회를 재시도한다.
// "공지 없음" 응답과 조회 예외 모두 재시도 대상이며, 마지막 시도의 결과를 그대로 돌려준다.
async function fetchSundayEventWithRetry(
  apiKey: string,
  now: Date,
  fetchImpl: typeof fetch,
  throwOnDetailError: boolean,
  retry?: FetchRetryOptions,
  postProcess: NoticePostProcessOptions = {}
): Promise<SundayEventApiResponse> {
  const attempts = Math.max(1, Math.floor(retry?.attempts ?? 1));
  const delayMs = Math.max(0, retry?.delayMs ?? 0);
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await fetchSundayEvent(
        apiKey,
        now,
        fetchImpl,
        throwOnDetailError,
        postProcess
      );
      if (result.notice || attempt >= attempts) return result;
      console.log(
        JSON.stringify({ message: 'nexon_notice_not_received_retry', attempt, attempts, delayMs })
      );
    } catch (err) {
      if (attempt >= attempts) throw err;
      console.error(
        JSON.stringify({
          message: 'nexon_fetch_failed_retry',
          attempt,
          attempts,
          delayMs,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
    await sleep(delayMs);
  }
}

async function syncSundayEventToKvInternal(
  kv: KvStore,
  apiKey: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  options?: SyncOptions
): Promise<SundayEventApiResponse> {
  const result = await fetchSundayEventWithRetry(
    apiKey,
    now,
    fetchImpl,
    options?.throwOnDetailError ?? false,
    options?.fetchRetry,
    { probeImage: options?.probeImage }
  );
  const previousCache = await readCachedSundayEvent(kv);
  // 러너 전용: 파서 기반 새니타이즈. 처음 저장하는 공지나 이미 정리된 공지에만 적용해,
  // 기존 공지의 본문이 바뀐 것으로 오감지되지 않게 한다 (수정 푸시 중복 방지).
  if (result.notice) {
    result.notice = applyParserSanitizer(result.notice, previousCache?.notice, options?.sanitizeHtml);
  }
  let detectedChange: NoticeChangeRecord | null = null;
  if (previousCache?.notice && result.notice) {
    try {
      const change = await saveNoticeChange(kv, previousCache.notice, result.notice, now);
      if (change) {
        detectedChange = change;
        console.log(JSON.stringify({
          message: 'notice_change_detected',
          noticeId: change.noticeId,
          changedFields: change.changedFields,
          previousHash: change.previousHash,
          currentHash: change.currentHash,
        }));
      } else if (previousCache.notice.noticeId === result.notice.noticeId) {
        // 이번 조회에서는 변경이 없지만, 이전 시도에서 본문 수정을 감지하고도
        // 푸시가 보류된 이력이 있으면 그 변경 해시를 그대로 재사용해 수정 푸시를 재시도한다.
        const pending = await findPendingNoticeChange(kv, result.notice.noticeId, await noticeHash(result.notice));
        if (pending) detectedChange = pending;
      }
    } catch (err) {
      console.error(JSON.stringify({
        message: 'notice_change_history_failed',
        noticeId: result.notice.noticeId,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  // 넥슨에서 받아온 사진/본문 정보는 요약 워크플로우와 별개로 즉시 KV·아카이브에 기록한다.
  // AI 요약은 병행 실행하고, 성공/보류 결과만 summaryPendingSince와 푸시에 반영한다.
  // (요약이 느리거나 실패해도 이번 주 공지·이미지 정보는 바로 최신 상태가 된다.)
  const hasSummaryImages = Boolean(
    result.notice && (extractImageUrls(result.notice.contentsHtml).length > 0 || result.notice.imageUrl)
  );
  const geminiConfigured = Boolean(hasSummaryImages && options?.gemini?.apiKey?.trim());
  const summaryPromise =
    geminiConfigured && result.notice
      ? ensureAiSummary(kv, result.notice, options?.gemini, fetchImpl, now)
      : Promise.resolve(undefined);
  const pendingSince = geminiConfigured
    ? previousCache?.summaryPendingSince ?? now.toISOString()
    : undefined;

  await kv.put(
    KV_CACHE_KEY,
    JSON.stringify({
      notice: result.notice,
      fetchedAt: result.fetchedAt,
      ...(pendingSince ? { summaryPendingSince: pendingSince } : {}),
    }),
    { expirationTtl: KV_TTL_SECONDS }
  );
  if (result.notice) {
    await saveArchivedNotice(kv, result.notice, now);
  }

  const summaryOutcome = await summaryPromise;
  const ensuredSummary = summaryOutcome?.summary ?? null;
  if (geminiConfigured) {
    // 요약이 확보되면 보류 표시를 지우고, 실패했으면 다음 주기 갱신이
    // 요약만 다시 시도할 수 있도록 보류 시각을 남긴다.
    await kv.put(
      KV_CACHE_KEY,
      JSON.stringify({
        notice: result.notice,
        fetchedAt: result.fetchedAt,
        ...(!ensuredSummary && pendingSince ? { summaryPendingSince: pendingSince } : {}),
      }),
      { expirationTtl: KV_TTL_SECONDS }
    );
  }

  if (result.notice?.imageUrl && options?.vapid) {
    const pushTarget = options.pushKv ?? (isPushKvStore(kv) ? kv : null);
    if (pushTarget) {
      const updateKey = detectedChange?.changedFields.includes('contentsHtml')
        ? detectedChange.currentHash
        : undefined;
      let resolution: PushSummaryResolution;
      try {
        resolution = await resolvePushSummaryText(
          pushTarget,
          result.notice,
          options.gemini,
          fetchImpl,
          now,
          summaryOutcome,
          updateKey
        );
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        console.error(
          JSON.stringify({
            message: 'push_summary_resolution_failed',
            error: errorMessage,
          })
        );
        // Gemini 설정 시에는 요약 없는 발송을 하지 않는다 (스케줄 경로에서는 실패 처리되어 재시도됨).
        resolution = options.gemini?.apiKey?.trim()
          ? {
              shouldSend: false,
              summaryText: null,
              failureMessage: `ai_summary_unavailable: 푸시 요약 처리 중 예외: ${errorMessage}`,
            }
          : { shouldSend: true, summaryText: null };
      }

      if (!resolution.shouldSend) {
        // AI 요약이 아직 없으므로 발송하지 않는다. 스케줄 동기화에서는 실패로 처리해
        // 다음 시도에서 요약을 다시 확보한 뒤 발송하게 한다.
        if (options?.throwOnDetailError) {
          throw new Error(
            resolution.failureMessage ??
              'ai_summary_unavailable: AI 요약을 확보하지 못해 푸시를 보류했습니다.'
          );
        }
      } else {
        try {
          const dispatch = await notifySubscribersIfNewImage(
            pushTarget,
            options.vapid,
            result.notice,
            now,
            fetchImpl,
            undefined,
            resolution.summaryText,
            updateKey
          );
          const dispatched =
            dispatch.action === 'skipped_already_notified' ||
            (dispatch.action === 'dispatched' && (dispatch.sent > 0 || dispatch.removed > 0));
          if (updateKey && detectedChange && dispatched) {
            try {
              await markNoticeChangeDispatched(pushTarget, detectedChange);
            } catch (err) {
              console.error(JSON.stringify({
                message: 'notice_change_mark_dispatched_failed',
                noticeId: detectedChange.noticeId,
                error: err instanceof Error ? err.message : String(err),
              }));
            }
          }
        } catch (err) {
          console.error(
            JSON.stringify({
              message: 'push_dispatch_unhandled_error',
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
      }
    }
  }

  // 응답에는 푸시/공유/OG 공용으로 쓰는 AI 요약을 실어 보낸다.
  // summaryOutcome이 undefined(Gemini 미설정)인 경우에도 KV 캐시에 기존 요약이
  // 있으면 읽어 내려가며, 원본 공지 객체(result.notice)는 저장된 그대로 둔다.
  const summaryText =
    summaryOutcome !== undefined
      ? ensuredSummary?.summary?.trim() || null
      : result.notice
        ? (await readCachedAiSummary(kv, result.notice))?.summary?.trim() || null
        : null;
  return {
    ...result,
    summary: summaryText,
    notice: summaryText && result.notice ? { ...result.notice, summary: summaryText } : result.notice,
  };
}

export type PeriodicRefreshResult =
  | { action: 'refreshed' }
  | { action: 'skipped_fresh' }
  | { action: 'skipped_after_scheduled' }
  | { action: 'skipped_active_notice' }
  | { action: 'failed'; error: string };

/**
 * 당일 동기화 성공 여부와 무관하게, 캐시가 NOTICE_REVALIDATE_MS보다 오래됐으면
 * 넥슨 원본을 다시 조회해 수정본을 반영한다. 본문이 신선해도 AI 요약이 보류 중이면
 * 요약 확보와 보류 푸시를 재시도한다. 상세 조회 실패 시에는 던지지 않고
 * 기존 캐시를 그대로 유지한다 (sync 내부 throwOnDetailError 경로가 저장을 중단함).
 */
export async function runPeriodicRefresh(
  kv: KvStore,
  apiKey: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  options?: Omit<SyncOptions, 'throwOnDetailError'>
): Promise<PeriodicRefreshResult> {
  const cached = await readCachedSundayEvent(kv);
  const summaryPending = Boolean(
    cached?.summaryPendingSince && options?.gemini?.apiKey?.trim()
  );
  if (cached && !isCachedSundayEventStale(cached, now) && !summaryPending) {
    return { action: 'skipped_fresh' };
  }
  try {
    await syncSundayEventToKv(kv, apiKey, now, fetchImpl, {
      ...options,
      throwOnDetailError: true,
    });
    console.log(JSON.stringify({ message: 'periodic_notice_refresh_succeeded', at: now.toISOString() }));
    return { action: 'refreshed' };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({
      message: 'periodic_notice_refresh_failed',
      at: now.toISOString(),
      error: errorMessage,
    }));
    return { action: 'failed', error: errorMessage };
  }
}

export async function runScheduledSync(
  kv: KvStore,
  apiKey: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  options?: Omit<SyncOptions, 'throwOnDetailError'>
): Promise<ScheduledSyncResult> {
  const todayKst = getKstDateString(now);
  const isFriday = isKstFriday(now);
  const state = await readSyncState(kv);
  const sameDay = state?.dateKst === todayKst;

  if (sameDay && state.status === 'success') {
    console.log(
      JSON.stringify({
        message: 'scheduled_sync_skipped_success',
        dateKst: todayKst,
        attempts: state.attempts,
      })
    );
    return { action: 'skipped_success', attempts: state.attempts };
  }

  if (sameDay && !isFriday && state.attempts >= MAX_ATTEMPTS_PER_DAY) {
    console.log(
      JSON.stringify({
        message: 'scheduled_sync_skipped_exhausted',
        dateKst: todayKst,
        attempts: state.attempts,
      })
    );
    return { action: 'skipped_exhausted', attempts: state.attempts };
  }

  const attempts = sameDay ? state.attempts + 1 : 1;
  const nowIso = now.toISOString();

  try {
    const result = await syncSundayEventToKv(kv, apiKey, now, fetchImpl, {
      ...options,
      throwOnDetailError: true,
    });

    if (isFriday && (!result.notice || !result.notice.imageUrl)) {
      await writeSyncState(kv, {
        dateKst: todayKst,
        status: 'waiting_notice',
        attempts,
        lastAttemptAt: nowIso,
        lastSuccessAt: state?.lastSuccessAt ?? null,
        lastError: null,
      });
      console.log(
        JSON.stringify({
          message: 'scheduled_sync_waiting_notice',
          dateKst: todayKst,
          attempts,
        })
      );
      return { action: 'waiting_notice', attempts };
    }

    await writeSyncState(kv, {
      dateKst: todayKst,
      status: 'success',
      attempts,
      lastAttemptAt: nowIso,
      lastSuccessAt: nowIso,
      lastError: null,
    });
    console.log(
      JSON.stringify({
        message: 'scheduled_sync_succeeded',
        dateKst: todayKst,
        attempts,
      })
    );
    return { action: 'synced', attempts };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await writeSyncState(kv, {
      dateKst: todayKst,
      status: 'failed',
      attempts,
      lastAttemptAt: nowIso,
      lastSuccessAt: state?.lastSuccessAt ?? null,
      lastError: errorMessage,
    });
    console.error(
      JSON.stringify({
        message: 'scheduled_sync_failed',
        dateKst: todayKst,
        attempts,
        willRetry: isFriday || attempts < MAX_ATTEMPTS_PER_DAY,
        error: errorMessage,
      })
    );
    return { action: 'failed', attempts, error: errorMessage };
  }
}
