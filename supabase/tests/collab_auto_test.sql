-- Phase 2-B 자동 협업 엔진 테스트 (로컬 PostgreSQL + local_supabase_stub.sql 전용, collab_test.sql 이후 실행)
-- 실제 API 호출·유료 비용·실제 발행 없음. 모델 코드는 테스트용 가짜 값(test-model-*)이며 운영에 등록하지 않는다.
\set ON_ERROR_STOP 1

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-000000000006', 'admin@test.local')
on conflict do nothing;
insert into public.admin_users (user_id, email, role, is_active) values
  ('00000000-0000-0000-0000-000000000006', 'admin@test.local', 'admin', true)
on conflict do nothing;
update public.ai_agents set is_enabled = false where code in ('gpt-main', 'claude-main');

-- 0) 권한 구조: Security Advisor 0029 해소 + svc_* 는 service_role 전용
do $$ begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute')) then
    raise exception 'FAIL authenticated can execute a public SECURITY DEFINER function: %', (
      select string_agg(p.proname, ',') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute'));
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'svc\_%'
               and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute')
                    or not has_function_privilege('service_role', p.oid, 'execute'))) then
    raise exception 'FAIL svc_* privileges';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname in ('public', 'private') and has_function_privilege('anon', p.oid, 'execute')) then
    raise exception 'FAIL anon can execute a function';
  end if;
  if has_function_privilege('authenticated', 'private.auto_spend_krw(timestamptz,uuid,uuid)', 'execute')
     or has_function_privilege('authenticated', 'private.auto_running_tick(uuid,text)', 'execute') then
    raise exception 'FAIL internal helper exposed';
  end if;
  if has_table_privilege('authenticated', 'public.agent_credentials', 'SELECT')
     or has_table_privilege('authenticated', 'public.budget_reservations', 'INSERT') then
    raise exception 'FAIL direct table access';
  end if;
  raise notice 'ok: privilege layout (no authenticated-executable public definer, svc_* service_role only)';
end $$;

-- 1) 토큰 발급: owner 만. 평문은 응답에만, DB 에는 해시만
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);  -- admin
do $$ begin
  begin perform public.auto_issue_agent_token('gpt-main', 'x', 30); raise exception 'FAIL admin issued token';
  exception when insufficient_privilege then raise notice 'ok: admin cannot issue token'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);  -- owner
select set_config('w2test.gpt', public.auto_issue_agent_token('gpt-main', 'test gpt', 30) ->> 'token', false);
select set_config('w2test.claude', public.auto_issue_agent_token('claude-main', 'test claude', 30) ->> 'token', false);
select set_config('w2test.claude2', public.auto_issue_agent_token('claude-main', 'test claude rotate', 30) ->> 'token', false);
do $$ begin
  begin perform public.auto_issue_agent_token('claude-main', 'third', 30); raise exception 'FAIL 3rd active token';
  exception when object_not_in_prerequisite_state then raise notice 'ok: max 2 active tokens per agent'; end;
  begin perform public.auto_issue_agent_token('gpt-main', 'too long', 400); raise exception 'FAIL expiry bound';
  exception when invalid_parameter_value then raise notice 'ok: token expiry bounded'; end;
  if current_setting('w2test.gpt') !~ '^w2a_[0-9a-f]{64}$' then raise exception 'FAIL token format'; end if;
  if (public.auto_get_status() -> 'tokens' -> 0) ? 'token_hash' then raise exception 'FAIL hash exposed'; end if;
end $$;
reset role;
do $$ begin
  if exists (select 1 from public.agent_credentials where token_hash = current_setting('w2test.gpt')
             or token_prefix = current_setting('w2test.gpt')) then
    raise exception 'FAIL plaintext stored';
  end if;
  if not exists (select 1 from public.agent_credentials where token_hash = private.auto_token_hash(current_setting('w2test.gpt'))) then
    raise exception 'FAIL hash not stored';
  end if;
  raise notice 'ok: only SHA-256 hash stored';
end $$;

-- 2) 게이트웨이: 서버가 토큰으로 신원 결정, 위조·폐기·만료·비활성 차단
set role service_role;
do $$
declare j jsonb;
begin
  j := public.svc_agent_call('w2a_' || repeat('0', 64), 'heartbeat', '{}');
  if (j ->> 'error') <> 'INVALID_TOKEN' then raise exception 'FAIL forged token: %', j; end if;
  j := public.svc_agent_call('not-a-token', 'heartbeat', '{}');
  if (j ->> 'error') <> 'INVALID_TOKEN' then raise exception 'FAIL malformed token'; end if;
  -- 에이전트 비활성(기본) → 거부
  j := public.svc_agent_call(current_setting('w2test.gpt'), 'heartbeat', '{}');
  if (j ->> 'ok')::boolean or (j ->> 'error') <> '42501' then raise exception 'FAIL disabled agent via gateway: %', j; end if;
  raise notice 'ok: forged / malformed token and disabled agent rejected';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.collab_set_agent_enabled('gpt-main', true), public.collab_set_agent_enabled('claude-main', true);
reset role;
set role service_role;
do $$
declare j jsonb;
begin
  j := public.svc_agent_call(current_setting('w2test.gpt'), 'heartbeat', '{"agent":"claude-main"}');
  if not (j ->> 'ok')::boolean or (j ->> 'agent') <> 'gpt-main' or (j -> 'result' ->> 'agent') <> 'gpt-main' then
    raise exception 'FAIL identity must come from token: %', j;
  end if;
  j := public.svc_agent_call(current_setting('w2test.claude'), 'inbox', '{}');
  if (j -> 'result' ->> 'agent') <> 'claude-main' then raise exception 'FAIL claude inbox'; end if;
  j := public.svc_agent_call(current_setting('w2test.gpt'), 'record_usage', '{}');
  if (j ->> 'ok')::boolean or (j ->> 'error') <> '42501' then raise exception 'FAIL disallowed action: %', j; end if;
  j := public.svc_agent_call(current_setting('w2test.gpt'), 'heartbeat', '[1]');
  if (j ->> 'ok')::boolean then raise exception 'FAIL non-object args'; end if;
  raise notice 'ok: identity from token (self-declared agent ignored), action whitelist';
end $$;
reset role;
-- 폐기·만료
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);  -- admin 은 폐기 가능
select public.auto_revoke_agent_token(
  (select (t ->> 'id')::uuid from jsonb_array_elements(public.auto_get_status() -> 'tokens') t
    where t ->> 'label' = 'test claude rotate'), '교체 테스트');
