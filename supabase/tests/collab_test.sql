-- Phase 2-A 공동 협업 엔진 테스트 (로컬 PostgreSQL + local_supabase_stub.sql 전용, rls_test.sql 이후 실행)
-- GPT·Claude 의 Supabase 연동(MCP) 호출은 postgres(소유자) 세션으로, 관리자 화면 호출은 authenticated 로 흉내 낸다.
-- 모든 작업은 is_test = true 로 생성한다. 유료 API 호출 없음.
\set ON_ERROR_STOP 1

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-000000000001', 'owner@test.local'),
  ('00000000-0000-0000-0000-000000000003', 'stranger@test.local'),
  ('00000000-0000-0000-0000-000000000004', 'editor@test.local')
on conflict do nothing;
insert into public.admin_users (user_id, email, role, is_active) values
  ('00000000-0000-0000-0000-000000000001', 'owner@test.local', 'owner', true),
  ('00000000-0000-0000-0000-000000000004', 'editor@test.local', 'editor', true)
on conflict do nothing;

-- 0) 에이전트가 비활성(기본값)이면 프로토콜 호출 거부
do $$ begin
  begin
    perform public.agent_create_task('gpt-main', 'x', 'test_task', 'x', 'claude-main', 3, true);
    raise exception 'FAIL disabled agent created task';
  exception when insufficient_privilege then raise notice 'ok: disabled agent blocked';
  end;
end $$;

-- 1) 관리자: 에이전트 참여 허용 (editor 는 불가)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$ begin
  begin perform public.collab_set_agent_enabled('gpt-main', true); raise exception 'FAIL editor enabled agent';
  exception when insufficient_privilege then raise notice 'ok: editor cannot enable agent'; end;
  begin insert into public.work_tasks (title, task_type) values ('direct', 'x'); raise exception 'FAIL editor direct insert';
  exception when insufficient_privilege then raise notice 'ok: direct task insert blocked'; end;
  begin perform public.agent_create_task('gpt-main', 'x', 'test_task', 'x'); raise exception 'FAIL browser called agent fn';
  exception when insufficient_privilege then raise notice 'ok: browser cannot call agent_* functions'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare j jsonb;
begin
  perform public.collab_set_agent_enabled('gpt-main', true);
  perform public.collab_set_agent_enabled('claude-main', true);
  -- 참여 허용만으로 "실행 중"으로 표시되지 않아야 함 (heartbeat 전에는 offline)
  if (select status from public.ai_agents where code = 'claude-main') <> 'offline' then
    raise exception 'FAIL enabling agent changed status to %', (select status from public.ai_agents where code = 'claude-main');
  end if;
  raise notice 'ok: agents enabled (status stays offline until heartbeat)';
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);

-- 2) GPT: 작업 등록 (MCP = postgres 세션) + 멱등성
do $$
declare j jsonb; j2 jsonb;
begin
  perform public.agent_heartbeat('gpt-main', 'idle');
  j := public.agent_create_task('gpt-main', '[TEST] 협업 왕복 테스트', 'collab_smoke_test',
         'Claude 는 이 작업을 읽고 "확인했습니다" 결과를 등록하세요.', 'claude-main', 2, true, null, 'smoke-001');
  if not (j ->> 'created')::boolean or j ->> 'status' <> 'assigned' then raise exception 'FAIL create %', j; end if;
  j2 := public.agent_create_task('gpt-main', '[TEST] 협업 왕복 테스트', 'collab_smoke_test', '중복', 'claude-main', 2, true, null, 'smoke-001');
  if (j2 ->> 'created')::boolean or j2 ->> 'task_id' <> j ->> 'task_id' then raise exception 'FAIL idempotency %', j2; end if;
  if (select count(*) from public.task_runs where task_id = (j ->> 'task_id')::uuid) <> 0 then
    raise exception 'FAIL registration created a run';
  end if;
  begin perform public.agent_create_task('gpt-main', 'x', 'Bad Type', 'x'); raise exception 'FAIL task_type';
  exception when invalid_parameter_value then raise notice 'ok: invalid task_type rejected'; end;
  perform set_config('test.task1', j ->> 'task_id', false);
  raise notice 'ok: GPT registered task (no run yet), idempotent';
