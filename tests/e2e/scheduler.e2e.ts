/**
 * Phase 2-C 정기 자동 실행 E2E: 예약 함수 점검(runSchedulerCheck) → 서명된 트리거 → 백그라운드 워커(runScheduledWorker)
 * → 실제 워커 엔진(runTick 'scheduled') → 로컬 PostgreSQL. 공급사 HTTP 는 가짜 전송, 백그라운드 함수 HTTP 도 가짜(직접 호출).
 * 네트워크·유료 호출·운영 DB 접속 없음. 실행: ./scripts/test-worker-e2e.sh
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentCredential, Rpc } from '../../netlify/lib/worker/engine';
import { AnthropicProvider, OpenAIProvider, type FetchLike, type Provider } from '../../netlify/lib/worker/providers';
import {
  runScheduledWorker,
  runSchedulerCheck,
  SIGNATURE_HEADER,
  TRIGGER_PATH,
  type DeployInfo,
  type WorkerRunReport,
} from '../../netlify/lib/worker/scheduler';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const OWNER = '00000000-0000-0000-0000-0000000000c1';
const ADMIN = '00000000-0000-0000-0000-0000000000c2';
const PREFIX = 'SCHED-E2E';
const SECRET = 'e2e-scheduler-trigger-secret-0123456789abcdef';
const SITE = 'https://w2-e2e.netlify.app';
const PROD: DeployInfo = { id: 'dep-e2e', context: 'production', published: true };

const one = (q: string) => sql(q);
const asUser = (uid: string, q: string) =>
  sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false); ${q}`).split('\n').pop()!;

// ---- 가짜 공급사 -------------------------------------------------------------------------
const transport = { anthropic: { mode: 'ok' as 'ok' | 'http500', calls: 0, onCall: null as null | (() => void) }, openai: { calls: 0 } };
const providerFetch: FetchLike = async (url) => {
  if (url.startsWith('https://api.anthropic.com/')) {
    transport.anthropic.calls++;
    transport.anthropic.onCall?.();   // 호출이 공급사에 가 있는 동안 일어나는 일(설정 변경 등) 흉내
    if (transport.anthropic.mode === 'http500') return new Response('{"error":{"type":"api_error"}}', { status: 500 });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: '정기 실행 가짜 결과' }],
      usage: { input_tokens: 1000, output_tokens: 200 }, stop_reason: 'end_turn' }), { status: 200, headers: { 'request-id': `req_${transport.anthropic.calls}` } });
  }
  if (url.startsWith('https://api.openai.com/')) {
    transport.openai.calls++;
    return new Response(JSON.stringify({ status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{"score": 95, "passed": true, "comment": "정기 실행 가짜 검수"}' }] }],
      usage: { input_tokens: 700, output_tokens: 50 } }), { status: 200 });
  }
  throw new Error(`unexpected provider url ${url}`);
};
const providerFor = (p: string): Provider | null =>
  p === 'anthropic' ? new AnthropicProvider('k', providerFetch) : p === 'openai' ? new OpenAIProvider('k', providerFetch) : null;

// ---- RPC (가로채기 가능) ---------------------------------------------------------------------
type Hook = (fn: string, args: Record<string, unknown>) => unknown | undefined;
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

// ---- 가짜 백그라운드 함수: 예약 함수가 보낸 요청을 받아 202 를 돌려주고 워커를 비동기 실행 -------------------
let agents: AgentCredential[] = [];
const captured: Array<{ body: string; signature: string | null }> = [];
let pending: Promise<WorkerRunReport> | null = null;
let backgroundStatus = 202;
const worker = (req: { body: string; signature: string | null }) =>
  runScheduledWorker(req, { rpc, secret: SECRET, agents, providerFor });
const siteFetch: FetchLike = async (url, init) => {
  if (url !== `${SITE}${TRIGGER_PATH}`) throw new Error(`unexpected trigger url ${url}`);
  const req = { body: String(init.body), signature: (init.headers as Record<string, string>)[SIGNATURE_HEADER] ?? null };
  captured.push(req);
  if (backgroundStatus !== 202) return new Response('not found', { status: backgroundStatus });
  pending = worker(req);
  return new Response(null, { status: 202 });
};
const check = (deploy: DeployInfo = PROD) => runSchedulerCheck({ rpc, secret: SECRET, siteUrl: SITE, deploy, fetchFn: siteFetch });
const drain = async () => {
  const p = pending;
  pending = null;
  return p ? await p : null;
};
/** 다음 주기 슬롯을 흉내 낸다: 기존 실행 기록의 슬롯을 과거로 이동(테스트 전용) */
let shifts = 0;
const nextSlot = () => one(`update public.schedule_runs set slot_at = slot_at - interval '1 day' * ${++shifts}
                             where slot_at > now() - interval '1 hour'`);

