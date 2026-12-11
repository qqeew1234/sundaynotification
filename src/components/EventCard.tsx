import DOMPurify from 'dompurify';
import type { ShowcaseInfo, SundayEventNotice } from '../../worker/nexon.ts';
import { ExternalLinkIcon, ShareIcon } from './icons.tsx';
import { ShowcaseBanner } from './ShowcaseBanner.tsx';

interface EventCardProps {
  notice: SundayEventNotice;
  showShowcase: boolean;
  showcase: ShowcaseInfo;
  onShare: (title: string) => void;
  headingLevel?: 1 | 2;
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

function formatKoreanDate(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day] = match;
  const weekday = WEEKDAYS[new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDay()];
  return `${year}년 ${Number(month)}월 ${Number(day)}일 (${weekday})`;
}

function formatEventPeriod(startAt: string, endAt: string): string {
  const start = formatKoreanDate(startAt);
  const end = formatKoreanDate(endAt);
  if (!start) return `${startAt} ~ ${endAt}`;
  if (!end || start === end) return start;
  return `${start} ~ ${end}`;
}

function isSafeHttpUrl(rawUrl: string): boolean {
  return /^https?:\/\//i.test(rawUrl.trim());
}

export function EventCard({ notice, showShowcase, showcase, onShare, headingLevel = 2 }: EventCardProps) {
  const safeUrl = isSafeHttpUrl(notice.url) ? notice.url : '';
  const sanitizedContents = typeof window === 'undefined'
    ? notice.contentsHtml
    : DOMPurify.sanitize(notice.contentsHtml, { USE_PROFILES: { html: true } });
  const Title = headingLevel === 1 ? 'h1' : 'h2';

  return (
    <article className="event-panel glass-card">
      <div className="event-head">
        <div className="event-badges">
          <span className="specialist-badge">진행 중</span>
          <span className="glass-pill event-period">
            {formatEventPeriod(notice.startAt, notice.endAt)}
          </span>
        </div>
        {/* 제목 텍스트는 화면에서 제거하되 h1/h2 의미는 sr-only로 유지 */}
        <Title className="sr-only">{notice.title}</Title>
        <div className="event-actions">
          {safeUrl && (
            <a
              className="glass-btn-primary"
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLinkIcon size={16} />
              공식 공지 보기
            </a>
          )}
          <button type="button" className="glass-btn" onClick={() => onShare(notice.title)}>
            <ShareIcon size={16} />
            공유하기
          </button>
        </div>
      </div>
      {showShowcase && <ShowcaseBanner showcase={showcase} />}
      <div
        className="event-content"
        dangerouslySetInnerHTML={{ __html: sanitizedContents }}
      />
    </article>
  );
}