end $$;

-- 3) Claude: 받은 작업 확인 → 실행 시작(claim) → 중복 실행 차단
do $$
declare
  v_task uuid := current_setting('test.task1')::uuid;
  j jsonb; c jsonb;
begin
  perform public.agent_heartbeat('claude-main', 'idle');
  j := public.agent_inbox('claude-main');
  if not exists (select 1 from jsonb_array_elements(j -> 'to_execute') e where (e ->> 'id')::uuid = v_task) then
    raise exception 'FAIL inbox missing task: %', j;
  end if;
  begin perform public.agent_claim_task('gpt-main', v_task); raise exception 'FAIL other agent claimed';
  exception when insufficient_privilege then raise notice 'ok: non-assignee claim blocked'; end;
  c := public.agent_claim_task('claude-main', v_task, 'supabase_mcp', 'local-test');
  if (c ->> 'attempt_no')::int <> 1 then raise exception 'FAIL attempt %', c; end if;
  perform set_config('test.run1', c ->> 'run_id', false);
  begin perform public.agent_claim_task('claude-main', v_task); raise exception 'FAIL duplicate claim';
  exception when lock_not_available then raise notice 'ok: duplicate execution blocked'; end;
  begin
    insert into public.task_runs (task_id, agent_id, attempt_no, status)
    select v_task, id, 9, 'running' from public.ai_agents where code = 'claude-main';
    raise exception 'FAIL second running run inserted';
  exception when unique_violation then raise notice 'ok: one running run per task (unique index)'; end;
  if (select status from public.work_tasks where id = v_task) <> 'in_progress' then raise exception 'FAIL status'; end if;
  raise notice 'ok: Claude claimed task';
end $$;

-- 4) Claude ↔ GPT 질문/답변, 진행률, 비용 기록, 결과 제출
do $$
declare
  v_task uuid := current_setting('test.task1')::uuid;
  v_run uuid := current_setting('test.run1')::uuid;
  q jsonb; r jsonb;
begin
  q := public.agent_post_message('claude-main', v_task, 'question', '결과 형식은 텍스트면 됩니까?', 'gpt-main');
  begin perform public.agent_post_message('gpt-main', v_task, 'answer', '네', 'claude-main', null); raise exception 'FAIL answer without question';
  exception when invalid_parameter_value then raise notice 'ok: answer requires question'; end;
  if jsonb_array_length(public.agent_inbox('gpt-main') -> 'open_questions') < 1 then raise exception 'FAIL open question not in GPT inbox'; end if;
  perform public.agent_post_message('gpt-main', v_task, 'answer', '네, 텍스트로 충분합니다.', 'claude-main', (q ->> 'message_id')::uuid);
  if jsonb_array_length(public.agent_inbox('gpt-main') -> 'open_questions') <> 0 then raise exception 'FAIL question still open'; end if;
  perform public.agent_update_progress('claude-main', v_run, 50, '절반 완료');
  begin perform public.agent_update_progress('gpt-main', v_run, 60); raise exception 'FAIL other agent progress';
  exception when insufficient_privilege then raise notice 'ok: run belongs to claude only'; end;
  perform public.agent_record_usage('claude-main', v_run, 'anthropic', null, 0, 0, 'tokens', 0, 0, true, '테스트: 유료 호출 없음');
  begin perform public.agent_submit_result('claude-main', v_run, '완료', '{}'::jsonb, 'done'); raise exception 'FAIL done without approval';
  exception when invalid_parameter_value or object_not_in_prerequisite_state then raise notice 'ok: done blocked when approval required'; end;
  r := public.agent_submit_result('claude-main', v_run, '확인했습니다', '{"text":"확인했습니다"}'::jsonb, 'review');
  if (select status from public.work_tasks where id = v_task) <> 'review' then raise exception 'FAIL status after result'; end if;
  if (select status from public.task_runs where id = v_run) <> 'succeeded' then raise exception 'FAIL run status'; end if;
  begin perform public.agent_submit_result('claude-main', v_run, '두번째', '{}'::jsonb, 'review'); raise exception 'FAIL resubmit';
  exception when others then raise notice 'ok: finished run cannot submit again (%)', sqlstate; end;
  raise notice 'ok: Q&A, progress, usage, result';
