/**
 * 기간 필터 계산 (Asia/Seoul 기준, [from, to) 반개구간).
 * 한국은 서머타임이 없으므로 UTC+9 고정 오프셋으로 계산합니다.
 */
export type PeriodPreset = 'today' | '7d' | '30d' | '90d' | 'this_month' | 'last_month' | 'this_year' | 'custom';
export type Bucket = 'day' | 'week' | 'month';

export interface PeriodRange {
  from: Date;
  to: Date;
}

export interface PeriodState {
  preset: PeriodPreset;
  bucket: Bucket;
  /** custom 전용, 'YYYY-MM-DD' (KST, 양 끝 포함) */
  customFrom?: string;
  customTo?: string;
}

export const PRESET_LABELS: Record<PeriodPreset, string> = {
  today: '오늘',
  '7d': '최근 7일',
  '30d': '최근 30일',
  '90d': '최근 90일',
  this_month: '이번 달',
  last_month: '지난 달',
  this_year: '올해',
  custom: '직접 지정',
};

export const BUCKET_LABELS: Record<Bucket, string> = { day: '일별', week: '주별', month: '월별' };

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_PERIOD_DAYS = 400;

interface KstParts {
  y: number;
  m: number; // 0-11
  d: number;
}

function kstParts(date: Date): KstParts {
  const k = new Date(date.getTime() + KST_OFFSET_MS);
  return { y: k.getUTCFullYear(), m: k.getUTCMonth(), d: k.getUTCDate() };
}

/** KST 기준 해당 날짜 00:00 의 실제 시각 */
export function kstMidnight(y: number, m: number, d: number): Date {
  return new Date(Date.UTC(y, m, d) - KST_OFFSET_MS);
}

export function parseYmd(value: string): KstParts | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo || check.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

export function toYmd(date: Date): string {
  const p = kstParts(date);
  return `${p.y}-${String(p.m + 1).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

export function computeRange(state: PeriodState, now: Date = new Date()): PeriodRange {
  const t = kstParts(now);
  const tomorrow = kstMidnight(t.y, t.m, t.d + 1);
  switch (state.preset) {
    case 'today':
      return { from: kstMidnight(t.y, t.m, t.d), to: tomorrow };
    case '7d':
      return { from: kstMidnight(t.y, t.m, t.d - 6), to: tomorrow };
    case '30d':
      return { from: kstMidnight(t.y, t.m, t.d - 29), to: tomorrow };
    case '90d':
      return { from: kstMidnight(t.y, t.m, t.d - 89), to: tomorrow };
    case 'this_month':
      return { from: kstMidnight(t.y, t.m, 1), to: tomorrow };
    case 'last_month':
      return { from: kstMidnight(t.y, t.m - 1, 1), to: kstMidnight(t.y, t.m, 1) };
    case 'this_year':
      return { from: kstMidnight(t.y, 0, 1), to: tomorrow };
    case 'custom': {
      const f = state.customFrom ? parseYmd(state.customFrom) : null;
      const e = state.customTo ? parseYmd(state.customTo) : null;
      if (!f || !e) return { from: kstMidnight(t.y, t.m, t.d - 29), to: tomorrow };
      return { from: kstMidnight(f.y, f.m, f.d), to: kstMidnight(e.y, e.m, e.d + 1) };
    }
  }
}

export function validateRange(range: PeriodRange): string | null {
  if (!(range.to.getTime() > range.from.getTime())) return '종료일은 시작일 이후여야 합니다.';
  if (range.to.getTime() - range.from.getTime() > MAX_PERIOD_DAYS * DAY_MS) {
    return `조회 기간은 최대 ${MAX_PERIOD_DAYS}일입니다.`;
  }
  return null;
}

/** 기간 길이에 맞는 기본 집계 단위 */
export function suggestBucket(range: PeriodRange): Bucket {
  const days = (range.to.getTime() - range.from.getTime()) / DAY_MS;
  if (days <= 45) return 'day';
  if (days <= 180) return 'week';
  return 'month';
}

export function describeRange(range: PeriodRange): string {
  const last = new Date(range.to.getTime() - 1);
  const a = toYmd(range.from);
  const b = toYmd(last);
  return a === b ? a : `${a} ~ ${b}`;
}
