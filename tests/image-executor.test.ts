import { afterEach, expect, it, vi } from 'vitest';
import { ImageExecutor, type ImageProvider } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

// 게이트 ON·가상 값·민감 탐지 대역
vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
vi.mock('../netlify/lib/devloop/sensitive', () => ({ detectSensitive: (t: string) => (t === '[가상민감]' ? 'PHONE' : null) }));
afterEach(() => vi.unstubAllGlobals());

const TASK = '11111111-2222-4333-8444-555555555555', C1 = 'c0000000-0000-4000-8000-000000000001';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 칫솔 일러스트', ratio: '1536:1920' };
const K = (n: number | string) => ({ ...IMG, requestKey: `req-img-k${n}` });
type A = Record<string, unknown>;
const PRICE = { provider: 'runway', model_code: 'gpt_image_2_6_flare', size: '1536x1920', quality: 'high', currency: 'USD', per_image: 0.08 };
type Row = { id: string; status: string; max: number };

function fakeDb() {
  const rows = new Map<unknown, Row>(), patch: A = {};
  const db = { rows, patch, calls: [] as string[], settles: [] as A[], fail: new Set<string>(), lose: new Set<string>(), stub: {} as Record<string, (r: Row) => unknown> };
  const st = (r: Row, error: string | null = null) => ({ ok: !error, error, state: { reservation_id: r.id, status: r.status, max_krw: r.max } });
  const fns: Record<string, (a: A, r: Row) => unknown> = {
    svc_image_reserve: (a, r) => (r ? { ...st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null), reused: true } : st(rows.set(a.p_key, { id: `a0000000-0000-4000-8000-00000000000${rows.size + 1}`, status: 'reserved', max: 40 }).get(a.p_key)!)),
    svc_image_dispatch: (_, r) => (r.status !== 'reserved' ? st(r, 'NOT_RESERVED') : st(Object.assign(r, { status: 'dispatched' }))),
    svc_image_settle: (a, r) => (r.status === 'reserved' ? a.p_outcome !== 'released' : r.status !== 'dispatched' || (a.p_outcome === 'released' && a.p_code !== 'NOT_SENT'))
      ? { ...st(r, 'INVALID_TRANSITION'), applied: false } : { ...st(Object.assign(r, { status: a.p_outcome })), applied: true },
    svc_image_reservation_price_proof: (_, r) => ({ ok: true, error: null, proof: { reservation_id: r.id, content_id: C1, image_count: 1, status: r.status, max_krw: r.max,
      actual_krw: null, fx_usd_krw: 500, price_snapshot: { per_image: PRICE.per_image }, price: PRICE, ...patch } }),
  };
  const rpc: Rpc = {
    call: async <T,>(fn: string, a: A) => {
      await Promise.resolve();
      db.calls.push(fn);
      if (fn === 'svc_image_settle') db.settles.push(a);
      if (db.fail.has(fn)) throw new Error('timeout');
      const out = (db.stub[fn] ?? ((x: Row) => fns[fn](a, x)))(rows.get(a.p_key)!) as T;
      if (db.lose.has(fn)) throw new Error('lost');
      return out;
    },
  };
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
const dsp = (r: Row, x: A = {}) => ({ ok: true, error: null, state: { reservation_id: r.id, status: 'dispatched', max_krw: 40 }, ...x });

it('정상 1회 POST·job·스냅샷, 재호출 중복', async () => {
  const { db, rpc } = fakeDb(), http = fakeFetch(), i = { ...IMG }, pr = go(rpc, i);
  Object.assign(i, { promptText: 'x', ratio: '1920:1080', requestKey: 'req-img-zz' });
  expect(await pr).toEqual({ ok: true, status: 'submitted',
    job: { reservationId: db.rows.get(IMG.requestKey)!.id, requestKey: IMG.requestKey, contentId: C1, taskId: TASK, ratio: IMG.ratio, maxCents: 4000 } });
  expect(db.calls).toEqual(['svc_image_reserve', 'svc_image_reservation_price_proof', 'svc_image_dispatch']);
  expect(JSON.parse(String(http[0].body))).toEqual({ model: PRICE.model_code, promptText: IMG.promptText, ratio: IMG.ratio, quality: 'high', outputCount: 1, outputFormat: 'png' });
  expect(http[0].redirect).toBe('error');
  expect(await go(rpc, IMG)).toMatchObject({ status: 'duplicate', code: 'REQUEST_KEY_USED' });
  expect(http).toHaveLength(1);
});

it('검증 실패 RPC·fetch 0', async () => {
  const { db, rpc } = fakeDb(), http = fakeFetch();
  for (const [i, code, c] of [[{ ...IMG, ratio: '9:16' }, 'INVALID_REQUEST'], [{ ...IMG, requestKey: 'a.b.c' }, 'INVALID_REQUEST_KEY'],
    [IMG, 'INVALID_CONTENT_ID', 'c1'], [{ ...IMG, promptText: '[가상민감]' }, 'SENSITIVE_INPUT']] as const)
    expect(await go(rpc, i, undefined, c)).toEqual({ ok: false, status: 'invalid', sent: false, code });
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

it('거부·비소유·불일치 POST·정산 0', async () => {
  const http = fakeFetch(), { db, rpc } = fakeDb();
  db.fail.add('svc_image_reserve');
  expect(await go(rpc, IMG)).toMatchObject({ code: 'RESERVE_UNKNOWN' });
  db.fail.clear();
  for (const [n, [x, code]] of ([[{ ok: false, error: 'NOT_RESERVED' }, 'NOT_RESERVED'], [{ applied: false }, 'DISPATCH_NOT_APPLIED'],
    [{ state: { status: 'reserved' } }, 'DISPATCH_STATE_INVALID']] as [A, string][]).entries()) {
    db.stub.svc_image_dispatch = (r) => dsp(r, x);
    expect(await go(rpc, K(n))).toMatchObject({ ok: false, sent: false, code });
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

it('명백 미전송만 NOT_SENT 해제', async () => {
  const { db, rpc } = fakeDb(), f = (r: unknown): ImageProvider => ({ submitImage: async () => r as never });
  fakeFetch(() => json(500, {}));
  expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'uncertain', sent: true, code: 'HTTP_ERROR' });
  fakeFetch(() => Object.defineProperty(json(200, { id: TASK }), 'redirected', { value: true }));
  await go(rpc, K(1));
  expect(await go(rpc, K(2), f({ ok: false, code: 'INVALID_REQUEST', billing: 'not_sent' }))).toMatchObject({ status: 'released', sent: false });
  for (const [n, r] of [{ ok: false, code: 'DUPLICATE_SUBMIT', billing: 'not_sent' }, { ok: true, taskId: 'bad' }].entries()) await go(rpc, K(n + 3), f(r));
  await go(rpc, K(5), { submitImage: () => Promise.reject(new Error('x')) });
  expect(db.settles.map((a) => a.p_code)).toEqual(['HTTP_ERROR', 'REDIRECT_BLOCKED', 'NOT_SENT', 'DUPLICATE_SUBMIT', 'BAD_TASK_ID', 'SUBMIT_THREW']);
  expect([...db.rows.values()].map((r) => r.status).join()).toBe('uncertain,uncertain,released,uncertain,uncertain,uncertain');
});
