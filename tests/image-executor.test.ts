import { afterEach, expect, it, vi } from 'vitest';
import { ImageExecutor, type ImageProvider } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

// 게이트 ON·민감 탐지 대역
vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
vi.mock('../netlify/lib/devloop/sensitive', () => ({ detectSensitive: (t: string) => (t === '[가상민감]' ? 'PHONE' : null) }));
afterEach(() => vi.unstubAllGlobals());

const TASK = '11111111-2222-4333-8444-555555555555', C1 = 'c0000000-0000-4000-8000-000000000001';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 칫솔 일러스트', ratio: '1536:1920' };
const K = (n: number) => ({ ...IMG, requestKey: `req-img-k${n}` });
type A = Record<string, unknown>;
const PRICE = { provider: 'runway', model_code: 'gpt_image_2_6_flare', size: '1536x1920', quality: 'high', currency: 'USD', per_image: 0.08 };
type Row = { id: string; status: string; max: number };

function fakeDb() {
  const rows = new Map<unknown, Row>(), patch: A = {};
  const db = { rows, patch, jobs: new Map<string, A>(), job: {} as A, regs: [] as A[], calls: [] as string[], settles: [] as A[], fail: new Set<string>(), lose: new Set<string>(), stub: {} as Record<string, (r: Row) => unknown> };
  const st = (r: Row, error: string | null = null) => ({ ok: !error, error, state: { reservation_id: r.id, status: r.status, max_krw: r.max } });
  const fns: Record<string, (a: A, r: Row) => unknown> = {
    svc_image_reserve: (a, r) => (r ? { ...st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null), reused: true } : st(rows.set(a.p_key, { id: `a0000000-0000-4000-8000-00000000000${rows.size + 1}`, status: 'reserved', max: 40 }).get(a.p_key)!)),
    svc_image_dispatch: (_, r) => (r.status !== 'reserved' ? st(r, 'NOT_RESERVED') : st(Object.assign(r, { status: 'dispatched' }))),
    svc_image_settle: (a, r) => (r.status === 'reserved' ? a.p_outcome !== 'released' : r.status !== 'dispatched' || (a.p_outcome === 'released' && a.p_code !== 'NOT_SENT'))
      ? { ...st(r, 'INVALID_TRANSITION'), applied: false } : { ...st(Object.assign(r, { status: a.p_outcome })), applied: true },
    svc_image_reservation_price_proof: (_, r) => ({ ok: true, error: null, proof: { reservation_id: r.id, content_id: C1, image_count: 1, status: r.status, max_krw: r.max,
      actual_krw: null, fx_usd_krw: 500, price_snapshot: { per_image: PRICE.per_image }, price: PRICE, ...patch } }),
    // 원장 계약(20261221000100) 축약: 같은 예약·인자 재호출은 저장값, task 중복은 거부
    svc_imgjob_register: (a, r) => {
      const prev = db.jobs.get(r.id), dup = [...db.jobs.values()].some((j) => j.provider_task_id === a.p_task);
      if (prev) return prev.provider_task_id === a.p_task ? { ok: true, error: null, job: prev } : { ok: false, error: 'JOB_ALREADY_REGISTERED' };
      if (dup || r.status !== 'dispatched') return { ok: false, error: dup ? 'TASK_ID_CONFLICT' : 'NOT_DISPATCHED' };
      const job = { reservation_id: r.id, content_id: a.p_content, provider_task_id: a.p_task, provider: a.p_provider, model_code: a.p_model,
        size: a.p_size, quality: a.p_quality, image_count: a.p_count, max_krw: Number(a.p_max_krw), late: false, ...db.job };
      db.jobs.set(r.id, job);
      return { ok: true, error: null, job };
    },
  };
  const call = async <T,>(fn: string, a: A) => {
    await Promise.resolve();
    db.calls.push(fn);
    if (fn === 'svc_image_settle') db.settles.push(a);
    if (db.fail.has(fn)) throw new Error('timeout');
    const out = (db.stub[fn] ?? ((x: Row) => fns[fn](a, x)))(rows.get(a.p_key)!) as T;
    if (db.lose.has(fn)) throw new Error('lost');
    return out;
  };
  const rpc: Rpc = { call: <T,>(fn: string, a: A) => { if (fn === 'svc_imgjob_register') db.regs.push(a); if (db.fail.has(`sync:${fn}`)) throw new Error('sync'); return call<T>(fn, a); } };
  return { db, rpc };
}
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
function fakeFetch(post: () => unknown = () => json(200, { id: TASK })) {
  const calls: RequestInit[] = [];
  vi.stubGlobal('fetch', async (_u: string, i: RequestInit) => (calls.push(i), post()));
  return calls;
}
const go = (rpc: Rpc, i: typeof IMG, provider: ImageProvider = new RunwayAdapter({ apiKey: 'fake', ledger: memoryLedger(), timeoutMs: 50 }), c = C1) =>
  new ImageExecutor({ rpc, provider }).start(c, i);

