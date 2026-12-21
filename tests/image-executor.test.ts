import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageExecutor, type ImageProvider } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

// 게이트 ON·대역(가상 값)
vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
afterEach(() => vi.unstubAllGlobals());

const TASK = '11111111-2222-4333-8444-555555555555';
const C1 = 'c0000000-0000-4000-8000-000000000001';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 칫솔 일러스트', ratio: '1536:1920' };
const rid = (n: number) => `a0000000-0000-4000-8000-00000000000${n}`;
const K = (n: number | string) => ({ ...IMG, requestKey: `req-img-k${n}` });
type Row = { id: string; status: string; max: number; content: unknown };
type A = Record<string, unknown>;

// fail=적용 전, lose=적용 후 유실
function fakeDb(o: { deny?: string; per?: number } = {}) {
  const fx = 500, per = o.per ?? 0.08, rows = new Map<unknown, Row>();
  const db = { rows, calls: [] as string[], fail: new Set<string>(), lose: new Set<string>(), stub: {} as Record<string, (r: Row) => unknown>, patch: {} as A };
  const st = (r: Row, error: string | null = null) => ({ ok: !error, error, state: { reservation_id: r.id, status: r.status, max_krw: r.max } });
  const fns: Record<string, (a: A, r: Row) => unknown> = {
    svc_image_reserve: (a, r) => (r ? { ...st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null), reused: true } : o.deny ? { ok: false, error: o.deny }
      : st(rows.set(a.p_key, { id: rid(rows.size + 1), status: 'reserved', max: Math.ceil(per * fx), content: a.p_content }).get(a.p_key)!)),
    svc_image_dispatch: (_, r) => (r.status !== 'reserved' ? st(r, 'NOT_RESERVED') : st(Object.assign(r, { status: 'dispatched' }))),
    svc_image_settle: (a, r) => (r.status === 'reserved' ? a.p_outcome !== 'released' : r.status !== 'dispatched' || (a.p_outcome === 'released' && a.p_code !== 'NOT_SENT'))
      ? { ...st(r, 'INVALID_TRANSITION'), applied: false } : { ...st(Object.assign(r, { status: a.p_outcome })), applied: true },
    svc_image_reservation_price_proof: (_, r) => ({ ok: true, error: null, proof: { reservation_id: r.id, content_id: r.content, image_count: 1, status: r.status,
      max_krw: r.max, actual_krw: null, fx_usd_krw: fx, price_snapshot: { per_image: per }, price: { provider: 'runway', model_code: 'gpt_image_2_6_flare', size: '1536x1920', quality: 'high', currency: 'USD', per_image: per }, ...db.patch } }),
  };
  const rpc: Rpc = {
    call: async <T,>(fn: string, a: A) => {
      await Promise.resolve();
      db.calls.push(fn);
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

describe('ImageExecutor.start', () => {
  it('정상 1회 POST·job 계약, 재호출 중복', async () => {
    const { db, rpc } = fakeDb(), http = fakeFetch();
    expect(await go(rpc, IMG)).toEqual({ ok: true, status: 'submitted',
      job: { reservationId: rid(1), requestKey: IMG.requestKey, contentId: C1, taskId: TASK, ratio: '1536:1920', maxCents: 4000 } });
    expect(db.calls).toEqual(['svc_image_reserve', 'svc_image_reservation_price_proof', 'svc_image_dispatch']);
    expect(JSON.parse(String(http[0].body))).toEqual({ model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1536:1920', quality: 'high', outputCount: 1, outputFormat: 'png' });
    expect(http[0].redirect).toBe('error');
    expect(await go(rpc, IMG)).toMatchObject({ status: 'duplicate', code: 'REQUEST_KEY_USED' });
    expect(http).toHaveLength(1);
  });

  it('입력 검증 실패는 RPC·fetch 0회', async () => {
    const { db, rpc } = fakeDb(), http = fakeFetch();
    for (const [i, code, c] of [[{ ...IMG, ratio: '9:16' }, 'INVALID_REQUEST'], [{ ...IMG, requestKey: 'a.b.c.d.e' }, 'INVALID_REQUEST_KEY'],
      [IMG, 'INVALID_CONTENT_ID', 'c1'], [{ ...IMG, promptText: ['01', '0-0000-0000'].join('') }, 'SENSITIVE_INPUT']] as const)
      expect(await go(rpc, i, undefined, c)).toEqual({ ok: false, status: 'invalid', sent: false, code });
    expect([db.calls, http]).toEqual([[], []]);
  });

  it('dispatch 불명·재시작·동시 재시도 fail closed', async () => {
    for (const lost of [false, true]) {
      const { db, rpc } = fakeDb(), http = fakeFetch();
      (lost ? db.lose : db.fail).add('svc_image_dispatch');
      expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'rpc_error', sent: false, code: 'DISPATCH_UNKNOWN' });
      [db.fail, db.lose].forEach((x) => x.clear());
      const rs = await Promise.all([go(rpc, IMG), go(rpc, IMG)]);
      expect(rs.map((r) => !r.ok && r.code)).toEqual(Array(2).fill(lost ? 'REQUEST_KEY_USED' : 'RESERVATION_REUSED'));
      expect([http.length, db.calls.includes('svc_image_settle'), db.rows.get(IMG.requestKey)?.status]).toEqual([0, false, lost ? 'dispatched' : 'reserved']);
    }
  });

  it('거부·불명·경쟁·불일치 POST 0', async () => {
    const http = fakeFetch();
    expect(await go(fakeDb({ deny: 'GUARD_DISABLED' }).rpc, IMG)).toMatchObject({ status: 'denied', code: 'GUARD_DISABLED' });
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reserve');
    expect(await go(rpc, IMG)).toMatchObject({ code: 'RESERVE_UNKNOWN' });
    db.fail.clear();
    const dsp = (s: A) => (db.stub.svc_image_dispatch = (r) => ({ ok: true, error: null, state: { reservation_id: r.id, status: 'dispatched', max_krw: 40, ...s } }));
    db.stub.svc_image_dispatch = (r) => ({ ok: false, error: 'NOT_RESERVED', state: { reservation_id: r.id, status: 'dispatched' } });
    expect(await go(rpc, K(1))).toMatchObject({ status: 'duplicate', code: 'NOT_RESERVED' });
    for (const [n, s] of [{ reservation_id: rid(9) }, { status: 'reserved' }, { max_krw: 41 }].entries())
      expect(await (dsp(s), go(rpc, K(`s${n}`)))).toMatchObject({ status: 'denied', code: 'DISPATCH_STATE_INVALID' });
    db.stub.svc_image_reserve = () => ({ ok: true, error: null, state: { reservation_id: 'r1', status: 'reserved' } });
    expect(await go(rpc, K(3))).toMatchObject({ code: 'RESERVE_STATE_INVALID' });
    expect([http.length, db.calls.includes('svc_image_settle')]).toEqual([0, false]);
  });

  it('증빙 실패 released(applied 확인)', async () => {
    const http = fakeFetch();
    for (const p of [{ per: 0.1 }, { content_id: 'c2' }, { fx_usd_krw: 501 }, { max_krw: 41 }, { status: ['reserved'] }, { status: 'dispatched' }]) {
      const { db, rpc } = fakeDb('per' in p ? p : {});
      db.patch = 'per' in p ? {} : p;
      expect([await go(rpc, IMG), db.rows.get(IMG.requestKey)?.status]).toEqual([{ ok: false, status: 'released', sent: false, code: 'PRICE_PROOF_FAILED' }, 'released']);
    }
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reservation_price_proof');
    expect(await go(rpc, IMG)).toMatchObject({ status: 'released', code: 'PRICE_PROOF_FAILED' });
    db.fail.clear();
    db.patch = { max_krw: 41 };
    db.stub.svc_image_settle = (r) => ({ ok: true, error: null, applied: false, state: { reservation_id: r.id, status: 'released' } });
    expect(await go(rpc, K(1))).toMatchObject({ status: 'settle_unknown', code: 'PRICE_PROOF_FAILED' });
    expect(http).toEqual([]);
  });

  it('명백 미전송만 released, 나머지 uncertain', async () => {
    const { db, rpc } = fakeDb();
    fakeFetch(() => json(500, {}));
    expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'uncertain', sent: true, code: 'HTTP_ERROR' });
    fakeFetch(() => Object.defineProperty(json(200, { id: TASK }), 'redirected', { value: true }));
    expect(await go(rpc, K(3))).toMatchObject({ status: 'uncertain', code: 'REDIRECT_BLOCKED' });
    const f = (r: unknown): ImageProvider => ({ submitImage: async () => r as never });
    expect(await go(rpc, K(4), f({ ok: false, code: 'INVALID_REQUEST', billing: 'not_sent' }))).toEqual({ ok: false, status: 'released', sent: false, code: 'INVALID_REQUEST' });
    expect(await go(rpc, K(6), f({ ok: true, taskId: 'bad' }))).toMatchObject({ status: 'uncertain', code: 'BAD_TASK_ID' });
    expect(await go(rpc, K(7), { submitImage: () => Promise.reject(new Error('x')) })).toMatchObject({ status: 'uncertain', code: 'SUBMIT_THREW' });
    expect([...db.rows.values()].map((r) => r.status)).toEqual(['uncertain', 'uncertain', 'released', 'uncertain', 'uncertain']);
  });
});
