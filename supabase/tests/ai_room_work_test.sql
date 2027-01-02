-- 단톡방 결론 → 글 제작(20261231170000). room_production_test 이후 실행. 실제 호출 없음(예산 예약 행만 만든다)
\set ON_ERROR_STOP 1
do $$ declare r text; f text; begin
  foreach f in array array['public.room_work_start(uuid,int,jsonb)', 'public.room_work_options()', 'public.room_work_list(uuid)'] loop
    if has_function_privilege('anon', f, 'execute') then raise exception 'FAIL anon can execute %', f; end if;
  end loop;
  foreach f in array array['private.room_work_block_reason(uuid,int)', 'private.room_work_stats(text,text)', 'private.room_work_pick(text)'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(r, f, 'execute') then raise exception 'FAIL % can execute %', r, f; end if;
    end loop;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(r, 'public.ai_room_works', 'insert,update,delete') then raise exception 'FAIL % writes works', r; end if;
  end loop;
  if has_table_privilege('anon', 'public.ai_room_works', 'select') then raise exception 'FAIL anon reads works'; end if;
  if exists (select 1 from private.room_work_types() where not private.auto_worker_task_type_ok(task_type)) then raise exception 'FAIL type the worker cannot do'; end if;
end $$;

create temp table keep as select key, value from public.system_settings where key in ('automation.ai_room', 'automation.ai_room_work', 'automation.worker', 'automation.schedule', 'automation.agent_api', 'budget.limits', 'budget.monthly_krw');
create temp table keep_agents as select id, default_model_id, is_enabled from public.ai_agents;
create temp table keep_tasks as select id from public.work_tasks;
do $$ declare b text; begin
  if (select value ->> 'enabled' || min_role::text from public.system_settings where key = 'automation.ai_room_work') <> 'falseowner' then raise exception 'FAIL not off by default'; end if;
  foreach b in array array['{}', '{"enabled":true}', '[]'] loop
    begin update public.system_settings set value = b::jsonb where key = 'automation.ai_room_work'; raise exception 'FAIL setting %', b; exception when invalid_parameter_value then null; end;
  end loop;
  foreach b in array array['{"enabled":"true"}', '{"assignment":"auto"}', '{"max_attempts":4}', '{"max_attempts":"3"}', '{"x":1}', '{"agents":{"analysis":"gpt-main"}}',
    '{"agents":{"analysis":"nobody","strategy":"gpt-main","long_form":"gpt-main","revise":"gpt-main"}}',
    '{"agents":{"analysis":null,"strategy":"gpt-main","long_form":"gpt-main","revise":"gpt-main"}}'] loop
    begin update public.system_settings set value = value || b::jsonb where key = 'automation.ai_room_work'; raise exception 'FAIL setting %', b; exception when invalid_parameter_value then null; end;
  end loop;
end $$;

insert into public.ai_models (platform_id, model_code, display_name, modality, pricing, is_enabled)
  select id, 'work-test', 'x', 'text', '{"input_usd":2,"output_usd":10}', true from public.ai_platforms where code in ('openai', 'anthropic', 'google');
update public.ai_agents a set default_model_id = m.id, is_enabled = a.code <> 'gemini-main' from public.ai_models m
 where m.platform_id = a.platform_id and m.model_code = 'work-test' and a.code in ('gpt-main', 'claude-main', 'gemini-main');
insert into public.agent_credentials (agent_id, label, token_prefix, token_hash, expires_at)
  select id, 'room-work-test', 'w2a_test', private.auto_token_hash('room-work-' || code), now() + interval '1 day' from public.ai_agents where code in ('gpt-main', 'claude-main', 'gemini-main');
create function pg_temp.cfg(k text, v jsonb) returns void language sql as $$ update public.system_settings set value = value || v where key = k $$;
select pg_temp.cfg('automation.worker', '{"emergency_stop":false,"enabled":true}'), pg_temp.cfg('automation.schedule', '{"enabled":true}'), pg_temp.cfg('automation.agent_api', '{"require_verified_identity":false}'),
  pg_temp.cfg('budget.limits', '{"daily_krw":100000,"per_task_krw":500,"per_call_max_krw":220,"usd_krw_rate":1500}'),
  pg_temp.cfg('budget.monthly_krw', '{"total":1000000,"by_platform":{"openai":1000000,"anthropic":1000000,"google":1000000}}'),
  pg_temp.cfg('automation.ai_room', '{"enabled":true,"monthly_krw":100000,"per_meeting_krw":1000,"max_output_tokens":1000}');
create function pg_temp.as_editor() returns void language sql as $$ select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false) $$;
create function pg_temp.start(v uuid, w jsonb, r int default 1) returns int language sql as $$ select public.room_work_start(v, r, w) $$;
-- 정해진 이유로 거부되고 아무것도 남지 않아야 한다
create function pg_temp.blocked(v uuid, w jsonb, code text, r int default 1) returns void language plpgsql as $$
declare n int := (select count(*) from public.work_tasks); begin
  begin perform public.room_work_start(v, r, w); raise exception 'FAIL accepted, expected %', code; exception when object_not_in_prerequisite_state then
    if sqlerrm <> 'room work blocked: ' || code then raise exception 'FAIL expected % got %', code, sqlerrm; end if; end;
  if (select count(*) from public.work_tasks) <> n then raise exception 'FAIL rejected request left a task'; end if;
