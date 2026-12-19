import { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import { parseYmd } from '../../worker/date-format.ts';
import type { SundayEventNotice } from '../../worker/nexon.ts';
import { withLeadImageSize } from '../../worker/nexon.ts';
import { EVENT_BADGE_LABEL, getEventBadgeState, getEventEndMs, getEventStartMs } from '../event-status.ts';
import { ExternalLinkIcon, ShareIcon } from './icons.tsx';

interface EventCardProps {
  notice: SundayEventNotice;
  archived?: boolean;
  onShare: (notice: SundayEventNotice) => void;
  // 첫 렌더(SSR·하이드레이션)의 배지 판정에 쓰는 기준 시각. 서버가 넘긴 값이라 양쪽이 같은 배지를 그린다.
  referenceTime?: string | null;
}

function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date : null;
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

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function ensureImageAlt(html: string, fallbackAlt: string): string {
  const safeAlt = escapeAttr(fallbackAlt);
  return html.replace(/<img\b([^>]*?)(\s*\/?)>/gi, (match, attrs: string, close: string) => {
    if (/\balt\s*=\s*(?:"[^"]+"|'[^']+'|[^\s"'=<>`]+)/i.test(attrs)) {
      return match;
    }
    if (/\balt\s*=\s*(?:""|'')/i.test(attrs)) {
      return `<img${attrs.replace(/\balt\s*=\s*(?:""|'')/i, `alt="${safeAlt}"`)}${close}>`;
    }
    return `<img${attrs} alt="${safeAlt}"${close}>`;
  });
}

function prepareNoticeHtml(html: string, fallbackAlt: string): string {
  const withoutDocumentWrappers = html.replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '');
  return ensureImageAlt(withoutDocumentWrappers, fallbackAlt);
}

export function EventCard({ notice, archived = false, onShare, referenceTime = null }: EventCardProps) {
  const safeUrl = isSafeHttpUrl(notice.url) ? notice.url : '';
  const fallbackAlt = notice.summary?.trim() || notice.title || '썬데이 메이플 이벤트 안내 이미지';
  // 대표 이미지에 저장해 둔 크기(imageWidth/imageHeight)를 width/height 로 싣어 로드 전에 종횡비를 확정한다.
  // SSR 과 클라이언트 첫 렌더가 같은 입력으로 같은 결과를 낸다.
  const initialHtml = withLeadImageSize(
    prepareNoticeHtml(notice.contentsHtml, fallbackAlt),
    notice
  );
  const [sanitizedContents, setSanitizedContents] = useState(initialHtml);
  // 배지(예정/진행 중/종료됨): 첫 렌더는 서버가 넘긴 기준 시각, 마운트 후에는 실제 시각으로 판정한다.
  const [now, setNow] = useState<Date | null>(() => toDate(referenceTime));

  useEffect(() => {
    const clean = DOMPurify.sanitize(initialHtml, {
      USE_PROFILES: { html: true },
      ADD_ATTR: ['fetchpriority'],
    });
    setSanitizedContents(clean);
  }, [initialHtml]);

  useEffect(() => {
    const update = () => setNow(new Date());
    update();
    // 페이지를 열어 둔 채 시작·종료 시각을 지나면 배지도 바뀌도록 경과 시점에 한 번 더 갱신한다.
    const timers = [getEventStartMs(notice), getEventEndMs(notice)]
      .filter((ms): ms is number => ms !== null && ms > Date.now())
      .map((ms) => setTimeout(update, Math.min(ms - Date.now() + 1000, 2_147_000_000)));
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
    };
  }, [notice.startAt, notice.endAt, notice.dateEventEnd]);
  const badgeState = getEventBadgeState(notice, archived, now);

  return (
    <article className="event-panel glass-card">
      <div className="event-head">
        <div className="event-badges">
          <span className={`specialist-badge is-${badgeState}`}>
            {EVENT_BADGE_LABEL[badgeState]}
          </span>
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
          <button type="button" className="glass-btn" aria-label="공유하기" onClick={() => onShare(notice)}>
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
