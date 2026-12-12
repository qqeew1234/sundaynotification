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
