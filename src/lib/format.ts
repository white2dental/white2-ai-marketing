const nf = new Intl.NumberFormat('ko-KR');
const krw = new Intl.NumberFormat('ko-KR', { style: 'currency', currency: 'KRW', maximumFractionDigits: 0 });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const dtf = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export const fmtNumber = (v: number | null | undefined): string => (v == null ? '—' : nf.format(v));
export const fmtKrw = (v: number | null | undefined): string => (v == null ? '—' : krw.format(v));
export const fmtUsd = (v: number | null | undefined): string => (v == null ? '—' : usd.format(v));
export const fmtPercent = (v: number | null | undefined, digits = 1): string =>
  v == null ? '—' : `${v.toFixed(digits)}%`;
export const fmtDateTime = (v: string | null | undefined): string => (v ? dtf.format(new Date(v)) : '—');

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}초`;
  return `${Math.floor(s / 60)}분 ${Math.round(s % 60)}초`;
}

/** 버킷 시작일(YYYY-MM-DD)을 축 라벨로 */
export function fmtBucketLabel(bucket: string, unit: 'day' | 'week' | 'month'): string {
  const [y, m, d] = bucket.split('-');
  if (unit === 'month') return `${y}.${m}`;
  if (unit === 'week') return `${m}.${d}주`;
  return `${m}.${d}`;
}