reset role;
update public.agent_credentials set expires_at = now() - interval '1 second' where label = 'test claude';
set role service_role;
do $$
declare j jsonb;
begin
  j := public.svc_agent_call(current_setting('w2test.claude2'), 'heartbeat', '{}');
  if (j ->> 'error') <> 'TOKEN_REVOKED' then raise exception 'FAIL revoked token: %', j; end if;
  j := public.svc_agent_call(current_setting('w2test.claude'), 'heartbeat', '{}');
  if (j ->> 'error') <> 'TOKEN_EXPIRED' then raise exception 'FAIL expired token: %', j; end if;
  raise notice 'ok: revoked / expired token rejected';
end $$;
reset role;
update public.agent_credentials set expires_at = now() + interval '30 days' where label = 'test claude';
do $$ begin
  if (select count(*) from public.agent_api_requests where not ok) < 6 then raise exception 'FAIL failed requests not logged'; end if;
  raise notice 'ok: failed requests logged';
end $$;

-- 3) 호출 제한
update public.system_settings set value = jsonb_set(value, '{rate_limit_per_minute}', '3') where key = 'automation.agent_api';
delete from public.agent_api_requests;
set role service_role;
do $$
declare j jsonb;
begin
  for i in 1..3 loop
    j := public.svc_agent_call(current_setting('w2test.gpt'), 'heartbeat', '{}');
    if not (j ->> 'ok')::boolean then raise exception 'FAIL under limit: %', j; end if;
  end loop;
  j := public.svc_agent_call(current_setting('w2test.gpt'), 'heartbeat', '{}');
  if (j ->> 'error') <> 'RATE_LIMITED' then raise exception 'FAIL rate limit: %', j; end if;
  j := public.svc_agent_call(current_setting('w2test.claude'), 'heartbeat', '{}');
  if not (j ->> 'ok')::boolean then raise exception 'FAIL rate limit must be per agent'; end if;
  raise notice 'ok: per-agent rate limit';
end $$;
reset role;
update public.system_settings set value = jsonb_set(value, '{rate_limit_per_minute}', '600') where key = 'automation.agent_api';

-- 4) 검증된 신원 강제: 켜면 직접 agent_* 호출(소유자 MCP 포함) 차단, 게이트웨이만 허용
update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'true') where key = 'automation.agent_api';
do $$ begin
  begin perform public.agent_heartbeat('gpt-main'); raise exception 'FAIL unverified direct call';
  exception when insufficient_privilege then raise notice 'ok: unverified direct agent_* call blocked'; end;
  perform set_config('w2.verified_agent', 'claude-main', true);
  begin perform public.agent_heartbeat('gpt-main'); raise exception 'FAIL mismatched verified identity';
  exception when insufficient_privilege then raise notice 'ok: verified identity must match agent'; end;
  perform set_config('w2.verified_agent', '', true);
end $$;
set role service_role;
do $$ begin
  if not (public.svc_agent_call(current_setting('w2test.gpt'), 'heartbeat', '{}') ->> 'ok')::boolean then
    raise exception 'FAIL gateway under strict identity';
  end if;
  if coalesce(current_setting('w2.verified_agent', true), '') <> '' then raise exception 'FAIL verified identity leaked'; end if;
  raise notice 'ok: gateway works under strict identity, GUC cleared';
end $$;
reset role;
update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'false') where key = 'automation.agent_api';

-- 5) 워커 tick: 스위치·중복 실행·펜싱·모의/실제 경계
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select set_config('w2test.test_task', public.collab_create_task('모의 작업', 'test_task', '모의 실행 테스트', 'claude-main', 3, true, true, 2) ->> 'task_id', false);
select set_config('w2test.real_task', public.collab_create_task('운영 작업', 'test_task', '실제 작업(모의 워커 접근 금지)', 'claude-main', 3, false, true, 2) ->> 'task_id', false);
reset role;
set role service_role;
do $$
declare j jsonb; t uuid; k jsonb;
begin
  j := public.svc_worker_begin_tick('scheduled');
  if (j ->> 'reason') <> 'DISABLED' then raise exception 'FAIL scheduled while disabled: %', j; end if;
  begin perform public.svc_worker_begin_tick('manual', '00000000-0000-0000-0000-000000000004');  -- editor
    raise exception 'FAIL editor manual tick';
  exception when insufficient_privilege then raise notice 'ok: manual tick requires admin'; end;
  j := public.svc_worker_begin_tick('manual', '00000000-0000-0000-0000-000000000006');
  if not (j ->> 'started')::boolean or (j ->> 'mode') <> 'mock' then raise exception 'FAIL manual mock tick: %', j; end if;
  t := (j ->> 'tick_id')::uuid;
  perform set_config('w2test.tick', t::text, false);
  k := public.svc_worker_begin_tick('test');
  if (k ->> 'reason') <> 'ALREADY_RUNNING' then raise exception 'FAIL concurrent tick: %', k; end if;

  -- 모의 워커는 운영 작업 점유 불가
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task',
         jsonb_build_object('task_id', current_setting('w2test.real_task'), 'via', 'worker_mock', 'tick_id', t));
  if (k ->> 'ok')::boolean then raise exception 'FAIL mock worker claimed real task'; end if;
  -- 위조 tick id 거부
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task',
         jsonb_build_object('task_id', current_setting('w2test.test_task'), 'via', 'worker_mock', 'tick_id', gen_random_uuid()));
  if (k ->> 'ok')::boolean then raise exception 'FAIL forged tick id'; end if;
  -- 실제 워커 표시(worker_live)로 모의 tick 사용 불가
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task',
         jsonb_build_object('task_id', current_setting('w2test.test_task'), 'via', 'worker_live', 'tick_id', t));
  if (k ->> 'ok')::boolean then raise exception 'FAIL live label on mock tick'; end if;
  -- 정상 모의 점유 → 실행 채널 worker_mock
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task',
         jsonb_build_object('task_id', current_setting('w2test.test_task'), 'via', 'worker_mock', 'tick_id', t));
  if not (k ->> 'ok')::boolean then raise exception 'FAIL mock claim: %', k; end if;
  perform set_config('w2test.run', k -> 'result' ->> 'run_id', false);
  if (select channel from public.task_runs where id = (k -> 'result' ->> 'run_id')::uuid) <> 'worker_mock' then
    raise exception 'FAIL run channel';
  end if;
  -- 중복 점유 차단
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task',
         jsonb_build_object('task_id', current_setting('w2test.test_task'), 'via', 'worker_mock', 'tick_id', t));
  if (k ->> 'ok')::boolean or (k ->> 'error') <> '55P03' then raise exception 'FAIL duplicate claim: %', k; end if;
  raise notice 'ok: tick switch, single running tick, fencing, mock/live boundary, duplicate claim blocked';
