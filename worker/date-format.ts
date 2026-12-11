export const KOREAN_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

export interface ParsedYmd {
  year: number;
  month: number;
  day: number;
  weekday: string;
}

export function parseYmd(value?: string | null): ParsedYmd | null {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim()) : null;
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const weekday = KOREAN_WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return weekday ? { year, month, day, weekday } : null;
}
