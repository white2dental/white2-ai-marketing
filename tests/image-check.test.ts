import { afterEach, expect, it, vi } from 'vitest';
import { ImageChecker, type CheckProvider } from '../netlify/lib/production/imageCheck';
import type { ImageJob } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
afterEach(() => vi.unstubAllGlobals());

// 가상 값만
const TASK = '11111111-2222-4333-8444-555555555555', C1 = 'c0000000-0000-4000-8000-000000000001', R1 = 'a0000000-0000-4000-8000-000000000001';
const JOB: ImageJob = { reservationId: R1, requestKey: 'req-img-0001', contentId: C1, taskId: TASK, ratio: '1536:1920', maxCents: 4000 };
const OUT = 'https://example.invalid/out.png';
const PRICE = { provider: 'runway', model_code: 'gpt_image_2_6_flare', size: '1536x1920', quality: 'high', currency: 'USD', per_image: 0.08 };
type A = Record<string, unknown>;

/** svc_image_settle(20261217000100) 전이 규칙 대역 */
function fakeDb(status = 'dispatched') {
  const row = { id: R1, status, actual: null as number | null };
  const db = { row, calls: [] as string[], settles: [] as A[], fail: new Set<string>(), stub: {} as Record<string, () => unknown> };
  const st = (err: string | null) => ({ ok: !err, error: err, state: { reservation_id: row.id, status: row.status, max_krw: 40, actual_krw: row.actual } });
  const settle = (a: A) => {
    const to = a.p_outcome as string, krw = to === 'committed' ? 40 * Number(a.p_actual) : null;
    if (['committed', 'released'].includes(row.status) || (row.status === 'uncertain' && to !== 'committed'))
      return { ...st(row.status === to && row.actual === krw ? null : 'ALREADY_SETTLED'), applied: false };
    if (row.status === 'reserved' && to !== 'released') return { ...st('INVALID_TRANSITION'), applied: false };
    Object.assign(row, { status: to, actual: krw });
    return { ...st(null), applied: true };
  };
  const fns: Record<string, (a: A) => unknown> = {
    svc_image_settle: settle,
    svc_image_reservation_price_proof: () => ({ ok: true, error: null, proof: { reservation_id: row.id, content_id: C1, image_count: 1, status: row.status,
      max_krw: 40, actual_krw: row.actual, actual_images: row.actual === null ? null : 1, fx_usd_krw: 500, price_snapshot: { per_image: 0.08 }, price: PRICE } }),
  };
  const rpc: Rpc = {
    // 비 async: sync: 실패는 호출 기록 후 Promise 가 아닌 동기 throw
    call: <T,>(fn: string, a: A): Promise<T> => {
      db.calls.push(fn);
      if (fn === 'svc_image_settle') db.settles.push(a);
      if (db.fail.has(`sync:${fn}`)) throw new Error('sync');
      return (async () => {
        await Promise.resolve();
        if (db.fail.has(fn)) throw new Error('timeout');
        return (db.stub[fn] ?? (() => fns[fn](a)))() as T;
      })();
    },
  };
  return { db, rpc };
}
const task = (state: string, extra: A = {}) => ({ ok: true, taskId: TASK, state, outputs: state === 'succeeded' ? [OUT] : [], failureCode: null, ...extra });
const prov = (r: unknown): CheckProvider & { n: number } => {
  const p = { n: 0, getTask: async () => (p.n++, r as never) };
  return p;
};
const run = (rpc: Rpc, provider: CheckProvider, j: ImageJob = JOB) => new ImageChecker({ rpc, provider }).check(j);

it('성공 1장: 증빙→committed 1회, 재확인은 duplicate', async () => {
  const { db, rpc } = fakeDb(), p = prov(task('succeeded'));
  expect(await run(rpc, p)).toEqual({ ok: true, status: 'committed', outputs: [OUT], actualCents: 4000 });
  expect(db.calls.join()).toBe('svc_image_reservation_price_proof,svc_image_settle');
  expect(db.settles[0]).toEqual({ p_id: R1, p_key: JOB.requestKey, p_outcome: 'committed', p_actual: 1, p_code: 'SUCCEEDED' });
  expect(await run(rpc, p)).toEqual({ ok: false, status: 'duplicate', code: 'ALREADY_COMMITTED' });
  expect([db.row.status, db.row.actual, db.settles.length]).toEqual(['committed', 40, 2]);
});

it('늦은 성공: uncertain → committed', async () => {
  const { db, rpc } = fakeDb('uncertain');
  expect(await run(rpc, prov(task('succeeded')))).toMatchObject({ ok: true, status: 'committed' });
  expect([db.row.status, db.settles.length]).toEqual(['committed', 1]);
});