end $$;
reset role;

-- 6) 비상 정지: admin 이 켜면 실행 중 tick 즉시 중단 → 이후 워커 호출 거부. 해제는 owner 만
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
select public.auto_set_emergency_stop(true, '테스트 비상 정지');
do $$ begin
  begin perform public.auto_set_emergency_stop(false, 'admin 해제 시도'); raise exception 'FAIL admin cleared stop';
  exception when insufficient_privilege then raise notice 'ok: only owner can clear emergency stop'; end;
end $$;
reset role;
set role service_role;
do $$
declare k jsonb;
begin
  if (select status from public.worker_ticks where id = current_setting('w2test.tick')::uuid) <> 'aborted' then
    raise exception 'FAIL running tick not aborted';
  end if;
  k := public.svc_agent_call(current_setting('w2test.claude'), 'submit_result',
         jsonb_build_object('run_id', current_setting('w2test.run'), 'summary', 'x', 'via', 'worker_mock',
                            'tick_id', current_setting('w2test.tick')));
  if (k ->> 'ok')::boolean then raise exception 'FAIL worker call after emergency stop'; end if;
  k := public.svc_worker_begin_tick('test');
  if (k ->> 'reason') <> 'EMERGENCY_STOP' then raise exception 'FAIL tick during stop: %', k; end if;
  raise notice 'ok: emergency stop aborts tick and blocks worker';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_set_emergency_stop(false, '테스트 해제');
reset role;
do $$ begin
  if (select count(*) from public.setting_history where setting_key = 'automation.worker' and change_reason like '[비상 정지%') <> 2 then
    raise exception 'FAIL emergency stop history';
  end if;
  raise notice 'ok: emergency stop recorded in setting history';
end $$;
-- 외부 에이전트(워커 아님)는 같은 실행을 정상 마감할 수 있다 (tick 과 무관한 채널)
set role service_role;
select public.svc_agent_call(current_setting('w2test.claude'), 'fail_run',
  jsonb_build_object('run_id', current_setting('w2test.run'), 'error_code', 'TEST_ABORT', 'error_message', '비상 정지 테스트', 'retryable', true));
reset role;

-- 7) 예산: 실제 호출 모드 · 모델 · 한도 미설정이면 거부(fail closed)
set role service_role;
do $$
declare j jsonb; t uuid;
begin
  j := public.svc_worker_begin_tick('test');
  t := (j ->> 'tick_id')::uuid;
  begin perform public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.real_task')::uuid, 'execute', 1000, 500);
    raise exception 'FAIL reserve on mock tick';
  exception when object_not_in_prerequisite_state then raise notice 'ok: budget reserve requires live tick'; end;
  perform public.svc_worker_end_tick(t, 'completed', '{}');
end $$;
reset role;
update public.system_settings set value = value || '{"mode":"live"}' where key = 'automation.worker';
set role service_role;
do $$ begin
  if (public.svc_worker_begin_tick('test') ->> 'reason') <> 'LIVE_DISABLED' then raise exception 'FAIL live without enabled'; end if;
  raise notice 'ok: live mode requires automation switch';
end $$;
reset role;
update public.system_settings set value = value || '{"enabled":true}' where key = 'automation.worker';
set role service_role;
do $$
declare j jsonb; t uuid;
begin
  j := public.svc_worker_begin_tick('test');
  t := (j ->> 'tick_id')::uuid;
  perform set_config('w2test.live_tick', t::text, false);
  j := public.svc_worker_model('claude-main');
  if (j ->> 'error') <> 'MODEL_NOT_CONFIGURED' then raise exception 'FAIL model check: %', j; end if;
  j := public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.real_task')::uuid, 'execute', 1000, 500);
  if (j ->> 'error') <> 'MODEL_NOT_CONFIGURED' then raise exception 'FAIL reserve without model: %', j; end if;
  raise notice 'ok: missing model fails closed';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
do $$ begin
  begin perform public.auto_set_agent_model('claude-main', 'test-model-a', 'test', 1, 5); raise exception 'FAIL admin set model';
  exception when insufficient_privilege then raise notice 'ok: only owner registers models'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
-- 가짜 단가: 입력 $1 / 출력 $5 per 1M tokens (테스트 전용)
select public.auto_set_agent_model('claude-main', 'test-model-a', '테스트 모델', 1, 5);
select public.auto_set_agent_model('gpt-main', 'test-model-g', '테스트 모델 G', 1, 5);
-- 운영(실제) 작업 B~E: claude 실행, max_attempts 3
select set_config('w2test.task_b', public.collab_create_task('운영 B', 'test_task', 'b', 'claude-main', 3, false, true, 3) ->> 'task_id', false);
select set_config('w2test.task_c', public.collab_create_task('운영 C', 'test_task', 'c', 'claude-main', 3, false, true, 3) ->> 'task_id', false);
select set_config('w2test.task_d', public.collab_create_task('운영 D', 'test_task', 'd', 'claude-main', 3, false, true, 3) ->> 'task_id', false);
select set_config('w2test.task_e', public.collab_create_task('운영 E', 'test_task', 'e', 'claude-main', 3, false, true, 3) ->> 'task_id', false);
select set_config('w2test.task_f', public.collab_create_task('운영 F', 'test_task', 'f', 'claude-main', 3, false, true, 3) ->> 'task_id', false);
-- 코드 실행이 필요한 개발 작업: 텍스트 워커 대상 아님
select set_config('w2test.task_dev', public.collab_create_task('운영 개발', 'development', 'dev', 'claude-main', 3, false, true, 3) ->> 'task_id', false);
reset role;
set role service_role;
do $$
declare j jsonb;
begin
  j := public.svc_budget_reserve(current_setting('w2test.live_tick')::uuid, 'claude-main',
                                 current_setting('w2test.real_task')::uuid, 'execute', 1000, 500);
  if (j ->> 'error') <> 'BUDGET_NOT_CONFIGURED' then raise exception 'FAIL reserve without budget: %', j; end if;
  raise notice 'ok: missing budget fails closed';
end $$;
reset role;
-- 한도 설정: 환율 1500, 호출당 100원, 작업당 150원, 일 1000원, 월 5000원
update public.system_settings set value = '{"daily_krw":1000,"per_task_krw":150,"per_call_max_krw":100,"usd_krw_rate":1500}'
 where key = 'budget.limits';
