import type { SundayEventNotice } from './nexon.ts';

export const NOTICE_CHANGE_PREFIX = 'sunday:notice-change:v1:';
export const NOTICE_CHANGE_TTL_SECONDS = 30 * 24 * 60 * 60;

export type NoticeChangeField =
  | 'title'
  | 'contentsHtml'
  | 'imageUrl'
  | 'startAt'
  | 'endAt'
  | 'dateEventEnd'
  | 'url';

export interface NoticeChangeRecord {
  key: string;
  noticeId: number;
  changedFields: NoticeChangeField[];
  previousHash: string;
  currentHash: string;
  detectedAt: string;
  previousNotice: SundayEventNotice;
  currentNotice: SundayEventNotice;
  pushDispatched: boolean;
}

export async function hashText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function normalizeNoticeText(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

export async function noticeHash(notice: SundayEventNotice): Promise<string> {
  const normalized = {
    noticeId: notice.noticeId,
    title: normalizeNoticeText(notice.title),
    url: notice.url,
    imageUrl: notice.imageUrl,
    startAt: notice.startAt,
    endAt: notice.endAt,
    dateEventEnd: notice.dateEventEnd,
    contentsHtml: normalizeNoticeText(notice.contentsHtml),
  };
  return hashText(JSON.stringify(normalized));
}

export async function noticeChanges(
  previous: SundayEventNotice,
  current: SundayEventNotice
): Promise<NoticeChangeField[]> {
  const fields: NoticeChangeField[] = [];
  if (normalizeNoticeText(previous.title) !== normalizeNoticeText(current.title)) fields.push('title');
  if (normalizeNoticeText(previous.contentsHtml) !== normalizeNoticeText(current.contentsHtml)) fields.push('contentsHtml');
  if (previous.imageUrl !== current.imageUrl) fields.push('imageUrl');
  if (previous.startAt !== current.startAt) fields.push('startAt');
  if (previous.endAt !== current.endAt) fields.push('endAt');
  if (previous.dateEventEnd !== current.dateEventEnd) fields.push('dateEventEnd');
  if (previous.url !== current.url) fields.push('url');
  return fields;
}

export interface ChangeHistoryKv {
  get<T = unknown>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  list(options?: { prefix?: string; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

export async function saveNoticeChange(
  kv: ChangeHistoryKv,
  previous: SundayEventNotice,
  current: SundayEventNotice,
  detectedAt: Date
): Promise<NoticeChangeRecord | null> {
  if (previous.noticeId !== current.noticeId) return null;

  const changedFields = await noticeChanges(previous, current);
  if (changedFields.length === 0) return null;

  const previousHash = await noticeHash(previous);
  const currentHash = await noticeHash(current);
  const key = `${NOTICE_CHANGE_PREFIX}${current.noticeId}:${detectedAt.getTime()}:${currentHash}`;
  const record: NoticeChangeRecord = {
    key,
    noticeId: current.noticeId,
    changedFields,
    previousHash,
    currentHash,
    detectedAt: detectedAt.toISOString(),
    previousNotice: previous,
    currentNotice: current,
    pushDispatched: false,
  };

  await kv.put(key, JSON.stringify(record), { expirationTtl: NOTICE_CHANGE_TTL_SECONDS });
  return record;
}

function changeKeyForRecord(record: NoticeChangeRecord): string {
  if (record.key) return record.key;
  return `${NOTICE_CHANGE_PREFIX}${record.noticeId}:${Date.parse(record.detectedAt)}:${record.currentHash}`;
}

// 본문 수정이 감지됐지만 아직 수정 푸시가 완료되지 않은 이력을 찾는다.
// (요약 생성 실패 등으로 캐시는 갱신됐는데 푸시가 보류된 경우 다음 동기화에서 재시도하기 위함)
export async function findPendingNoticeChange(
  kv: ChangeHistoryKv,
  noticeId: number,
  currentHash: string
): Promise<NoticeChangeRecord | null> {
  const prefix = `${NOTICE_CHANGE_PREFIX}${noticeId}:`;
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const entry of page.keys) {
      const record = await kv.get<NoticeChangeRecord>(entry.name, 'json');
      if (!record) continue;
      if (
        record.currentHash === currentHash &&
        !record.pushDispatched &&
        record.changedFields.includes('contentsHtml')
      ) {
        return { ...record, key: record.key ?? entry.name };
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return null;
}

export async function markNoticeChangeDispatched(
  kv: ChangeHistoryKv,
  record: NoticeChangeRecord
): Promise<void> {
  await kv.put(changeKeyForRecord(record), JSON.stringify({ ...record, pushDispatched: true }), {
    expirationTtl: NOTICE_CHANGE_TTL_SECONDS,
  });
}
