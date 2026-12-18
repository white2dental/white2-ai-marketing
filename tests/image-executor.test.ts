import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageExecutor } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, memoryLedger } from '../netlify/lib/production/runway';
import type { Rpc } from '../netlify/lib/worker/engine';

// 시험 전용 스위치 ON. fetch·RPC 는 대역(네트워크·DB 없음, 가상 값)
vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
afterEach(() => vi.unstubAllGlobals());

const CONTENT = '00000000-0000-4000-8000-000000000001';
const TASK = '11111111-2222-4333-8444-555555555555';
const OUT = 'https://example.invalid/out.png';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 칫솔 일러스트', ratio: '1536:1920' };

type Row = { id: string; key: string; count: number; status: string; max: number; actual: number | null; at: number };
type A = Record<string, unknown>;
/** 2A SQL 전이를 흉내 낸 모의 RPC(만료: dispatched 10분→uncertain) */
function fakeDb(opt: { deny?: string; max?: number } = {}) {
  const rows = new Map<string, Row>();
  const db = { rows, now: 0, calls: [] as string[], fail: new Set<string>(), lose: new Set<string>(), override: null as null | ((r: Row) => unknown), expire: () => {} };
  const st = (r: Row, error: string | null = null, applied?: boolean) =>
    ({ ok: !error, error, applied, state: { reservation_id: r.id, status: r.status, max_krw: r.max, actual_krw: r.actual } });
  db.expire = () => rows.forEach((r) => r.status === 'dispatched' && db.now - r.at >= 600_000 && (r.status = 'uncertain'));
  const byId = (a: A) => [...rows.values()].find((x) => x.id === a.p_id && x.key === a.p_key)!;
  const fns: Record<string, (a: A) => unknown> = {
    svc_image_reserve: (a) => {
      db.expire();
      const r = rows.get(a.p_key as string);
      if (r) return st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null);
      if (opt.deny) return { ok: false, error: opt.deny };
      const n: Row = { id: `r${rows.size + 1}`, key: a.p_key as string, count: a.p_count as number, status: 'reserved', max: opt.max ?? 40, actual: null, at: 0 };
      return st(rows.set(n.key, n).get(n.key)!);
    },
    svc_image_dispatch: (a) => {
      db.expire();
      const r = byId(a);
      return r.status !== 'reserved' ? st(r, 'NOT_RESERVED') : st(Object.assign(r, { status: 'dispatched', at: db.now }));
    },
    svc_image_settle: (a) => {
      const r = byId(a), to = a.p_outcome as string;
      if (db.override) return db.override(r);
      const krw = to === 'committed' ? Math.round((r.max * (a.p_actual as number) * 100) / r.count) / 100 : null;
      if (r.status === 'committed' || r.status === 'released' || (r.status === 'uncertain' && to !== 'committed')) {
        return st(r, r.status !== to || r.actual !== krw ? 'ALREADY_SETTLED' : null, false);
      }
      return st(Object.assign(r, { status: to, actual: krw }), null, true);
    },
  };
  const rpc: Rpc = {
    call: async <T,>(fn: string, a: Record<string, unknown>) => {
      db.calls.push(fn);
      await Promise.resolve();
      if (db.fail.has(fn)) throw new Error('rpc timed out');
      const out = fns[fn](a) as T;
      if (db.lose.has(fn)) throw new Error('response lost'); // DB 반영 후 응답만 유실
      return out;
    },
  };
  return { db, rpc };
}

function fakeFetch(post: () => Response, get: () => Response | Promise<Response> = () => json(200, { id: TASK, status: 'RUNNING' })) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => (calls.push(init.method!), init.method === 'POST' ? post() : get()));
  return calls;
}
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const ok = () => json(200, { id: TASK });
const done = (output: unknown[] = [OUT]) => () => json(200, { id: TASK, status: 'SUCCEEDED', output });
const failed = () => json(200, { id: TASK, status: 'FAILED', failureCode: 'X' });
const make = (rpc: Rpc) => new ImageExecutor({ rpc, provider: new RunwayAdapter({ apiKey: 'test-key-not-real', ledger: memoryLedger(), timeoutMs: 50 }) });
async function submitted(rpc: Rpc) {
  fakeFetch(ok);
  const r = await make(rpc).start(CONTENT, IMG);
  if (!r.ok) throw new Error(r.code);
  return r.job;
}

const ov = (status: string, actual_krw: number | null) => (r: Row) => ({ ok: true, error: null, state: { reservation_id: r.id, status, max_krw: 41, actual_krw } });

