import { describe, expect, it } from 'vitest';
import { WORKER_TASK_TYPES, buildReviewPrompt, estimateInputTokens, mayReview, mockReview, runTick, type Rpc } from '../netlify/lib/worker/engine';
import type { Provider, ProviderResult } from '../netlify/lib/worker/providers';

type Handler = (args: Record<string, unknown>) => unknown;

function fakeRpc(handlers: Record<string, Handler>) {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const rpc: Rpc = {
    async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
      calls.push({ fn, args });
      const action = fn === 'svc_agent_call' ? `gw:${args.p_action as string}` : fn;
      const h = handlers[action];
      if (!h) throw new Error(`unexpected rpc ${action}`);
      return h(args) as T;
    },
  };
  return { rpc, calls, actions: () => calls.map((c) => (c.fn === 'svc_agent_call' ? `gw:${c.args.p_action as string}` : c.fn)) };
}

const CFG = {
  enabled: true, mode: 'live', emergency_stop: false, max_tasks_per_tick: 1, max_reviews_per_tick: 1,
  auto_review: false, call_timeout_seconds: 30, max_output_tokens: 500,
};
const TASK = { id: 't1', title: '작업', status: 'assigned', is_test: false, attempt_count: 0, max_attempts: 3 };
const DETAIL = {
  task: { id: 't1', title: '작업', task_type: 'draft', is_test: false, status: 'in_progress', input: { instruction: '써 주세요' },
          result_summary: null, output: null, attempt_count: 1, max_attempts: 3, updated_at: '2026-12-07T00:00:00Z' },
  messages: [],
};

function baseHandlers(over: Record<string, Handler> = {}, cfg: object = CFG, mode = 'live'): Record<string, Handler> {
  // 서버처럼: 예약은 요청한 상한을 기록하고, 응답·dispatch 는 예약된(권위 있는) 모델·상한을 돌려준다
  const reserved = { input: 0, output: 0, linkedRun: null as string | null };
  return {
    svc_worker_begin_tick: () => ({ started: true, tick_id: 'tick-1', mode, config: { ...cfg, mode } }),
    svc_worker_heartbeat: () => ({}),
    svc_worker_end_tick: () => ({ ended: true }),
    svc_worker_model: () => ({ ok: true, platform: 'anthropic', model: 'model-from-db' }),
    'gw:heartbeat': () => ({ ok: true }),
    'gw:inbox': () => ({ ok: true, result: { to_execute: [TASK], to_review: [] } }),
    'gw:get_task': () => ({ ok: true, result: DETAIL }),
    'gw:claim_task': () => ({ ok: true, result: { run_id: 'run-1', task: DETAIL } }),
    'gw:submit_result': () => ({ ok: true }),
    // 실제 게이트웨이처럼: fail_run 의 예약 ack 는 dispatch 로 이 run 에 연결된 예약만 허용
    'gw:fail_run': (a) => {
      const p = a.p_args as { run_id?: string; reservation_id?: string };
      if (p.reservation_id && reserved.linkedRun !== p.run_id) return { ok: false, error: '55000', message: 'reservation cannot be acknowledged' };
      return { ok: true };
    },
    svc_budget_reserve: (a) => {
      reserved.input = a.p_max_input_tokens as number;
      reserved.output = a.p_max_output_tokens as number;
      return { ok: true, reservation_id: 'res-1', status: 'reserved', model: 'model-from-db', platform: 'anthropic',
               max_input_tokens: reserved.input, max_output_tokens: reserved.output };
    },
    svc_budget_dispatch: (a) => {
      reserved.linkedRun = (a.p_run_id as string | null) ?? null;
      return { ok: true, status: 'dispatched', model: 'model-from-db', platform: 'anthropic',
               max_input_tokens: reserved.input, max_output_tokens: reserved.output };
    },
    svc_budget_settle: (a) => ({ ok: true, actual_krw: a.p_outcome === 'released' ? null : 12, status: a.p_outcome }),
    'gw:post_message': () => ({ ok: true }),
    'gw:submit_review': () => ({ ok: true, result: { status: 'awaiting_approval' } }),
    ...over,
  };
}

const provider = (r: ProviderResult): Provider => ({ name: 'anthropic', complete: async () => r });
const OK: ProviderResult = { ok: true, text: '초안 본문', usage: { inputTokens: 100, outputTokens: 50 }, requestId: 'req-9', incomplete: false, stopReason: 'end_turn' };
const AGENTS = [{ code: 'claude-main', token: 'w2a_x' }];