it('경합 check 2건: 1건만 소유, 나머지 duplicate', async () => {
  const { db, rpc } = fakeDb(), p = prov(task('succeeded'));
  const rs = await Promise.all([run(rpc, p), run(rpc, p)]);
  expect(rs.map((r) => r.status).sort()).toEqual(['committed', 'duplicate']);
  expect([p.n, db.settles.filter((a) => a.p_outcome === 'committed').length, db.row.status]).toEqual([2, 2, 'committed']);
});

it('pending·unknown·응답 불일치: RPC 0회', async () => {
  const { db, rpc } = fakeDb();
  const cases: [CheckProvider, string, string][] = [
    [prov(task('in_progress')), 'pending', 'IN_PROGRESS'],
    [prov(task('unknown')), 'unknown', 'STATUS_UNKNOWN'],
    [prov(task('succeeded', { taskId: R1 })), 'unknown', 'TASK_MISMATCH'],
    [prov({ ok: false, code: 'TIMEOUT', billing: 'uncertain' }), 'unknown', 'TIMEOUT'],
    [prov(null), 'unknown', 'STATUS_UNKNOWN'],
    [prov('x'), 'unknown', 'STATUS_UNKNOWN'],
    [{ getTask: () => Promise.reject(new Error('x')) }, 'unknown', 'STATUS_UNKNOWN'],
    [{ getTask: () => { throw new Error('sync'); } }, 'unknown', 'STATUS_UNKNOWN'],
  ];
  for (const [p, status, code] of cases) expect(await run(rpc, p)).toEqual({ ok: false, status, code });
  expect([db.calls, db.row.status]).toEqual([[], 'dispatched']);
});

it('근거 없음 → uncertain 유지(해제·0원 확정 없음)', async () => {
  const cases: [unknown, string][] = [[task('failed'), 'PROVIDER_FAILED'], [task('cancelled'), 'PROVIDER_CANCELLED'],
    [task('succeeded', { outputs: [OUT, OUT] }), 'OUTPUT_COUNT_MISMATCH'], [task('succeeded', { outputs: [] }), 'OUTPUT_COUNT_MISMATCH'],
    ...['', '   ', ` ${OUT}`, `${OUT}\n`, 'http://example.invalid/a.png', 'not a url', null, 1].map((o) => [task('succeeded', { outputs: [o] }), 'OUTPUT_INVALID'] as [unknown, string])];
  for (const [t, code] of cases) {
    const { db, rpc } = fakeDb();
    expect(await run(rpc, prov(t))).toEqual({ ok: false, status: 'uncertain', code });
    expect([db.calls.join(), db.settles[0].p_outcome, db.row.status]).toEqual(['svc_image_settle', 'uncertain', 'uncertain']);
  }
  const { db, rpc } = fakeDb('uncertain'); // 이미 uncertain: applied:false 도 유지
  expect(await run(rpc, prov(task('failed')))).toMatchObject({ status: 'uncertain' });
  expect(db.row.status).toBe('uncertain');
});

it('uncertain 응답 계약 위반(actual_krw·applied) → conflict', async () => {
  const ok = { ok: true, error: null, applied: true };
  for (const r of [{ ...ok, state: { reservation_id: R1, status: 'uncertain', max_krw: 40, actual_krw: 40 } },
    { ...ok, applied: undefined, state: { reservation_id: R1, status: 'uncertain', max_krw: 40, actual_krw: null } },
    { ...ok, applied: 'true', state: { reservation_id: R1, status: 'uncertain', max_krw: 40, actual_krw: null } },
    { ...ok, state: { reservation_id: R1, status: 'uncertain', max_krw: 40 } }]) {
    const { db, rpc } = fakeDb();
    db.stub.svc_image_settle = () => r;
    expect(await run(rpc, prov(task('failed')))).toEqual({ ok: false, status: 'conflict', code: 'PROVIDER_FAILED' });
    expect(db.settles.length).toBe(1);
  }
});

it('증빙 실패·금액 불일치 → committed 0', async () => {
  for (const [stub, j] of [[() => ({ ok: false, error: 'X' })], [() => { throw new Error('t'); }], [undefined, { ...JOB, maxCents: 4100 }]] as const) {
    const { db, rpc } = fakeDb();
    if (stub) db.stub.svc_image_reservation_price_proof = stub;
    expect(await run(rpc, prov(task('succeeded')), j ?? JOB)).toEqual({ ok: false, status: 'uncertain', code: 'PRICE_PROOF_FAILED' });
    expect([db.settles.map((a) => a.p_outcome).join(), db.row.status]).toEqual(['uncertain', 'uncertain']);
  }
});