end $$;

-- 5) GPT: 결과 확인 → 검수 (자기 검수 금지)
do $$
declare
  v_task uuid := current_setting('test.task1')::uuid;
  t jsonb;
begin
  t := public.agent_get_task('gpt-main', v_task);
  if t -> 'task' -> 'output' ->> 'text' <> '확인했습니다' then raise exception 'FAIL GPT cannot read result: %', t -> 'task'; end if;
  if jsonb_array_length(t -> 'runs') <> 1 then raise exception 'FAIL runs in detail'; end if;
  if not exists (select 1 from jsonb_array_elements(public.agent_inbox('gpt-main') -> 'to_review') e where (e ->> 'id')::uuid = v_task) then
    raise exception 'FAIL task not in GPT review inbox';
  end if;
  begin perform public.agent_submit_review('claude-main', v_task, 100, true, '셀프'); raise exception 'FAIL self review';
  exception when insufficient_privilege then raise notice 'ok: self-review blocked'; end;
  perform public.agent_submit_review('gpt-main', v_task, 92, true, '요청 사항 충족', '{"accuracy":95}'::jsonb);
  if (select status from public.work_tasks where id = v_task) <> 'awaiting_approval' then raise exception 'FAIL not awaiting approval'; end if;
  if (select count(*) from public.approvals where task_id = v_task and status = 'pending') <> 1 then raise exception 'FAIL approval row'; end if;
  if (select count(*) from public.quality_reviews where task_id = v_task) <> 1 then raise exception 'FAIL quality review row'; end if;
  raise notice 'ok: GPT read result and reviewed';
end $$;

-- 6) 관리자 화면: 같은 기록 조회, 테스트 작업은 운영 지표에서 제외, 승인 권한
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$ begin
  begin perform public.collab_decide_approval(current_setting('test.task1')::uuid, 'approved'); raise exception 'FAIL editor approved';
  exception when insufficient_privilege then raise notice 'ok: editor cannot approve'; end;
  begin update public.approvals set status = 'approved'; raise exception 'FAIL editor direct approval update';
  exception when insufficient_privilege then raise notice 'ok: direct approval update blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare
  v_task uuid := current_setting('test.task1')::uuid;
  l jsonb; s jsonb; d jsonb; o jsonb;
begin
  l := public.collab_list_tasks(true);
  if not exists (select 1 from jsonb_array_elements(l) e where (e ->> 'id')::uuid = v_task and (e ->> 'is_test')::boolean) then
    raise exception 'FAIL list missing test task';
  end if;
  if jsonb_array_length(public.collab_list_tasks(false)) <> 0 then raise exception 'FAIL test task in production list'; end if;
  s := public.collab_summary(false);
  if (s -> 'by_status' ->> 'awaiting_approval')::int <> 0 then raise exception 'FAIL test counted in prod summary'; end if;
  s := public.collab_summary(true);
  if (s -> 'by_status' ->> 'awaiting_approval')::int <> 1 then raise exception 'FAIL summary with test %', s -> 'by_status'; end if;
  d := public.collab_get_task(v_task);
  if jsonb_array_length(d -> 'messages') < 5 then raise exception 'FAIL messages %', jsonb_array_length(d -> 'messages'); end if;
  if jsonb_array_length(d -> 'reviews') <> 1 or jsonb_array_length(d -> 'approvals') <> 1 then raise exception 'FAIL reviews/approvals'; end if;
  o := public.get_dashboard_overview(now() - interval '1 day', now() + interval '1 hour', 'day');
  if (o -> 'task_status' ->> 'awaiting_approval')::int <> 0 or (o ->> 'pending_approvals')::int <> 0
     or (o -> 'run_summary' ->> 'total')::int <> 0 then
    raise exception 'FAIL dashboard counts test data: %', o -> 'task_status';
  end if;
  begin perform public.collab_decide_approval(v_task, 'rejected'); raise exception 'FAIL reject without comment';
  exception when invalid_parameter_value then raise notice 'ok: reject requires comment'; end;
  perform public.collab_decide_approval(v_task, 'approved', '확인', 5);
  if (select status from public.work_tasks where id = v_task) <> 'done' then raise exception 'FAIL not done'; end if;
  raise notice 'ok: admin sees same records, test data excluded from dashboard, approved';
