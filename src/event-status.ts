// 이벤트 진행 상태 배지(예정/진행 중/종료됨) 판정. 컴포넌트와 테스트가 공용하는 순수 로직.
// 이 파일은 DOM 타입 없이 타입 검사되는 테스트 환경에서도 불러오므로 DOM 타입을 쓰지 않는다.

export type EventBadgeState = 'upcoming' | 'ongoing' | 'ended';

export const EVENT_BADGE_LABEL: Record<EventBadgeState, string> = {
  upcoming: '예정',
  ongoing: '진행 중',
  ended: '종료됨',
};

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 넥슨 공지의 KST 날짜시각 문자열("2026-12-20 00:00", 오프셋 없음)을 UTC 시각(ms)으로 바꾼다.
// 날짜 범위가 어긋난 값(13월, 40일 등)은 Date.UTC 가 넘쳐서 정규화하므로 직접 걸러낸다.
export function parseKstDateTime(value?: string | null): number | null {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(value.trim()) : null;
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute) - KST_OFFSET_MS;
  return Number.isFinite(ms) ? ms : null;
}

export interface EventBadgeInput {
  startAt: string;
  endAt: string;
  dateEventEnd?: string;
}

// 종료 시각: 오프셋이 있는 dateEventEnd 를 우선하고, 없으면 KST endAt 을 쓴다.
export function getEventEndMs(notice: EventBadgeInput): number | null {
  const parsedEnd = notice.dateEventEnd ? Date.parse(notice.dateEventEnd) : Number.NaN;
  if (Number.isFinite(parsedEnd)) return parsedEnd;
  return parseKstDateTime(notice.endAt);
}

export function getEventStartMs(notice: EventBadgeInput): number | null {
  return parseKstDateTime(notice.startAt);
}

// archived(지난 썬데이 상세)면 항상 종료됨. now 가 없으면(기준 시각 미제공) 진행 중으로 둔다 —
// 서버 렌더링과 하이드레이션 첫 렌더가 같은 값을 쓰도록 하기 위해서다.
export function getEventBadgeState(
  notice: EventBadgeInput,
  archived: boolean,
  now: { getTime(): number } | null
): EventBadgeState {
  if (archived) return 'ended';
  if (!now) return 'ongoing';
  const t = now.getTime();
  const startMs = getEventStartMs(notice);
  const endMs = getEventEndMs(notice);
  if (startMs !== null && t < startMs) return 'upcoming';
  if (endMs !== null && t > endMs) return 'ended';
  return 'ongoing';
}