update public.system_settings set value = value || '{"total":5000,"by_platform":{"openai":5000,"anthropic":5000}}'
 where key = 'budget.monthly_krw';

-- 7-1) 서버가 결정하는 영속 키 · 재사용 · 배정 · 호출당 한도 · run 없는 dispatch 거부
set role service_role;
do $$
declare j jsonb; j2 jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.real_task')::uuid;
begin
  -- 추정: (10000*1 + 4000*5)/1e6 = 0.03 USD * 1500 = 45원
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  if not (j ->> 'ok')::boolean or (j ->> 'estimated_krw')::numeric <> 45 or (j ->> 'result_ref') <> 'attempt:1' then
    raise exception 'FAIL reserve: %', j;
  end if;
  if (select request_key from public.budget_reservations where id = (j ->> 'reservation_id')::uuid)
     <> format('execute:%s:attempt:1:1', task) then raise exception 'FAIL server key'; end if;
  j2 := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  if (j2 ->> 'reservation_id') <> (j ->> 'reservation_id') or not (j2 ->> 'reused')::boolean then
    raise exception 'FAIL reuse active reservation: %', j2;
  end if;
  if (public.svc_budget_reserve(t, 'gpt-main', task, 'execute', 10000, 4000) ->> 'error') <> 'NOT_ASSIGNED' then
    raise exception 'FAIL not assigned';
  end if;
  if (public.svc_budget_reserve(t, 'gpt-main', task, 'review', 10000, 4000) ->> 'error') <> 'TASK_NOT_IN_REVIEW' then
    raise exception 'FAIL review before result';
  end if;
  j2 := public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.task_b')::uuid, 'execute', 1000, 200000);
  if (j2 ->> 'error') <> 'PER_CALL_LIMIT' then raise exception 'FAIL per call: %', j2; end if;
  -- 실행 예약은 점유한 run 없이 호출 허가(dispatch) 불가 → 해제
  j2 := public.svc_budget_dispatch((j ->> 'reservation_id')::uuid, t, null, 25, 1000, 4000);
  if (j2 ->> 'error') <> 'RUN_MISMATCH' or (j2 ->> 'status') <> 'released' then raise exception 'FAIL dispatch without run: %', j2; end if;
  -- 해제(호출 없음)는 호출 횟수에 포함되지 않음 → 같은 결과버전에 새 예약(순번 2)
  j2 := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  if not (j2 ->> 'ok')::boolean or (j2 ->> 'call_seq')::int <> 2 then raise exception 'FAIL re-reserve after release: %', j2; end if;
  perform set_config('w2test.res_a', j2 ->> 'reservation_id', false);
  raise notice 'ok: server-derived persistent key, reuse, assignment, per-call limit, dispatch needs claimed run';
end $$;

-- 7-1b) (GPT 2차 검수) 작업 유형 제한 · 예약이 돌려주는 권위 있는 모델·상한 · 재사용 예약 상한 비교 · dispatch 실제 송신값 검증
do $$
declare j jsonb; j2 jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.task_f')::uuid;
begin
  -- 코드·외부 도구 실행이 필요한 작업 유형은 자동 워커가 예약(실행·검수)할 수 없음
  j := public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.task_dev')::uuid, 'execute', 1000, 500);
  if (j ->> 'error') <> 'TASK_TYPE_NOT_SUPPORTED' then raise exception 'FAIL task type guard: %', j; end if;

  -- 예약 응답 = 권위 있는 모델·플랫폼·입출력 상한
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 2000, 500);
  if not (j ->> 'ok')::boolean or (j ->> 'model') <> 'test-model-a' or (j ->> 'platform') is null
     or (j ->> 'max_input_tokens')::int <> 2000 or (j ->> 'max_output_tokens')::int <> 500 then
    raise exception 'FAIL authoritative reserve fields: %', j;
  end if;
  -- 재사용: 기존 예약 상한이 요청을 덮을 때만(입력 이하·출력 같음), 같은 상한 값을 돌려줌
  j2 := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 1500, 500);
  if (j2 ->> 'reservation_id') <> (j ->> 'reservation_id') or not (j2 ->> 'reused')::boolean
     or (j2 ->> 'max_input_tokens')::int <> 2000 or (j2 ->> 'model') <> 'test-model-a' then
    raise exception 'FAIL reuse within limits: %', j2;
  end if;
  -- 입력이 늘어남 → 기존 예약 해제(호출 없음) 후 새 예약
  j2 := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 3000, 500);
  if (j2 ->> 'reservation_id') = (j ->> 'reservation_id') or coalesce((j2 ->> 'reused')::boolean, false)
     or (j2 ->> 'max_input_tokens')::int <> 3000 then raise exception 'FAIL supersede on larger input: %', j2; end if;
  if (select status || ':' || error_code from public.budget_reservations where id = (j ->> 'reservation_id')::uuid)
     <> 'released:RESERVATION_SUPERSEDED' then raise exception 'FAIL superseded reservation not released'; end if;
  -- 출력 상한이 달라짐 → 다시 교체
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 3000, 600);
  if (j ->> 'reservation_id') = (j2 ->> 'reservation_id') or (j ->> 'max_output_tokens')::int <> 600 then
    raise exception 'FAIL supersede on output change: %', j;
  end if;
  if (select count(*) from public.budget_reservations where task_id = task and status = 'reserved') <> 1 then
    raise exception 'FAIL more than one active reservation';
  end if;

  -- dispatch: 실제 송신 값이 없거나 예약을 넘으면 호출 없이 해제
  j2 := public.svc_budget_dispatch((j ->> 'reservation_id')::uuid, t, null, 25, null, null);
  if (j2 ->> 'error') <> 'TOKEN_LIMITS_REQUIRED' or (j2 ->> 'status') <> 'released' then raise exception 'FAIL dispatch needs limits: %', j2; end if;
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 3000, 600);
  j2 := public.svc_budget_dispatch((j ->> 'reservation_id')::uuid, t, null, 25, 3001, 600);
  if (j2 ->> 'error') <> 'INPUT_EXCEEDS_RESERVATION' or (j2 ->> 'status') <> 'released' then raise exception 'FAIL input over reservation: %', j2; end if;
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 3000, 600);
  j2 := public.svc_budget_dispatch((j ->> 'reservation_id')::uuid, t, null, 25, 3000, 500);
  if (j2 ->> 'error') <> 'OUTPUT_LIMIT_MISMATCH' then raise exception 'FAIL output mismatch: %', j2; end if;
  -- 정확한 값이면 토큰 검사는 통과하고 다음 검사(점유한 run 필요)로 진행
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 3000, 600);
  j2 := public.svc_budget_dispatch((j ->> 'reservation_id')::uuid, t, null, 25, 2999, 600);
  if (j2 ->> 'error') <> 'RUN_MISMATCH' then raise exception 'FAIL exact limits should pass token checks: %', j2; end if;
  -- 해제된 예약은 호출 횟수·비용에 포함되지 않음
  if (select count(*) from public.budget_reservations where task_id = task and status <> 'released') <> 0 then
    raise exception 'FAIL released reservations counted';
  end if;
  raise notice 'ok: task type allowlist, authoritative reserve fields, reuse only within limits, dispatch checks sent limits';
