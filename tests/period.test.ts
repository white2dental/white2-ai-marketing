import { describe, expect, it } from 'vitest';
import { computeRange, describeRange, parseYmd, suggestBucket, toYmd, validateRange } from '../src/lib/period';

// 2026-12-07 10:30 KST == 2026-12-07T01:30:00Z
const NOW = new Date('2026-12-07T01:30:00Z');

describe('computeRange (KST)', () => {
  it('today = KST midnight to next midnight', () => {
    const r = computeRange({ preset: 'today', bucket: 'day' }, NOW);
    expect(r.from.toISOString()).toBe('2026-12-06T15:00:00.000Z');
    expect(r.to.toISOString()).toBe('2026-12-07T15:00:00.000Z');
  });

  it('handles KST date different from UTC date', () => {
    // 2026-12-07 08:00 KST == 2026-12-06T23:00Z (UTC 기준으로는 6일)
    const r = computeRange({ preset: 'today', bucket: 'day' }, new Date('2026-12-06T23:00:00Z'));
    expect(toYmd(r.from)).toBe('2026-12-07');
  });

  it('7d includes today and 6 previous days', () => {
    const r = computeRange({ preset: '7d', bucket: 'day' }, NOW);
    expect(describeRange(r)).toBe('2026-12-01 ~ 2026-12-07');
  });

  it('last_month spans the whole previous month', () => {
    const r = computeRange({ preset: 'last_month', bucket: 'day' }, NOW);
    expect(describeRange(r)).toBe('2026-11-01 ~ 2026-11-30');
  });

  it('this_month in January rolls correctly for last_month', () => {
    const r = computeRange({ preset: 'last_month', bucket: 'day' }, new Date('2027-01-10T00:00:00Z'));
    expect(describeRange(r)).toBe('2026-12-01 ~ 2026-12-31');
  });

  it('custom range is inclusive of both ends', () => {
    const r = computeRange({ preset: 'custom', bucket: 'day', customFrom: '2026-10-01', customTo: '2026-10-31' }, NOW);
    expect(describeRange(r)).toBe('2026-10-01 ~ 2026-10-31');
    expect(validateRange(r)).toBeNull();
  });

  it('rejects reversed and too-long ranges', () => {
    const rev = computeRange({ preset: 'custom', bucket: 'day', customFrom: '2026-10-31', customTo: '2026-10-01' }, NOW);
    expect(validateRange(rev)).not.toBeNull();
    const long = computeRange({ preset: 'custom', bucket: 'day', customFrom: '2024-01-01', customTo: '2026-01-01' }, NOW);
    expect(validateRange(long)).not.toBeNull();
  });

  it('parseYmd rejects invalid dates', () => {
    expect(parseYmd('2026-02-30')).toBeNull();
    expect(parseYmd('2026/01/01')).toBeNull();
    expect(parseYmd('2026-02-28')).not.toBeNull();
  });

  it('suggests bucket by length', () => {
    expect(suggestBucket(computeRange({ preset: '30d', bucket: 'day' }, NOW))).toBe('day');
    expect(suggestBucket(computeRange({ preset: '90d', bucket: 'day' }, NOW))).toBe('week');
    expect(suggestBucket(computeRange({ preset: 'this_year', bucket: 'day' }, NOW))).toBe('month');
  });
});
