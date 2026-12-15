// 이미지 비용 가드 실행 순서 단위 시험 — 가짜 RPC·가짜 공급사만(네트워크·유료 호출 없음)
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ImageCallError, runGuardedImageCall, type GuardedImageProvider, type GuardedImageRequest } from '../netlify/lib/studio/imageCostGuard';
import { guardedProviderById, IMAGE_PROVIDER_CONNECTED, LIVE_PROVIDERS } from '../netlify/lib/studio/imageProviders';
import type { Rpc } from '../netlify/lib/worker/engine';
import { imageCostLimitsMissing, IMAGE_COST_REASON_LABELS } from '../src/lib/imageCost';

const REQ: GuardedImageRequest = { requestKey: 'unit-key-0001', contentId: '00000000-0000-0000-0000-000000000c01', provider: 'fake_img',
  modelCode: 'fake-model', size: '1024x1024', quality: 'high', imageCount: 1, concept: '밝은 대기실' };
type Call = { fn: string; args: Record<string, unknown> };

function fakeRpc(over: Partial<Record<string, (args: Record<string, unknown>) => unknown>> = {}) {
  const calls: Call[] = [];
  const defaults: Record<string, (args: Record<string, unknown>) => unknown> = {
    svc_image_reserve: () => ({ ok: true, reservation_id: 'r1', status: 'reserved' }),
    svc_image_dispatch: () => ({ ok: true, provider: 'fake_img', model_code: 'fake-model', size: '1024x1024', quality: 'high', image_count: 1, timeout_seconds: 30 }),
    svc_image_settle: (a) => ({ ok: true, status: a.p_outcome }),
  };
  const rpc: Rpc = {
    async call<T>(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      const h = over[fn] ?? defaults[fn];
      if (!h) throw new Error(`unexpected rpc ${fn}`);
      return h(args) as T;
    },
  };
  return { rpc, calls, settles: () => calls.filter((c) => c.fn === 'svc_image_settle').map((c) => c.args) };
}

const provider = (impl: GuardedImageProvider['generate']): GuardedImageProvider & { generate: ReturnType<typeof vi.fn> } =>
  ({ id: 'fake_img', generate: vi.fn(impl) }) as GuardedImageProvider & { generate: ReturnType<typeof vi.fn> };

describe('runGuardedImageCall', () => {
  it('성공: 예약 → dispatch → 호출 → 실제 사용량으로 committed', async () => {
    const f = fakeRpc();
    const p = provider(async () => ({ images: [{}], usage: { images: 1 }, providerRequestId: 'req-1' }));
    const r = await runGuardedImageCall(f.rpc, p, REQ);
    expect(r.ok).toBe(true);
    expect(f.calls.map((c) => c.fn)).toEqual(['svc_image_reserve', 'svc_image_dispatch', 'svc_image_settle']);
    expect(f.settles()[0]).toMatchObject({ p_outcome: 'committed', p_actual: { images: 1 }, p_provider_request_id: 'req-1', p_request_key: REQ.requestKey });
    // 배경 프롬프트 규칙(글자·얼굴·임상 금지)이 붙는다
    expect(p.generate.mock.calls[0][0].prompt).toMatch(/no text/);
  });

  it('예약 거부(한도·미설정 등)면 공급사를 부르지 않는다', async () => {
    const f = fakeRpc({ svc_image_reserve: () => ({ ok: false, error: 'PRICE_NOT_CONFIGURED' }) });
    const p = provider(async () => ({ images: [], usage: { images: 0 } }));
    expect(await runGuardedImageCall(f.rpc, p, REQ)).toMatchObject({ ok: false, stage: 'reserve', error: 'PRICE_NOT_CONFIGURED' });
    expect(p.generate).not.toHaveBeenCalled();
  });

  it('dispatch 거부(비상 정지·가격 변경)면 부르지 않는다', async () => {
    const f = fakeRpc({ svc_image_dispatch: () => ({ ok: false, error: 'EMERGENCY_STOP' }) });
    const p = provider(async () => ({ images: [], usage: { images: 0 } }));
    expect(await runGuardedImageCall(f.rpc, p, REQ)).toMatchObject({ ok: false, stage: 'dispatch', error: 'EMERGENCY_STOP' });
    expect(p.generate).not.toHaveBeenCalled();
  });

  it('dispatch 의 권위 있는 값과 요청이 다르면 부르지 않고 NOT_SENT 로 해제', async () => {
    const f = fakeRpc({ svc_image_dispatch: () => ({ ok: true, provider: 'fake_img', model_code: 'fake-model', size: '1024x1024', quality: 'high', image_count: 2 }) });
    const p = provider(async () => ({ images: [], usage: { images: 0 } }));
    const r = await runGuardedImageCall(f.rpc, p, REQ);
    expect(r).toMatchObject({ ok: false, error: 'DISPATCH_PARAMS_MISMATCH', billing: 'released' });
    expect(p.generate).not.toHaveBeenCalled();
    expect(f.settles()[0]).toMatchObject({ p_outcome: 'released', p_error_code: 'NOT_SENT' });
  });

  it('공급사 오류(전송 여부 불명)는 uncertain, 전송 전 중단이 확실하면 released', async () => {
    let f = fakeRpc();
    let r = await runGuardedImageCall(f.rpc, provider(async () => { throw new Error('HTTP 500'); }), REQ);
    expect(r).toMatchObject({ ok: false, stage: 'call', error: 'PROVIDER_ERROR', billing: 'uncertain' });
    expect(f.settles()[0]).toMatchObject({ p_outcome: 'uncertain', p_error_code: 'PROVIDER_ERROR' });

    f = fakeRpc();
    r = await runGuardedImageCall(f.rpc, provider(async () => { throw new ImageCallError('INVALID_REQUEST_LOCAL', 'not_sent'); }), REQ);
    expect(r).toMatchObject({ billing: 'released' });
    expect(f.settles()[0]).toMatchObject({ p_outcome: 'released', p_error_code: 'NOT_SENT' });
  });

  it('시간 초과는 공급사 요청을 끊고 uncertain(최대 비용)으로 기록', async () => {
    const f = fakeRpc();
    let aborted = false;
    const p = provider(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
    }));
    const r = await runGuardedImageCall(f.rpc, p, REQ, { maxTimeoutMs: 20 });
    expect(r).toMatchObject({ ok: false, error: 'TIMEOUT', billing: 'uncertain' });
    expect(aborted).toBe(true);
    expect(f.settles()[0]).toMatchObject({ p_outcome: 'uncertain', p_error_code: 'TIMEOUT' });
  });

  it('사용량이 과금 단위와 맞지 않아 정산이 거부되면 uncertain 으로 남긴다', async () => {
    const f = fakeRpc({
      svc_image_settle: (a) => {
        if (a.p_outcome === 'committed') throw new Error('committed requires actual usage');
        return { ok: true, status: a.p_outcome };
      },
    });
    const r = await runGuardedImageCall(f.rpc, provider(async () => ({ images: [{}], usage: { credits: 3 } })), REQ);
    expect(r).toMatchObject({ ok: false, stage: 'settle', billing: 'uncertain' });
    expect(f.settles().map((s) => s.p_outcome)).toEqual(['committed', 'uncertain']);
  });

  it('보호 자산(로고·잠금·민감)과 다른 공급사는 예약 전에 거부', async () => {
    const f = fakeRpc();
    const p = provider(async () => ({ images: [], usage: { images: 0 } }));
    const logo = { id: 'a1', role: 'logo' as const, sensitivity: 'none' as const, locked: true, isMock: false };
    expect(await runGuardedImageCall(f.rpc, p, { ...REQ, references: [logo] })).toMatchObject({ stage: 'precheck', error: 'LOCKED_ORIGINAL' });
    expect(await runGuardedImageCall(f.rpc, p, { ...REQ, provider: 'other' })).toMatchObject({ stage: 'precheck', error: 'PROVIDER_MISMATCH' });
    expect(f.calls).toHaveLength(0);
  });
});