it('정상 1회·스냅샷·중복', async () => {
  const { db, rpc } = fakeDb(), http = fakeFetch(), i = { ...IMG }, pr = go(rpc, i);
  Object.assign(i, { promptText: 'x', ratio: '1920:1080', requestKey: 'req-img-zz' });
  expect(await pr).toEqual({ ok: true, status: 'submitted',
    job: { reservationId: db.rows.get(IMG.requestKey)!.id, requestKey: IMG.requestKey, contentId: C1, taskId: TASK, ratio: IMG.ratio, maxCents: 4000 } });
  expect(db.calls.join()).toBe('svc_image_reserve,svc_image_reservation_price_proof,svc_image_dispatch,svc_imgjob_register');
  expect(db.regs).toEqual([{ p_id: db.rows.get(IMG.requestKey)!.id, p_key: IMG.requestKey, p_content: C1, p_task: TASK, p_provider: 'runway',
    p_model: PRICE.model_code, p_size: PRICE.size, p_quality: 'high', p_count: 1, p_max_krw: '40.00' }]);
  expect(http[0].body).toBe(`{"model":"${PRICE.model_code}","promptText":"${IMG.promptText}","ratio":"${IMG.ratio}","quality":"high","outputCount":1,"outputFormat":"png"}`);
  expect(http[0].redirect).toBe('error');
  expect(await go(rpc, IMG)).toMatchObject({ status: 'duplicate', code: 'REQUEST_KEY_USED' });
  expect([http.length, db.regs.length, db.settles.length]).toEqual([1, 1, 0]);
});

it('검증 실패 RPC·fetch 0', async () => {
  const { db, rpc } = fakeDb(), http = fakeFetch();
  for (const [i, code, c] of [[{ ...IMG, ratio: '9:16' }, 'INVALID_REQUEST'], [{ ...IMG, requestKey: 'a.b.c' }, 'INVALID_REQUEST_KEY'],
    [IMG, 'INVALID_CONTENT_ID', 'c1'], [{ ...IMG, promptText: '[가상민감]' }, 'SENSITIVE_INPUT']] as const)
    expect(await go(rpc, i, undefined, c)).toMatchObject({ status: 'invalid', code });
  expect([db.calls, http]).toEqual([[], []]);
});

it('dispatch 불명·재시도 fail closed', async () => {
  for (const lost of [0, 1]) {
    const { db, rpc } = fakeDb(), http = fakeFetch();
    (lost ? db.lose : db.fail).add('svc_image_dispatch');
    expect(await go(rpc, IMG)).toMatchObject({ status: 'rpc_error', sent: false, code: 'DISPATCH_UNKNOWN' });
    [db.fail, db.lose].forEach((x) => x.clear());
    const rs = await Promise.all([go(rpc, IMG), go(rpc, IMG)]);
    expect(rs.map((r) => !r.ok && r.code)).toEqual(Array(2).fill(lost ? 'REQUEST_KEY_USED' : 'RESERVATION_REUSED'));
    expect([http.length, db.settles.length, db.rows.get(IMG.requestKey)?.status]).toEqual([0, 0, lost ? 'dispatched' : 'reserved']);
  }
});

