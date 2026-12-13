import {
  extractImageUrls,
  fetchSundayEvent,
  getKstDateString,
} from './nexon.ts';
import type { SundayEventApiResponse, SundayEventNotice } from './nexon.ts';
import { saveArchivedNotice } from './archive.ts';
import { isAlreadyNotified, isUpdateAlreadyNotified, notifySubscribersIfNewImage } from './push.ts';
import type { PushKvStore, VapidConfig } from './push.ts';
import { GEMINI_DEFAULT_MODEL, summarizeSundayNotice } from './gemini.ts';
import type { GeminiConfig } from './gemini.ts';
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
export const MAX_ATTEMPTS_PER_DAY = 4; // 평일(토~목) 10:00 KST 1회 + 1분 간격 3회 재시도
// 캐시 fetchedAt이 이 시간보다 오래되면 넥슨 원본을 다시 조회해 수정본을 반영한다.
export const NOTICE_REVALIDATE_MS = 15 * 60 * 1000;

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
  | { action: 'failed'; attempts: number }
  | { action: 'skipped_success'; attempts: number }
  | { action: 'skipped_exhausted'; attempts: number };

export interface SyncOptions {
  vapid?: VapidConfig | null;
  pushKv?: PushKvStore;
  gemini?: GeminiConfig | null;
  throwOnDetailError?: boolean;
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
): Promise<CachedAiSummary | null> {
  if (!gemini?.apiKey?.trim()) return null;

  const cached = await readCachedAiSummary(pushKv, notice);
  if (cached) {
    console.log(JSON.stringify({ message: 'gemini_summary_cache_hit', noticeId: notice.noticeId }));
    return cached;
  }

  const imageUrls = extractImageUrls(notice.contentsHtml);
  if (imageUrls.length === 0 && notice.imageUrl) imageUrls.push(notice.imageUrl);

  const summary = await summarizeSundayNotice(gemini, notice, imageUrls, fetchImpl);
  if (!summary) return null;

  const record: CachedAiSummary = {
    noticeId: notice.noticeId,
    imageUrl: notice.imageUrl,
    contentsHash: await noticeHash(notice),
    summary: summary.summary,
    highlights: summary.highlights,
    model: gemini.model?.trim() || GEMINI_DEFAULT_MODEL,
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
  return record;
}

async function resolvePushSummaryText(
  pushKv: PushKvStore,
  notice: SundayEventNotice,
  gemini: GeminiConfig | null | undefined,
  fetchImpl: typeof fetch,
  now: Date,
  ensuredSummary?: CachedAiSummary | null,
  updateKey?: string
): Promise<PushSummaryResolution> {
  if (!gemini?.apiKey?.trim()) return { shouldSend: true, summaryText: null };

  const ensured =
    ensuredSummary !== undefined
      ? ensuredSummary
      : await ensureAiSummary(pushKv, notice, gemini, fetchImpl, now);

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
      })
    );
    return { shouldSend: false, summaryText: null };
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

// 동시 sync 호출(스케줄/온디맨드 재검증 경합)을 KV 인스턴스 단위로 하나의 실행으로 합친다.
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

async function syncSundayEventToKvInternal(
  kv: KvStore,
  apiKey: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  options?: SyncOptions
): Promise<SundayEventApiResponse> {
  const result = await fetchSundayEvent(
    apiKey,
    now,
    fetchImpl,
    options?.throwOnDetailError ?? false
  );
  const previousCache = await readCachedSundayEvent(kv);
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

  // 넥슨 업데이트를 받아온 시점에 AI 요약을 생성·캐시한다 (푸시/공유 미리보기 공용).
  // 본문 캐시 기록보다 먼저 확보해 요약 보류 여부를 같은 페이로드에 실을 수 있게 한다.
  // 이미지가 없는 공지는 요약 생성 대상이 아니므로 summaryPendingSince를 남기지 않는다.
  const hasSummaryImages = Boolean(
    result.notice && (extractImageUrls(result.notice.contentsHtml).length > 0 || result.notice.imageUrl)
  );
  const geminiConfigured = Boolean(hasSummaryImages && options?.gemini?.apiKey?.trim());
  const ensuredSummary =
    geminiConfigured && result.notice
      ? await ensureAiSummary(kv, result.notice, options?.gemini, fetchImpl, now)
      : undefined;

  const payload: CachedSundayEvent = {
    notice: result.notice,
    fetchedAt: result.fetchedAt,
    ...(geminiConfigured && !ensuredSummary
      ? { summaryPendingSince: previousCache?.summaryPendingSince ?? now.toISOString() }
      : {}),
  };
  await kv.put(KV_CACHE_KEY, JSON.stringify(payload), {
    expirationTtl: KV_TTL_SECONDS,
  });
  if (result.notice) {
    await saveArchivedNotice(kv, result.notice, now);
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
          ensuredSummary,
          updateKey
        );
      } catch (err) {
        console.error(
          JSON.stringify({
            message: 'push_summary_resolution_failed',
            error: err instanceof Error ? err.message : String(err),
          })
        );
        // Gemini 설정 시에는 요약 없는 발송을 하지 않는다 (스케줄 경로에서는 실패 처리되어 재시도됨).
        resolution = options.gemini?.apiKey?.trim()
          ? { shouldSend: false, summaryText: null }
          : { shouldSend: true, summaryText: null };
      }

      if (!resolution.shouldSend) {
        // AI 요약이 아직 없으므로 발송하지 않는다. 스케줄 동기화에서는 실패로 처리해
        // 다음 시도에서 요약을 다시 확보한 뒤 발송하게 한다.
        if (options?.throwOnDetailError) {
          throw new Error('ai_summary_unavailable');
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
  // ensuredSummary가 undefined(Gemini 미설정)인 경우에도 KV 캐시에 기존 요약이
  // 있으면 읽어 내려가며, 원본 공지 객체(result.notice)는 저장된 그대로 둔다.
  const summaryText =
    ensuredSummary !== undefined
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
  | { action: 'failed' };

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
    console.error(JSON.stringify({
      message: 'periodic_notice_refresh_failed',
      at: now.toISOString(),
      error: err instanceof Error ? err.message : String(err),
    }));
    return { action: 'failed' };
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
    return { action: 'failed', attempts };
  }
}