end $$;

-- 7) 미승인 사용자 / anon 차단
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  begin perform public.collab_list_tasks(true); raise exception 'FAIL stranger list';
  exception when insufficient_privilege then raise notice 'ok: stranger list blocked'; end;
  begin perform public.collab_create_task('x', 'test_task', 'x'); raise exception 'FAIL stranger create';
  exception when insufficient_privilege then raise notice 'ok: stranger create blocked'; end;
  begin perform public.collab_get_task(current_setting('test.task1')::uuid); raise exception 'FAIL stranger detail';
  exception when insufficient_privilege then raise notice 'ok: stranger detail blocked'; end;
  if (select count(*) from public.work_tasks) <> 0 or (select count(*) from public.task_messages) <> 0 then
    raise exception 'FAIL stranger sees tasks';
  end if;
end $$;
reset role;
set role anon;
do $$ begin
  begin perform public.collab_list_tasks(true); raise exception 'FAIL anon list';
  exception when insufficient_privilege then raise notice 'ok: anon blocked'; end;
  begin perform public.agent_inbox('claude-main'); raise exception 'FAIL anon agent fn';
  exception when insufficient_privilege then raise notice 'ok: anon agent fn blocked'; end;
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);

-- 8) 잠금 만료(lease) → timeout 기록 후 재실행, 실패/재시도, 검수 반려 반복 방지
do $$
declare
  t2 uuid; t3 uuid; c jsonb; c2 jsonb; s text;
begin
  t2 := (public.agent_create_task('gpt-main', '[TEST] 잠금 만료', 'collab_smoke_test', 'x', 'claude-main', 3, true) ->> 'task_id')::uuid;
  c := public.agent_claim_task('claude-main', t2);
  update public.work_tasks set lock_expires_at = now() - interval '1 minute' where id = t2;
  c2 := public.agent_claim_task('claude-main', t2);
  if (c2 ->> 'attempt_no')::int <> 2 then raise exception 'FAIL reclaim attempt %', c2; end if;
  if (select status from public.task_runs where id = (c ->> 'run_id')::uuid) <> 'timeout' then raise exception 'FAIL stale run not timed out'; end if;
  -- 재시도 불가 실패 → failed → 관리자 재시도
  perform public.agent_fail_run('claude-main', (c2 ->> 'run_id')::uuid, 'TEST_ERROR', '테스트 실패', false);
  if (select status from public.work_tasks where id = t2) <> 'failed' then raise exception 'FAIL not failed'; end if;
  perform set_config('test.task2', t2::text, false);

  -- 검수 반려 반복: max_attempts 1 → 반려 시 on_hold (AI 간 무한 반복 방지)
  t3 := (public.agent_create_task('gpt-main', '[TEST] 반려', 'collab_smoke_test', 'x', 'claude-main', 3, true) ->> 'task_id')::uuid;
  update public.work_tasks set max_attempts = 1 where id = t3;
  c := public.agent_claim_task('claude-main', t3);
  perform public.agent_submit_result('claude-main', (c ->> 'run_id')::uuid, '초안', '{"text":"초안"}'::jsonb, 'review');
  perform public.agent_submit_review('gpt-main', t3, 40, false, '기준 미달');
  select status into s from public.work_tasks where id = t3;
  if s <> 'on_hold' then raise exception 'FAIL review loop not held: %', s; end if;
  perform set_config('test.task3', t3::text, false);
  raise notice 'ok: lease expiry, non-retryable failure, review loop held';