end $$;
-- 회의를 p_until 번째 발언까지 실제 경로(예약 → 정산 → 기록)로 진행한다
create function pg_temp.meet(v uuid, p_until int default 4, p_conclusion text default '표지는 질문형, 본문은 3단계') returns uuid language plpgsql as $$
declare
  l uuid := (public.svc_room_begin(v) ->> 'lease')::uuid;
  j jsonb; t int; ok boolean;
  s text[] := array['gpt', 'gemini', 'claude', 'gpt', null]; k text[] := array['plan', 'critique', 'improve', 'conclusion'];
begin
  for t in 1 + (select turn from public.ai_rooms where id = v) .. p_until loop
    j := public.svc_room_reserve(v, l, t, s[t], 1000);
    if not (j ->> 'ok')::boolean then raise exception 'FAIL reserve %', j; end if;
    perform public.svc_room_settle((j ->> 'reservation_id')::uuid, 'committed', 100, 100, null, null);
    ok := public.svc_room_say(v, l, t, s[t], k[t], case when t = 4 then p_conclusion else '의견 ' || t end, s[t + 1]);
    if not ok then raise exception 'FAIL say %', t; end if;
  end loop;
  return l;
end $$;
create function pg_temp.w(v uuid, r int, t text) returns text language sql as $$
  select concat_ws('/', agent_code, picked_by) from public.ai_room_works where room_id = v and round = r and work_type = t $$;
create function pg_temp.kick() returns text language sql as $$ select public.svc_sched_kick('work-kick', 'production', true, true) ->> 'reason' $$;