end $$;
reset role;
do $$ begin
  if private.auto_worker_task_type_ok('development') or private.auto_worker_task_type_ok('develop')
     or private.auto_worker_task_type_ok(null) or not private.auto_worker_task_type_ok('draft_review') then
    raise exception 'FAIL task type list';
  end if;
  if has_function_privilege('service_role', 'private.auto_worker_task_type_ok(text)', 'execute')
     or has_function_privilege('authenticated', 'private.auto_worker_task_type_ok(text)', 'execute') then
    raise exception 'FAIL task type helper must not be executable by API roles';
  end if;
end $$;
set role service_role;

-- 7-2) dispatch 1회만 · 호출 중 재예약 차단 · 결과 미기록(ack 없음) 차단 · 관리자 대사 후 해제
do $$
declare j jsonb; k jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.real_task')::uuid;
  res uuid := current_setting('w2test.res_a')::uuid; run uuid;
begin
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task',
         jsonb_build_object('task_id', task, 'via', 'worker_live', 'tick_id', t));
  if not (k ->> 'ok')::boolean then raise exception 'FAIL live claim: %', k; end if;
  run := (k -> 'result' ->> 'run_id')::uuid;
  perform set_config('w2test.run_a', run::text, false);
  j := public.svc_budget_dispatch(res, t, run, 25, 1000, 4000);
  if not (j ->> 'ok')::boolean or (j ->> 'model') <> 'test-model-a' or (j ->> 'max_output_tokens')::int <> 4000
     or (j ->> 'max_input_tokens')::int <> 10000 then raise exception 'FAIL dispatch: %', j; end if;
  if (public.svc_budget_dispatch(res, t, run, 25, 1000, 4000) ->> 'error') <> 'NOT_RESERVED' then raise exception 'FAIL double dispatch'; end if;
  -- 호출 중(정산 전)에는 같은 작업 어떤 예약도 불가
  update public.work_tasks set lock_expires_at = now() - interval '1 second' where id = task;
  if (public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000) ->> 'error') <> 'CALL_IN_FLIGHT' then
    raise exception 'FAIL in-flight guard';
  end if;
  update public.work_tasks set lock_expires_at = now() + interval '10 minutes' where id = task;
  -- 정산: committed (실제 2000/1000 토큰 → 0.007 USD → 10.5원), 재정산은 멱등
  j := public.svc_budget_settle(res, t, 'committed', 2000, 1000, 'req_test_1');
  if (j ->> 'actual_krw')::numeric <> 10.5 or (j ->> 'over_estimate')::boolean then raise exception 'FAIL settle: %', j; end if;
  if not (public.svc_budget_settle(res, t, 'released') ->> 'idempotent')::boolean then raise exception 'FAIL settle idempotent'; end if;
  if (select is_estimated from public.api_usage where id = (j ->> 'usage_id')::uuid) then raise exception 'FAIL committed must be actual'; end if;
  -- 실제 워커 결과는 예약 연결 필수
  k := public.svc_agent_call(current_setting('w2test.claude'), 'submit_result',
         jsonb_build_object('run_id', run, 'summary', 'x', 'next', 'review', 'via', 'worker_live', 'tick_id', t));
  if (k ->> 'ok')::boolean then raise exception 'FAIL live result without reservation accepted'; end if;
  -- 결과 기록 실패/워커 중단 상황: 과금됐지만 ack 없음 → 같은 작업 재호출 금지
  update public.work_tasks set lock_expires_at = now() - interval '1 second' where id = task;
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  if (j ->> 'error') <> 'RESULT_NOT_RECORDED' then raise exception 'FAIL unacked guard: %', j; end if;
  raise notice 'ok: one-shot dispatch, in-flight guard, live result needs reservation, unacked commit blocks re-call';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_reconcile_reservation(current_setting('w2test.res_a')::uuid, 10.5, '결과 미기록 확인 — 재실행 허용');
reset role;
set role service_role;
do $$
declare j jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.real_task')::uuid;
begin
  -- 대사 후: 다음 시도(attempt:2) 예약 가능. 작업당 한도 150 = 10.5 + 45 ok
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  if not (j ->> 'ok')::boolean or (j ->> 'result_ref') <> 'attempt:2' then raise exception 'FAIL after reconcile: %', j; end if;
  -- 미호출 예약 취소(reserved → released)
  if (public.svc_budget_settle((j ->> 'reservation_id')::uuid, t, 'released', null, null, null, 'CANCELLED') ->> 'status') <> 'released' then
    raise exception 'FAIL cancel';
  end if;
  begin
    perform public.svc_budget_settle((public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000) ->> 'reservation_id')::uuid,
                                     t, 'committed', 1, 1);
    raise exception 'FAIL commit without dispatch';
  exception when object_not_in_prerequisite_state then raise notice 'ok: commit requires dispatch'; end;
  raise notice 'ok: reconcile unblocks next attempt';
end $$;
update public.work_tasks set status = 'cancelled', lock_expires_at = null where id = current_setting('w2test.real_task')::uuid;
delete from public.budget_reservations where status = 'reserved' and task_id = current_setting('w2test.real_task')::uuid;

-- 7-3) 정상 흐름(작업 B): 실행 → ack(결과 기록과 같은 트랜잭션) → 상대 검수 · 결과버전별 검수 호출 한도 · 불확실 차단
do $$
declare j jsonb; k jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.task_b')::uuid;
  res uuid; run uuid;