describe('runTick', () => {
  it('시작 거절(비상 정지 등)이면 아무 작업도 하지 않음', async () => {
    const f = fakeRpc({ svc_worker_begin_tick: () => ({ started: false, reason: 'EMERGENCY_STOP' }) });
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => null }, { trigger: 'scheduled' });
    expect(r).toMatchObject({ started: false, reason: 'EMERGENCY_STOP' });
    expect(f.actions()).toEqual(['svc_worker_begin_tick']);
  });

  it('실제 모드 정상: 예약 → 점유 → dispatch(run) → 호출 → 정산(committed) → 결과 제출 + ack(review)', async () => {
    const f = fakeRpc(baseHandlers());
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual', requestedBy: 'u1' });
    expect(r.status).toBe('completed');
    const a = f.actions();
    expect(a.indexOf('svc_budget_reserve')).toBeLessThan(a.indexOf('gw:claim_task'));
    expect(a.indexOf('gw:claim_task')).toBeLessThan(a.indexOf('svc_budget_dispatch'));
    expect(a.indexOf('svc_budget_dispatch')).toBeLessThan(a.indexOf('svc_budget_settle'));
    // 예약 키는 서버가 결정: 엔진은 tick 기반 키를 보내지 않는다
    const reserve = f.calls.find((c) => c.fn === 'svc_budget_reserve')!.args;
    expect(reserve).not.toHaveProperty('p_request_key');
    expect(reserve).toMatchObject({ p_purpose: 'execute', p_task_id: 't1', p_tick_id: 'tick-1' });
    expect(f.calls.find((c) => c.fn === 'svc_budget_dispatch')!.args).toMatchObject({ p_reservation_id: 'res-1', p_run_id: 'run-1', p_call_timeout_seconds: 30 });
    const settle = f.calls.find((c) => c.fn === 'svc_budget_settle')!.args;
    expect(settle).toMatchObject({ p_outcome: 'committed', p_input_tokens: 100, p_output_tokens: 50, p_tick_id: 'tick-1', p_provider_request_id: 'req-9' });
    const submit = f.calls.find((c) => c.args.p_action === 'submit_result')!.args.p_args as Record<string, unknown>;
    expect(submit).toMatchObject({ next: 'review', via: 'worker_live', tick_id: 'tick-1', reservation_id: 'res-1' });
    expect(submit.output).toMatchObject({ mock: false, model: 'model-from-db', cost_krw: 12 });
    // 모든 상태 변경은 토큰 게이트웨이 경유 + tick 펜싱 토큰 포함
    for (const c of f.calls.filter((c) => c.fn === 'svc_agent_call')) expect((c.args.p_args as Record<string, unknown>).tick_id).toBe('tick-1');
  });

  it('키 미설정이면 "연결 미설정"으로 건너뜀 — 점유·예약·호출 없음 (fail closed)', async () => {
    const f = fakeRpc(baseHandlers());
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => null }, { trigger: 'manual' });
    expect(r.events.some((e) => e.kind === 'skipped' && e.detail.includes('연결 미설정'))).toBe(true);
    expect(f.actions()).not.toContain('gw:claim_task');
    expect(f.actions()).not.toContain('svc_budget_reserve');
  });

  it('모델 미설정이면 건너뜀', async () => {
    const f = fakeRpc(baseHandlers({ svc_worker_model: () => ({ ok: false, error: 'MODEL_NOT_CONFIGURED' }) }));
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual' });
    expect(r.events[0].detail).toContain('MODEL_NOT_CONFIGURED');
    expect(f.actions()).not.toContain('gw:claim_task');
  });

  it('예산 거절이면 점유하지 않음(시도 횟수 소모 없음)', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_reserve: () => ({ ok: false, error: 'DAILY_LIMIT' }) }));
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual' });
    expect(r.events[0].detail).toContain('DAILY_LIMIT');
    expect(f.actions()).not.toContain('gw:claim_task');
  });

  it('점유 실패(중복 실행)면 예약 해제', async () => {
    const f = fakeRpc(baseHandlers({ 'gw:claim_task': () => ({ ok: false, error: '55P03' }) }));
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual' });
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'CLAIM_FAILED' });
  });

  it('과금 불확실(시간 초과) → uncertain 정산 + 재시도 금지 실패', async () => {
    const f = fakeRpc(baseHandlers());
    await runTick({
      rpc: f.rpc, agents: AGENTS,
      providerFor: () => provider({ ok: false, billing: 'uncertain', retryable: false, code: 'TIMEOUT', message: 't', httpStatus: null, requestId: null }),
    }, { trigger: 'manual' });
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args.p_outcome).toBe('uncertain');
    expect(f.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args).toMatchObject({ error_code: 'BILLING_UNCERTAIN', retryable: false, reservation_id: 'res-1' });
  });

  it('공급사 429 도 과금 불확실로 처리(무과금 단정 안 함) → 재시도 금지', async () => {
    const f = fakeRpc(baseHandlers());
    await runTick({
      rpc: f.rpc, agents: AGENTS,
      providerFor: () => provider({ ok: false, billing: 'uncertain', retryable: false, code: 'RATE_LIMITED', message: 'm', httpStatus: 429, requestId: null }),
    }, { trigger: 'manual' });
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args.p_outcome).toBe('uncertain');
    expect(f.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args).toMatchObject({ retryable: false });
  });

  it('호출 직전 서버 재확인 거부(가격 변경 등) → 공급사 호출 없음, 실패 기록 + ack', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_dispatch: () => ({ ok: false, error: 'PRICING_CHANGED', status: 'released' }) }));
    let called = 0;
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => ({ name: 'anthropic', complete: async () => { called++; return OK; } }) }, { trigger: 'manual' });
    expect(called).toBe(0);
    expect(f.actions()).not.toContain('svc_budget_settle');
    expect(f.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args).toMatchObject({ error_code: 'PRICING_CHANGED', retryable: true, reservation_id: 'res-1' });
    expect(r.events.some((e) => e.detail.includes('호출 직전 차단'))).toBe(true);
  });

  it('dispatch 중 비상 정지(서버 예외) → tick 중단, 호출 없음', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_dispatch: () => { throw new Error('emergency stop is active'); } }));
    let called = 0;
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => ({ name: 'anthropic', complete: async () => { called++; return OK; } }) }, { trigger: 'manual' });
    expect(r.status).toBe('aborted');
    expect(called).toBe(0);
  });

  it('미해결 호출(과금 불확실·결과 미기록)이 있는 작업은 건너뜀 — 관리자 대사 필요 표시', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_reserve: () => ({ ok: false, error: 'RESULT_NOT_RECORDED' }) }));
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual' });
    expect(f.actions()).not.toContain('gw:claim_task');
    expect(r.events[0].detail).toContain('관리자 대사');
  });

  it('결과 제출 실패 → 오류 기록, 재호출 없음(ack 없음 → 서버가 다음 호출 차단)', async () => {
    const f = fakeRpc(baseHandlers({ 'gw:submit_result': () => ({ ok: false, error: '55000', message: 'x' }) }));
    let called = 0;
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => ({ name: 'anthropic', complete: async () => { called++; return OK; } }) }, { trigger: 'manual' });
    expect(called).toBe(1);
    expect(r.events.some((e) => e.kind === 'error' && e.detail.includes('관리자 대사'))).toBe(true);
  });

  it('deadline: 남은 시간이 호출 1회 + 기록 여유보다 짧으면 예약·점유·호출하지 않음', async () => {
    const f = fakeRpc(baseHandlers());
    // 예산 9초: 9 - 8(기록 여유) = 1초 < 최소 호출 5초
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK), now: () => 0 }, { trigger: 'manual', budgetMs: 9_000 });
    expect(r.deadline_hit).toBe(true);
    expect(f.actions()).not.toContain('svc_budget_reserve');
    expect(r.events.some((e) => e.detail.startsWith('DEADLINE'))).toBe(true);
  });

  it('deadline: 호출 제한 시간은 남은 시간으로 줄어든다', async () => {
    let t = 0;
    const seen: number[] = [];
    // 예약 직후 시계가 34초 흐름 → 남은 50-34-8(기록 여유) = 8초
    const handlers = baseHandlers({ 'gw:claim_task': () => { t = 34_000; return { ok: true, result: { run_id: 'run-1', task: DETAIL } }; } });
    const g = fakeRpc(handlers);
    await runTick({ rpc: g.rpc, agents: AGENTS, now: () => t,
      providerFor: () => ({ name: 'anthropic', complete: async (q) => { seen.push(q.timeoutMs); return OK; } }) }, { trigger: 'manual', budgetMs: 50_000 });
    expect(seen).toEqual([8_000]);
    expect(g.calls.find((c) => c.fn === 'svc_budget_dispatch')!.args.p_call_timeout_seconds).toBe(8);
  });

  it('deadline: 점유 후 시간이 부족해지면 예약 해제 + 재시도 가능 실패(호출 없음)', async () => {
    let t = 0;
    const g = fakeRpc(baseHandlers({ 'gw:claim_task': () => { t = 41_000; return { ok: true, result: { run_id: 'run-1', task: DETAIL } }; } }));
    let called = 0;
    const r = await runTick({ rpc: g.rpc, agents: AGENTS, now: () => t,
      providerFor: () => ({ name: 'anthropic', complete: async () => { called++; return OK; } }) }, { trigger: 'manual', budgetMs: 50_000 });
    expect(called).toBe(0);
    expect(g.actions()).not.toContain('svc_budget_dispatch');
    expect(g.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'DEADLINE' });
    // dispatch 전 해제(미호출)된 예약은 run 에 연결되지 않으므로 ack 로 붙이지 않는다(붙이면 서버가 실패 기록 전체를 거부)
    const fr = g.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args as Record<string, unknown>;
    expect(fr).toMatchObject({ retryable: true, error_code: 'DEADLINE' });
    expect(fr).not.toHaveProperty('reservation_id');
    expect(r.events.some((e) => e.kind === 'error')).toBe(false);
    expect(r.deadline_hit).toBe(true);
  });

  it('실행 후 같은 tick 의 검수는 시간이 부족하면 다음 실행으로 미룸', async () => {
    let t = 0;
    const reviewDetail = { ...DETAIL, task: { ...DETAIL.task, status: 'review', output: { text: 'x' } } };
    const g = fakeRpc(baseHandlers({
      'gw:inbox': () => ({ ok: true, result: { to_execute: [TASK], to_review: [{ id: 't9', title: 'r', executed_by: 'gpt-main' }] } }),
      'gw:get_task': (a) => ({ ok: true, result: (a.p_args as { task_id: string }).task_id === 't9' ? { ...reviewDetail, task: { ...reviewDetail.task, id: 't9' } } : DETAIL }),
    }, { ...CFG, auto_review: true }));
    await runTick({ rpc: g.rpc, agents: AGENTS, now: () => t,
      providerFor: () => ({ name: 'anthropic', complete: async (q) => { t += q.timeoutMs; return OK; } }) }, { trigger: 'manual', budgetMs: 50_000 });
    // 실행 호출 30초 → 남은 50-30-8=12초 ≥ 5초 → 검수 호출 12초 허용, 그 뒤 추가 호출 없음
    expect(g.calls.filter((c) => c.fn === 'svc_budget_dispatch').map((c) => c.args.p_call_timeout_seconds)).toEqual([30, 12]);
  });

  it('어댑터 예외도 불확실로 처리', async () => {
    const f = fakeRpc(baseHandlers());
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => ({ name: 'openai', complete: async () => { throw new Error('boom'); } }) }, { trigger: 'manual' });
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args.p_outcome).toBe('uncertain');
  });

  it('비상 정지(임대 연장 거부) → 즉시 중단(aborted), 이후 호출 없음', async () => {
    const f = fakeRpc(baseHandlers({ svc_worker_heartbeat: () => { throw new Error('emergency stop is active'); } }));
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual' });
    expect(r.status).toBe('aborted');
    expect(f.actions()).toEqual(['svc_worker_begin_tick', 'svc_worker_heartbeat', 'svc_worker_end_tick']);
  });

  it('모의 모드: 테스트 작업만, 예약·공급사 호출 없음, 결과에 mock 표시', async () => {
    const testTask = { ...TASK, id: 't2', is_test: true };
    const f = fakeRpc(baseHandlers({ 'gw:inbox': () => ({ ok: true, result: { to_execute: [TASK, testTask], to_review: [] } }) }, CFG, 'mock'));
    let called = false;
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => { called = true; return provider(OK); } }, { trigger: 'test' });
    expect(called).toBe(false);
    expect(f.actions()).not.toContain('svc_budget_reserve');
    const claim = f.calls.find((c) => c.args.p_action === 'claim_task')!.args.p_args as Record<string, unknown>;
    expect(claim).toMatchObject({ task_id: 't2', via: 'worker_mock' });
    const submit = f.calls.find((c) => c.args.p_action === 'submit_result')!.args.p_args as Record<string, unknown>;
    expect(submit.output).toMatchObject({ mock: true, provider: 'mock' });
    expect(String(submit.summary)).toContain('[모의 실행]');
  });

  it('실제 검수: 형식 오류 응답은 검수 결과로 쓰지 않음', async () => {
    const reviewDetail = { ...DETAIL, task: { ...DETAIL.task, status: 'review', output: { text: 'x' } } };
    const f = fakeRpc(baseHandlers({
      'gw:inbox': () => ({ ok: true, result: { to_execute: [], to_review: [{ id: 't1', title: '작업', executed_by: 'gpt-main' }] } }),
      'gw:get_task': () => ({ ok: true, result: reviewDetail }),
      'gw:post_message': () => ({ ok: true }),
    }, { ...CFG, auto_review: true }));
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider({ ...OK, text: '좋아요' }) }, { trigger: 'manual' });
    expect(f.actions()).not.toContain('gw:submit_review');
    expect(r.events.some((e) => e.detail.includes('형식 오류'))).toBe(true);
    // 과금된 호출은 메모와 함께 ack, 검수 예약은 서버가 결과버전으로 키를 정함
    expect(f.calls.find((c) => c.args.p_action === 'post_message')!.args.p_args).toMatchObject({ reservation_id: 'res-1' });
    expect(f.calls.find((c) => c.fn === 'svc_budget_reserve')!.args).toMatchObject({ p_purpose: 'review' });
    expect(f.calls.find((c) => c.fn === 'svc_budget_dispatch')!.args.p_run_id).toBeNull();
  });

  it('실제 검수: 정상 판정은 submit_review + ack', async () => {
    const reviewDetail = { ...DETAIL, task: { ...DETAIL.task, status: 'review', output: { text: 'x' } } };
    const f = fakeRpc(baseHandlers({
      'gw:inbox': () => ({ ok: true, result: { to_execute: [], to_review: [{ id: 't1', title: '작업', executed_by: 'gpt-main' }] } }),
      'gw:get_task': () => ({ ok: true, result: reviewDetail }),
    }, { ...CFG, auto_review: true }));
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider({ ...OK, text: '{"score": 91, "passed": true, "comment": "좋음"}' }) }, { trigger: 'manual' });
    expect(f.calls.find((c) => c.args.p_action === 'submit_review')!.args.p_args).toMatchObject({ score: 91, passed: true, reservation_id: 'res-1' });
  });

  it('실제 검수 호출 과금 불확실 → 검수 기록 없음, 메모로 ack (서버가 대사 전 재검수 차단)', async () => {
    const reviewDetail = { ...DETAIL, task: { ...DETAIL.task, status: 'review', output: { text: 'x' } } };
    const f = fakeRpc(baseHandlers({
      'gw:inbox': () => ({ ok: true, result: { to_execute: [], to_review: [{ id: 't1', title: '작업', executed_by: 'gpt-main' }] } }),
      'gw:get_task': () => ({ ok: true, result: reviewDetail }),
    }, { ...CFG, auto_review: true }));
    await runTick({ rpc: f.rpc, agents: AGENTS,
      providerFor: () => provider({ ok: false, billing: 'uncertain', retryable: false, code: 'TIMEOUT', message: 't', httpStatus: null, requestId: null }) },
    { trigger: 'manual' });
    expect(f.actions()).not.toContain('gw:submit_review');
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args.p_outcome).toBe('uncertain');
    const note = f.calls.find((c) => c.args.p_action === 'post_message')!.args.p_args as Record<string, unknown>;
    expect(note).toMatchObject({ reservation_id: 'res-1' });
    expect(String(note.body)).toContain('대사');
  });
});