describe('이미지 실행기 — reserve→dispatch→제출→상태→정산', () => {
  it('정상: POST 1회, 진행 중·조회 실패 미정산, 성공 committed', async () => {
    const { db, rpc } = fakeDb();
    const job = await submitted(rpc);
    const http = fakeFetch(ok);
    expect(await make(rpc).check(job)).toEqual({ status: 'pending', storable: false });
    fakeFetch(ok, () => json(500, {}));
    expect(await make(rpc).check(job)).toEqual({ status: 'check_failed', storable: false, code: 'HTTP_ERROR' });
    fakeFetch(ok, done());
    expect(await make(rpc).check(job)).toEqual({ status: 'committed', storable: true, outputs: [OUT], actualKrw: 40, firstSettle: true });
    expect(db.calls).toEqual(['svc_image_reserve', 'svc_image_dispatch', 'svc_image_settle']);
    expect(http).toEqual(['GET']); // 제출 POST 는 submitted() 에서 1회
  });

  it('dispatch 전이 전 실패 → 재시도·동시·재시작 POST 1회, 전이 후 응답 유실 → 0회', async () => {
    for (const lost of [false, true]) {
      const { db, rpc } = fakeDb();
      const http = fakeFetch(ok);
      (lost ? db.lose : db.fail).add('svc_image_dispatch');
      expect(await make(rpc).start(CONTENT, IMG)).toMatchObject({ status: 'rpc_error', sent: false, code: 'DISPATCH_UNKNOWN' });
      expect(db.rows.get(IMG.requestKey)?.status).toBe(lost ? 'dispatched' : 'reserved');
      [db.fail, db.lose].forEach((x) => x.clear());
      const rs = await Promise.all([make(rpc).start(CONTENT, IMG), make(rpc).start(CONTENT, IMG)]); // 새 실행기·새 메모리 원장
      expect(rs.map((r) => r.ok || r.code).sort()).toEqual(lost ? ['REQUEST_KEY_USED', 'REQUEST_KEY_USED'] : ['NOT_RESERVED', true]);
      expect(http).toEqual(lost ? [] : ['POST']);
    }
  });

  it('예약 거부·불명 미전송, 명백 미전송만 released, 제출 불명 uncertain', async () => {
    const http = fakeFetch(() => json(500, {}));
    expect(await make(fakeDb({ deny: 'GUARD_DISABLED' }).rpc).start(CONTENT, IMG)).toMatchObject({ status: 'denied', sent: false });
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reserve');
    expect(await make(rpc).start(CONTENT, IMG)).toMatchObject({ status: 'rpc_error', code: 'RESERVE_UNKNOWN' });
    db.fail.clear();
    // '.' 키: DB 허용·어댑터 거부(전송 전)
    expect(await make(rpc).start(CONTENT, { ...IMG, requestKey: 'req.img.0002' })).toMatchObject({ status: 'released', sent: false });
    expect(db.rows.get('req.img.0002')?.status).toBe('released');
    expect(await make(rpc).start(CONTENT, IMG)).toMatchObject({ status: 'uncertain', sent: true, code: 'HTTP_ERROR' });
    expect(http).toEqual(['POST']);
  });

  it('조회 도중 회수(만료→uncertain): 늦은 성공 committed, 실패 uncertain(0원 정산 없음)', async () => {
    for (const [get, want] of [[done(), 'committed'], [failed, 'uncertain']] as const) {
      const { db, rpc } = fakeDb();
      const job = await submitted(rpc);
      fakeFetch(ok, () => ((db.now += 600_000), db.expire(), get()));
      expect(await make(rpc).check(job)).toMatchObject({ status: want, storable: want === 'committed' });
      expect(db.rows.get(IMG.requestKey)).toMatchObject({ status: want, actual: want === 'committed' ? 40 : null });
    }
  });

  it('조회 도중 다른 실행기 정산이 먼저 완료: 실제 반환 상태로 판정', async () => {
    const { rpc } = fakeDb();
    const job = await submitted(rpc);
    let release!: () => void, inGet = false;
    const gate = new Promise<void>((r) => (release = r));
    fakeFetch(ok, async () => ((inGet = true), await gate, done()()));
    const slow = make(rpc).check(job);
    await vi.waitFor(() => expect(inGet).toBe(true));
    vi.stubGlobal('fetch', async () => done()());
    expect(await make(rpc).check(job)).toMatchObject({ status: 'committed', firstSettle: true });
    release();
    expect(await slow).toMatchObject({ status: 'committed', storable: true, firstSettle: false });
    fakeFetch(ok, failed); // committed 뒤 늦은 실패 응답: 덮지 않고 불일치 보고
    expect(await make(rpc).check(job)).toEqual({ status: 'settle_mismatch', storable: false, code: 'FAILED:X|STATUS_COMMITTED' });
  });

  it('출력 수 입증 불가 committed 금지, 반환 상태·금액 불일치 저장 불가', async () => {
    const { db, rpc } = fakeDb({ max: 41 });
    const job = await submitted(rpc);
    for (const [output, code] of [[[OUT, OUT], 'OUTPUT_COUNT_UNPROVEN'], [[], 'UNKNOWN']] as const) {
      fakeFetch(ok, done([...output]));
      expect(await make(rpc).check(job)).toEqual({ status: 'uncertain', storable: false, code });
    }
    expect(db.rows.get(IMG.requestKey)).toMatchObject({ status: 'uncertain', actual: null });
    fakeFetch(ok, done());
    db.override = ov('committed', 40);
    expect(await make(rpc).check(job)).toMatchObject({ status: 'settle_mismatch', storable: false });
    fakeFetch(ok, failed);
    db.override = ov('released', null);
    expect(await make(rpc).check(job)).toMatchObject({ status: 'settle_mismatch', code: 'FAILED:X|STATUS_RELEASED' });
    db.override = null;
    db.fail.add('svc_image_settle');
    expect(await make(rpc).check(job)).toMatchObject({ status: 'settle_unknown', storable: false });
  });
});