begin
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  res := (j ->> 'reservation_id')::uuid;
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task', jsonb_build_object('task_id', task, 'via', 'worker_live', 'tick_id', t));
  run := (k -> 'result' ->> 'run_id')::uuid;
  perform public.svc_budget_dispatch(res, t, run, 25, 1000, 4000);
  perform public.svc_budget_settle(res, t, 'committed', 3000, 1000, 'req_b');
  -- 다른 실행의 run 으로 ack 시도 → 결과 기록까지 롤백
  k := public.svc_agent_call(current_setting('w2test.claude'), 'submit_result',
         jsonb_build_object('run_id', current_setting('w2test.run_a'), 'summary', 'x', 'next', 'review',
                            'reservation_id', res, 'via', 'worker_live', 'tick_id', t));
  if (k ->> 'ok')::boolean then raise exception 'FAIL ack with wrong run'; end if;
  k := public.svc_agent_call(current_setting('w2test.claude'), 'submit_result',
         jsonb_build_object('run_id', run, 'summary', '실제 결과(테스트)', 'next', 'review',
                            'reservation_id', res, 'via', 'worker_live', 'tick_id', t));
  if not (k ->> 'ok')::boolean then raise exception 'FAIL submit with ack: %', k; end if;
  if (select acked_at from public.budget_reservations where id = res) is null then raise exception 'FAIL ack not recorded'; end if;
  if (select status from public.work_tasks where id = task) <> 'review' then raise exception 'FAIL task not in review'; end if;
  perform set_config('w2test.run_b', run::text, false);

  -- 자기 결과 검수 금지, 검수 결과버전 = 결과를 만든 run
  if (public.svc_budget_reserve(t, 'claude-main', task, 'review', 10000, 4000) ->> 'error') <> 'SELF_REVIEW' then
    raise exception 'FAIL self review';
  end if;
  j := public.svc_budget_reserve(t, 'gpt-main', task, 'review', 10000, 4000);
  if (j ->> 'result_ref') <> 'run:' || run then raise exception 'FAIL review ref: %', j; end if;
  res := (j ->> 'reservation_id')::uuid;
  if (public.svc_budget_dispatch(res, t, run, 25, 1000, 4000) ->> 'error') <> 'RUN_MISMATCH' then raise exception 'FAIL review dispatch with run'; end if;
  j := public.svc_budget_reserve(t, 'gpt-main', task, 'review', 10000, 4000);
  res := (j ->> 'reservation_id')::uuid;
  if not (public.svc_budget_dispatch(res, t, null, 25, 1000, 4000) ->> 'ok')::boolean then raise exception 'FAIL review dispatch'; end if;
  -- 검수 호출 과금 불확실(시간 초과) → 추정액 기록, ack(메모) 후에도 관리자 대사 전 재검수 금지
  j := public.svc_budget_settle(res, t, 'uncertain', null, null, null, 'TIMEOUT');
  if (j ->> 'actual_krw')::numeric <> 45 then raise exception 'FAIL uncertain at estimate'; end if;
  k := public.svc_agent_call(current_setting('w2test.gpt'), 'post_message',
         jsonb_build_object('task_id', task, 'type', 'note', 'body', '[자동 검수] 과금 불확실', 'reservation_id', res,
                            'via', 'worker_live', 'tick_id', t));
  if not (k ->> 'ok')::boolean then raise exception 'FAIL note ack: %', k; end if;
  if (public.svc_budget_reserve(t, 'gpt-main', task, 'review', 10000, 4000) ->> 'error') <> 'BILLING_UNCERTAIN' then
    raise exception 'FAIL uncertain review guard';
  end if;
  perform set_config('w2test.res_unc', res::text, false);
  raise notice 'ok: atomic ack, self-review blocked, review ref = result run, uncertain review blocks re-call';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_reconcile_reservation(current_setting('w2test.res_unc')::uuid, 0, '공급사 사용량 확인: 과금 없음');
reset role;
set role service_role;
do $$
declare j jsonb; k jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.task_b')::uuid; res uuid;
begin
  -- 대사 후 같은 결과에 대한 검수 2회째(한도 2): 형식 오류 응답 → 메모로 ack
  j := public.svc_budget_reserve(t, 'gpt-main', task, 'review', 10000, 4000);
  if (j ->> 'call_seq')::int <> 3 then raise exception 'FAIL review seq: %', j; end if;  -- 1(해제) 2(불확실) 3
  res := (j ->> 'reservation_id')::uuid;
  perform public.svc_budget_dispatch(res, t, null, 25, 1000, 4000);
  perform public.svc_budget_settle(res, t, 'committed', 500, 100, 'req_r2');
  k := public.svc_agent_call(current_setting('w2test.gpt'), 'post_message',
         jsonb_build_object('task_id', task, 'type', 'note', 'body', '[자동 검수] 형식 오류', 'reservation_id', res,
                            'via', 'worker_live', 'tick_id', t));
  if not (k ->> 'ok')::boolean then raise exception 'FAIL note ack 2'; end if;
  j := public.svc_budget_reserve(t, 'gpt-main', task, 'review', 10000, 4000);
  if (j ->> 'error') <> 'REVIEW_CALL_LIMIT' then raise exception 'FAIL review call limit: %', j; end if;
  raise notice 'ok: explicit review call limit per result version';
end $$;

-- 7-4) 설정 변경 경쟁: 예약 후 가격 변경 / 한도 하향 / 실제 모드 해제 → 호출 직전 거부(해제, 호출 없음)
do $$
declare j jsonb; k jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.task_c')::uuid; res uuid;
begin
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  perform set_config('w2test.res_c', j ->> 'reservation_id', false);
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task', jsonb_build_object('task_id', task, 'via', 'worker_live', 'tick_id', t));
  perform set_config('w2test.run_c', k -> 'result' ->> 'run_id', false);
  j := public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.task_d')::uuid, 'execute', 10000, 4000);
  perform set_config('w2test.res_d', j ->> 'reservation_id', false);
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_set_agent_model('claude-main', 'test-model-a', '테스트 모델', 2, 5);  -- 입력 단가 변경
reset role;
set role service_role;
do $$
declare j jsonb; k jsonb; t uuid := current_setting('w2test.live_tick')::uuid;
begin
  j := public.svc_budget_dispatch(current_setting('w2test.res_c')::uuid, t, current_setting('w2test.run_c')::uuid, 25, 1000, 4000);
  if (j ->> 'error') <> 'PRICING_CHANGED' or (j ->> 'status') <> 'released' then raise exception 'FAIL pricing race: %', j; end if;
  -- 호출 전 해제도 결과(실패)와 함께 ack
  k := public.svc_agent_call(current_setting('w2test.claude'), 'fail_run',
         jsonb_build_object('run_id', current_setting('w2test.run_c'), 'error_code', 'PRICING_CHANGED', 'error_message', 'x',
                            'retryable', true, 'reservation_id', current_setting('w2test.res_c'), 'via', 'worker_live', 'tick_id', t));
  if not (k ->> 'ok')::boolean then raise exception 'FAIL fail_run ack: %', k; end if;
  raise notice 'ok: pricing change between reserve and dispatch blocks the call';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_set_agent_model('claude-main', 'test-model-a', '테스트 모델', 1, 5);  -- 원래 단가
