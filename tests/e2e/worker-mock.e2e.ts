/**
 * 모의 E2E: 실제 워커 엔진(runTick) + 로컬 PostgreSQL(모든 마이그레이션 적용).
 * 실제 AI API 호출·유료 비용·실제 발행·운영 DB 변경 없음. 실행: ./scripts/test-worker-e2e.sh
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { runTick, type AgentCredential } from '../../netlify/lib/worker/engine';
import type { Provider } from '../../netlify/lib/worker/providers';
import { callSql, e2eEnabled, pgRpc, sql, sqlAsync } from './pgRpc';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const ADMIN = '00000000-0000-0000-0000-0000000000a2';
const VIEWER = '00000000-0000-0000-0000-0000000000a3';

const asUser = (uid: string, q: string) =>
  sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false); ${q}`);
const one = (q: string) => sql(q);
const js = <T = Record<string, unknown>>(q: string): T => JSON.parse(sql(q)) as T;

let agents: AgentCredential[] = [];
const gpt = () => agents.find((a) => a.code === 'gpt-main')!;

async function gateway(agent: AgentCredential, action: string, args: Record<string, unknown>) {
  return pgRpc.call<{ ok: boolean; result?: Record<string, unknown>; error?: string }>('svc_agent_call', {
    p_token: agent.token, p_action: action, p_args: args,
  });
}
const tick = (providerFor: (p: string) => Provider | null = () => null) =>
  runTick({ rpc: pgRpc, agents, providerFor, executorRef: 'e2e' }, { trigger: 'test' });
const taskStatus = (id: string) => one(`select status from public.work_tasks where id = '${id}'`);

describe.skipIf(!e2eEnabled)('워커 모의 E2E (로컬 DB)', () => {
  beforeAll(() => {
    one(`insert into auth.users (id, email) values ('${OWNER}', 'o@e2e.local'), ('${ADMIN}', 'a@e2e.local'), ('${VIEWER}', 'v@e2e.local');
         insert into public.admin_users (user_id, email, role, is_active) values
           ('${OWNER}', 'o@e2e.local', 'owner', true), ('${ADMIN}', 'a@e2e.local', 'admin', true), ('${VIEWER}', 'v@e2e.local', 'viewer', true);`);
    asUser(OWNER, `select public.collab_set_agent_enabled('gpt-main', true), public.collab_set_agent_enabled('claude-main', true);`);
    const g = asUser(OWNER, `select public.auto_issue_agent_token('gpt-main', 'e2e gpt', 7) ->> 'token';`).split('\n').pop()!;
    const c = asUser(OWNER, `select public.auto_issue_agent_token('claude-main', 'e2e claude', 7) ->> 'token';`).split('\n').pop()!;
    agents = [{ code: 'gpt-main', token: g }, { code: 'claude-main', token: c }];
    // 엄격 모드: 검증된 신원만 agent_* 실행
    one(`update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'true') where key = 'automation.agent_api';`);
  });

  it('등록 → 자동 점유 → 모의 결과 → 다른 AI 모의 검수 → 관리자 승인 대기 → 승인', async () => {
    const created = asUser(OWNER,
      `select public.collab_create_task('E2E 정상 흐름', 'draft_review', '모의 흐름 확인', 'claude-main', 2, true, true, 3) ->> 'task_id';`);
    const id = created.split('\n').pop()!;
    const report = await tick();
    expect(report).toMatchObject({ started: true, mode: 'mock', status: 'completed' });
    expect(report.events.map((e) => e.kind)).toEqual(['executed', 'reviewed']);
    expect(taskStatus(id)).toBe('awaiting_approval');
    const run = js<{ channel: string; status: string }>(`select to_jsonb(r) from public.task_runs r where task_id = '${id}'`);
    expect(run).toMatchObject({ channel: 'worker_mock', status: 'succeeded' });
    expect(one(`select output ->> 'mock' from public.work_tasks where id = '${id}'`)).toBe('true');
    expect(one(`select count(*) from public.quality_reviews q join public.ai_agents a on a.id = q.reviewer_agent_id
                where q.task_id = '${id}' and a.code = 'gpt-main' and q.passed`)).toBe('1');
    expect(one(`select count(*) from public.approvals where task_id = '${id}' and status = 'pending'`)).toBe('1');
    expect(one(`select count(*) from public.api_usage`)).toBe('0');  // 모의: 비용 기록 없음
    // 승인 전에는 완료되지 않음. 관리자 승인 후 done
    asUser(ADMIN, `select public.collab_decide_approval('${id}', 'approved', '확인', 5);`);
    expect(taskStatus(id)).toBe('done');
  });

  it('불합격 → 재작업 → 재불합격 → 시도 소진 시 보류(on_hold)', async () => {
    const r = await gateway(gpt(), 'create_task', {
      title: 'E2E 재작업', task_type: 'draft_review', instruction: '항상 불합격 규칙', assign_to: 'claude-main',
      is_test: true, requires_approval: true, input: { mock_review: 'fail' }, idempotency_key: 'e2e-rework-1',
    });
    expect(r.ok).toBe(true);
    const id = r.result!.task_id as string;
    one(`update public.work_tasks set max_attempts = 2 where id = '${id}'`);
    await tick();
    expect(taskStatus(id)).toBe('assigned');
    await tick();
    expect(taskStatus(id)).toBe('on_hold');
    expect(one(`select count(*) from public.task_runs where task_id = '${id}'`)).toBe('2');
    expect(one(`select count(*) from public.quality_reviews where task_id = '${id}' and not passed`)).toBe('2');
    // 보류 작업은 워커가 더 이상 처리하지 않음
    const again = await tick();
    expect(again.events.filter((e) => e.task_id === id)).toEqual([]);
  });

  it('모의 워커는 운영 작업(is_test=false)을 건드리지 않음', async () => {
    const id = asUser(OWNER,
      `select public.collab_create_task('E2E 운영 작업', 'draft_review', '실제 작업', 'claude-main', 1, false, true, 3) ->> 'task_id';`).split('\n').pop()!;
    await tick();
    expect(taskStatus(id)).toBe('assigned');
    expect(one(`select count(*) from public.task_runs where task_id = '${id}'`)).toBe('0');
    one(`update public.work_tasks set status = 'cancelled' where id = '${id}'`);
  });

  it('만료된 실행(임대 만료)은 회수 후 새 실행으로 처리', async () => {
    const id = asUser(OWNER,
      `select public.collab_create_task('E2E 만료', 'draft_review', '만료 회수', 'claude-main', 1, true, false, 3) ->> 'task_id';`).split('\n').pop()!;
    const claude = agents.find((a) => a.code === 'claude-main')!;
    const c = await gateway(claude, 'claim_task', { task_id: id });  // 외부 에이전트 점유 후 응답 없음
    expect(c.ok).toBe(true);
    one(`update public.work_tasks set lock_expires_at = now() - interval '1 second' where id = '${id}'`);
    await tick();
    expect(one(`select string_agg(status::text, ',' order by started_at) from public.task_runs where task_id = '${id}'`)).toBe('timeout,succeeded');
    expect(taskStatus(id)).toBe('done');  // 승인 불필요 작업은 검수 통과 시 완료
  });

  it('토큰 위조·미승인 사용자·직접 호출 차단', async () => {
    const forged = await pgRpc.call<{ ok: boolean; error: string }>('svc_agent_call', {
      p_token: 'w2a_' + 'f'.repeat(64), p_action: 'inbox', p_args: {} });
    expect(forged).toMatchObject({ ok: false, error: 'INVALID_TOKEN' });
    expect(() => one(`select public.agent_heartbeat('gpt-main')`)).toThrow();  // 엄격 모드: 검증 없는 직접 호출 거부
    expect(() => asUser('00000000-0000-0000-0000-0000000000ff', 'select public.auto_get_status();')).toThrow();
    expect(() => sql(`set role authenticated; select public.svc_agent_call('x', 'inbox', '{}')`)).toThrow();
  });

  it('실제 모드 + 키 없음 → 연결 미설정으로 건너뜀(fail closed), 점유·비용 없음', async () => {
    const id = asUser(OWNER,
      `select public.collab_create_task('E2E 실제 미설정', 'draft_review', 'x', 'claude-main', 1, false, true, 3) ->> 'task_id';`).split('\n').pop()!;
    one(`update public.system_settings set value = value || '{"mode":"live","enabled":true}' where key = 'automation.worker';`);
    const r = await tick(() => null);
    expect(r.mode).toBe('live');
    expect(r.events.some((e) => e.kind === 'skipped' && e.detail.includes('연결 미설정'))).toBe(true);
    expect(one(`select count(*) from public.task_runs where task_id = '${id}'`)).toBe('0');
    expect(one(`select count(*) from public.budget_reservations`)).toBe('0');
    one(`update public.work_tasks set status = 'cancelled' where id = '${id}'`);
  });

  it('동시 예산 예약: 10개 병렬 요청 중 일 한도 안의 4개만 성공', async () => {
    asUser(OWNER, `select public.auto_set_agent_model('claude-main', 'test-model-e2e', 'E2E 가짜 모델', 1, 5);`);
    one(`update public.system_settings set value = '{"daily_krw":200,"per_task_krw":10000,"per_call_max_krw":100,"usd_krw_rate":1500}' where key = 'budget.limits';
         update public.system_settings set value = value || '{"total":100000,"by_platform":{"openai":100000,"anthropic":100000}}' where key = 'budget.monthly_krw';`);
    const t = await pgRpc.call<{ started: boolean; tick_id: string }>('svc_worker_begin_tick', { p_trigger: 'test' });
    expect(t.started).toBe(true);
    const tasks = Array.from({ length: 10 }, (_, i) =>
      asUser(OWNER, `select public.collab_create_task('E2E 예산 ${i}', 'draft_review', 'x', 'claude-main', 3, false, true, 3) ->> 'task_id';`).split('\n').pop()!);
    // 추정 45원(입력 10000 · 출력 4000 토큰). 200원 한도 → 4건
    const results = await Promise.all(tasks.map((task, i) => sqlAsync(callSql('svc_budget_reserve', {
      p_request_key: `e2e-concurrent-${i}`, p_tick_id: t.tick_id, p_agent: 'claude-main', p_task_id: task, p_run_id: null,
      p_purpose: 'execute', p_max_input_tokens: 10000, p_max_output_tokens: 4000,
    })).then((s) => JSON.parse(s) as { ok: boolean; error?: string })));
    expect(results.filter((r) => r.ok).length).toBe(4);
    expect(results.filter((r) => !r.ok).every((r) => r.error === 'DAILY_LIMIT')).toBe(true);
    expect(Number(one(`select sum(estimated_krw) from public.budget_reservations where status = 'reserved'`))).toBe(180);
    // 비상 정지 → tick 중단, 이후 예약 불가
    asUser(ADMIN, `select public.auto_set_emergency_stop(true, 'E2E 비상 정지');`);
    await expect(pgRpc.call('svc_budget_reserve', {
      p_request_key: 'e2e-after-stop', p_tick_id: t.tick_id, p_agent: 'claude-main', p_task_id: tasks[0], p_run_id: null,
      p_purpose: 'execute', p_max_input_tokens: 10, p_max_output_tokens: 10,
    })).rejects.toThrow();
    const stopped = await tick();
    expect(stopped).toMatchObject({ started: false, reason: 'EMERGENCY_STOP' });
    const status = JSON.parse(asUser(VIEWER, 'select public.auto_get_status()::text;').split('\n').pop()!);
    expect(status.worker.emergency_stop).toBe(true);
    expect(status.tokens).toBeNull();
  });
});
