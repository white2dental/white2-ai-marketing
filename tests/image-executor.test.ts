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
/** 2A SQL 전이를 흉내 낸 모의 RPC(만료: dispatched 10분→uncertain) */
function fakeDb(opt: { deny?: string; max?: number } = {}) {
  const rows = new Map<string, Row>();
  const db = { rows, now: 0, calls: [] as string[], fail: new Set<string>(), override: null as null | ((r: Row) => unknown) };
  const st = (r: Row, error: string | null = null, extra = {}) =>
    ({ ok: error === null, error, state: { reservation_id: r.id, status: r.status, max_krw: r.max, actual_krw: r.actual }, ...extra });
  const expire = () => rows.forEach((r) => r.status === 'dispatched' && db.now - r.at >= 600_000 && (r.status = 'uncertain'));
  const byId = (a: Record<string, unknown>) => [...rows.values()].find((x) => x.id === a.p_id && x.key === a.p_key)!;
  const fns: Record<string, (a: Record<string, unknown>) => unknown> = {
    svc_image_reserve: (a) => {
      expire();
      const r = rows.get(a.p_key as string);
      if (r) return st(r, r.status !== 'reserved' ? 'REQUEST_KEY_USED' : null, { reused: true });
      if (opt.deny) return { ok: false, error: opt.deny };
      const n: Row = { id: `r${rows.size + 1}`, key: a.p_key as string, count: a.p_count as number, status: 'reserved', max: opt.max ?? 40, actual: null, at: db.now };
      rows.set(n.key, n);
      return st(n);
    },
    svc_image_dispatch: (a) => {
      expire();
      const r = byId(a);
      if (r.status !== 'reserved') return st(r, 'NOT_RESERVED');
      Object.assign(r, { status: 'dispatched', at: db.now });
      return st(r);
    },
    svc_image_settle: (a) => {
      const r = byId(a);
      if (db.override) return db.override(r);
      let to = a.p_outcome as string, err: string | null = null, krw: number | null = null;
      if ((a.p_actual as number) > r.count) [to, err] = ['uncertain', 'ACTUAL_EXCEEDS_RESERVED'];
      else if (to === 'committed') krw = Math.round((r.max * (a.p_actual as number) * 100) / r.count) / 100;
      if (['committed', 'released'].includes(r.status) || (r.status === 'uncertain' && to !== 'committed')) {
        return st(r, err ?? (r.status !== to || r.actual !== krw ? 'ALREADY_SETTLED' : null), { applied: false });
      }
      if (r.status === 'dispatched' && to === 'released' && a.p_code !== 'NOT_SENT') return st(r, 'INVALID_TRANSITION', { applied: false });
      Object.assign(r, { status: to, actual: krw });
      return st(r, err, { applied: true });
    },
  };
  const rpc: Rpc = {
    call: async <T,>(fn: string, a: Record<string, unknown>) => {
      db.calls.push(fn);
      await Promise.resolve();
      if (db.fail.has(fn)) throw new Error('rpc timed out');
      return fns[fn](a) as T;
    },
  };
  return { db, rpc };
}

function fakeFetch(post: () => Response, get: () => Response = () => json(200, { id: TASK, status: 'RUNNING' })) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => (calls.push(init.method!), init.method === 'POST' ? post() : get()));
  return calls;
}
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const ok = () => json(200, { id: TASK });
const make = (rpc: Rpc) => new ImageExecutor({ rpc, provider: new RunwayAdapter({ apiKey: 'test-key-not-real', ledger: memoryLedger(), timeoutMs: 50 }) });
async function submitted(rpc: Rpc) {
  const r = await make(rpc).start(CONTENT, IMG);
  if (!r.ok) throw new Error(r.code);
  return r.job;
}

