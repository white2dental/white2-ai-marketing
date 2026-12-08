/**
 * 실제(live) 모드 회귀 E2E: 실제 워커 엔진 + 실제 공급사 어댑터(Anthropic/OpenAI 형식) + 로컬 PostgreSQL.
 * 공급사 HTTP 는 가짜 전송(fake transport)으로 대체 → 네트워크·유료 호출 없음. 운영 DB 접속 없음.
 * GPT 검수(Phase 2-B 1차) 지적 사항 회귀: 과금 불확실 검수의 다음 tick 재호출, 응답 이후 워커 중단,
 * 결과 제출 실패, 예약·호출 중복, deadline/시간 초과, 설정 변경 경쟁.
 * 실행: ./scripts/test-worker-e2e.sh
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runTick, type AgentCredential, type Rpc } from '../../netlify/lib/worker/engine';
import { AnthropicProvider, OpenAIProvider, type FetchLike, type Provider } from '../../netlify/lib/worker/providers';
import { callSql, e2eEnabled, pgRpc, sql, sqlAsync } from './pgRpc';

const OWNER = '00000000-0000-0000-0000-0000000000b1';
const ADMIN = '00000000-0000-0000-0000-0000000000b2';
const PREFIX = 'LIVE-E2E';

const asUser = (uid: string, q: string) =>
  sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false); ${q}`).split('\n').pop()!;
const one = (q: string) => sql(q);

// ---- 가짜 공급사 전송 ---------------------------------------------------------------
type Mode = 'ok' | 'http500' | 'hang' | 'stallBody';
const transport = {
  anthropic: { mode: 'ok' as Mode, calls: 0, lastModel: '' as string, lastMaxTokens: 0 },
  openai: { mode: 'ok' as Mode, calls: 0, verdict: '{"score": 92, "passed": true, "comment": "E2E 가짜 전송 검수 통과"}' },
};
const hang = (init: RequestInit) => new Promise<Response>((_, rej) => {
  init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
});
const fakeFetch: FetchLike = async (url, init) => {
  if (url.startsWith('https://api.anthropic.com/')) {
    transport.anthropic.calls++;
    const sent = JSON.parse(String(init.body)) as { model: string; max_tokens: number };
    transport.anthropic.lastModel = sent.model;
    transport.anthropic.lastMaxTokens = sent.max_tokens;
    if (transport.anthropic.mode === 'hang') return hang(init);
    if (transport.anthropic.mode === 'stallBody') {
      // 헤더(200)는 즉시, 본문은 첫 조각 뒤 영원히 정지 — abort 신호도 본문에 전달하지 않는 최악의 전송
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"content":[')); } }),
        { status: 200, headers: { 'request-id': `req_stall_${transport.anthropic.calls}` } });
    }
    if (transport.anthropic.mode === 'http500') return new Response('{"error":{"type":"api_error"}}', { status: 500 });
    return new Response(JSON.stringify({
      content: [{ type: 'text', text: 'E2E 가짜 전송 실행 결과' }],
      usage: { input_tokens: 1200, output_tokens: 300 }, stop_reason: 'end_turn',
    }), { status: 200, headers: { 'request-id': `req_a_${transport.anthropic.calls}` } });
  }
  if (url.startsWith('https://api.openai.com/')) {
    transport.openai.calls++;
    if (transport.openai.mode === 'hang') return hang(init);
    if (transport.openai.mode === 'http500') return new Response('{}', { status: 500 });
    return new Response(JSON.stringify({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: transport.openai.verdict }] }],
      usage: { input_tokens: 800, output_tokens: 60 },
    }), { status: 200, headers: { 'x-request-id': `req_o_${transport.openai.calls}` } });
  }
  throw new Error(`unexpected url ${url}`);
};
const providerFor = (p: string): Provider | null =>
  p === 'anthropic' ? new AnthropicProvider('test-key', fakeFetch) : p === 'openai' ? new OpenAIProvider('test-key', fakeFetch) : null;

// ---- RPC 가로채기(워커 중단·결과 제출 실패·설정 경쟁 시뮬레이션) -------------------------
type Hook = (fn: string, args: Record<string, unknown>) => Promise<unknown | undefined> | unknown | undefined;
let hook: Hook | null = null;
const rpc: Rpc = {
  async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    if (hook) {
      const r = await hook(fn, args);
      if (r !== undefined) return r as T;
    }
    return pgRpc.call<T>(fn, args);
  },
};
const isGw = (fn: string, args: Record<string, unknown>, action: string) => fn === 'svc_agent_call' && args.p_action === action;

let agents: AgentCredential[] = [];
const tick = (budgetMs?: number) => runTick({ rpc, agents, providerFor, executorRef: 'e2e-live' }, { trigger: 'test', budgetMs });
let seq = 0;
const newTask = (taskType = 'draft_review') => asUser(OWNER,
  `select public.collab_create_task('${PREFIX} ${++seq}', '${taskType}', 'E2E 실제 모드 지시', 'claude-main', 2, false, true, 3) ->> 'task_id';`);
const status = (id: string) => one(`select status from public.work_tasks where id = '${id}'`);
const res = (id: string) => one(`select coalesce(string_agg(purpose || ':' || status || ':' || (acked_at is not null), ',' order by reserved_at), '')
                                   from public.budget_reservations where task_id = '${id}'`);
const expireLock = (id: string) => one(`update public.work_tasks set lock_expires_at = now() - interval '1 second' where id = '${id}'`);
const cancel = (id: string) => one(`update public.work_tasks set status = 'cancelled', lock_expires_at = null where id = '${id}'`);
const reconcileAll = (id: string, krw: number) => {
  for (const r of one(`select string_agg(id::text, ' ') from public.budget_reservations where task_id = '${id}' and reconciled_at is null
                         and (status = 'uncertain' or (status = 'committed' and acked_at is null))`).split(' ').filter(Boolean)) {
    asUser(OWNER, `select public.auto_reconcile_reservation('${r}', ${krw}, 'E2E 대사');`);
  }
};
let savedMonthly = '';

describe.skipIf(!e2eEnabled)('워커 실제 모드 회귀 E2E (가짜 전송, 로컬 DB)', () => {
  beforeAll(() => {
    one(`insert into auth.users (id, email) values ('${OWNER}', 'lo@e2e.local'), ('${ADMIN}', 'la@e2e.local') on conflict do nothing;
         insert into public.admin_users (user_id, email, role, is_active) values
           ('${OWNER}', 'lo@e2e.local', 'owner', true), ('${ADMIN}', 'la@e2e.local', 'admin', true) on conflict do nothing;`);
    asUser(OWNER, `select public.collab_set_agent_enabled('gpt-main', true), public.collab_set_agent_enabled('claude-main', true);`);
    const g = asUser(OWNER, `select public.auto_issue_agent_token('gpt-main', 'e2e live gpt', 7) ->> 'token';`);
    const c = asUser(OWNER, `select public.auto_issue_agent_token('claude-main', 'e2e live claude', 7) ->> 'token';`);
    agents = [{ code: 'claude-main', token: c }, { code: 'gpt-main', token: g }];
    asUser(OWNER, `select public.auto_set_agent_model('claude-main', 'e2e-live-a', 'E2E 가짜 모델 A', 1, 5),
                          public.auto_set_agent_model('gpt-main', 'e2e-live-o', 'E2E 가짜 모델 O', 1, 5);`);
    savedMonthly = one(`select value::text from public.system_settings where key = 'budget.monthly_krw'`);
    one(`update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'true') || '{"rate_limit_per_minute":600}'
          where key = 'automation.agent_api';
         update public.system_settings set value = '{"daily_krw":100000,"per_task_krw":10000,"per_call_max_krw":1000,"usd_krw_rate":1500}'
          where key = 'budget.limits';
         update public.system_settings set value = value || '{"total":100000,"by_platform":{"openai":100000,"anthropic":100000}}'
          where key = 'budget.monthly_krw';
         update public.system_settings set value = value || '{"mode":"live","enabled":true,"emergency_stop":false,"auto_review":true,
                "max_tasks_per_tick":1,"max_reviews_per_tick":1,"call_timeout_seconds":25,"max_review_calls":2}'
          where key = 'automation.worker';`);
  });

  beforeEach(() => {
    hook = null;
    transport.anthropic.mode = 'ok';
    transport.openai.mode = 'ok';
    transport.openai.verdict = '{"score": 92, "passed": true, "comment": "E2E 가짜 전송 검수 통과"}';
  });

  afterAll(() => {
    hook = null;
    one(`update public.worker_ticks set status = 'aborted', finished_at = now() where status = 'running';
         delete from public.budget_reservations;
         delete from public.api_usage;
         delete from public.worker_ticks;
         delete from public.agent_api_requests;
         update public.agent_credentials set revoked_at = now(), revoke_reason = 'e2e cleanup' where label like 'e2e live%';
         delete from public.approvals where task_id in (select id from public.work_tasks where title like '${PREFIX}%');
         delete from public.work_tasks where title like '${PREFIX}%';
         update public.ai_agents set default_model_id = null where code in ('gpt-main', 'claude-main');
         delete from public.ai_models where model_code like 'e2e-live-%';
         update public.system_settings set value = (select new_value from public.setting_history
           where setting_key = system_settings.key and version = 1) where key in ('automation.worker', 'automation.agent_api', 'budget.limits');
         update public.system_settings set value = $w2$${savedMonthly}$w2$::jsonb where key = 'budget.monthly_krw';`);
  });

  it('정상: 실행 호출 → 결과 + ack → 같은 tick 에 상대 AI 검수 호출 → 승인 대기(완료 아님)', async () => {
    const id = newTask();
    const a0 = transport.anthropic.calls;
    const o0 = transport.openai.calls;
    const r = await tick();
    expect(r).toMatchObject({ started: true, mode: 'live', status: 'completed' });
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(transport.openai.calls - o0).toBe(1);
    expect(status(id)).toBe('awaiting_approval');
    expect(res(id)).toBe('execute:committed:true,review:committed:true');
    // 실제 사용량(가짜 전송의 usage)으로 정산: (1200*1 + 300*5)/1e6*1500 = 4.05원
    expect(one(`select cost_krw from public.api_usage u join public.budget_reservations b on b.usage_id = u.id
                where b.task_id = '${id}' and b.purpose = 'execute'`)).toBe('4.05');
    expect(one(`select bool_and(not is_estimated) from public.api_usage u join public.budget_reservations b on b.usage_id = u.id
                where b.task_id = '${id}'`)).toBe('t');
    expect(one(`select output ->> 'mock' from public.work_tasks where id = '${id}'`)).toBe('false');
    cancel(id);
  });

  it('과금 불확실 검수(HTTP 500) → 다음 tick 에 재호출하지 않음 → 관리자 대사 후에만 재검수', async () => {
    const id = newTask();
    transport.openai.mode = 'http500';
    await tick();
    expect(status(id)).toBe('review');
    expect(res(id)).toBe('execute:committed:true,review:uncertain:true');
    const o1 = transport.openai.calls;
    transport.openai.mode = 'ok';
    const r2 = await tick();
    expect(transport.openai.calls).toBe(o1);  // 재호출 없음
    expect(r2.events.some((e) => e.task_id === id && e.detail.includes('BILLING_UNCERTAIN'))).toBe(true);
    const r3 = await tick();
    expect(transport.openai.calls).toBe(o1);  // tick 이 바뀌어도 동일
    expect(r3.events.some((e) => e.task_id === id && e.kind === 'reviewed')).toBe(false);
    reconcileAll(id, 0);
    await tick();
    expect(transport.openai.calls).toBe(o1 + 1);
    expect(status(id)).toBe('awaiting_approval');
    cancel(id);
  });

  it('공급사 응답 이후 정산 전에 워커 중단 → 호출 중(dispatched) → 만료 시 불확실, 대사 전 재호출 없음', async () => {
    const id = newTask();
    // 공급사 응답 이후 프로세스가 죽은 상황: 정산·결과/실패 기록 등 이후의 모든 서버 기록이 실패
    let dead = false;
    hook = (fn) => {
      if (fn === 'svc_budget_settle') dead = true;
      // tick 종료 기록만 허용(실제 중단이면 tick 임대 만료로 회수됨 — 다음 테스트가 시작될 수 있게)
      if (dead && fn !== 'svc_worker_end_tick') throw new Error('simulated worker crash after provider response');
      return undefined;
    };
    const a0 = transport.anthropic.calls;
    const r1 = await tick();
    expect(r1.status).toBe('failed');
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(res(id)).toBe('execute:dispatched:false');
    hook = null;
    expireLock(id);
    const r2 = await tick();
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(r2.events.some((e) => e.task_id === id && e.detail.includes('CALL_IN_FLIGHT'))).toBe(true);
    // 호출 제한 시간 + 60초 경과 시뮬레이션 → 다음 tick 시작 시 불확실 처리(추정액 기록)
    one(`update public.budget_reservations set expires_at = now() - interval '1 second' where task_id = '${id}'`);
    const r3 = await tick();
    expect(res(id)).toBe('execute:uncertain:false');
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(r3.events.some((e) => e.task_id === id && e.detail.includes('BILLING_UNCERTAIN'))).toBe(true);
    cancel(id);
  });

  it('과금된 호출 후 결과 제출 실패 → 결과 미기록(ack 없음) → 재호출 차단, 대사 후 다음 시도', async () => {
    const id = newTask();
    let failOnce = true;
    hook = (fn, args) => {
      if (failOnce && isGw(fn, args, 'submit_result')) {
        failOnce = false;
        return { ok: false, error: '08006', message: 'simulated connection loss while recording result' };
      }
      return undefined;
    };
    const a0 = transport.anthropic.calls;
    const r1 = await tick();
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(r1.events.some((e) => e.task_id === id && e.kind === 'error' && e.detail.includes('관리자 대사'))).toBe(true);
    expect(res(id)).toBe('execute:committed:false');
    expect(status(id)).toBe('in_progress');
    expireLock(id);
    const r2 = await tick();
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(r2.events.some((e) => e.task_id === id && e.detail.includes('RESULT_NOT_RECORDED'))).toBe(true);
    reconcileAll(id, 4.05);
    // 이 tick 은 재실행만 확인(검수 끔)
    one(`update public.system_settings set value = value || '{"auto_review":false}' where key = 'automation.worker'`);
    await tick();
    one(`update public.system_settings set value = value || '{"auto_review":true}' where key = 'automation.worker'`);
    expect(transport.anthropic.calls - a0).toBe(2);
    expect(status(id)).toBe('review');
    expect(one(`select string_agg(result_ref, ',' order by reserved_at) from public.budget_reservations where task_id = '${id}'`))
      .toBe('attempt:1,attempt:2');
    cancel(id);
  });

  it('예약·호출 중복: 동시 예약 5건 → 예약 1건, 동시 dispatch 5건 → 1건만 성공', async () => {
    const id = newTask();
    const t = await pgRpc.call<{ started: boolean; tick_id: string }>('svc_worker_begin_tick', { p_trigger: 'test' });
    expect(t.started).toBe(true);
    const reserve = () => sqlAsync(callSql('svc_budget_reserve', {
      p_tick_id: t.tick_id, p_agent: 'claude-main', p_task_id: id, p_purpose: 'execute', p_max_input_tokens: 1000, p_max_output_tokens: 500,
    })).then((s) => JSON.parse(s) as { ok: boolean; reservation_id?: string; error?: string });
    const rs = await Promise.all(Array.from({ length: 5 }, reserve));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(new Set(rs.map((r) => r.reservation_id)).size).toBe(1);
    expect(one(`select count(*) from public.budget_reservations where task_id = '${id}'`)).toBe('1');
    const claude = agents.find((a) => a.code === 'claude-main')!;
    const claim = await pgRpc.call<{ ok: boolean; result: { run_id: string } }>('svc_agent_call', {
      p_token: claude.token, p_action: 'claim_task', p_args: { task_id: id, via: 'worker_live', tick_id: t.tick_id } });
    expect(claim.ok).toBe(true);
    const ds = await Promise.all(Array.from({ length: 5 }, () => sqlAsync(callSql('svc_budget_dispatch', {
      p_reservation_id: rs[0].reservation_id, p_tick_id: t.tick_id, p_run_id: claim.result.run_id, p_call_timeout_seconds: 25, p_input_tokens: 1000, p_max_output_tokens: 500,
    })).then((s) => JSON.parse(s) as { ok: boolean; error?: string })));
    expect(ds.filter((d) => d.ok).length).toBe(1);
    expect(ds.filter((d) => !d.ok).every((d) => d.error === 'NOT_RESERVED')).toBe(true);
    await pgRpc.call('svc_budget_settle', { p_reservation_id: rs[0].reservation_id, p_tick_id: t.tick_id, p_outcome: 'committed',
      p_input_tokens: 10, p_output_tokens: 10 });
    await pgRpc.call('svc_worker_end_tick', { p_tick_id: t.tick_id, p_status: 'completed' });
    reconcileAll(id, 0);
    cancel(id);
  });

  it('deadline: 남은 실행 시간이 부족하면 예약·점유·호출 없이 다음 실행으로 미룸', async () => {
    const id = newTask();
    const a0 = transport.anthropic.calls;
    const r = await tick(9_000);
    expect(r.deadline_hit).toBe(true);
    expect(transport.anthropic.calls).toBe(a0);
    expect(res(id)).toBe('');
    expect(status(id)).toBe('assigned');
    cancel(id);
  });

  it('시간 초과: 공급사 응답 없음 → 설정한 제한 시간에 중단, 과금 불확실, 재시도 금지', async () => {
    const id = newTask();
    one(`update public.system_settings set value = value || '{"call_timeout_seconds":5}' where key = 'automation.worker'`);
    transport.anthropic.mode = 'hang';
    const started = Date.now();
    await tick();
    const elapsed = Date.now() - started;
    one(`update public.system_settings set value = value || '{"call_timeout_seconds":25}' where key = 'automation.worker'`);
    expect(elapsed).toBeGreaterThanOrEqual(5_000);
    expect(elapsed).toBeLessThan(15_000);
    expect(res(id)).toBe('execute:uncertain:true');
    expect(one(`select error_code from public.task_runs where task_id = '${id}'`)).toBe('BILLING_UNCERTAIN');
    expect(status(id)).toBe('failed');
    cancel(id);
  });

  it('설정 변경 경쟁: 예약 후 호출 직전에 가격이 바뀌면 호출하지 않음(해제·ack), 비상 정지면 tick 중단', async () => {
    const id = newTask();
    hook = (fn) => {
      if (fn === 'svc_budget_dispatch') asUser(OWNER, `select public.auto_set_agent_model('claude-main', 'e2e-live-a', 'E2E 가짜 모델 A', 3, 5);`);
      return undefined;
    };
    const a0 = transport.anthropic.calls;
    const r1 = await tick();
    expect(transport.anthropic.calls).toBe(a0);
    expect(r1.events.some((e) => e.task_id === id && e.detail.includes('PRICING_CHANGED'))).toBe(true);
    expect(res(id)).toBe('execute:released:true');
    expect(status(id)).toBe('assigned');  // 재시도 가능 실패(과금 없음)
    asUser(OWNER, `select public.auto_set_agent_model('claude-main', 'e2e-live-a', 'E2E 가짜 모델 A', 1, 5);`);

    hook = (fn) => {
      if (fn === 'svc_budget_dispatch') asUser(ADMIN, `select public.auto_set_emergency_stop(true, 'E2E 호출 직전 비상 정지');`);
      return undefined;
    };
    const r2 = await tick();
    hook = null;
    expect(r2.status).toBe('aborted');
    expect(transport.anthropic.calls).toBe(a0);
    asUser(OWNER, `select public.auto_set_emergency_stop(false, 'E2E 해제');`);
    one(`update public.system_settings set value = value || '{"mode":"live","enabled":true}' where key = 'automation.worker'`);
    cancel(id);
  });

  // ---- GPT 2차 검수(85점) 회귀 ------------------------------------------------------------
  it('본문 정지: 헤더는 즉시 오고 본문이 멈춰도 설정한 제한 시간에 끊김 → 과금 불확실, 다음 tick 재호출 없음', async () => {
    const id = newTask();
    one(`update public.system_settings set value = value || '{"call_timeout_seconds":5}' where key = 'automation.worker'`);
    transport.anthropic.mode = 'stallBody';
    const a0 = transport.anthropic.calls;
    const started = Date.now();
    await tick();
    const elapsed = Date.now() - started;
    one(`update public.system_settings set value = value || '{"call_timeout_seconds":25}' where key = 'automation.worker'`);
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(5_000);
    expect(elapsed).toBeLessThan(15_000);
    expect(res(id)).toBe('execute:uncertain:true');
    expect(one(`select error_message like '%BODY_TIMEOUT%' from public.task_runs where task_id = '${id}'`)).toBe('t');
    expect(one(`select error_code from public.budget_reservations where task_id = '${id}'`)).toBe('BODY_TIMEOUT');
    transport.anthropic.mode = 'ok';
    one(`update public.work_tasks set status = 'assigned', lock_expires_at = null where id = '${id}'`);
    const r2 = await tick();
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(r2.events.some((e) => e.task_id === id && e.detail.includes('BILLING_UNCERTAIN'))).toBe(true);
    cancel(id);
  }, 30_000);

  it('모델 조회와 예약 사이 모델 변경 → 예약 해제·점유·호출 없음, 다음 tick 은 새 모델로 호출(예약 모델 = 송신 모델)', async () => {
    const id = newTask();
    let changed = false;
    hook = (fn) => {
      if (fn === 'svc_budget_reserve' && !changed) {
        changed = true;
        asUser(OWNER, `select public.auto_set_agent_model('claude-main', 'e2e-live-b', 'E2E 가짜 모델 B', 1, 5);`);
      }
      return undefined;
    };
    const a0 = transport.anthropic.calls;
    const r1 = await tick();
    hook = null;
    expect(transport.anthropic.calls).toBe(a0);
    expect(r1.events.some((e) => e.task_id === id && e.detail.includes('MODEL_CHANGED'))).toBe(true);
    expect(res(id)).toBe('execute:released:false');
    expect(one(`select error_code from public.budget_reservations where task_id = '${id}'`)).toBe('MODEL_CHANGED');
    expect(status(id)).toBe('assigned');  // 점유하지 않음 → 시도 횟수 소모 없음
    expect(one(`select attempt_count from public.work_tasks where id = '${id}'`)).toBe('0');
    one(`update public.system_settings set value = value || '{"auto_review":false}' where key = 'automation.worker'`);
    await tick();
    one(`update public.system_settings set value = value || '{"auto_review":true}' where key = 'automation.worker'`);
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(transport.anthropic.lastModel).toBe('e2e-live-b');
    expect(one(`select m.model_code from public.budget_reservations b join public.ai_models m on m.id = b.model_id
                where b.task_id = '${id}' and b.status = 'committed'`)).toBe('e2e-live-b');
    expect(transport.anthropic.lastMaxTokens).toBe(Number(one(`select max_output_tokens from public.budget_reservations
                where task_id = '${id}' and status = 'committed'`)));
    asUser(OWNER, `select public.auto_set_agent_model('claude-main', 'e2e-live-a', 'E2E 가짜 모델 A', 1, 5);`);
    cancel(id);
  });

  it('예약과 점유 사이 지시가 늘어 실제 프롬프트가 예약 입력 상한 초과 → dispatch·호출 없이 해제, 다음 tick 에 새로 예약해 호출', async () => {
    const id = newTask();
    let grown = false;
    hook = (fn, args) => {
      if (!grown && isGw(fn, args, 'claim_task')) {
        grown = true;
        one(`update public.work_tasks set input = jsonb_set(input, '{instruction}', to_jsonb(repeat('추가 지시 ', 3000))) where id = '${id}'`);
      }
      return undefined;
    };
    const a0 = transport.anthropic.calls;
    const r1 = await tick();
    hook = null;
    expect(transport.anthropic.calls).toBe(a0);
    expect(r1.events.some((e) => e.task_id === id && e.detail.includes('PROMPT_EXCEEDS_RESERVATION'))).toBe(true);
    expect(one(`select status || ':' || error_code from public.budget_reservations where task_id = '${id}'`))
      .toBe('released:PROMPT_EXCEEDS_RESERVATION');
    expect(one(`select count(*) from public.api_usage u join public.budget_reservations b on b.usage_id = u.id where b.task_id = '${id}'`)).toBe('0');
    one(`update public.system_settings set value = value || '{"auto_review":false}' where key = 'automation.worker'`);
    await tick();
    one(`update public.system_settings set value = value || '{"auto_review":true}' where key = 'automation.worker'`);
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(status(id)).toBe('review');
    // 두 번째 예약은 늘어난 프롬프트를 덮는 상한으로 잡힘
    expect(Number(one(`select max_input_tokens from public.budget_reservations where task_id = '${id}' and status = 'committed'`)))
      .toBeGreaterThan(Number(one(`select max_input_tokens from public.budget_reservations where task_id = '${id}' and status = 'released'`)));
    cancel(id);
  });

  it('개발(development) 작업은 텍스트 워커가 예약·점유·호출하지 않음 → 기존 수동 흐름 유지', async () => {
    const id = newTask('development');
    const a0 = transport.anthropic.calls;
    const r = await tick();
    expect(transport.anthropic.calls).toBe(a0);
    expect(res(id)).toBe('');
    expect(status(id)).toBe('assigned');
    expect(r.events.some((e) => e.task_id === id && e.detail.includes('TASK_TYPE_NOT_SUPPORTED(development)'))).toBe(true);
    // 서버도 예약을 거부(워커 코드를 우회해도 차단)
    const t = await pgRpc.call<{ started: boolean; tick_id: string }>('svc_worker_begin_tick', { p_trigger: 'test' });
    const denied = await pgRpc.call<{ ok: boolean; error: string }>('svc_budget_reserve', {
      p_tick_id: t.tick_id, p_agent: 'claude-main', p_task_id: id, p_purpose: 'execute', p_max_input_tokens: 1000, p_max_output_tokens: 500 });
    await pgRpc.call('svc_worker_end_tick', { p_tick_id: t.tick_id, p_status: 'completed' });
    expect(denied).toMatchObject({ ok: false, error: 'TASK_TYPE_NOT_SUPPORTED' });
    cancel(id);
  });
});
