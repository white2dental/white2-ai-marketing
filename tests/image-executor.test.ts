import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageExecutor, type ImageJob } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
afterEach(() => vi.unstubAllGlobals());

const TASK = '11111111-2222-4333-8444-555555555555';
const OUT = 'https://example.invalid/out.png';
const IMG = { requestKey: 'req-img-0001', promptText: 'toothbrush art', ratio: '1536:1920' };

type Row = { id: string; status: string; max: number; actual: number | null };
type A = Record<string, unknown>;
// fail: before apply, lose: applied but response lost
function fakeDb(opt: { deny?: string; max?: number } = {}) {
  const rows = new Map<unknown, Row>();
  const db = { rows, fail: new Set<string>(), lose: new Set<string>(), stub: {} as Record<string, (r: Row) => unknown> };
  const st = (r: Row, error: string | null = null, applied?: boolean) =>
    ({ ok: !error, error, applied, state: { reservation_id: r.id, status: r.status, max_krw: r.max, actual_krw: r.actual } });
  const fns: Record<string, (a: A, r: Row) => unknown> = {
    svc_image_reserve: (a, r) => r ? st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null) : opt.deny ? { ok: false, error: opt.deny }
      : st(rows.set(a.p_key, { id: `r${rows.size + 1}`, status: 'reserved', max: opt.max ?? 40, actual: null }).get(a.p_key)!),
    svc_image_dispatch: (_, r) => (r.status !== 'reserved' ? st(r, 'NOT_RESERVED') : st(Object.assign(r, { status: 'dispatched' }))),
    svc_image_settle: (a, r) => {
      const to = a.p_outcome as string;
      if (r.status !== 'dispatched' && !(r.status === 'uncertain' && to === 'committed')) return st(r, r.status !== to ? 'ALREADY_SETTLED' : null, false);
      return st(Object.assign(r, { status: to, actual: to === 'committed' ? r.max : null }), null, true);
    },
  };
  const rpc: Rpc = {
    call: async <T,>(fn: string, a: A) => {
      await Promise.resolve();
      if (db.fail.has(fn)) throw new Error('rpc timed out');
      const r = rows.get(a.p_key)!, out = (db.stub[fn] ?? ((x: Row) => fns[fn](a, x)))(r) as T;
      if (db.lose.has(fn)) throw new Error('response lost');
      return out;
    },
  };
  return { db, rpc };
}

function fakeFetch(post: () => unknown, get: () => unknown = () => json(200, { id: TASK, status: 'RUNNING' })) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => (calls.push(init.method!), init.method === 'POST' ? post() : get()));
  return calls;
}
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const ok = () => json(200, { id: TASK });
const done = (output: unknown[] = [OUT]) => () => json(200, { id: TASK, status: 'SUCCEEDED', output });
const failed = () => json(200, { id: TASK, status: 'FAILED', failureCode: 'X' });
const make = (rpc: Rpc) => new ImageExecutor({ rpc, provider: new RunwayAdapter({ apiKey: 'test-key-not-real', ledger: memoryLedger(), timeoutMs: 50 }) });
const go = (rpc: Rpc, i: typeof IMG) => make(rpc).start('c1', i);
const chk = (rpc: Rpc, j: ImageJob) => make(rpc).check(j);
async function submitted(rpc: Rpc) {
  fakeFetch(ok);
  return ((await go(rpc, IMG)) as { job: ImageJob }).job;
}
const S = 'svc_image_settle';
const ret = (status: string, actual_krw: unknown, id?: string) => (r: Row) => ({ ok: true, error: null, state: { reservation_id: id ?? r.id, status, max_krw: 41, actual_krw } });