reset role;
-- 예약(작업 D)은 이전 단가로 만들어졌으므로 다시 예약해야 함. 한도 하향 경쟁 확인
update public.system_settings set value = '{"daily_krw":50,"per_task_krw":150,"per_call_max_krw":100,"usd_krw_rate":1500}'
 where key = 'budget.limits';
set role service_role;
do $$
declare j jsonb; t uuid := current_setting('w2test.live_tick')::uuid;
begin
  j := public.svc_budget_dispatch(current_setting('w2test.res_d')::uuid, t, null, 25, 1000, 4000);
  if (j ->> 'status') <> 'released' then raise exception 'FAIL limit race: %', j; end if;
  j := public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.task_d')::uuid, 'execute', 10000, 4000);
  if (j ->> 'error') <> 'DAILY_LIMIT' then raise exception 'FAIL daily limit: %', j; end if;
  raise notice 'ok: lowered limit re-checked before call, daily limit';
end $$;
reset role;
update public.system_settings set value = '{"daily_krw":1000,"per_task_krw":150,"per_call_max_krw":100,"usd_krw_rate":1500}'
 where key = 'budget.limits';
set role service_role;
do $$
declare j jsonb; t uuid := current_setting('w2test.live_tick')::uuid;
begin
  j := public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.task_d')::uuid, 'execute', 10000, 4000);
  perform set_config('w2test.res_d2', j ->> 'reservation_id', false);
end $$;
reset role;
update public.system_settings set value = value || '{"mode":"mock"}' where key = 'automation.worker';
set role service_role;
do $$
declare j jsonb;
begin
  j := public.svc_budget_dispatch(current_setting('w2test.res_d2')::uuid, current_setting('w2test.live_tick')::uuid, null, 25, 1000, 4000);
  if (j ->> 'error') <> 'MODE_CHANGED' then raise exception 'FAIL mode race: %', j; end if;
  raise notice 'ok: switching off live mode blocks pending calls';
end $$;
reset role;
update public.system_settings set value = value || '{"mode":"live"}' where key = 'automation.worker';

-- 7-5) 비상 정지는 호출 직전에도 확인 · 만료 처리: 미호출 예약 = 해제, 호출 후 미정산 = 불확실
set role service_role;
do $$
declare j jsonb; k jsonb; t uuid := current_setting('w2test.live_tick')::uuid; task uuid := current_setting('w2test.task_e')::uuid;
begin
  j := public.svc_budget_reserve(t, 'claude-main', task, 'execute', 10000, 4000);
  perform set_config('w2test.res_e', j ->> 'reservation_id', false);
  k := public.svc_agent_call(current_setting('w2test.claude'), 'claim_task', jsonb_build_object('task_id', task, 'via', 'worker_live', 'tick_id', t));
  perform set_config('w2test.run_e', k -> 'result' ->> 'run_id', false);
  j := public.svc_budget_reserve(t, 'claude-main', current_setting('w2test.task_d')::uuid, 'execute', 10000, 4000);
  perform set_config('w2test.res_d3', j ->> 'reservation_id', false);
end $$;
reset role;
update public.system_settings set value = value || '{"emergency_stop":true}' where key = 'automation.worker';
set role service_role;
do $$ begin
  begin perform public.svc_budget_dispatch(current_setting('w2test.res_d3')::uuid, current_setting('w2test.live_tick')::uuid, null, 25, 1000, 4000);
    raise exception 'FAIL dispatch during emergency stop';
  exception when object_not_in_prerequisite_state then raise notice 'ok: emergency stop re-checked right before call'; end;
  begin perform public.svc_budget_reserve(current_setting('w2test.live_tick')::uuid, 'claude-main',
                                          current_setting('w2test.task_e')::uuid, 'execute', 100, 100);
    raise exception 'FAIL reserve during emergency stop';
  exception when object_not_in_prerequisite_state then raise notice 'ok: emergency stop blocks reservations'; end;
end $$;
reset role;
update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
set role service_role;
do $$ begin
  if not (public.svc_budget_dispatch(current_setting('w2test.res_e')::uuid, current_setting('w2test.live_tick')::uuid,
                                     current_setting('w2test.run_e')::uuid, 25, 1000, 4000) ->> 'ok')::boolean then
    raise exception 'FAIL dispatch e';
  end if;
end $$;
reset role;
-- 워커 중단 시뮬레이션: 호출 후 정산 전 멈춤(E), 예약만 하고 멈춤(D)
update public.budget_reservations set expires_at = now() - interval '1 second'
 where id in (current_setting('w2test.res_e')::uuid, current_setting('w2test.res_d3')::uuid);
update public.worker_ticks set lease_expires_at = now() - interval '1 second' where id = current_setting('w2test.live_tick')::uuid;
set role service_role;
do $$
declare j jsonb;
begin
  j := public.svc_worker_begin_tick('test');
  if not (j ->> 'started')::boolean then raise exception 'FAIL tick after expiry: %', j; end if;
  perform set_config('w2test.live_tick2', j ->> 'tick_id', false);
  if (select status from public.worker_ticks where id = current_setting('w2test.live_tick')::uuid) <> 'expired' then
    raise exception 'FAIL stale tick not expired';
  end if;
  if (select status from public.budget_reservations where id = current_setting('w2test.res_d3')::uuid) <> 'released'
     or exists (select 1 from public.api_usage where meta ->> 'reservation_id' = current_setting('w2test.res_d3')) then
    raise exception 'FAIL expired undispatched reservation must be released without usage';
  end if;
  if (select status from public.budget_reservations where id = current_setting('w2test.res_e')::uuid) <> 'uncertain'
     or not exists (select 1 from public.api_usage where meta ->> 'reservation_id' = current_setting('w2test.res_e') and is_estimated) then
    raise exception 'FAIL expired dispatched reservation must be uncertain';
  end if;
  -- 이전(만료) tick 의 늦은 정산은 거부되지 않고 멱등 처리(이미 불확실), 새 호출은 막힘
  if (public.svc_budget_settle(current_setting('w2test.res_e')::uuid, current_setting('w2test.live_tick')::uuid,
                               'committed', 10, 10) ->> 'status') <> 'uncertain' then raise exception 'FAIL late settle'; end if;
  update public.work_tasks set lock_expires_at = now() - interval '1 second' where id = current_setting('w2test.task_e')::uuid;
  if (public.svc_budget_reserve(current_setting('w2test.live_tick2')::uuid, 'claude-main', current_setting('w2test.task_e')::uuid,
                                'execute', 10000, 4000) ->> 'error') <> 'BILLING_UNCERTAIN' then
    raise exception 'FAIL crash after dispatch must block re-call';
  end if;
  begin perform public.svc_budget_reserve(current_setting('w2test.live_tick')::uuid, 'claude-main',
                                          current_setting('w2test.task_d')::uuid, 'execute', 100, 100);
    raise exception 'FAIL reserve with expired tick';
  exception when object_not_in_prerequisite_state then raise notice 'ok: expired tick fenced'; end;
  perform set_config('w2test.res9', current_setting('w2test.res_e'), false);
  raise notice 'ok: crash before dispatch = released, crash after dispatch = uncertain and blocks re-call';