-- 1) 거부 ------------------------------------------------------------------
select pg_temp.as_editor();
do $$ declare v uuid; l uuid; j jsonb; x record; one jsonb := '[{"type":"long_form"}]'; begin
  v := public.room_send('안건', true);
  perform pg_temp.blocked(v, one, 'NOT_LATEST');                       -- 회의가 아직 안 끝남
  perform pg_temp.meet(v);
  if exists (select 1 from public.ai_room_works) then raise exception 'FAIL meeting alone registered work'; end if;
  perform pg_temp.blocked(v, one, 'WORK_DISABLED');
  perform pg_temp.cfg('automation.ai_room_work', '{"enabled":true}');
  for x in select * from (values ('[]'), ('{}'), (null), ('[{"type":"analysis"},{"type":"strategy"},{"type":"long_form"},{"type":"revise"}]')) t(w) loop
    begin perform pg_temp.start(v, x.w::jsonb); raise exception 'FAIL works %', x.w; exception when invalid_parameter_value then null; end;
  end loop;
  for x in select * from (values ('image'), ('video'), ('publish'), ('sns_copy'), (null)) t(w) loop
    begin perform pg_temp.start(v, one || jsonb_build_array(jsonb_build_object('type', x.w))); raise exception 'FAIL accepted %', x.w; exception when feature_not_supported then null; end;
  end loop;
  begin perform pg_temp.start(gen_random_uuid(), one); raise exception 'FAIL no room'; exception when no_data_found then null; end;
  perform pg_temp.blocked(v, one || one, 'ALREADY');
  perform pg_temp.blocked(v, '[{"type":"strategy"}]', 'AGENT_DISABLED');
  perform pg_temp.blocked(v, '[{"type":"long_form","agent":"someone"}]', 'UNKNOWN_AGENT');
  update public.ai_agents set is_enabled = false where code = 'gpt-main';
  perform pg_temp.blocked(v, one, 'NO_REVIEWER');
  update public.ai_agents set is_enabled = true where code = 'gpt-main';
  if exists (select 1 from public.ai_room_works) then raise exception 'FAIL rejected request left data'; end if;

  -- 중지·실패·과금 불확실·민감정보·모의
  v := public.room_send('중지', true); perform pg_temp.meet(v, 2); perform public.room_stop(v); perform pg_temp.blocked(v, one, 'NOT_LATEST');
  v := public.room_send('실패', true); l := pg_temp.meet(v, 2); perform public.svc_room_fail(v, l, 'TURN_FAILED'); perform pg_temp.blocked(v, one, 'NOT_LATEST');
  v := public.room_send('불확실', true); l := (public.svc_room_begin(v) ->> 'lease')::uuid;
  j := public.svc_room_reserve(v, l, 1, 'gpt', 1000); perform public.svc_room_settle((j ->> 'reservation_id')::uuid, 'uncertain', null, null, null, 'TIMEOUT');
  perform public.svc_room_fail(v, l, 'TIMEOUT'); perform pg_temp.meet(v);
  perform pg_temp.blocked(v, one, 'BILLING_UNCERTAIN');
  update public.budget_reservations set reconciled_at = now() where id = (j ->> 'reservation_id')::uuid;
  if private.room_work_block_reason(v, 1) is not null then raise exception 'FAIL still blocked after reconcile'; end if;
  update public.budget_reservations set status = 'released' where result_ref = format('room:%s:1', v) and request_key like '%:4:%';
  perform pg_temp.blocked(v, one, 'MEETING_INCOMPLETE');                -- 정산되지 않은 발언이 있음
  v := public.room_send('민감', true); perform pg_temp.meet(v, 4, '010-1234-5678 로 연락'); perform pg_temp.blocked(v, one, 'SENSITIVE');
  update public.ai_room_messages set is_mock = true where room_id = v and turn = 2; perform pg_temp.blocked(v, one, 'MEETING_INCOMPLETE');
  perform set_config('test.room', v::text, false);
end $$;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a5', false);
do $$ begin
  begin perform public.room_work_start(current_setting('test.room')::uuid, 1, '[{"type":"long_form"}]'); raise exception 'FAIL viewer started'; exception when insufficient_privilege then null; end;
  if not (public.room_work_options() ->> 'enabled')::boolean then raise exception 'FAIL viewer options'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  begin perform public.room_work_options(); raise exception 'FAIL stranger options'; exception when insufficient_privilege then null; end;
end $$;
reset role;

