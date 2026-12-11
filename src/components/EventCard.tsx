import DOMPurify from 'dompurify';
import { parseYmd } from '../../worker/date-format.ts';
import type { SundayEventNotice } from '../../worker/nexon.ts';
import { ExternalLinkIcon, ShareIcon } from './icons.tsx';

interface EventCardProps {
  notice: SundayEventNotice;
  onShare: (notice: SundayEventNotice) => void;
}

function formatKoreanDate(value: string): string | null {
  const parsed = parseYmd(value);
  return parsed ? `${parsed.year}년 ${parsed.month}월 ${parsed.day}일 (${parsed.weekday})` : null;
}

function formatEventPeriod(startAt: string, endAt: string): string {
  const start = formatKoreanDate(startAt);
  const end = formatKoreanDate(endAt);
  if (!start) return `${startAt} ~ ${endAt}`;
  if (!end || start === end) return start;
  return `${start} ~ ${end}`;
}

function formatShortKoreanDate(value: string): string | null {
  const parsed = parseYmd(value);
  return parsed ? `${parsed.month}.${parsed.day} (${parsed.weekday})` : null;
}

function formatShortEventPeriod(startAt: string, endAt: string): string {
  const start = formatShortKoreanDate(startAt);
  const end = formatShortKoreanDate(endAt);
  if (!start) return formatEventPeriod(startAt, endAt);
  if (!end || start === end) return start;
  return `${start} ~ ${end}`;
}

function isSafeHttpUrl(rawUrl: string): boolean {
  return /^https?:\/\//i.test(rawUrl.trim());
}

export function EventCard({ notice, onShare }: EventCardProps) {
  const safeUrl = isSafeHttpUrl(notice.url) ? notice.url : '';
  const sanitizedContents = typeof window === 'undefined'
    ? notice.contentsHtml
    : DOMPurify.sanitize(notice.contentsHtml, { USE_PROFILES: { html: true } });

  return (
    <article className="event-panel glass-card">
      <div className="event-head">
        <div className="event-badges">
          <span className="specialist-badge">진행 중</span>
          <span className="event-period">
            <span className="event-period-full">{formatEventPeriod(notice.startAt, notice.endAt)}</span>
            <span className="event-period-short">{formatShortEventPeriod(notice.startAt, notice.endAt)}</span>
          </span>
        </div>
        {/* 제목 텍스트는 화면에서 제거하되 h1 의미는 sr-only로 유지 */}
        <h1 className="sr-only">{notice.title}</h1>
        <div className="event-actions">
          {safeUrl && (
            <a
              className="glass-btn-primary"
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLinkIcon size={16} />
              <span className="event-action-label-full">공식 공지 보기</span>
              <span className="event-action-label-short">공지</span>
            </a>
          )}
          <button type="button" className="glass-btn" onClick={() => onShare(notice)}>
            <ShareIcon size={16} />
            <span className="share-label">공유하기</span>
          </button>
        </div>
      </div>
      <div
        className="event-content"
        dangerouslySetInnerHTML={{ __html: sanitizedContents }}
      />
    </article>
  );
}