end $$;
reset role;
update public.system_settings set value = value || '{"emergency_stop":false,"enabled":false,"mode":"mock"}' where key = 'automation.worker';
update public.worker_ticks set status = 'aborted', finished_at = now() where status = 'running';

-- 8) 대사(owner) · 현황 조회 권한
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
do $$ begin
  begin perform public.auto_reconcile_reservation(current_setting('w2test.res9')::uuid, 40, 'x'); raise exception 'FAIL admin reconcile';
  exception when insufficient_privilege then raise notice 'ok: only owner reconciles'; end;
  if (public.auto_get_status() -> 'reservations' ->> 'uncertain')::int <> 1 then raise exception 'FAIL uncertain count'; end if;
  if (public.auto_get_status() -> 'reservations' ->> 'unresolved')::int <> 1 then raise exception 'FAIL unresolved count'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_reconcile_reservation(current_setting('w2test.res9')::uuid, 40, '공급사 사용량 화면과 대사');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);  -- viewer
do $$
declare s jsonb := public.auto_get_status();
begin
  if s -> 'tokens' <> 'null'::jsonb then raise exception 'FAIL viewer sees tokens'; end if;
  if (s -> 'reservations' ->> 'uncertain')::int <> 0 or (s -> 'reservations' ->> 'unresolved')::int <> 0 then
    raise exception 'FAIL reconcile count';
  end if;
  -- 월 지출 = 실행 A 10.5 + 실행 B 12 + 검수 불확실 0(대사) + 검수 2회째 1.5 + 실행 E 불확실 40(대사)
  if (s -> 'spend' ->> 'month_krw')::numeric <> 10.5 + 12 + 0 + 1.5 + 40 then raise exception 'FAIL month spend: %', s -> 'spend'; end if;
  begin perform public.auto_set_emergency_stop(true, 'viewer'); raise exception 'FAIL viewer stop';
  exception when insufficient_privilege then raise notice 'ok: viewer cannot stop'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);  -- 미승인 사용자
do $$ begin
  begin perform public.auto_get_status(); raise exception 'FAIL stranger status';
  exception when insufficient_privilege then raise notice 'ok: unapproved user blocked'; end;
end $$;
reset role;

-- 9) 설정 검증
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare v integer;
begin
  select version into v from public.system_settings where key = 'automation.worker';
  begin perform public.update_setting('automation.worker', '{"enabled":false,"mode":"turbo","emergency_stop":false,"max_tasks_per_tick":1,"max_reviews_per_tick":1,"auto_review":true,"tick_interval_minutes":15,"call_timeout_seconds":25,"max_output_tokens":2000,"max_review_calls":2}', v, 't');
    raise exception 'FAIL invalid mode accepted';
  exception when invalid_parameter_value then raise notice 'ok: worker mode validated'; end;
  begin perform public.update_setting('automation.worker', '{"enabled":false,"mode":"mock","emergency_stop":false,"max_tasks_per_tick":1,"max_reviews_per_tick":1,"auto_review":true,"tick_interval_minutes":15,"call_timeout_seconds":600,"max_output_tokens":2000,"max_review_calls":2}', v, 't');
    raise exception 'FAIL long call timeout accepted';
  exception when invalid_parameter_value then raise notice 'ok: call timeout capped for synchronous worker'; end;
  select version into v from public.system_settings where key = 'budget.limits';
  begin perform public.update_setting('budget.limits', '{"daily_krw":"1000","per_task_krw":0,"per_call_max_krw":0,"usd_krw_rate":0}', v, 't');
    raise exception 'FAIL invalid budget accepted';
  exception when invalid_parameter_value then raise notice 'ok: budget limits validated'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);  -- admin 은 owner 설정 변경 불가
do $$
declare v integer;
begin
  select version into v from public.system_settings where key = 'automation.worker';
  begin perform public.update_setting('automation.worker', (select value from public.system_settings where key = 'automation.worker'), v, 't');
    raise exception 'FAIL admin changed owner setting';
  exception when insufficient_privilege then raise notice 'ok: worker setting is owner-only'; end;
end $$;
reset role;

-- 10) 감사 로그: 토큰 발급·폐기, 비상 정지, 예산 예약·정산·대사
do $$ begin
  if (select count(distinct action) from public.audit_logs
      where action in ('agent_token.issue', 'agent_token.revoke', 'worker.emergency_stop', 'worker.emergency_resume',
                       'budget.reserve', 'budget.settle', 'budget.reconcile', 'budget.reserve_denied',
                       'worker.tick_begin', 'agent.model_set', 'budget.dispatch', 'budget.dispatch_denied',
                       'budget.reservation_expired')) <> 13 then
    raise exception 'FAIL audit coverage';
  end if;
  raise notice 'ok: audit coverage';
end $$;

-- 정리: 테스트 데이터 삭제
delete from public.budget_reservations;
delete from public.api_usage;
delete from public.agent_api_requests;
delete from public.worker_ticks;
delete from public.agent_credentials;
delete from public.approvals where task_id in (select id from public.work_tasks where title in ('모의 작업', '운영 작업', '운영 B', '운영 C', '운영 D', '운영 E'));
delete from public.work_tasks where title in ('모의 작업', '운영 작업', '운영 B', '운영 C', '운영 D', '운영 E');
update public.ai_agents set default_model_id = null, is_enabled = false;
delete from public.ai_models where model_code like 'test-model-%';
select 'ALL AUTOMATION TESTS PASSED' as result;
