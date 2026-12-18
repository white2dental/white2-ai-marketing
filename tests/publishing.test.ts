import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as Q from '../src/lib/publishing/queue';
import { MODULES } from '../src/modules/registry';
import { listPublishQueue, QUERIES } from '../src/services/publishingService';

const read = (p: string) => readFileSync(p, 'utf8');
const plan = (p: Partial<Q.PlanRow> = {}): Q.PlanRow => ({ id: 'p', content_id: 'c', manifest_id: 'm', channel: 'threads',
  account_ref: null, scheduled_at: null, status: 'draft', created_at: '2026-12-01T00:00:00Z', ...p }); // 가상 값
const C = [{ id: 'c', title: '시험' }];

/** supabase-js 체인 흉내: 호출 기록, limit·in 적용, 오류 주입. 계획은 모두 같은 작성 시각 */
function fakeDb(n: number, error?: object) {
  const data: Record<string, object[]> = { studio_publish_plans: Array.from({ length: n }, (_, i) => plan({ id: `p${i}` })),
    contents: C, studio_release_manifests: [{ id: 'm' }], studio_release_revocations: [] };
  const calls: string[] = [];
  const from = (t: string) => {
    let rows = data[t];
    const log = [t];
    const b = {
      select: (c: string) => (log.push(c), b),
      order: (c: string, o: object) => (log.push(c + JSON.stringify(o)), b),
      limit: (k: number) => (log.push(`limit ${k}`), (rows = rows.slice(0, k)), b),
      in: (c: string, ids: string[]) => (log.push(`in ${c}`), (rows = rows.filter((r) => ids.includes((r as never)[c]))), b),
      then: (ok: (v: unknown) => unknown) => (calls.push(log.join('|')), Promise.resolve({ data: error ? null : rows, error }).then(ok)),
    };
    return b;
  };
  return { db: { from } as never, calls };
}

it('1,000건·동일 시각: 최근 200건 + 더 오래된 항목 표시, id 보조 정렬, 평면 SELECT 4개', async () => {
  const { db, calls } = fakeDb(1000);
  const r = await listPublishQueue(db);
  expect([r.items.length, r.older, r.items[0].state, r.items[0].title]).toEqual([200, true, 'ready', '시험']);
  expect(calls).toEqual([`studio_publish_plans|${QUERIES[0][1]}|created_at{"ascending":false}|id{"ascending":false}|limit 201`,
    ...QUERIES.slice(1).map(([t, c]) => `${t}|${c}|in ${t.endsWith('revocations') ? 'manifest_id' : 'id'}`)]);
  expect(Q.scopeNote(200, true)).toBe('최근 200건 범위 기준(200건) — 더 오래된 항목은 목록·필터에 미포함');
  expect((await listPublishQueue(fakeDb(200).db)).older).toBe(false);
  const e = fakeDb(0);
  expect([(await listPublishQueue(e.db)).items, e.calls.length]).toEqual([[], 1]);
  await expect(listPublishQueue(fakeDb(1, { code: '42501' }).db)).rejects.toMatchObject({ kind: 'forbidden' });
});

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
});

it('미연동·조회 전용, 서비스 SELECT = 로컬 DB 역할별 시험 SELECT, partial', () => {
  expect(Q.ADAPTERS).toEqual({});
  expect(read('src/services/publishingService.ts')).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(|fetch\(/);
  expect(read('src/modules/publishing/PublishingPage.tsx')).not.toMatch(/게시하기|지금 발행|더 불러오기|modules\/studio|studioService/);
  const sql = read('supabase/tests/publishing_read_test.sql');
  for (const [t, cols] of QUERIES) expect(sql).toContain(`select ${cols} from public.${t}`);
  expect(read('scripts/test-db.sh')).toMatch(/studio_test publishing_read_test/);
  expect(MODULES.find((x) => x.id === 'publishing')?.status).toBe('partial');
});