describe('ImageExecutor', () => {
  it('happy path: 1 POST, pending unsettled, success committed', async () => {
    const { rpc } = fakeDb();
    const job = await submitted(rpc);
    const http = fakeFetch(ok);
    expect(await chk(rpc, job)).toEqual({ status: 'pending', storable: false });
    fakeFetch(ok, done());
    expect(await chk(rpc, job)).toMatchObject({ storable: true, outputs: [OUT], actualKrw: 40, firstSettle: true });
    expect(http).toEqual(['GET']);
  });

  it('dispatch fail: concurrent retry 1 POST; lost after apply 0 POST', async () => {
    for (const lost of [false, true]) {
      const { db, rpc } = fakeDb();
      const http = fakeFetch(ok);
      (lost ? db.lose : db.fail).add('svc_image_dispatch');
      expect(await go(rpc, IMG)).toMatchObject({ status: 'rpc_error', sent: false, code: 'DISPATCH_UNKNOWN' });
      expect(db.rows.get(IMG.requestKey)?.status).toBe(lost ? 'dispatched' : 'reserved');
      [db.fail, db.lose].forEach((x) => x.clear());
      const rs = await Promise.all([go(rpc, IMG), go(rpc, IMG)]);
      expect(rs.map((r) => r.ok || r.code).sort()).toEqual(lost ? ['REQUEST_KEY_USED', 'REQUEST_KEY_USED'] : ['NOT_RESERVED', true]);
      expect(http).toEqual(lost ? [] : ['POST']);
    }
  });

  it('reserve/dispatch problems not sent; clear not-sent released', async () => {
    const http = fakeFetch(() => json(500, {}));
    expect(await go(fakeDb({ deny: 'GUARD_DISABLED' }).rpc, IMG)).toMatchObject({ status: 'denied', sent: false });
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reserve');
    expect(await go(rpc, IMG)).toMatchObject({ status: 'rpc_error', code: 'RESERVE_UNKNOWN' });
    db.fail.clear();
    expect(await go(rpc, { ...IMG, requestKey: 'req.img.0002' })).toMatchObject({ status: 'released', sent: false });
    expect(await go(rpc, IMG)).toMatchObject({ status: 'uncertain', sent: true, code: 'HTTP_ERROR' });
    db.stub.svc_image_dispatch = ret('dispatched', null, 'rX');
    expect(await go(rpc, { ...IMG, requestKey: 'req-img-0003' })).toMatchObject({ sent: false, code: 'DISPATCH_STATE_INVALID' });
    expect([db.rows.get('req.img.0002')?.status, http]).toEqual(['released', ['POST']]);
  });

  it('expired during GET: late success committed, failure uncertain', async () => {
    for (const [get, want] of [[done(), 'committed'], [failed, 'uncertain']] as const) {
      const { db, rpc } = fakeDb();
      const job = await submitted(rpc);
      fakeFetch(ok, () => ((db.rows.get(IMG.requestKey)!.status = 'uncertain'), get()));
      expect(await chk(rpc, job)).toMatchObject({ status: want, storable: want === 'committed' });
      expect(db.rows.get(IMG.requestKey)).toMatchObject({ status: want, actual: want === 'committed' ? 40 : null });
    }
  });

  it('other executor settles first during GET', async () => {
    const { rpc } = fakeDb();
    const job = await submitted(rpc);
    let release!: () => void, inGet = false;
    const gate = new Promise<void>((r) => (release = r));
    fakeFetch(ok, async () => ((inGet = true), await gate, done()()));
    const slow = chk(rpc, job);
    await vi.waitFor(() => expect(inGet).toBe(true));
    vi.stubGlobal('fetch', async () => done()());
    expect(await chk(rpc, job)).toMatchObject({ status: 'committed', firstSettle: true });
    release();
    expect(await slow).toMatchObject({ status: 'committed', storable: true, firstSettle: false });
    fakeFetch(ok, failed);
    expect(await chk(rpc, job)).toEqual({ status: 'settle_mismatch', storable: false, code: 'FAILED:X|STATUS_COMMITTED' });
  });

  it('out of contract -> uncertain; reservation/status/cents mismatch not storable', async () => {
    const { db, rpc } = fakeDb({ max: 41 });
    const job = await submitted(rpc);
    for (const [out, code] of [[[OUT, OUT], 'OUTPUT_UNPROVEN'], [[OUT + '.gif?x'], 'OUTPUT_UNPROVEN'], [[], 'UNKNOWN']] as const) {
      fakeFetch(ok, done([...out]));
      expect(await chk(rpc, job)).toEqual({ status: 'uncertain', storable: false, code });
    }
    fakeFetch(ok, done());
    expect(await chk(rpc, { ...job, ratio: '1024:1024' })).toMatchObject({ status: 'uncertain', code: 'PRICING_UNPROVEN' });
    expect(db.rows.get(IMG.requestKey)).toMatchObject({ status: 'uncertain', actual: null });
    db.stub[S] = ret('committed', 41, 'rX');
    expect(await chk(rpc, job)).toMatchObject({ status: 'settle_mismatch', code: 'SETTLE|RESERVATION_MISMATCH' });
    for (const bad of [40, NaN, Infinity, -41, '41.001', '4.1e1', '41x', null, {}]) {
      db.stub[S] = ret('committed', bad);
      expect(await chk(rpc, job)).toMatchObject({ status: 'settle_mismatch', storable: false });
    }
    db.stub[S] = ret('committed', '41.00');
    expect(await chk(rpc, job)).toMatchObject({ status: 'committed', storable: true, actualKrw: 41 });
    fakeFetch(ok, failed);
    db.stub[S] = ret('released', null);
    expect(await chk(rpc, job)).toMatchObject({ status: 'settle_mismatch', code: 'FAILED:X|STATUS_RELEASED' });
    db.stub = {};
    db.fail.add(S);
    expect(await chk(rpc, job)).toMatchObject({ status: 'settle_unknown', storable: false });
  });
});
