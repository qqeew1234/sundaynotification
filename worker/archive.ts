import type { NoticePostProcessOptions, SundayEventNotice } from './nexon.ts';
import { applyParserSanitizer, refreshSundayEventNotice } from './nexon.ts';
import { saveNoticeChange } from './change.ts';

export const ARCHIVE_PREFIX = 'sunday:archive:v1:';
export const ARCHIVE_TTL_SECONDS = 30 * 24 * 60 * 60;
export const ARCHIVE_REFRESH_AFTER_MS = 25 * 24 * 60 * 60 * 1000;
export const ARCHIVE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface ArchivedSundayEvent {
  notice: SundayEventNotice;
  archivedAt: string;
  refreshedAt: string;
  refreshAttemptDate?: string;
}

export interface ArchiveKv {
  get<T = unknown>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    cursor?: string;
  }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }>;
}

function archiveKey(noticeId: number): string {
  return `${ARCHIVE_PREFIX}${noticeId}`;
}

export async function saveArchivedNotice(
  kv: ArchiveKv,
  notice: SundayEventNotice,
  fetchedAt: Date,
  storedAt: Date = fetchedAt
): Promise<void> {
  try {
    const key = archiveKey(notice.noticeId);
    const existing = await kv.get<ArchivedSundayEvent>(key, 'json');
    const currentRefreshMs = Date.parse(existing?.refreshedAt ?? '');
    const fetchedAtMs = fetchedAt.getTime();
    if (Number.isFinite(currentRefreshMs) && currentRefreshMs >= fetchedAtMs) return;
    if (storedAt.getTime() - fetchedAtMs >= ARCHIVE_MAX_AGE_MS) return;
    // AI 요약(summary)은 응답 조립 시점에 KV 캐시에서 채우는 읽기 전용 필드이므로 저장하지 않는다.
    const storedNotice: SundayEventNotice = { ...notice };
    delete storedNotice.summary;
    const record: ArchivedSundayEvent = {
      notice: storedNotice,
      archivedAt: existing?.archivedAt ?? fetchedAt.toISOString(),
      refreshedAt: fetchedAt.toISOString(),
    };
    const ageMs = Math.max(0, storedAt.getTime() - fetchedAtMs);
    const ttl = Math.max(1, Math.floor((ARCHIVE_MAX_AGE_MS - ageMs) / 1000));
    await kv.put(key, JSON.stringify(record), { expirationTtl: Math.min(ARCHIVE_TTL_SECONDS, ttl) });
  } catch (error) {
    console.error(JSON.stringify({
      message: 'archive_save_failed',
      noticeId: notice.noticeId,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

// 진행 중 공지의 대표 이미지 크기를 백필할 때 아카이브 레코드에도 함께 반영한다.
// 본문(contentsHtml)·archivedAt·refreshedAt은 그대로 유지한다.
export async function backfillArchivedNoticeImageSize(
  kv: ArchiveKv,
  noticeId: number,
  dimensions: { width: number; height: number },
  now: Date = new Date()
): Promise<boolean> {
  try {
    const key = archiveKey(noticeId);
    const record = await kv.get<ArchivedSundayEvent>(key, 'json');
    if (!record?.notice?.imageUrl || record.notice.imageWidth) return false;
    const ageMs = now.getTime() - Date.parse(record.refreshedAt);
    if (Number.isFinite(ageMs) && ageMs >= ARCHIVE_MAX_AGE_MS) return false;
    const ttl = Number.isFinite(ageMs)
      ? Math.min(ARCHIVE_TTL_SECONDS, Math.max(1, Math.floor((ARCHIVE_MAX_AGE_MS - Math.max(0, ageMs)) / 1000)))
      : ARCHIVE_TTL_SECONDS;
    const updated: ArchivedSundayEvent = {
      ...record,
      notice: { ...record.notice, imageWidth: dimensions.width, imageHeight: dimensions.height },
    };
    await kv.put(key, JSON.stringify(updated), { expirationTtl: ttl });
    return true;
  } catch (error) {
    console.error(JSON.stringify({
      message: 'archive_image_size_backfill_failed',
      noticeId,
      error: error instanceof Error ? error.message : String(error),
    }));
    return false;
  }
}

export async function listArchivedNotices(
  kv: ArchiveKv,
  now: Date = new Date()
): Promise<ArchivedSundayEvent[]> {
  const records: ArchivedSundayEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: ARCHIVE_PREFIX, cursor });
    const pageRecords = await Promise.all(
      page.keys.map(async (key) => {
        const record = await kv.get<ArchivedSundayEvent>(key.name, 'json');
        if (!record || !record.notice || !record.refreshedAt) return null;
        if (now.getTime() - Date.parse(record.refreshedAt) > ARCHIVE_MAX_AGE_MS) {
          await kv.delete(key.name);
          return null;
        }
        return record;
      })
    );
    for (const record of pageRecords) {
      if (record) records.push(record);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return records.sort((a, b) => Date.parse(b.notice.dateEventEnd) - Date.parse(a.notice.dateEventEnd));
}

export async function getArchivedNotice(
  kv: ArchiveKv,
  noticeId: number,
  now: Date = new Date()
): Promise<ArchivedSundayEvent | null> {
  const key = archiveKey(noticeId);
  const record = await kv.get<ArchivedSundayEvent>(key, 'json');
  if (!record) return null;
  if (now.getTime() - Date.parse(record.refreshedAt) > ARCHIVE_MAX_AGE_MS) {
    await kv.delete(key);
    return null;
  }
  return record;
}

export async function refreshDueArchivedNotices(
  kv: ArchiveKv,
  apiKey: string,
  now: Date = new Date(),
  fetchImpl: typeof fetch = fetch,
  options: NoticePostProcessOptions = {}
): Promise<void> {
  const attemptDate = now.toISOString().slice(0, 10);
  // 전역 실행일 게이트는 루프 중간 종료 시 미처리 공지까지 다음 날로 밀어낸다.
  // 중복 실행 방지는 공지별 refreshAttemptDate(아래 조회 시 기록)로만 한다.
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: ARCHIVE_PREFIX, cursor });
    for (const key of page.keys) {
      const record = await kv.get<ArchivedSundayEvent>(key.name, 'json');
      if (!record?.notice || !record.refreshedAt) continue;
      const age = now.getTime() - Date.parse(record.refreshedAt);
      if (age >= ARCHIVE_MAX_AGE_MS) {
        await kv.delete(key.name);
        continue;
      }
      if (age < ARCHIVE_REFRESH_AFTER_MS || record.refreshAttemptDate === attemptDate) continue;

      const remainingTtl = Math.max(1, Math.floor((ARCHIVE_MAX_AGE_MS - age) / 1000));
      const attempted: ArchivedSundayEvent = { ...record, refreshAttemptDate: attemptDate };
      await kv.put(key.name, JSON.stringify(attempted), { expirationTtl: remainingTtl });

      try {
        const refreshed = await refreshSundayEventNotice(record.notice, apiKey, fetchImpl, {
          probeImage: options.probeImage,
        });
        // 이미 파서로 정리된 공지만 다시 정리한다 (정규식 필터본 아카이브는 그대로 둔다).
        const notice = applyParserSanitizer(refreshed, record.notice, options.sanitizeHtml);
        try {
          const change = await saveNoticeChange(kv, record.notice, notice, now);
          if (change) {
            console.log(JSON.stringify({
              message: 'archived_notice_change_detected',
              noticeId: change.noticeId,
              changedFields: change.changedFields,
              previousHash: change.previousHash,
              currentHash: change.currentHash,
            }));
          }
        } catch (error) {
          console.error(JSON.stringify({
            message: 'archive_change_history_failed',
            noticeId: record.notice.noticeId,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
        const updated: ArchivedSundayEvent = {
          ...record,
          notice,
          refreshedAt: now.toISOString(),
          refreshAttemptDate: undefined,
        };
        await kv.put(key.name, JSON.stringify(updated), { expirationTtl: ARCHIVE_TTL_SECONDS });
      } catch (error) {
        console.error(JSON.stringify({
          message: 'archive_refresh_failed',
          noticeId: record.notice.noticeId,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}
