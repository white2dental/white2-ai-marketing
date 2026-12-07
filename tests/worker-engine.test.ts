import { describe, expect, it } from 'vitest';
import { estimateInputTokens, mockReview, runTick, type Rpc } from '../netlify/lib/worker/engine';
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
    'gw:fail_run': () => ({ ok: true }),
    svc_budget_reserve: () => ({ ok: true, reservation_id: 'res-1', status: 'reserved' }),
    svc_budget_dispatch: () => ({ ok: true, status: 'dispatched' }),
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
    // 예산 9초: 9 - 5(기록 여유) = 4초 < 최소 호출 5초
    const r = await runTick({ rpc: f.rpc, agents: AGENTS, providerFor: () => provider(OK), now: () => 0 }, { trigger: 'manual', budgetMs: 9_000 });
    expect(r.deadline_hit).toBe(true);
    expect(f.actions()).not.toContain('svc_budget_reserve');
    expect(r.events.some((e) => e.detail.startsWith('DEADLINE'))).toBe(true);
  });

  it('deadline: 호출 제한 시간은 남은 시간으로 줄어든다', async () => {
    let t = 0;
    const seen: number[] = [];
    // 예약 직후 시계가 37초 흐름 → 남은 50-37-5 = 8초
    const handlers = baseHandlers({ 'gw:claim_task': () => { t = 37_000; return { ok: true, result: { run_id: 'run-1', task: DETAIL } }; } });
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
    expect(g.calls.find((c) => c.args.p_action === 'fail_run')!.args.p_args).toMatchObject({ retryable: true, reservation_id: 'res-1' });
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
    // 실행 호출 30초 → 남은 50-30-5=15초 ≥ 5초 → 검수 호출 15초 허용, 그 뒤 추가 호출 없음
    expect(g.calls.filter((c) => c.fn === 'svc_budget_dispatch').map((c) => c.args.p_call_timeout_seconds)).toEqual([30, 15]);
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