it('settle 응답 불명·불일치 fail closed', async () => {
  const bad: [(() => unknown) | null, string, string][] = [
    [null, 'settle_unknown', 'SETTLE_UNKNOWN'],
    [() => ({ ok: true, error: null, applied: true, state: { reservation_id: 'x', status: 'committed', max_krw: 40, actual_krw: 40 } }), 'conflict', 'SETTLE_STATE_INVALID'],
    [() => ({ ok: true, error: null, applied: true, state: { reservation_id: R1, status: 'uncertain', max_krw: 40, actual_krw: null } }), 'conflict', 'SETTLE_STATE_INVALID'],
    [() => ({ ok: true, error: null, applied: true, state: { reservation_id: R1, status: 'committed', max_krw: 40, actual_krw: 80 } }), 'conflict', 'SETTLE_STATE_INVALID'],
    [() => ({ ok: false, error: 'ACTUAL_EXCEEDS_RESERVED', applied: true, state: { reservation_id: R1, status: 'uncertain' } }), 'conflict', 'ACTUAL_EXCEEDS_RESERVED'],
    ...[undefined, null, 'false', 0, 1].map((applied) => [() => ({ ok: true, error: null, applied, state: { reservation_id: R1, status: 'committed', max_krw: 40, actual_krw: 40 } }),
      'conflict', 'SETTLE_APPLIED_INVALID'] as [() => unknown, string, string]),
    [() => ({ ok: true, error: null, applied: false, state: { reservation_id: R1, status: 'committed', max_krw: 40, actual_krw: 40 } }), 'duplicate', 'ALREADY_COMMITTED'],
  ];
  for (const [stub, status, code] of bad) {
    const { db, rpc } = fakeDb();
    if (stub) db.stub.svc_image_settle = stub; else db.fail.add('svc_image_settle');
    expect(await run(rpc, prov(task('succeeded')))).toEqual({ ok: false, status, code });
    expect(db.settles.length).toBe(1);
  }
  const { db, rpc } = fakeDb();
  db.fail.add('sync:svc_image_settle'); // 동기 throw: 정확히 1회 호출, 재시도 없음
  expect(() => rpc.call('svc_image_settle', {})).toThrow('sync');
  db.calls.length = 0; db.settles.length = 0;
  expect(await run(rpc, prov(task('failed')))).toEqual({ ok: false, status: 'settle_unknown', code: 'PROVIDER_FAILED' });
  expect([db.calls.join(), db.settles.length]).toEqual(['svc_image_settle', 1]);
  db.calls.length = 0;
  expect(await run(rpc, prov(task('succeeded')))).toEqual({ ok: false, status: 'settle_unknown', code: 'SETTLE_UNKNOWN' });
  expect([db.calls.join(), db.row.status]).toEqual(['svc_image_reservation_price_proof,svc_image_settle', 'dispatched']);
  db.row.status = 'released'; // 이미 다른 종결 → ALREADY_SETTLED
  db.fail.clear();
  expect(await run(rpc, prov(task('succeeded')))).toEqual({ ok: false, status: 'conflict', code: 'PRICE_PROOF_FAILED' });
  expect(db.row.status).toBe('released');
});

it('잘못된 job: 조회·RPC 0회, 실제 어댑터 GET 1회', async () => {
  const { db, rpc } = fakeDb(), p = prov(task('succeeded'));
  for (const j of [null, { ...JOB, taskId: 'bad' }, { ...JOB, requestKey: 'a.b' }, { ...JOB, ratio: '9:16' }, { ...JOB, maxCents: 0 }, { ...JOB, maxCents: 1.5 }, { ...JOB, contentId: 1 }])
    expect(await run(rpc, p, j as never)).toEqual({ ok: false, status: 'invalid', code: 'INVALID_JOB' });
  expect([p.n, db.calls.length]).toEqual([0, 0]);
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (u: string, i: RequestInit) => (urls.push(`${i.method} ${u}`), new Response(JSON.stringify({ id: TASK, status: 'SUCCEEDED', output: [OUT] }))));
  expect(await run(rpc, new RunwayAdapter({ apiKey: 'fake', ledger: memoryLedger(), timeoutMs: 50 }))).toMatchObject({ ok: true, outputs: [OUT] });
  expect(urls).toEqual([`GET https://api.dev.runwayml.com/v1/tasks/${TASK}`]);
});