it('거부·불일치 POST·정산 0', async () => {
  const http = fakeFetch(), { db, rpc } = fakeDb();
  db.fail.add('sync:svc_image_reserve');
  expect(await go(rpc, IMG)).toMatchObject({ code: 'RESERVE_UNKNOWN' });
  db.fail.clear();
  for (const [n, [x, m]] of ([[{ ok: false, error: 'NOT_RESERVED' }], [{ applied: false }], [{}, { reservation_id: 'x' }], [{}, { status: 'reserved' }], [{}, { max_krw: 41 }]] as A[][]).entries()) {
    db.stub.svc_image_dispatch = (r) => ({ ok: true, error: null, state: { reservation_id: r.id, status: 'dispatched', max_krw: 40, ...m }, ...x });
    expect(await go(rpc, K(n))).toMatchObject({ ok: false, sent: false, code: ['NOT_RESERVED', 'DISPATCH_NOT_APPLIED'][n] ?? 'DISPATCH_STATE_INVALID' });
  }
  expect([http.length, db.settles.length]).toEqual([0, 0]);
});

it('증빙 실패: reserved 만 해제', async () => {
  const http = fakeFetch(), { db, rpc } = fakeDb();
  db.patch.status = 'dispatched';
  expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'released', sent: false, code: 'PRICE_PROOF_FAILED' });
  delete db.patch.status;
  db.stub.svc_image_reservation_price_proof = (r) => (r.status = 'dispatched', {});
  expect(await go(rpc, K(1))).toMatchObject({ status: 'settle_unknown', sent: false });
  expect([[...db.rows.values()].map((r) => r.status).join(), db.settles.map((a) => a.p_code).join(), http.length])
    .toEqual(['released,dispatched', 'PRICE_PROOF_FAILED,PRICE_PROOF_FAILED', 0]);
});

it('미전송만 해제', async () => {
  const { db, rpc } = fakeDb(), f = (r: unknown): ImageProvider => ({ submitImage: async () => r as never });
  fakeFetch(() => json(500, {}));
  expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'uncertain', sent: true, code: 'HTTP_ERROR' });
  fakeFetch(() => Object.defineProperty(json(200, { id: TASK }), 'redirected', { value: true }));
  await go(rpc, K(1));
  expect(await go(rpc, K(2), f({ ok: false, code: 'INVALID_REQUEST', billing: 'not_sent' }))).toMatchObject({ status: 'released', sent: false });
  await go(rpc, K(3), f({ ok: false, code: 'DUPLICATE_SUBMIT', billing: 'not_sent' }));
  await go(rpc, K(4), f({ ok: true, taskId: 'bad' }));
  await go(rpc, K(5), { submitImage: () => Promise.reject(new Error('x')) });
  const thr = vi.fn(() => { throw new Error('sync'); });
  expect(await go(rpc, K(6), { submitImage: thr })).toMatchObject({ status: 'uncertain', sent: true });
  db.fail.add('sync:svc_image_settle');
  expect(await go(rpc, K(7), { submitImage: thr })).toMatchObject({ status: 'settle_unknown', sent: true });
  expect(thr).toHaveBeenCalledTimes(2);
  expect(db.settles.map((a) => a.p_code).join()).toBe('HTTP_ERROR,REDIRECT_BLOCKED,NOT_SENT,DUPLICATE_SUBMIT,BAD_TASK_ID,SUBMIT_THREW,SUBMIT_THREW');
  expect([...db.rows.values()].map((r) => r.status).join()).toBe('uncertain,uncertain,released,uncertain,uncertain,uncertain,uncertain,dispatched');
});