-- 2) OK 하면 유형마다 1건. 한 방에서 주제를 바꾸면 이미 만든 주제는 섞이지 않는다 ------------
select pg_temp.as_editor();
do $$ declare v uuid; t public.work_tasks; n int := (select count(*) from public.work_tasks); begin
  v := public.room_send('1월 스케일링 안내', true); perform pg_temp.meet(v);
  perform public.room_send('더 짧게', true, v); perform pg_temp.meet(v);
  perform pg_temp.blocked(v, '[{"type":"long_form"}]', 'NOT_LATEST');  -- 지난 회차
  if pg_temp.kick() <> 'NO_WORK' then raise exception 'FAIL kick precondition'; end if;
  if pg_temp.start(v, '[{"type":"long_form"},{"type":"analysis","agent":"gpt-main"}]', 2) <> 2 then raise exception 'FAIL start'; end if;
  if (select count(*) from public.work_tasks) <> n + 2 then raise exception 'FAIL task count'; end if;
  select * into t from public.work_tasks where idempotency_key = format('room:%s:2:long_form', v);
  if t.status <> 'assigned' or t.task_type <> 'write' or not t.requires_approval or t.is_test or t.max_attempts <> 3
     or t.assigned_agent_id <> (select id from public.ai_agents where code = 'claude-main') or t.created_by <> '00000000-0000-0000-0000-000000000004'
     or t.input ->> 'instruction' not like E'%- 1월 스케일링 안내\n- 더 짧게%표지는 질문형%' or t.input ->> 'room_id' <> v::text then raise exception 'FAIL task %', t; end if;
  if pg_temp.w(v, 2, 'long_form') <> 'claude-main/default' or pg_temp.w(v, 2, 'analysis') <> 'gpt-main/user' then raise exception 'FAIL pick'; end if;
  perform pg_temp.blocked(v, '[{"type":"revise"},{"type":"long_form"}]', 'ALREADY', 2);   -- 하나라도 겹치면 전부 거부
  if pg_temp.kick() is not null then raise exception 'FAIL kick ignores room work'; end if;            -- 정기 차례를 기다리지 않는다
  delete from public.schedule_runs where deploy_id = 'work-kick';
  perform set_config('test.room', v::text, false); perform set_config('test.task', t.id::text, false);
  perform public.room_send('송년 인사', true, v); perform pg_temp.meet(v); perform pg_temp.start(v, '[{"type":"long_form"}]', 3);
  if (select input ->> 'instruction' from public.work_tasks where idempotency_key = format('room:%s:3:long_form', v)) like '%스케일링%' then raise exception 'FAIL topic mixed'; end if;
end $$;

-- 3) 검수: 자기 검수 금지(담당을 바꿔도) → 재작업 → 승인 대기, 방에서 추적 --------------
update public.ai_agents set is_enabled = true where code = 'gemini-main';
do $$ declare v_task uuid := current_setting('test.task')::uuid; v_run uuid; j jsonb; begin
  v_run := (public.agent_claim_task('claude-main', v_task) ->> 'run_id')::uuid;
  perform public.agent_submit_result('claude-main', v_run, '초안', '{"text":"초안 본문"}', 'review');
  begin perform public.agent_submit_review('claude-main', v_task, 90, true, '좋음'); raise exception 'FAIL self review'; exception when insufficient_privilege then null; end;
  update public.work_tasks set assigned_agent_id = (select id from public.ai_agents where code = 'gpt-main') where id = v_task;
  begin perform public.agent_submit_review('claude-main', v_task, 90, true, '좋음'); raise exception 'FAIL self review after reassign'; exception when insufficient_privilege then null; end;
  update public.work_tasks set assigned_agent_id = (select id from public.ai_agents where code = 'claude-main') where id = v_task;
  if public.agent_submit_review('gpt-main', v_task, 50, false, '근거 부족') ->> 'status' <> 'assigned' then raise exception 'FAIL rework'; end if;
  v_run := (public.agent_claim_task('claude-main', v_task) ->> 'run_id')::uuid;
  perform public.agent_submit_result('claude-main', v_run, '수정', '{"text":"수정 본문"}', 'review');
  if public.agent_submit_review('gemini-main', v_task, 90, true, '좋음') ->> 'status' <> 'awaiting_approval' then raise exception 'FAIL approval gate'; end if;