// ---------------------------------------------------------------------------------------------
// GPT 2차 검수(85점) 회귀
// ---------------------------------------------------------------------------------------------
const hangForever = () => new Promise<never>(() => undefined);
const counting = (seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }>, r: ProviderResult = OK): Provider => ({
  name: 'anthropic',
  complete: async (q) => { seen.push({ model: q.model, maxOutputTokens: q.maxOutputTokens, timeoutMs: q.timeoutMs }); return r; },
});

describe('검수 1: deadline 은 tick 진입부터, dispatch 지연 반영, 서버 RPC 제한 시간', () => {
  it('begin 응답이 늦어도 tick 진입 시점부터 계산 → 남은 시간 부족이면 예약·점유·호출 없음', async () => {
    let t = 0;
    const f = fakeRpc(baseHandlers({
      svc_worker_begin_tick: () => { t = 44_000; return { started: true, tick_id: 'tick-1', mode: 'live', config: { ...CFG, mode: 'live' } }; },
    }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, now: () => t, providerFor: () => counting(seen) }, { trigger: 'manual', budgetMs: 50_000 });
    expect(seen).toHaveLength(0);
    expect(f.actions()).not.toContain('svc_budget_reserve');
    expect(r.deadline_hit).toBe(true);
  });

  it('dispatch RPC 지연은 호출 제한 시간에 반영: dispatch 에 보낸 창(30초)이 아니라 dispatch 후 남은 시간(12초)으로 호출', async () => {
    let t = 0;
    const base = baseHandlers();
    const f = fakeRpc({ ...base, svc_budget_dispatch: (a) => { t = 30_000; return base.svc_budget_dispatch(a); } });
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, now: () => t, providerFor: () => counting(seen) }, { trigger: 'manual', budgetMs: 50_000 });
    expect(f.calls.find((c) => c.fn === 'svc_budget_dispatch')!.args.p_call_timeout_seconds).toBe(30);
    expect(seen.map((s) => s.timeoutMs)).toEqual([50_000 - 30_000 - 8_000]);
  });

  it('dispatch 후 남은 시간이 부족하면 호출하지 않고 해제(미호출 = 과금 없음) + 재시도 가능 실패', async () => {
    let t = 0;
    const base = baseHandlers();
    const f = fakeRpc({ ...base, svc_budget_dispatch: (a) => { t = 40_000; return base.svc_budget_dispatch(a); } });
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, now: () => t, providerFor: () => counting(seen) }, { trigger: 'manual', budgetMs: 50_000 });
    expect(seen).toHaveLength(0);
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'DEADLINE_AFTER_DISPATCH' });
    expect(f.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args).toMatchObject({ error_code: 'DEADLINE_AFTER_DISPATCH', retryable: true, reservation_id: 'res-1' });
    expect(r.events.some((e) => e.kind === 'error')).toBe(false);
    expect(r.deadline_hit).toBe(true);
  });

  it('dispatch RPC 무응답 → 제한 시간 안에 tick 중단, 공급사 호출 없음, 해제 시도', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_dispatch: hangForever }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    const t0 = Date.now();
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual', rpcTimeoutMs: 40 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.status).toBe('aborted');
    expect(r.events.some((e) => e.detail.includes('RPC_TIMEOUT: svc_budget_dispatch'))).toBe(true);
    expect(seen).toHaveLength(0);
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'DISPATCH_RPC_TIMEOUT' });
  });

  it('호출 전 단계 RPC(예약) 무응답 → 중단, 점유·호출 없음', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_reserve: hangForever }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual', rpcTimeoutMs: 40 });
    expect(r.status).toBe('failed');
    expect(f.actions()).not.toContain('gw:claim_task');
    expect(seen).toHaveLength(0);
  });

  it('호출 후 정산 RPC 무응답 → 과금 불확실(SETTLE_FAILED)로 실패 기록, 자동 재시도 금지', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_settle: hangForever }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual', rpcTimeoutMs: 40 });
    expect(seen).toHaveLength(1);
    expect(f.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args)
      .toMatchObject({ error_code: 'BILLING_UNCERTAIN', retryable: false, reservation_id: 'res-1' });
    expect(f.actions()).not.toContain('gw:submit_result');
  });

  it('RPC 에는 제한 시간 옵션이 전달됨(서버 RPC 구현이 요청을 끊을 수 있게)', async () => {
    const seenOpts: Array<number | undefined> = [];
    const base = fakeRpc(baseHandlers());
    const rpc: Rpc = { call: (fn, args, o) => { seenOpts.push(o?.timeoutMs); return base.rpc.call(fn, args); } };
    await runTick({ rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual', rpcTimeoutMs: 3_000 });
    expect(seenOpts.length).toBeGreaterThan(5);
    expect(seenOpts.every((v) => typeof v === 'number' && v > 0 && v <= 3_000)).toBe(true);
  });
});