describe('이미지 실행기 — reserve→dispatch→제출→상태→정산', () => {
  it('정상: POST 1회, 진행 중 미정산, 성공 → committed·storable', async () => {
    const { db, rpc } = fakeDb();
    const http = fakeFetch(ok);
    const job = await submitted(rpc);
    expect(job).toEqual({ reservationId: 'r1', requestKey: IMG.requestKey, taskId: TASK, imageCount: 1, maxKrw: 40 });
    expect(await make(rpc).check(job)).toEqual({ status: 'pending', storable: false });
    fakeFetch(ok, () => json(200, { id: TASK, status: 'SUCCEEDED', output: [OUT] }));
    expect(await make(rpc).check(job)).toEqual({ status: 'committed', storable: true, outputs: [OUT], actualKrw: 40, firstSettle: true });
    expect(db.calls).toEqual(['svc_image_reserve', 'svc_image_dispatch', 'svc_image_settle']);
    expect(http).toEqual(['POST', 'GET']);
  });

  it('재시도·동시·재시작(새 실행기·새 메모리 원장)·dispatch 전 중단에도 실제 POST 1회', async () => {
    const { db, rpc } = fakeDb();
    const http = fakeFetch(ok);
    db.fail.add('svc_image_dispatch');
    expect(await make(rpc).start(CONTENT, IMG)).toMatchObject({ status: 'rpc_error', sent: false, code: 'DISPATCH_UNKNOWN' });
    db.fail.clear(); // reserved 로 남은 예약을 재사용
    const rs = await Promise.all([make(rpc).start(CONTENT, IMG), make(rpc).start(CONTENT, IMG)]);
    expect(rs.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(await make(rpc).start(CONTENT, IMG)).toMatchObject({ status: 'duplicate', sent: false, code: 'REQUEST_KEY_USED' });
    expect(http).toEqual(['POST']);
  });

  it('예약 거부·예약 RPC 불명은 미전송', async () => {
    const http = fakeFetch(ok);
    expect(await make(fakeDb({ deny: 'GUARD_DISABLED' }).rpc).start(CONTENT, IMG)).toMatchObject({ status: 'denied', code: 'GUARD_DISABLED', sent: false });
    const { db, rpc } = fakeDb();
    db.fail.add('svc_image_reserve');
    expect(await make(rpc).start(CONTENT, IMG)).toMatchObject({ status: 'rpc_error', code: 'RESERVE_UNKNOWN' });
    expect(await make(rpc).start(CONTENT, { ...IMG, ratio: '9:16' })).toMatchObject({ status: 'invalid', sent: false });
    expect(http).toEqual([]);
  });

  it('명백 미전송(어댑터 요청 거부)만 released, 제출 결과 불명(HTTP 오류)은 uncertain', async () => {
    const { db, rpc } = fakeDb();
    const http = fakeFetch(() => json(500, {}));
    // DB 키 형식은 '.' 허용, 어댑터는 거부 → 전송 전 거부
    expect(await make(rpc).start(CONTENT, { ...IMG, requestKey: 'req.img.0002' })).toMatchObject({ status: 'released', sent: false });
    expect(db.rows.get('req.img.0002')?.status).toBe('released');
    expect(await make(rpc).start(CONTENT, IMG)).toMatchObject({ status: 'uncertain', sent: true, code: 'HTTP_ERROR' });
    expect(http).toEqual(['POST']);
  });

  it('늦은 결과: 회수(만료→uncertain) 뒤 성공은 committed, 실패·불명은 0원 정산 없이 uncertain', async () => {
    const { db, rpc } = fakeDb();
    fakeFetch(ok, () => json(200, { id: TASK, status: 'SUCCEEDED', output: [OUT] }));
    const job = await submitted(rpc);
    db.now += 600_000;
    await make(rpc).start(CONTENT, { ...IMG, requestKey: 'req-img-other' }); // 다른 호출의 만료 처리
    expect(db.rows.get(IMG.requestKey)?.status).toBe('uncertain');
    expect(await make(rpc).check(job)).toMatchObject({ status: 'committed', storable: true, actualKrw: 40 });

    fakeFetch(ok, () => json(200, { id: TASK, status: 'FAILED', failureCode: 'X' }));
    const x = fakeDb();
    const j3 = await submitted(x.rpc);
    expect(await make(x.rpc).check(j3)).toEqual({ status: 'uncertain', storable: false, code: 'FAILED:X' });
    expect(x.db.rows.get(IMG.requestKey)).toMatchObject({ status: 'uncertain', actual: null });
    fakeFetch(ok, () => json(200, { id: TASK, status: '???' }));
    const y = fakeDb();
    expect(await make(y.rpc).check(await submitted(y.rpc))).toEqual({ status: 'uncertain', storable: false, code: 'UNKNOWN' });
    expect(y.db.rows.get(IMG.requestKey)?.status).toBe('uncertain');
  });

  it('동시 상태 확인: 둘 다 committed 이지만 첫 정산은 하나, 조회 실패는 정산 없음', async () => {
    const { db, rpc } = fakeDb();
    fakeFetch(ok, () => json(200, { id: TASK, status: 'SUCCEEDED', output: [OUT] }));
    const job = await submitted(rpc);
    const rs = await Promise.all([make(rpc).check(job), make(rpc).check(job)]);
    expect(rs.map((r) => r.status === 'committed' && r.firstSettle).sort()).toEqual([false, true]);
    fakeFetch(ok, () => json(500, {}));
    const n = db.calls.length;
    expect(await make(rpc).check(job)).toEqual({ status: 'check_failed', storable: false, code: 'HTTP_ERROR' });
    expect(db.calls.length).toBe(n);
  });

  it('settle 반환이 committed·금액 일치가 아니면 저장 불가(fail-closed)', async () => {
    const { db, rpc } = fakeDb({ max: 41 });
    fakeFetch(ok, () => json(200, { id: TASK, status: 'SUCCEEDED', output: [OUT, OUT] }));
    const job = await submitted(rpc);
    expect(await make(rpc).check(job)).toMatchObject({ status: 'settle_mismatch', storable: false, code: 'ACTUAL_EXCEEDS_RESERVED' });
    fakeFetch(ok, () => json(200, { id: TASK, status: 'SUCCEEDED', output: [OUT] }));
    db.override = (r) => ({ ok: true, error: null, state: { reservation_id: r.id, status: 'committed', max_krw: 41, actual_krw: 40 }, applied: true });
    expect(await make(rpc).check(job)).toMatchObject({ status: 'settle_mismatch', storable: false });
    db.override = null;
    db.fail.add('svc_image_settle');
    expect(await make(rpc).check(job)).toMatchObject({ status: 'settle_unknown', storable: false });
  });
});
