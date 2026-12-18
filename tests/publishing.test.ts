import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as Q from '../src/lib/publishing/queue';
import { MODULES } from '../src/modules/registry';

const plan = (p: Partial<Q.PlanRow> = {}): Q.PlanRow => ({ id: 'p', content_id: 'c', manifest_id: 'm', channel: 'threads',
  account_ref: null, scheduled_at: null, status: 'draft', created_at: '2026-12-01T00:00:00Z', ...p }); // 가상 값
const C = [{ id: 'c', title: '시험' }];

it('상태: 철회 > 취소 > 확인 불가 > 준비(게시됨 없음), 필터', () => {
  const st = (p: Partial<Q.PlanRow>, m = [{ id: 'm' }], r: { manifest_id: string }[] = []) => Q.joinQueue([plan(p)], C, m, r)[0].state;
  const rev = [{ manifest_id: 'm' }];
  expect([st({}), st({ status: 'cancelled' }), st({}, []), st({ status: 'cancelled' }, []), st({}, undefined, rev),
    st({ status: 'cancelled' }, [], rev)]).toEqual(['ready', 'cancelled', 'unverified', 'cancelled', 'withdrawn', 'withdrawn']);
  expect(Q.joinQueue([plan({ content_id: 'x' })], C, [], [])[0].title).toBeNull();
  for (const l of Object.values(Q.STATE_LABELS)) expect(l).toMatch(/미게시/);
  const items = Q.joinQueue([plan(), plan({ manifest_id: 'h' }), plan({ status: 'cancelled', channel: 'facebook_page' })], C, [{ id: 'm' }], []);
  const f = (ch: string, s: string) => Q.filterQueue(items, ch, s).length;
  expect([f('', ''), f('threads', ''), f('', 'unverified'), f('facebook_page', 'ready'), f('facebook_page', 'cancelled')]).toEqual([3, 2, 1, 0, 1]);
  expect(Q.scopeNote(200, true)).toBe('최근 200건 범위 기준(200건) — 더 오래된 항목은 목록·필터에 미포함');
});

it('미연동·조회 전용, partial', () => {
  expect(Q.ADAPTERS).toEqual({});
  expect(readFileSync('src/services/publishingService.ts', 'utf8')).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(|fetch\(/);
  expect(readFileSync('src/modules/publishing/PublishingPage.tsx', 'utf8')).not.toMatch(/게시하기|지금 발행|modules\/studio|studioService/);
  expect(MODULES.find((x) => x.id === 'publishing')?.status).toBe('partial');
});