end $$;

set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare j jsonb;
begin
  j := public.collab_retry_task(current_setting('test.task2')::uuid, '재시도 테스트');
  if j ->> 'status' <> 'assigned' then raise exception 'FAIL retry %', j; end if;
  j := public.collab_set_hold(current_setting('test.task3')::uuid, false, '재개');
  if j ->> 'status' <> 'assigned' then raise exception 'FAIL resume %', j; end if;
  if (select max_attempts from public.work_tasks where id = current_setting('test.task3')::uuid) < 2 then raise exception 'FAIL resume attempts'; end if;
  j := public.collab_update_task(current_setting('test.task3')::uuid, 1, 'gpt-main', false, '담당 변경 테스트');
  if not (j ->> 'changed')::boolean then raise exception 'FAIL update'; end if;
  j := public.collab_set_hold(current_setting('test.task2')::uuid, true, '보류 테스트');
  if j ->> 'status' <> 'on_hold' then raise exception 'FAIL hold'; end if;
  j := public.collab_cancel_task(current_setting('test.task2')::uuid, '취소 테스트');
  j := public.collab_create_task('[TEST] 관리자 등록', 'admin_test', '관리자가 등록한 지시', 'claude-main', 3, true);
  if j ->> 'status' <> 'assigned' then raise exception 'FAIL admin create'; end if;
  perform public.collab_post_message((j ->> 'task_id')::uuid, 'instruction', '추가 지시', 'claude-main');
  -- 설정 값 검증
  begin perform public.update_setting('quality.criteria',
          '{"pass_score":85,"weights":{"a":50,"b":10},"require_admin_approval":true}'::jsonb,
          (select version from public.system_settings where key = 'quality.criteria'), 't');
    raise exception 'FAIL weights sum';
  exception when invalid_parameter_value then raise notice 'ok: weights must sum to 100'; end;
  begin perform public.update_setting('collab.policy',
          '{"lease_minutes":1,"default_max_attempts":3,"default_requires_approval":true,"allow_agent_task_creation":true}'::jsonb,
          (select version from public.system_settings where key = 'collab.policy'), 't');
    raise exception 'FAIL lease range';
  exception when invalid_parameter_value then raise notice 'ok: collab.policy validated'; end;
  -- 비활성 계정도 자신의 상태(비활성)를 확인할 수 있어야 함 (get_my_admin_profile invoker 전환 후)
  if public.get_my_admin_profile() ->> 'role' <> 'owner' then raise exception 'FAIL profile'; end if;
  perform public.collab_set_agent_enabled('gpt-main', false);
  raise notice 'ok: admin retry/resume/update/hold/cancel/create/message, settings validation';
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);

-- 9) 비활성화된 에이전트는 즉시 차단, 감사 로그 확인
do $$ begin
  begin perform public.agent_inbox('gpt-main'); raise exception 'FAIL disabled agent inbox';
  exception when insufficient_privilege then raise notice 'ok: disabled agent blocked'; end;
  if (select count(*) from public.audit_logs where action like 'collab.%' and actor_type = 'agent') < 5 then
    raise exception 'FAIL agent audit logs';
  end if;
  if (select count(*) from public.audit_logs where action like 'collab.%' and actor_type = 'user') < 5 then
    raise exception 'FAIL user audit logs';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'agent\_%'
               and has_function_privilege('authenticated', p.oid, 'execute')) then
    raise exception 'FAIL authenticated can execute agent_*';
  end if;
  raise notice 'ok: audit logs for agents and admins, agent_* not executable from browser';
end $$;

select 'ALL COLLAB TESTS PASSED' as result;