describe('실제 공급사 경로 차단', () => {
  it('모든 실제 공급사는 미연동: 전송 전 중단(NOT_SENT)으로 해제되고 네트워크를 쓰지 않는다', async () => {
    expect(IMAGE_PROVIDER_CONNECTED).toBe(false);
    const spy = vi.spyOn(globalThis, 'fetch');
    for (const lp of LIVE_PROVIDERS) {
      const f = fakeRpc({
        svc_image_dispatch: () => ({ ok: true, provider: lp.id, model_code: 'm', size: '1024x1024', quality: 'high', image_count: 1 }),
      });
      const r = await runGuardedImageCall(f.rpc, guardedProviderById(lp.id)!, { ...REQ, provider: lp.id, modelCode: 'm' });
      expect(r).toMatchObject({ ok: false, error: 'PROVIDER_NOT_CONNECTED', billing: 'released' });
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('서버 비용 가드·공급사 코드는 키 환경변수를 읽지 않고 가격을 적지 않는다', () => {
    for (const f of ['netlify/lib/studio/imageCostGuard.ts', 'netlify/lib/studio/imageProviders.ts']) {
      const src = readFileSync(f, 'utf8');
      expect(src).not.toMatch(/process\.env/);
      expect(src).not.toMatch(/\$\s?\d/);
    }
  });
  it('Netlify 함수에서 이미지 비용 가드·실제 공급사를 부르는 경로가 없다(다음 승인 단계)', () => {
    const fns = readdirSync('netlify/functions').filter((n) => n.endsWith('.ts'));
    expect(fns.length).toBeGreaterThan(0);
    for (const n of fns) {
      const src = readFileSync(`netlify/functions/${n}`, 'utf8');
      expect(src).not.toMatch(/imageCostGuard|imageProviders|svc_image_/);
    }
  });
});

describe('관리자 화면 표시', () => {
  it('DB 가 돌려주는 모든 차단·오류 코드에 한국어 사유가 있다', () => {
    const src = readFileSync('supabase/migrations/20261215000100_image_cost_guard.sql', 'utf8');
    const codes = new Set<string>();
    for (const m of src.matchAll(/(?:v_deny :=|then|error_code = )\s*'([A-Z_]{4,})'/g)) codes.add(m[1]);
    expect(codes.size).toBeGreaterThan(15);
    for (const c of codes) expect(IMAGE_COST_REASON_LABELS[c], c).toBeTruthy();
  });
  it('미설정 한도를 숨기지 않고 나열한다(0 = 미설정)', () => {
    const zero = { usd_krw_rate: 0, per_call_max_krw: 0, per_job_krw: 0, daily_krw: 0, monthly_krw: 0, by_provider_monthly_krw: {} };
    expect(imageCostLimitsMissing(zero)).toEqual(['1회', '작업당', '일', '월', '공급사 월', '환율(USD 단가용)']);
    expect(imageCostLimitsMissing({ usd_krw_rate: 1, per_call_max_krw: 1, per_job_krw: 1, daily_krw: 1, monthly_krw: 1,
      by_provider_monthly_krw: { a: 0, b: 5 } })).toEqual([]);
  });
});