it('원장 등록: 대문자 task 정규화·동일 재등록 안전', async () => {
  const { db, rpc } = fakeDb(), up: ImageProvider = { submitImage: async () => ({ ok: true, taskId: TASK.toUpperCase() }) as never };
  const r = await go(rpc, IMG, up);
  expect(r).toMatchObject({ ok: true, status: 'submitted', job: { taskId: TASK } });
  const again = await rpc.call<A>('svc_imgjob_register', db.regs[0]); // 재시작 시 같은 인자 = 저장 결과 그대로
  expect([again.ok, again.job]).toEqual([true, db.jobs.get(db.rows.get(IMG.requestKey)!.id)]);
  const sub = vi.fn(up.submitImage);
  expect(await go(rpc, IMG, { submitImage: sub })).toMatchObject({ status: 'duplicate', sent: false });
  expect([sub.mock.calls.length, db.regs.length, db.settles.length]).toEqual([0, 2, 0]);
});

it('원장 등록 실패·불명·late·불일치: submitted 금지, 재POST 없이 uncertain', async () => {
  type D = ReturnType<typeof fakeDb>['db'];
  const bad = (m: A) => (d: D) => { d.stub.svc_imgjob_register = (r) => ({ ok: true, error: null, job: { reservation_id: r.id, content_id: C1,
    provider_task_id: TASK, provider: 'runway', model_code: PRICE.model_code, size: PRICE.size, quality: 'high', image_count: 1, max_krw: 40, late: false, ...m } }); };
  const deny = (v: unknown) => (d: D) => { d.stub.svc_imgjob_register = () => v; };
  const cases: [(d: D) => void, string][] = [
    [(d) => d.fail.add('svc_imgjob_register'), 'JOB_REGISTER_UNKNOWN'],
    [(d) => d.fail.add('sync:svc_imgjob_register'), 'JOB_REGISTER_UNKNOWN'],
    [(d) => d.lose.add('svc_imgjob_register'), 'JOB_REGISTER_UNKNOWN'],
    [(d) => { d.job.late = true; }, 'JOB_LATE'], [bad({ late: 'false' }), 'JOB_LATE'],
    [deny({ ok: false, error: 'TASK_ID_CONFLICT' }), 'TASK_ID_CONFLICT'], [deny({ ok: false, error: 'bad code!' }), 'JOB_REGISTER_DENIED'],
    [deny({ ok: true, error: null }), 'JOB_STATE_INVALID'], [deny({ ok: true, error: 'X', job: {} }), 'X'],
    ...[{ reservation_id: 'a0000000-0000-4000-8000-000000000099' }, { content_id: TASK }, { provider_task_id: C1 }, { provider: 'x' },
      { model_code: 'x' }, { size: '1088x1920' }, { quality: 'low' }, { image_count: '1' }, { max_krw: 41 }, { max_krw: '40.001' }]
      .map((m) => [bad(m), 'JOB_STATE_INVALID'] as [(d: D) => void, string]),
  ];
  for (const [set, code] of cases) {
    const http = fakeFetch(), { db, rpc } = fakeDb();
    set(db);
    expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'uncertain', sent: true, code });
    [db.fail, db.lose].forEach((x) => x.clear());
    db.stub = {}; db.job = {};
    expect(await go(rpc, IMG)).toMatchObject({ status: 'duplicate', sent: false }); // 재시작해도 재POST·재등록 없음
    expect([http.length, db.regs.length, db.settles.map((x) => `${x.p_outcome}:${x.p_code}`).join(), db.rows.get(IMG.requestKey)!.status])
      .toEqual([1, 1, `uncertain:${code}`, 'uncertain']);
  }
});

it('원장 등록 실패 후 정산 불명 → settle_unknown', async () => {
  fakeFetch();
  const { db, rpc } = fakeDb();
  db.fail.add('svc_imgjob_register').add('sync:svc_image_settle');
  expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'settle_unknown', sent: true, code: 'JOB_REGISTER_UNKNOWN' });
  expect(db.rows.get(IMG.requestKey)!.status).toBe('dispatched');
});
