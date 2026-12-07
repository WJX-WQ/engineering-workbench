import { isRealDate } from './validation.js';

export type TodayOverride = string | (() => string);

export function businessToday(timeZone = process.env.BUSINESS_TIME_ZONE ?? 'Asia/Shanghai'): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function createToday(timeZone: string, override?: TodayOverride): () => string {
  // Validate the configured zone at startup, even when a test supplies a fixed day.
  new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
  return () => {
    const value = typeof override === 'function' ? override() : override ?? businessToday(timeZone);
    if (!isRealDate(value)) throw new Error('today 必须返回真实的 YYYY-MM-DD 日期');
    return value;
  };
}

export function addDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  if (date.getUTCFullYear() > 9999) return '9999-12-31';
  if (date.getUTCFullYear() < 1) return '0001-01-01';
  return date.toISOString().slice(0, 10);
}
