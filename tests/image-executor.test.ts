import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageExecutor, type ImageJob } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
afterEach(() => vi.unstubAllGlobals());

const TASK = '11111111-2222-4333-8444-555555555555';
const OUT = 'https://x.invalid/o';
const IMG = { requestKey: 'req-img-0001', promptText: 'toothbrush art', ratio: '1536:1920' };
type Row = { id: string; status: string; max: number; actual: number | null; content: unknown };
type A = Record<string, unknown>;
const price = (per: number) => ({ provider: 'runway', model_code: 'gpt_image_2_6_flare', size: '1536x1920', quality: 'high', currency: 'USD', per_image: per });

// max = ceil(per x fx); fail: before apply, lose: response lost after apply
function fakeDb(opt: { deny?: string; fx?: number; per?: number } = {}) {
  const { fx = 500, per = 0.08 } = opt, rows = new Map<unknown, Row>();
  const db = { rows, fail: new Set<string>(), lose: new Set<string>(), stub: {} as Record<string, (r: Row) => unknown>, patch: {} as A };
  const st = (r: Row, error: string | null = null, applied?: boolean) =>
    ({ ok: !error, error, applied, state: { reservation_id: r.id, status: r.status, max_krw: r.max, actual_krw: r.actual } });
  const fns: Record<string, (a: A, r: Row) => unknown> = {
    svc_image_reserve: (a, r) => r ? st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null) : opt.deny ? { ok: false, error: opt.deny }
      : st(rows.set(a.p_key, { id: `r${rows.size + 1}`, status: 'reserved', max: Math.ceil(per * fx), actual: null, content: a.p_content }).get(a.p_key)!),
    svc_image_dispatch: (_, r) => (r.status !== 'reserved' ? st(r, 'NOT_RESERVED') : st(Object.assign(r, { status: 'dispatched' }))),
    svc_image_settle: (a, r) => {
      const to = a.p_outcome as string, from = `${r.status}>${to}`;
      if (r.status !== 'dispatched' && from !== 'uncertain>committed' && from !== 'reserved>released') return st(r, r.status !== to ? 'ALREADY_SETTLED' : null, false);
      return st(Object.assign(r, { status: to, actual: to === 'committed' ? r.max : null }), null, true);
    },
    svc_image_reservation_price_proof: (_, r) => ({ ok: true, proof: { reservation_id: r.id, content_id: r.content, image_count: 1, status: r.status, max_krw: r.max,
      actual_krw: r.actual, actual_images: r.actual && 1, fx_usd_krw: fx, price_snapshot: { per_image: per }, price: price(per), ...db.patch } }),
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

const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const ok = () => json(200, { id: TASK });
const done = (output: unknown[] = [OUT]) => () => json(200, { id: TASK, status: 'SUCCEEDED', output });
const failed = () => json(200, { id: TASK, status: 'FAILED', failureCode: 'X' });
function fakeFetch(post: () => unknown, get: () => unknown = () => json(200, { id: TASK, status: 'RUNNING' })) {
  const calls: unknown[] = [];
  vi.stubGlobal('fetch', async (_u: string, i: RequestInit) => (calls.push(i.body ? JSON.parse(String(i.body)) : i.method), i.method === 'POST' ? post() : get()));
  return calls;
}
const make = (rpc: Rpc) => new ImageExecutor({ rpc, provider: new RunwayAdapter({ apiKey: 'fake', ledger: memoryLedger(), timeoutMs: 50 }) });
const go = (rpc: Rpc, i: typeof IMG) => make(rpc).start('c1', i);
const chk = (rpc: Rpc, j: ImageJob) => make(rpc).check(j);
const submitted = async (rpc: Rpc) => (fakeFetch(ok), ((await go(rpc, IMG)) as { job: ImageJob }).job);
const S = 'svc_image_settle';
const ret = (status: string, actual_krw: unknown, id?: string) => (r: Row) => ({ ok: true, error: null, state: { reservation_id: id ?? r.id, status, max_krw: 41, actual_krw } });

describe('ImageExecutor', () => {
  it('happy: fixed PNG/1/no-ref POST once, pending, committed', async () => {
    const { rpc } = fakeDb(), http = fakeFetch(ok);
    const job = ((await go(rpc, IMG)) as { job: ImageJob }).job;
    expect(await chk(rpc, job)).toEqual({ status: 'pending', storable: false });
    expect(http).toEqual([{ model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1536:1920', quality: 'high', outputCount: 1, outputFormat: 'png' }, 'GET']);
    fakeFetch(ok, done());
    expect(await chk(rpc, job)).toMatchObject({ storable: true, outputs: [OUT], actualKrw: 40, firstSettle: true });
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
      expect(http.length).toBe(lost ? 0 : 1);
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
    expect([db.rows.get('req.img.0002')?.status, http.length]).toEqual(['released', 1]);
  });

  it('wrong ledger rate/proof: unsent released; sent -> uncertain even if reserve=settle', async () => {
    const http = fakeFetch(ok);
    for (const p of [{ per: 0.1 }, { content_id: 'c2' }, { reservation_id: 'rX' }, { fx_usd_krw: 501 }, { price_snapshot: { per_image: 0.05 } }, { max_krw: 41 }]) {
      const { db, rpc } = fakeDb('per' in p ? p : {});
      db.patch = 'per' in p ? {} : p;
      expect(await go(rpc, IMG)).toMatchObject({ status: 'released', sent: false, code: 'PRICE_PROOF_FAILED' });
    }
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reservation_price_proof');
    expect(await go(rpc, { ...IMG, requestKey: 'req-img-0009' })).toMatchObject({ status: 'released', code: 'PRICE_PROOF_FAILED' });
    db.fail.clear();
    expect(http).toEqual([]);
    const job = await submitted(rpc);
    db.rows.get(IMG.requestKey)!.max = 50; // ledger 0.10 USD, reserve = settle = 50
    db.patch = { price_snapshot: { per_image: 0.1 }, price: price(0.1) };
    fakeFetch(ok, done());
    expect(await chk(rpc, { ...job, maxCents: 5000 })).toEqual({ status: 'uncertain', storable: false, code: 'PRICE_PROOF_FAILED' });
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

  it('out of contract uncertain; id/status/cents/proof mismatch not storable', async () => {
    const { db, rpc } = fakeDb({ fx: 512.5 }); // 0.08 x 512.5 = 41
    const job = await submitted(rpc);
    for (const [out, code] of [[[OUT, OUT], 'OUTPUT_UNPROVEN'], [[], 'UNKNOWN']] as const) {
      fakeFetch(ok, done([...out]));
      expect(await chk(rpc, job)).toEqual({ status: 'uncertain', storable: false, code });
    }
    fakeFetch(ok, done());
    expect(await chk(rpc, { ...job, ratio: '1088:1920' })).toMatchObject({ status: 'uncertain', code: 'PRICE_PROOF_FAILED' });
    db.stub[S] = ret('committed', 41, 'rX');
    expect(await chk(rpc, job)).toMatchObject({ status: 'settle_mismatch', code: 'SETTLE|RESERVATION_MISMATCH' });
    for (const bad of [40, NaN, -41, '41.001', '4.1e1', null]) {
      db.stub[S] = ret('committed', bad);
      expect(await chk(rpc, job)).toMatchObject({ status: 'settle_mismatch', storable: false });
    }
    db.stub = {};
    expect(await chk(rpc, job)).toMatchObject({ status: 'committed', storable: true, actualKrw: 41 });
    db.patch = { actual_images: 2 };
    expect(await chk(rpc, job)).toMatchObject({ status: 'settle_mismatch', storable: false });
    fakeFetch(ok, failed);
    db.stub[S] = ret('released', null);
    expect(await chk(rpc, job)).toMatchObject({ status: 'settle_mismatch', code: 'FAILED:X|STATUS_RELEASED' });
    db.stub = { [S]: () => Promise.reject(new Error('x')) };
    expect(await chk(rpc, job)).toMatchObject({ status: 'settle_unknown', storable: false });
  });
});