let seq = 0;
const newTask = (isTest: boolean) => asUser(OWNER,
  `select public.collab_create_task('${PREFIX} ${++seq}', 'draft_review', '정기 실행 E2E 지시', 'claude-main', 2, ${isTest}, true, 3) ->> 'task_id';`);
const status = (id: string) => one(`select status from public.work_tasks where id = '${id}'`);
const cancel = (id: string) => one(`update public.work_tasks set status = 'cancelled', lock_expires_at = null where id = '${id}'`);
const runs = () => one(`select coalesce(string_agg(status || coalesce(':' || reason, ''), ',' order by dispatched_at), '') from public.schedule_runs`);
const lastRun = () => JSON.parse(one(`select json_build_object('status', status, 'reason', reason, 'outcome', summary ->> 'outcome',
  'tick', tick_id)::text from public.schedule_runs order by dispatched_at desc limit 1`)) as { status: string; reason: string | null; outcome: string | null; tick: string | null };
const worker_cfg = (patch: string) => one(`update public.system_settings set value = value || '${patch}'::jsonb where key = 'automation.worker'`);

describe.skipIf(!e2eEnabled)('정기 자동 실행 E2E (예약 트리거 → 백그라운드 워커, 로컬 DB)', () => {
  beforeAll(() => {
    one(`insert into auth.users (id, email) values ('${OWNER}', 'so@e2e.local'), ('${ADMIN}', 'sa@e2e.local') on conflict do nothing;
         insert into public.admin_users (user_id, email, role, is_active) values
           ('${OWNER}', 'so@e2e.local', 'owner', true), ('${ADMIN}', 'sa@e2e.local', 'admin', true) on conflict do nothing;`);
    asUser(OWNER, `select public.collab_set_agent_enabled('gpt-main', true), public.collab_set_agent_enabled('claude-main', true);`);
    const g = asUser(OWNER, `select public.auto_issue_agent_token('gpt-main', 'e2e sched gpt', 7) ->> 'token';`);
    const c = asUser(OWNER, `select public.auto_issue_agent_token('claude-main', 'e2e sched claude', 7) ->> 'token';`);
    agents = [{ code: 'claude-main', token: c }, { code: 'gpt-main', token: g }];
    asUser(OWNER, `select public.auto_set_agent_model('claude-main', 'e2e-sched-a', 'E2E 가짜 모델 A', 1, 5),
                          public.auto_set_agent_model('gpt-main', 'e2e-sched-o', 'E2E 가짜 모델 O', 1, 5);`);
    one(`update public.system_settings set value = '{"daily_krw":100000,"per_task_krw":10000,"per_call_max_krw":1000,"usd_krw_rate":1500}'
           where key = 'budget.limits';
         update public.system_settings set value = value || '{"total":100000,"by_platform":{"openai":100000,"anthropic":100000}}'
           where key = 'budget.monthly_krw';
         update public.system_settings set value = value || '{"mode":"mock","enabled":true,"emergency_stop":false,"auto_review":true,
                "max_tasks_per_tick":1,"max_reviews_per_tick":1,"call_timeout_seconds":25,"tick_interval_minutes":15}'
           where key = 'automation.worker';
         update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
         update public.worker_ticks set status = 'completed', finished_at = now() where status = 'running';
         delete from public.schedule_runs; delete from public.scheduler_beats;`);
  });

  beforeEach(() => {
    hook = null;
    backgroundStatus = 202;
    transport.anthropic.mode = 'ok';
    transport.anthropic.onCall = null;
  });

  afterAll(() => {
    one(`delete from public.schedule_runs; delete from public.scheduler_beats;
         update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
         delete from public.budget_reservations; delete from public.api_usage; delete from public.worker_ticks; delete from public.agent_api_requests;
         update public.agent_credentials set revoked_at = now(), revoke_reason = 'e2e cleanup' where label like 'e2e sched%';
         delete from public.approvals where task_id in (select id from public.work_tasks where title like '${PREFIX}%');
         delete from public.work_tasks where title like '${PREFIX}%';
         update public.ai_agents set default_model_id = null where code in ('gpt-main', 'claude-main');
         delete from public.ai_models where model_code like 'e2e-sched-%';
         update public.system_settings set value = (select new_value from public.setting_history
           where setting_key = system_settings.key and version = 1) where key in ('automation.worker', 'budget.limits');`);
  });

  it('정기 실행 OFF(기본): 신호만 남고 실행·트리거 없음, 화면은 근거 있는 값(배포 확인, 차단 사유, 다음 예정 없음)', async () => {
    const id = newTask(true);
    const r = await check();
    expect(r).toEqual({ dispatched: false, reason: 'SCHEDULE_DISABLED' });
    expect(captured).toHaveLength(0);
    expect(runs()).toBe('');
    const s = JSON.parse(asUser(ADMIN, `select public.auto_get_status()::text;`));
    expect(s.scheduled_deployed).toBe(true);
    expect(s.schedule).toMatchObject({ enabled: false, deployed: true, blocked_reason: 'SCHEDULE_DISABLED', next_run_at: null, interval_minutes: 15 });
    expect(s.next_tick_at).toBeNull();
    expect(status(id)).toBe('assigned');
    cancel(id);
  });

  it('비운영 배포(브랜치·미리보기)·미게시 배포에서는 켜져 있어도 실행하지 않음', async () => {
    asUser(OWNER, `select public.auto_set_schedule(true, 'E2E 켜기');`);
    expect(await check({ id: 'p', context: 'deploy-preview', published: false })).toMatchObject({ dispatched: false, reason: 'NOT_PRODUCTION_DEPLOY' });
    expect(await check({ id: 'b', context: 'branch-deploy', published: true })).toMatchObject({ dispatched: false, reason: 'NOT_PRODUCTION_DEPLOY' });
    expect(captured).toHaveLength(0);
    // 비운영 신호는 따로 기록되고, 앞 테스트의 운영 신호(배포 확인 근거)를 덮어쓰지 않음
    const s = JSON.parse(asUser(ADMIN, `select public.auto_get_status()::text;`));
    expect(s.scheduled_deployed).toBe(true);
    expect(s.schedule.heartbeat.deploy_id).toBe('dep-e2e');
    expect(s.schedule.other_signal).toMatchObject({ deploy_context: 'branch-deploy' });
  });

  it('모의 모드: 테스트 작업만 정기 실행(실행→다른 AI 모의 검수→승인 대기), 운영 작업·공급사 호출 없음, 실행 기록에 tick 연결', async () => {
    const t = newTask(true);
    const op = newTask(false);
    const r = await check();
    expect(r.dispatched).toBe(true);
    const w = await drain();
    expect(w).toMatchObject({ accepted: true, status: 'completed' });
    expect(status(t)).toBe('awaiting_approval');   // 관리자 승인 전 완료 아님
    expect(status(op)).toBe('assigned');
    expect(transport.anthropic.calls + transport.openai.calls).toBe(0);
    expect(one(`select r.status || ':' || t.trigger || ':' || t.mode from public.schedule_runs r join public.worker_ticks t on t.id = r.tick_id`))
      .toBe('completed:scheduled:mock');
    expect(one(`select (summary -> 'tick_summary' ->> 'executed') || '/' || (summary -> 'tick_summary' ->> 'reviewed') from public.schedule_runs`)).toBe('1/1');
    expect(lastRun()).toMatchObject({ status: 'completed', outcome: 'success' });
    const s = JSON.parse(asUser(ADMIN, `select public.auto_get_status()::text;`));
    expect(s.schedule.last_success).not.toBeNull();
    expect(new Date(s.next_tick_at).getTime()).toBeGreaterThan(Date.now());   // 이번 슬롯은 끝남 → 다음 슬롯
    expect(JSON.stringify(s)).not.toContain('nonce');
    cancel(t);
    cancel(op);
  });

  it('같은 슬롯 재점검 → 실행 없음(SLOT_DONE) · 가로챈 요청 재전송·플랫폼 재시도 → 거부, tick 추가 없음', async () => {
    const ticks0 = one(`select count(*) from public.worker_ticks`);
    expect(await check()).toMatchObject({ dispatched: false, reason: 'SLOT_DONE' });
    const last = captured[captured.length - 1];
    for (let i = 0; i < 3; i++) expect(await worker(last)).toMatchObject({ accepted: false, reason: 'ALREADY_STARTED_OR_CLOSED' });
    // 서명은 맞지만 다른 실행으로 바꾼 위조 → 서명 불일치
    const forged = { body: last.body.replace(/"run_id":"[^"]+"/, '"run_id":"00000000-0000-4000-8000-000000000000"'), signature: last.signature };
    expect(await worker(forged)).toMatchObject({ accepted: false, reason: 'BAD_SIGNATURE' });
    expect(one(`select count(*) from public.worker_ticks`)).toBe(ticks0);
    expect(Number(one(`select start_attempts from public.schedule_runs order by dispatched_at desc limit 1`))).toBe(4);
  });

  it('실제 모드(가짜 공급사): 운영 작업 실행·교차 검수·정산, 승인 대기(관리자 승인 필요), 테스트 작업 미처리', async () => {
    worker_cfg('{"mode":"live"}');
    nextSlot();
    const op = newTask(false);
    const t = newTask(true);
    const a0 = transport.anthropic.calls;
    expect((await check()).dispatched).toBe(true);
    expect(await drain()).toMatchObject({ accepted: true, status: 'completed' });
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(transport.openai.calls).toBe(1);
    expect(status(op)).toBe('awaiting_approval');
    expect(status(t)).toBe('assigned');
    expect(one(`select string_agg(purpose || ':' || status || ':' || (acked_at is not null), ',' order by reserved_at)
                from public.budget_reservations where task_id = '${op}'`)).toBe('execute:committed:true,review:committed:true');
    expect(one(`select mode from public.schedule_runs order by dispatched_at desc limit 1`)).toBe('live');
    cancel(op);
    cancel(t);
  });

  it('실패 작업 자동 재호출 금지: 과금 불확실(HTTP 500) 후 다음 정기 실행들이 같은 작업을 다시 호출하지 않음', async () => {
    nextSlot();
    const op = newTask(false);
    transport.anthropic.mode = 'http500';
    const a0 = transport.anthropic.calls;
    await check();
    await drain();
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(status(op)).toBe('failed');
    // 엔진 tick 은 completed 지만 서버 판정은 실패(과금 불확실) — 최근 성공으로 표시되지 않음
    expect(lastRun()).toMatchObject({ status: 'failed', outcome: 'uncertain', reason: 'BILLING_UNCERTAIN' });
    expect(one(`select t.status from public.worker_ticks t join public.schedule_runs r on r.tick_id = t.id order by r.dispatched_at desc limit 1`)).toBe('completed');
    transport.anthropic.mode = 'ok';
    one(`update public.work_tasks set status = 'assigned' where id = '${op}'`);   // 관리자가 실수로 되돌려도
    for (let i = 0; i < 2; i++) {
      nextSlot();
      await check();
      await drain();
    }
    expect(transport.anthropic.calls - a0).toBe(1);   // 대사 전 재호출 없음
    expect(one(`select count(*) from public.budget_reservations where task_id = '${op}' and status = 'uncertain'`)).toBe('1');
    cancel(op);
    one(`update public.budget_reservations set reconciled_at = now() where task_id = '${op}'`);
  });

  it('수동 실행과 경쟁: 수동 tick 진행 중이면 슬롯을 쓰지 않음, 트리거 후 수동이 먼저 시작하면 정기 실행은 skipped(다음 슬롯으로 이월)', async () => {
    nextSlot();
    const t = await pgRpc.call<{ started: boolean; tick_id: string }>('svc_worker_begin_tick', { p_trigger: 'test' });
    expect(t.started).toBe(true);
    expect(await check()).toMatchObject({ dispatched: false, reason: 'TICK_RUNNING' });
    await pgRpc.call('svc_worker_end_tick', { p_tick_id: t.tick_id, p_status: 'completed' });

    // 트리거 직후 백그라운드 시작 전에 수동 tick 이 끼어듦
    let manual: { tick_id: string } | null = null;
    hook = async (fn) => {
      if (fn === 'svc_sched_start' && !manual) manual = await pgRpc.call('svc_worker_begin_tick', { p_trigger: 'test' });
      return undefined;
    };
    expect((await check()).dispatched).toBe(true);
    expect(await drain()).toMatchObject({ accepted: true, status: 'skipped', reason: 'ALREADY_RUNNING' });
    hook = null;
    await pgRpc.call('svc_worker_end_tick', { p_tick_id: manual!.tick_id, p_status: 'completed' });
    expect(one(`select status || ':' || reason from public.schedule_runs order by dispatched_at desc limit 1`)).toBe('skipped:ALREADY_RUNNING');
  });

  it('비상 정지: 트리거와 시작 사이 → 시작하지 않음(skipped), 정지 중 점검 → 차단, 실행 중 정지 → tick 중단·실행 실패 기록', async () => {
    nextSlot();
    hook = (fn) => {
      if (fn === 'svc_sched_start') asUser(ADMIN, `select public.auto_set_emergency_stop(true, 'E2E 시작 전 정지');`);
      return undefined;
    };
    expect((await check()).dispatched).toBe(true);
    expect(await drain()).toMatchObject({ accepted: false, reason: 'EMERGENCY_STOP' });
    hook = null;
    nextSlot();
    expect(await check()).toMatchObject({ dispatched: false, reason: 'EMERGENCY_STOP' });
    asUser(OWNER, `select public.auto_set_emergency_stop(false, 'E2E 해제');`);
    worker_cfg('{"enabled":true}');

    nextSlot();
    const op = newTask(false);
    hook = (fn) => {
      if (fn === 'svc_budget_reserve') asUser(ADMIN, `select public.auto_set_emergency_stop(true, 'E2E 실행 중 정지');`);
      return undefined;
    };
    const a0 = transport.anthropic.calls;
    expect((await check()).dispatched).toBe(true);
    const w = await drain();
    hook = null;
    // 정지는 다음 서버 호출에서 감지(heartbeat=aborted 또는 예약 RPC 거부=failed) — 어느 쪽이든 공급사 호출 없음
    expect(w).toMatchObject({ accepted: true, status: 'failed', reason: 'TICK_ABORTED' });   // 서버가 저장된 tick 상태로 판정
    expect(one(`select t.status from public.schedule_runs r join public.worker_ticks t on t.id = r.tick_id
                order by r.dispatched_at desc limit 1`)).toBe('aborted');   // DB 상 tick 은 비상 정지로 중단(펜싱)
    expect(transport.anthropic.calls).toBe(a0);
    expect(one(`select count(*) from public.budget_reservations where task_id = '${op}' and status in ('dispatched', 'committed', 'uncertain')`)).toBe('0');
    asUser(OWNER, `select public.auto_set_emergency_stop(false, 'E2E 해제');`);
    worker_cfg('{"enabled":true}');
    cancel(op);
  });

  it('예산 한도 초과: 정기 실행도 예약 단계에서 차단(점유·호출 없음)', async () => {
    nextSlot();
    one(`update public.system_settings set value = value || '{"per_call_max_krw":0.0001}' where key = 'budget.limits'`);
    const op = newTask(false);
    const a0 = transport.anthropic.calls;
    await check();
    const w = await drain();
    one(`update public.system_settings set value = value || '{"per_call_max_krw":1000}' where key = 'budget.limits'`);
    expect(w).toMatchObject({ accepted: true, status: 'completed', outcome: 'skipped_only' });   // 성공 아님(최근 성공에 안 잡힘)
    expect(w!.tick!.events.some((e) => e.task_id === op && e.detail.includes('호출 차단'))).toBe(true);
    expect(transport.anthropic.calls).toBe(a0);
    expect(status(op)).toBe('assigned');
    cancel(op);
  });

  it('장애 후 복구: 백그라운드가 시작 후 종료 기록 없이 죽음 → 진행 중인 동안 다음 점검 대기 → 30분 후 회수(lost) → 다음 슬롯 정상 실행', async () => {
    nextSlot();
    // 워커가 시작 직후 죽음(종료 기록·tick 없음)
    hook = (fn) => {
      if (fn === 'svc_sched_begin_tick') throw new Error('simulated background crash');
      if (fn === 'svc_sched_finish') throw new Error('simulated background crash');
      return undefined;
    };
    expect((await check()).dispatched).toBe(true);
    await drain();
    hook = null;
    expect(one(`select status from public.schedule_runs order by dispatched_at desc limit 1`)).toBe('running');
    expect(await check()).toMatchObject({ dispatched: false, reason: 'PREVIOUS_RUN_ACTIVE' });
    one(`update public.schedule_runs set started_at = now() - interval '31 minutes' where status = 'running'`);
    nextSlot();
    const t = newTask(true);
    worker_cfg('{"mode":"mock"}');
    expect((await check()).dispatched).toBe(true);
    expect(await drain()).toMatchObject({ accepted: true, status: 'completed' });
    expect(runs()).toMatch(/lost:NOT_FINISHED.*completed$/);
    const s = JSON.parse(asUser(ADMIN, `select public.auto_get_status()::text;`));
    expect(s.schedule.last_failure.reason).toBe('NOT_FINISHED');
    cancel(t);
  });

  it('트리거 전송 실패(백그라운드 미배포 404) → 실행 닫힘, 늦게 온 요청도 거부', async () => {
    nextSlot();
    backgroundStatus = 404;
    const r = await check();
    expect(r).toMatchObject({ dispatched: false, reason: 'TRIGGER_HTTP_404' });
    expect(await worker(captured[captured.length - 1])).toMatchObject({ accepted: false, reason: 'ALREADY_STARTED_OR_CLOSED' });
    expect(one(`select status || ':' || reason from public.schedule_runs order by dispatched_at desc limit 1`)).toBe('failed:TRIGGER_HTTP_404');
  });

  it('정기 실행 끄기(admin) → 다음 점검부터 실행 없음, 다시 켜기는 owner 만', async () => {
    asUser(ADMIN, `select public.auto_set_schedule(false, 'E2E 끄기');`);
    nextSlot();
    expect(await check()).toMatchObject({ dispatched: false, reason: 'SCHEDULE_DISABLED' });
    expect(() => asUser(ADMIN, `select public.auto_set_schedule(true, 'admin 켜기 시도');`)).toThrow();
  });

  // ---- GPT 1차 검수(84점) 회귀 --------------------------------------------------------------
  it('P1 경쟁: 시작(nonce 소모) 후 tick 생성 전에 모의 → 실제 전환 → 정기 tick 만들지 않음(MODE_CHANGED), 호출 0', async () => {
    worker_cfg('{"mode":"mock","enabled":true}');
    asUser(OWNER, `select public.auto_set_schedule(true, 'E2E 다시 켜기(앞 테스트에서 끔)');`);
    nextSlot();
    const op = newTask(false);
    const t = newTask(true);
    let flipped = false;
    hook = (fn) => {
      if (fn === 'svc_sched_begin_tick' && !flipped) { flipped = true; worker_cfg('{"mode":"live"}'); }
      return undefined;
    };
    const ticks0 = one(`select count(*) from public.worker_ticks`);
    const a0 = transport.anthropic.calls;
    expect((await check()).dispatched).toBe(true);
    expect(await drain()).toMatchObject({ accepted: true, status: 'skipped', reason: 'MODE_CHANGED' });
    hook = null;
    expect(transport.anthropic.calls).toBe(a0);
    expect(one(`select count(*) from public.worker_ticks`)).toBe(ticks0);
    expect(lastRun()).toMatchObject({ status: 'skipped', reason: 'MODE_CHANGED', tick: null });
    expect(status(op)).toBe('assigned');
    cancel(op);
    cancel(t);
  });

  it('P1 경쟁: 실제 모드 예약 후 호출 직전에 정기 실행 OFF → dispatch 거부(호출 0, 예약 해제) → 다음 단계에서 중지(stopped)', async () => {
    worker_cfg('{"mode":"live","enabled":true}');
    asUser(OWNER, `select public.auto_set_schedule(true, 'E2E 켜기');`);
    nextSlot();
    const op = newTask(false);
    hook = (fn) => {
      if (fn === 'svc_budget_dispatch') asUser(ADMIN, `select public.auto_set_schedule(false, 'E2E 호출 직전 끄기');`);
      return undefined;
    };
    const a0 = transport.anthropic.calls;
    expect((await check()).dispatched).toBe(true);
    const w = await drain();
    hook = null;
    expect(transport.anthropic.calls).toBe(a0);
    expect(one(`select status || ':' || error_code from public.budget_reservations where task_id = '${op}'`)).toBe('released:SCHEDULE_DISABLED');
    expect(w).toMatchObject({ accepted: true, status: 'skipped', outcome: 'stopped', reason: 'STOPPED_SCHEDULE_DISABLED' });
    expect(status(op)).toBe('assigned');   // 호출 없이 재시도 가능 실패
    asUser(OWNER, `select public.auto_set_schedule(true, 'E2E 다시 켜기');`);
    cancel(op);
  });

  it('P1 정책: 공급사 호출 중에 정기 실행 OFF → 그 호출의 정산·결과 기록은 완료, 다음 단계(교차 검수 호출)는 하지 않음', async () => {
    nextSlot();
    const op = newTask(false);
    transport.anthropic.onCall = () => { asUser(ADMIN, `select public.auto_set_schedule(false, 'E2E 호출 중 끄기');`); };
    const a0 = transport.anthropic.calls;
    const o0 = transport.openai.calls;
    expect((await check()).dispatched).toBe(true);
    const w = await drain();
    transport.anthropic.onCall = null;
    expect(transport.anthropic.calls - a0).toBe(1);
    expect(transport.openai.calls).toBe(o0);   // 검수 호출 없음
    expect(one(`select string_agg(purpose || ':' || status || ':' || (acked_at is not null), ',') from public.budget_reservations where task_id = '${op}'`))
      .toBe('execute:committed:true');           // 정산·결과 ack 완료
    expect(status(op)).toBe('review');           // 결과 기록됨(검수 대기)
    expect(w).toMatchObject({ accepted: true, status: 'skipped', outcome: 'stopped', reason: 'STOPPED_SCHEDULE_DISABLED' });
    expect(one(`select summary -> 'tick_summary' ->> 'executed' from public.schedule_runs order by dispatched_at desc limit 1`)).toBe('1');
    asUser(OWNER, `select public.auto_set_schedule(true, 'E2E 다시 켜기');`);
    cancel(op);
  });

  it('P1 판정: tick 종료 기록 실패 → 완료 확인 불가 = 실패(TICK_NOT_CLOSED), 최근 성공 갱신 안 됨', async () => {
    worker_cfg('{"mode":"mock"}');
    nextSlot();
    const t = newTask(true);
    const before = JSON.parse(asUser(ADMIN, `select (public.auto_get_status() -> 'schedule' -> 'last_success')::text;`) || 'null');
    hook = (fn) => {
      if (fn === 'svc_worker_end_tick') throw new Error('simulated end_tick failure');
      return undefined;
    };
    expect((await check()).dispatched).toBe(true);
    const w = await drain();
    hook = null;
    expect(w).toMatchObject({ accepted: true, status: 'failed', reason: 'TICK_NOT_CLOSED' });
    const after = JSON.parse(asUser(ADMIN, `select (public.auto_get_status() -> 'schedule' -> 'last_success')::text;`) || 'null');
    expect(after?.id ?? null).toBe(before?.id ?? null);
    one(`update public.worker_ticks set status = 'completed', finished_at = now() where status = 'running'`);
    cancel(t);
  });

  it('P2 신호: 트리거 비밀 없음 → 슬롯 미사용·차단 사유 표시 / 비운영 점검은 운영 신호를 덮어쓰지 않음', async () => {
    nextSlot();
    const r = await runSchedulerCheck({ rpc, secret: null, siteUrl: SITE, deploy: PROD, fetchFn: siteFetch });
    expect(r).toEqual({ dispatched: false, reason: 'TRIGGER_NOT_CONFIGURED' });
    let s = JSON.parse(asUser(ADMIN, `select public.auto_get_status()::text;`));
    expect(s.schedule).toMatchObject({ deployed: true, blocked_reason: 'TRIGGER_NOT_CONFIGURED', next_run_at: null });
    expect(s.schedule.heartbeat).toMatchObject({ trigger_ready: false, deploy_id: 'dep-e2e' });
    await check({ id: 'dep-branch', context: 'branch-deploy', published: true });
    await check({ id: 'dep-preview', context: 'deploy-preview', published: false });
    s = JSON.parse(asUser(ADMIN, `select public.auto_get_status()::text;`));
    expect(s.schedule.heartbeat.deploy_id).toBe('dep-e2e');            // 운영 신호 유지
    expect(s.schedule.other_signal).toMatchObject({ deploy_context: 'deploy-preview', deploy_id: 'dep-preview' });
    expect(s.scheduled_deployed).toBe(true);
    // 준비되면 다음 예정 계산, 진행 중 실행이 있으면 running_now 표시
    await check();   // 정상 비밀 → 차례
    s = JSON.parse(asUser(ADMIN, `select public.auto_get_status()::text;`));
    expect(s.schedule.running_now).toBe(true);
    expect(s.schedule.next_run_at).not.toBeNull();
    await drain();
  });
});
