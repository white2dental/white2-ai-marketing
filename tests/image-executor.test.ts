import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageExecutor, type ImageJob, type ImageProvider } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

// 시험 전용: 전송 스위치를 이 파일에서만 켜고 RPC·fetch 는 대역(실제 DB·네트워크 없음, 가상 값만)
vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
afterEach(() => vi.unstubAllGlobals());

const TASK = '11111111-2222-4333-8444-555555555555';
const C1 = 'c0000000-0000-4000-8000-000000000001';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 캐릭터 칫솔 일러스트', ratio: '1536:1920' };
const rid = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Row = { id: string; status: string; max: number; actual: number | null; content: unknown };
type A = Record<string, unknown>;
const price = (per: number) => ({ provider: 'runway', model_code: 'gpt_image_2_6_flare', size: '1536x1920', quality: 'high', currency: 'USD', per_image: per });

/** 2A RPC 응답 형태 모사. fail: 적용 전 예외, lose: 적용 후 응답 유실 */
function fakeDb(opt: { deny?: string; fx?: number; per?: number } = {}) {
  const { fx = 500, per = 0.08 } = opt, rows = new Map<unknown, Row>();
  const db = { rows, calls: [] as string[], fail: new Set<string>(), lose: new Set<string>(), stub: {} as Record<string, (r: Row) => unknown>, patch: {} as A };
  const st = (r: Row, error: string | null = null) => ({ ok: !error, error, state: { reservation_id: r.id, status: r.status, max_krw: r.max, actual_krw: r.actual } });
  const fns: Record<string, (a: A, r: Row) => unknown> = {
    svc_image_reserve: (a, r) => (r ? { ...st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null), reused: true } : opt.deny ? { ok: false, error: opt.deny }
      : st(rows.set(a.p_key, { id: rid(rows.size + 1), status: 'reserved', max: Math.ceil(per * fx), actual: null, content: a.p_content }).get(a.p_key)!)),
    svc_image_dispatch: (_, r) => (r.status !== 'reserved' ? st(r, 'NOT_RESERVED') : st(Object.assign(r, { status: 'dispatched' }))),
    svc_image_settle: (a, r) => {
      const to = a.p_outcome as string;
      if (r.status === 'reserved' ? to !== 'released' : r.status !== 'dispatched' || (to === 'released' && a.p_code !== 'NOT_SENT'))
        return { ...st(r, r.status !== to ? 'INVALID_TRANSITION' : null), applied: false };
      return { ...st(Object.assign(r, { status: to })), applied: true };
    },
    svc_image_reservation_price_proof: (_, r) => ({ ok: true, error: null, proof: { reservation_id: r.id, content_id: r.content, image_count: 1, status: r.status,
      max_krw: r.max, actual_krw: r.actual, fx_usd_krw: fx, price_snapshot: { per_image: per }, price: price(per), ...db.patch } }),
  };
  const rpc: Rpc = {
    call: async <T,>(fn: string, a: A) => {
      await Promise.resolve();
      db.calls.push(fn);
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
function fakeFetch(post: () => unknown) {
  const calls: RequestInit[] = [];
  vi.stubGlobal('fetch', async (_u: string, i: RequestInit) => (calls.push(i), post()));
  return calls;
}
const adapter = () => new RunwayAdapter({ apiKey: 'fake', ledger: memoryLedger(), timeoutMs: 50 });
const go = (rpc: Rpc, i: typeof IMG, provider: ImageProvider = adapter()) => new ImageExecutor({ rpc, provider }).start(C1, i);
const K = (n: number) => `req-img-000${n}`;

describe('ImageExecutor.start (게이트 ON 대역)', () => {
  it('정상: reserve→증빙→dispatch→PNG high 1장 POST 1회, job 식별자 계약', async () => {
    const { db, rpc } = fakeDb(), http = fakeFetch(ok);
    const r = await go(rpc, IMG);
    const job: ImageJob = { reservationId: rid(1), requestKey: IMG.requestKey, contentId: C1, taskId: TASK, ratio: '1536:1920', maxCents: 4000 };
    expect(r).toEqual({ ok: true, status: 'submitted', job });
    expect(db.calls).toEqual(['svc_image_reserve', 'svc_image_reservation_price_proof', 'svc_image_dispatch']);
    expect(http).toHaveLength(1);
    expect(JSON.parse(String(http[0].body))).toEqual({ model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1536:1920', quality: 'high', outputCount: 1, outputFormat: 'png' });
    expect(http[0].redirect).toBe('error');
  });

  it('입력 검증 실패는 RPC·fetch 0회(비율·프롬프트·키·content·환자 형식)', async () => {
    const { db, rpc } = fakeDb(), http = fakeFetch(ok);
    const cases: [string, typeof IMG, string][] = [
      [C1, { ...IMG, ratio: '9:16' }, 'INVALID_REQUEST'], [C1, { ...IMG, promptText: ' ' }, 'INVALID_REQUEST'],
      [C1, { ...IMG, requestKey: 'a.b.c.d.e' }, 'INVALID_REQUEST_KEY'], ['c1', IMG, 'INVALID_CONTENT_ID'],
      [C1, { ...IMG, promptText: '연락처 010-0000-0000 환자' }, 'SENSITIVE_INPUT'], [C1, { ...IMG, promptText: '900101-1000000' }, 'SENSITIVE_INPUT'],
    ];
    for (const [c, i, code] of cases) expect(await new ImageExecutor({ rpc, provider: adapter() }).start(c, i)).toEqual({ ok: false, status: 'invalid', sent: false, code });
    expect([db.calls, http]).toEqual([[], []]);
  });

  it('dispatch 응답 불명: 적용 전/후 모두 전송·정산 없음, 재시작·동시 재시도도 fail closed(POST 0)', async () => {
    for (const lost of [false, true]) {
      const { db, rpc } = fakeDb(), http = fakeFetch(ok);
      (lost ? db.lose : db.fail).add('svc_image_dispatch');
      expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'rpc_error', sent: false, code: 'DISPATCH_UNKNOWN' });
      expect(db.rows.get(IMG.requestKey)?.status).toBe(lost ? 'dispatched' : 'reserved');
      [db.fail, db.lose].forEach((x) => x.clear());
      const rs = await Promise.all([go(rpc, IMG), go(rpc, IMG)]);
      expect(rs.map((r) => !r.ok && r.code)).toEqual(Array(2).fill(lost ? 'REQUEST_KEY_USED' : 'RESERVATION_REUSED'));
      expect([http.length, db.calls.includes('svc_image_settle')]).toEqual([0, false]);
    }
  });

  it('경쟁: 다른 호출이 먼저 dispatch(NOT_RESERVED)·상태 불일치·reserve 불명/거부 → POST 0, 정산 없음', async () => {
    const http = fakeFetch(ok);
    expect(await go(fakeDb({ deny: 'GUARD_DISABLED' }).rpc, IMG)).toEqual({ ok: false, status: 'denied', sent: false, code: 'GUARD_DISABLED' });
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reserve');
    expect(await go(rpc, IMG)).toMatchObject({ status: 'rpc_error', code: 'RESERVE_UNKNOWN' });
    db.fail.clear();
    db.stub.svc_image_dispatch = (r) => ({ ok: false, error: 'NOT_RESERVED', state: { reservation_id: r.id, status: 'dispatched', max_krw: 40 } });
    expect(await go(rpc, { ...IMG, requestKey: K(2) })).toMatchObject({ status: 'duplicate', sent: false, code: 'NOT_RESERVED' });
    for (const s of [{ reservation_id: rid(9) }, { status: 'reserved' }, { max_krw: 41 }, { max_krw: '40.001' }]) {
      db.stub.svc_image_dispatch = (r) => ({ ok: true, error: null, state: { reservation_id: r.id, status: 'dispatched', max_krw: 40, ...s } });
      expect(await go(rpc, { ...IMG, requestKey: `req-img-s${db.rows.size}` })).toMatchObject({ status: 'denied', sent: false, code: 'DISPATCH_STATE_INVALID' });
    }
    db.stub.svc_image_dispatch = () => 'garbage';
    expect(await go(rpc, { ...IMG, requestKey: K(3) })).toMatchObject({ code: 'DISPATCH_UNKNOWN' });
    db.stub.svc_image_reserve = () => ({ ok: true, error: null, state: { reservation_id: 'r1', status: 'reserved', max_krw: 40 } });
    expect(await go(rpc, { ...IMG, requestKey: K(4) })).toMatchObject({ code: 'RESERVE_STATE_INVALID' });
    expect([http.length, db.calls.includes('svc_image_settle')]).toEqual([0, false]);
  });

  it('단가 증빙 실패(오단가·FX·금액·ID·content·상태·RPC 불명) → POST 전 released(이번 호출 applied 확인)', async () => {
    const http = fakeFetch(ok);
    const patches: A[] = [{ content_id: 'c2' }, { reservation_id: rid(9) }, { fx_usd_krw: 501 }, { price_snapshot: { per_image: 0.05 } },
      { max_krw: 41 }, { status: ['reserved'] }, { status: 'dispatched' }];
    for (const p of [{ per: 0.1 }, ...patches]) {
      const { db, rpc } = fakeDb('per' in p ? (p as { per: number }) : {});
      db.patch = 'per' in p ? {} : p;
      expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'released', sent: false, code: 'PRICE_PROOF_FAILED' });
      expect(db.rows.get(IMG.requestKey)?.status).toBe('released');
    }
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reservation_price_proof');
    expect(await go(rpc, IMG)).toMatchObject({ status: 'released', code: 'PRICE_PROOF_FAILED' });
    db.fail.clear();
    db.patch = { max_krw: 41 };
    db.stub.svc_image_settle = (r) => ({ ok: true, error: null, applied: false, state: { reservation_id: r.id, status: 'released' } });
    expect(await go(rpc, { ...IMG, requestKey: K(2) })).toMatchObject({ status: 'settle_unknown', code: 'PRICE_PROOF_FAILED' });
    expect(http).toEqual([]);
  });

  it('공급사: 명백 미전송만 released, HTTP 오류·redirect·잘못된 id·예외·중복 잠금은 uncertain', async () => {
    const { db, rpc } = fakeDb();
    fakeFetch(() => json(500, {}));
    expect(await go(rpc, IMG)).toEqual({ ok: false, status: 'uncertain', sent: true, code: 'HTTP_ERROR' });
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed: redirect mode is set to error'); });
    expect(await go(rpc, { ...IMG, requestKey: K(2) })).toMatchObject({ status: 'uncertain', code: 'NETWORK_ERROR' });
    vi.stubGlobal('fetch', async () => Object.defineProperty(json(200, { id: TASK }), 'redirected', { value: true }));
    expect(await go(rpc, { ...IMG, requestKey: K(3) })).toMatchObject({ status: 'uncertain', code: 'REDIRECT_BLOCKED' });
    const fake = (r: unknown): ImageProvider => ({ submitImage: async () => r as never });
    expect(await go(rpc, { ...IMG, requestKey: K(4) }, fake({ ok: false, code: 'INVALID_REQUEST', billing: 'not_sent', message: '' })))
      .toEqual({ ok: false, status: 'released', sent: false, code: 'INVALID_REQUEST' });
    for (const [n, r, code] of [[5, { ok: false, code: 'DUPLICATE_SUBMIT', billing: 'not_sent', message: '' }, 'DUPLICATE_SUBMIT'],
      [6, { ok: true, taskId: 'not-a-uuid', billing: 'accepted' }, 'BAD_TASK_ID']] as const)
      expect(await go(rpc, { ...IMG, requestKey: K(n) }, fake(r))).toMatchObject({ status: 'uncertain', sent: true, code });
    const boom: ImageProvider = { submitImage: async () => { throw new Error('x'); } };
    expect(await go(rpc, { ...IMG, requestKey: K(7) }, boom)).toMatchObject({ status: 'uncertain', code: 'SUBMIT_THREW' });
    db.fail.add('svc_image_settle');
    expect(await go(rpc, { ...IMG, requestKey: K(8) }, fake({ ok: false, code: 'TIMEOUT', billing: 'uncertain', message: '' })))
      .toMatchObject({ status: 'settle_unknown', sent: true, code: 'TIMEOUT' });
    expect([...db.rows.values()].map((r) => r.status)).toEqual(['uncertain', 'uncertain', 'uncertain', 'released', 'uncertain', 'uncertain', 'uncertain', 'dispatched']);
  });

  it('같은 키 재호출: 제출 완료 후 REQUEST_KEY_USED, POST 1회', async () => {
    const { rpc } = fakeDb(), http = fakeFetch(ok);
    expect((await go(rpc, IMG)).ok).toBe(true);
    expect(await go(rpc, IMG)).toMatchObject({ status: 'duplicate', code: 'REQUEST_KEY_USED' });
    expect(http).toHaveLength(1);
  });
});