describe('검수 2: 서버가 예약한 모델·플랫폼·상한으로만 호출', () => {
  it('정상: 공급사에는 예약 응답의 모델·출력 상한, dispatch 에는 실제 송신 입력 추정·출력 상한', async () => {
    const f = fakeRpc(baseHandlers());
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    const reserve = f.calls.find((c) => c.fn === 'svc_budget_reserve')!.args;
    const dispatch = f.calls.find((c) => c.fn === 'svc_budget_dispatch')!.args;
    expect(seen).toEqual([{ model: 'model-from-db', maxOutputTokens: 500, timeoutMs: 30_000 }]);
    expect(dispatch.p_max_output_tokens).toBe(500);
    expect(dispatch.p_input_tokens as number).toBeGreaterThan(0);
    expect(dispatch.p_input_tokens as number).toBeLessThanOrEqual(reserve.p_max_input_tokens as number);
  });

  it('모델 조회 후 예약 전에 모델이 바뀜(예약 응답 모델 ≠ 조회 모델) → 해제, 점유·호출 없음', async () => {
    const base = baseHandlers();
    const f = fakeRpc({ ...base, svc_budget_reserve: (a) => ({ ...(base.svc_budget_reserve(a) as object), model: 'model-B' }) });
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen).toHaveLength(0);
    expect(f.actions()).not.toContain('gw:claim_task');
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'MODEL_CHANGED' });
    expect(r.events.some((e) => e.detail.includes('MODEL_CHANGED'))).toBe(true);
  });

  it('같은 tick 안 모델 변경: 작업마다 모델을 새로 조회(캐시 없음) → 새 모델로 예약·호출', async () => {
    let model = 'model-A';
    const base = baseHandlers({}, { ...CFG, max_tasks_per_tick: 2 });
    const T2 = { ...TASK, id: 't2' };
    const f = fakeRpc({
      ...base,
      'gw:inbox': () => ({ ok: true, result: { to_execute: [TASK, T2], to_review: [] } }),
      svc_worker_model: () => ({ ok: true, platform: 'anthropic', model }),
      svc_budget_reserve: (a) => ({ ...(base.svc_budget_reserve(a) as object), model }),
      svc_budget_dispatch: (a) => ({ ...(base.svc_budget_dispatch(a) as object), model }),
      svc_budget_settle: (a) => { model = 'model-B'; return base.svc_budget_settle(a); },
    });
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen.map((s) => s.model)).toEqual(['model-A', 'model-B']);
    expect(f.calls.filter((c) => c.fn === 'svc_worker_model')).toHaveLength(2);
  });

  it('dispatch 응답의 모델·상한이 예약과 다르면 호출하지 않고 해제', async () => {
    const base = baseHandlers();
    const f = fakeRpc({ ...base, svc_budget_dispatch: (a) => ({ ...(base.svc_budget_dispatch(a) as object), max_output_tokens: 9_999 }) });
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen).toHaveLength(0);
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'DISPATCH_MISMATCH' });
    expect(f.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args).toMatchObject({ error_code: 'DISPATCH_MISMATCH', retryable: true, reservation_id: 'res-1' });
  });

  it('재사용 예약의 상한이 이번 요청보다 작으면(입력 부족) 호출하지 않고 해제', async () => {
    const base = baseHandlers();
    const f = fakeRpc({ ...base, svc_budget_reserve: (a) => ({ ...(base.svc_budget_reserve(a) as object), reused: true, max_input_tokens: 10 }) });
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen).toHaveLength(0);
    expect(f.actions()).not.toContain('gw:claim_task');
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'RESERVATION_LIMIT_MISMATCH' });
  });

  it('예약 응답에 모델·상한이 없으면(구버전 서버) 호출하지 않음 — fail closed', async () => {
    const f = fakeRpc(baseHandlers({ svc_budget_reserve: () => ({ ok: true, reservation_id: 'res-1', status: 'reserved' }) }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen).toHaveLength(0);
    expect(f.actions()).not.toContain('gw:claim_task');
  });

  it('예약과 점유 사이에 관리자 지시가 늘어 실제 프롬프트가 예약 입력 상한 초과 → dispatch·호출 없이 해제', async () => {
    const grown = { ...DETAIL, messages: [{ message_type: 'instruction', body: '추가 지시 '.repeat(2_000), from_actor: 'user', created_at: 'x' }] };
    const f = fakeRpc(baseHandlers({ 'gw:claim_task': () => ({ ok: true, result: { run_id: 'run-1', task: grown } }) }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen).toHaveLength(0);
    expect(f.actions()).not.toContain('svc_budget_dispatch');
    expect(f.calls.find((c) => c.fn === 'svc_budget_settle')!.args).toMatchObject({ p_outcome: 'released', p_error_code: 'PROMPT_EXCEEDS_RESERVATION' });
    const fr = f.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args as Record<string, unknown>;
    expect(fr).toMatchObject({ error_code: 'PROMPT_EXCEEDS_RESERVATION', retryable: true });
    expect(fr).not.toHaveProperty('reservation_id');
    expect(r.events.some((e) => e.kind === 'error')).toBe(false);
    expect(r.events.some((e) => e.detail.includes('PROMPT_EXCEEDS_RESERVATION'))).toBe(true);
  });

  it('점유로 늘어나는 시도 횟수는 예약 프롬프트에 미리 반영(일반 경우 예약 = 실제 송신)', async () => {
    const pre = { ...DETAIL, task: { ...DETAIL.task, status: 'assigned', attempt_count: 0 } };
    const f = fakeRpc(baseHandlers({ 'gw:get_task': () => ({ ok: true, result: pre }) }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    const reserve = f.calls.find((c) => c.fn === 'svc_budget_reserve')!.args;
    const dispatch = f.calls.find((c) => c.fn === 'svc_budget_dispatch')!.args;
    expect(dispatch.p_input_tokens).toBe(reserve.p_max_input_tokens);
    expect(seen).toHaveLength(1);
  });
});

describe('추가 안전장치: 텍스트 워커 허용 작업 유형', () => {
  it('development 등 코드 실행 작업은 실제 모드에서 조회·예약·점유·호출하지 않음', async () => {
    const dev = { ...TASK, task_type: 'development' };
    const f = fakeRpc(baseHandlers({ 'gw:inbox': () => ({ ok: true, result: { to_execute: [dev], to_review: [] } }) }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen).toHaveLength(0);
    for (const a of ['gw:get_task', 'svc_budget_reserve', 'gw:claim_task']) expect(f.actions()).not.toContain(a);
    expect(r.events[0].detail).toContain('TASK_TYPE_NOT_SUPPORTED(development)');
  });

  it('inbox 에 유형이 없어도 상세 조회 결과가 지원하지 않는 유형이면 예약하지 않음', async () => {
    const devDetail = { ...DETAIL, task: { ...DETAIL.task, task_type: 'develop' } };
    const f = fakeRpc(baseHandlers({ 'gw:get_task': () => ({ ok: true, result: devDetail }) }));
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'manual' });
    expect(f.actions()).not.toContain('svc_budget_reserve');
    expect(f.actions()).not.toContain('gw:claim_task');
  });

  it('모의 모드에서도 지원하지 않는 유형은 모의 결과로 완료 처리하지 않음', async () => {
    const devTest = { ...TASK, id: 't3', is_test: true, task_type: 'development' };
    const f = fakeRpc(baseHandlers({ 'gw:inbox': () => ({ ok: true, result: { to_execute: [devTest], to_review: [] } }) }, CFG, 'mock'));
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => null }, { trigger: 'test' });
    expect(f.actions()).not.toContain('gw:claim_task');
    expect(f.actions()).not.toContain('gw:submit_result');
  });

  it('지원하지 않는 유형의 결과는 자동 검수하지 않음(수동 검수 유지)', async () => {
    const f = fakeRpc(baseHandlers({
      'gw:inbox': () => ({ ok: true, result: { to_execute: [], to_review: [{ id: 't1', title: '개발', task_type: 'development', executed_by: 'gpt-main' }] } }),
    }, { ...CFG, auto_review: true }));
    const seen: Array<{ model: string; maxOutputTokens: number; timeoutMs: number }> = [];
    await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => counting(seen) }, { trigger: 'manual' });
    expect(seen).toHaveLength(0);
    expect(f.actions()).not.toContain('gw:get_task');
    expect(f.actions()).not.toContain('gw:submit_review');
  });

  it('허용 목록은 DB 목록과 같아야 함', () => {
    expect([...WORKER_TASK_TYPES].sort()).toEqual(
      ['plan', 'write', 'draft', 'draft_review', 'review', 'summary', 'copywriting', 'collab_smoke_test', 'test_task'].sort());
    expect(WORKER_TASK_TYPES.has('development')).toBe(false);
  });
});