end $$;
set role authenticated;
do $$ declare j jsonb; begin
  j := public.room_work_list(current_setting('test.room')::uuid);
  if jsonb_array_length(j) <> 3 or not exists (select 1 from jsonb_array_elements(j) x where x ->> 'type' = 'long_form' and x ->> 'round' = '2'
     and x ->> 'task_status' = 'awaiting_approval' and x ->> 'text' = '수정 본문' and x -> 'review' ->> 'agent' is not null) then raise exception 'FAIL list %', j; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  if public.room_work_list(current_setting('test.room')::uuid) <> '[]' or exists (select 1 from public.ai_room_works) then raise exception 'FAIL stranger reads works'; end if;
end $$;
reset role;

-- 4) 성과 배정: 표본이 충분하고 차이가 분명할 때만 바꾼다 --------------------------
do $$ declare a record; i int; v_task uuid; v_room uuid := current_setting('test.room')::uuid; begin
  perform pg_temp.cfg('automation.ai_room_work', (select jsonb_build_object('assignment', 'performance', 'agents', value -> 'agents' || '{"strategy":"gpt-main"}') from public.system_settings where key = 'automation.ai_room_work'));
  if (select agent_code || picked_by from private.room_work_pick('strategy')) <> 'gpt-maindefault' then raise exception 'FAIL no samples'; end if;
  for a in select g.id, g.code, (case g.code when 'gpt-main' then 80 else 86 end) score, (select r.id from public.ai_agents r where r.code = 'gemini-main') reviewer
             from public.ai_agents g where g.code in ('gpt-main', 'claude-main') loop
    for i in 1..5 loop
      if a.code = 'gpt-main' and i = 5 and (select picked_by from private.room_work_pick('strategy')) <> 'default' then raise exception 'FAIL switched early'; end if;
      insert into public.work_tasks (title, task_type, assigned_agent_id) values ('표본', 'copywriting', a.id) returning id into v_task;
      insert into public.task_runs (task_id, agent_id, attempt_no, status, finished_at) values (v_task, a.id, 1, 'succeeded', now() - interval '1 minute');
      insert into public.quality_reviews (task_id, reviewer_type, reviewer_agent_id, total_score, passed) values (v_task, 'agent', a.reviewer, a.score, true);
      insert into public.ai_room_works (room_id, round, work_type, agent_code, picked_by, task_id, requested_by)
      values (v_room, 100 + i + a.score, 'strategy', a.code, 'user', v_task, '00000000-0000-0000-0000-000000000004');
    end loop;
  end loop;
  if (select agent_code || picked_by from private.room_work_pick('strategy')) <> 'claude-mainperformance' then raise exception 'FAIL performance pick'; end if;
  update public.ai_agents set is_enabled = false where code = 'claude-main';
  if (select agent_code from private.room_work_pick('strategy')) <> 'gpt-main' then raise exception 'FAIL picked disabled agent'; end if;
  update public.ai_agents set is_enabled = true where code = 'claude-main';
  perform pg_temp.cfg('automation.ai_room_work', '{"assignment":"fixed"}');
  if (select agent_code || picked_by from private.room_work_pick('strategy')) <> 'gpt-maindefault' then raise exception 'FAIL fixed'; end if;
end $$;

select set_config('request.jwt.claim.sub', '', false);
delete from public.ai_rooms where true;
delete from public.budget_reservations where result_ref like 'room:%';
delete from public.api_usage where model_id in (select id from public.ai_models where model_code = 'work-test');
delete from public.approvals where task_id not in (select id from keep_tasks);
delete from public.work_tasks where id not in (select id from keep_tasks);
delete from public.agent_credentials where label = 'room-work-test';
update public.ai_agents a set default_model_id = k.default_model_id, is_enabled = k.is_enabled from keep_agents k where k.id = a.id;
delete from public.ai_models where model_code = 'work-test';
update public.system_settings s set value = k.value from keep k where k.key = s.key;
do $$ begin raise notice 'ai_room_work PASSED'; end $$;