describe('Phase 2-C: 정기 tick 시작', () => {
  it('scheduleRunId 가 있으면 원자적 시작 함수(svc_sched_begin_tick)로만 시작, 일반 begin 미사용', async () => {
    const base = baseHandlers();
    const f = fakeRpc({ ...base, svc_sched_begin_tick: (a) => ({ ...(base.svc_worker_begin_tick(a) as object) }) });
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK) }, { trigger: 'scheduled', scheduleRunId: 'run-9' });
    expect(r.started).toBe(true);
    expect(f.calls[0]).toMatchObject({ fn: 'svc_sched_begin_tick', args: { p_run_id: 'run-9', p_lease_seconds: 120 } });
    expect(f.actions()).not.toContain('svc_worker_begin_tick');
  });
  it('scheduleRunId 는 trigger=scheduled 에서만 허용', async () => {
    const f = fakeRpc(baseHandlers());
    await expect(runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => null }, { trigger: 'manual', scheduleRunId: 'run-9' }))
      .rejects.toThrow('scheduleRunId requires trigger=scheduled');
    expect(f.calls).toHaveLength(0);
  });
});

describe('helpers', () => {
  it('입력 토큰 추정은 보수적', () => {
    expect(estimateInputTokens('가나다', 'ab')).toBe(10 + 500);
  });
  it('모의 검수 규칙', () => {
    const d = (rule: unknown, attempt: number) => ({ ...DETAIL, task: { ...DETAIL.task, input: { mock_review: rule }, attempt_count: attempt } });
    expect(mockReview(d(undefined, 1)).passed).toBe(true);
    expect(mockReview(d('fail', 3)).passed).toBe(false);
    expect(mockReview(d('fail_once', 1)).passed).toBe(false);
    expect(mockReview(d('fail_once', 2)).passed).toBe(true);
  });
});

it('검수: 지시 1개 자동 제작은 GPT·Claude 만 검수하고, 잘린 결과는 검수자에게 알린다', () => {
  const d = (input: object, output: object = {}) => ({ task: { id: 't', title: '작업', input, output }, messages: [] }) as unknown as Parameters<typeof mayReview>[1];
  expect(['gpt-main', 'claude-main', 'gemini-main'].map((a) => mayReview(a, d({ campaign_id: 'c' })))).toEqual([true, true, false]);
  expect(mayReview('gemini-main', d({ room_id: 'r' }))).toBe(true);
  expect(buildReviewPrompt(d({ instruction: 'x' }, { text: 'y', incomplete: true }))).toContain('최대 길이에서 잘렸습니다');
  expect(buildReviewPrompt(d({ instruction: 'x' }, { text: 'y', incomplete: false }))).not.toContain('잘렸습니다');
});
