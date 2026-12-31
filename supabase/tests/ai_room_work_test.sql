-- 단톡방 제작 실행(20261231120000). ai_rooms_test 이후 실행. 실제 호출 없음(예산 예약 행만 만든다)
\set ON_ERROR_STOP 1
do $$ declare r text; f text; begin
  foreach f in array array['public.room_produce(text,boolean,uuid,jsonb)', 'public.room_work_retry(uuid,int,text,text)', 'public.room_work_options()', 'public.room_work_list(uuid)'] loop
    if has_function_privilege('anon', f, 'execute') then raise exception 'FAIL anon can execute %', f; end if;
  end loop;
  foreach f in array array['private.room_work_register(uuid,int,text)', 'private.room_work_stats(text,text)', 'private.room_work_pick(text)'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(r, f, 'execute') then raise exception 'FAIL % can execute %', r, f; end if;
    end loop;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(r, 'public.ai_room_works', 'insert,update,delete') then raise exception 'FAIL % writes works', r; end if;
  end loop;
  if has_table_privilege('anon', 'public.ai_room_works', 'select') then raise exception 'FAIL anon reads works'; end if;
  if exists (select 1 from private.room_work_types() where integrated and not private.auto_worker_task_type_ok(task_type)) then raise exception 'FAIL type the worker cannot do'; end if;
end $$;

create temp table keep as select key, value from public.system_settings where key in ('automation.ai_room', 'automation.ai_room_work', 'automation.worker', 'automation.agent_api', 'budget.limits', 'budget.monthly_krw');
create temp table keep_agents as select id, default_model_id, is_enabled from public.ai_agents;
create temp table keep_tasks as select id from public.work_tasks;
do $$ declare b text; begin
  if (select value ->> 'enabled' || min_role::text from public.system_settings where key = 'automation.ai_room_work') <> 'falseowner' then raise exception 'FAIL not off by default'; end if;
  foreach b in array array['{}', '{"enabled":true}', '[]'] loop
    begin update public.system_settings set value = b::jsonb where key = 'automation.ai_room_work'; raise exception 'FAIL setting %', b; exception when invalid_parameter_value then null; end;
  end loop;
  foreach b in array array['{"enabled":"true"}', '{"assignment":"auto"}', '{"max_attempts":4}', '{"max_attempts":"3"}', '{"x":1}', '{"agents":{"sns_copy":"gpt-main"}}',
    '{"agents":{"sns_copy":"nobody","card_copy":"gpt-main","analysis":"gpt-main","strategy":"gpt-main","long_form":"gpt-main","revise":"gpt-main"}}',
    '{"agents":{"sns_copy":null,"card_copy":"gpt-main","analysis":"gpt-main","strategy":"gpt-main","long_form":"gpt-main","revise":"gpt-main"}}'] loop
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
select pg_temp.cfg('automation.worker', '{"emergency_stop":false}'), pg_temp.cfg('automation.agent_api', '{"require_verified_identity":false}'),
  pg_temp.cfg('budget.limits', '{"daily_krw":100000,"per_task_krw":500,"per_call_max_krw":220,"usd_krw_rate":1500}'),
  pg_temp.cfg('budget.monthly_krw', '{"total":1000000,"by_platform":{"openai":1000000,"anthropic":1000000,"google":1000000}}'),
  pg_temp.cfg('automation.ai_room', '{"enabled":true,"monthly_krw":100000,"per_meeting_krw":1000,"max_output_tokens":1000}');
create function pg_temp.as_editor() returns void language sql as $$ select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false) $$;
create function pg_temp.produce(b text, w jsonb, r uuid default null) returns uuid language plpgsql as $$ begin return public.room_produce(b, true, r, w); end $$;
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
  select concat_ws('/', status, reason, agent_code, picked_by) from public.ai_room_works where room_id = v and round = r and work_type = t $$;

-- 1) 요청 단계의 거부: 아무것도 남지 않는다 ---------------------------------
select pg_temp.as_editor();
do $$ declare n int := (select count(*) from public.ai_rooms); x record; begin
  begin perform pg_temp.produce('안건', '[{"type":"sns_copy"}]'); raise exception 'FAIL produce while disabled'; exception when object_not_in_prerequisite_state then null; end;
  perform pg_temp.cfg('automation.ai_room_work', '{"enabled":true}');
  for x in select * from (values ('[]'), ('{}'), (null), ('[{"type":"sns_copy"},{"type":"card_copy"},{"type":"long_form"},{"type":"revise"}]')) v(w) loop
    begin perform pg_temp.produce('안건', x.w::jsonb); raise exception 'FAIL works %', x.w; exception when invalid_parameter_value then null; end;
  end loop;
  for x in select * from (values ('image'), ('video'), ('publish')) v(w) loop
    begin perform pg_temp.produce('안건', jsonb_build_array(jsonb_build_object('type', x.w))); raise exception 'FAIL accepted %', x.w; exception when feature_not_supported then null; end;
  end loop;
  begin perform pg_temp.produce('안건', '[{"type":"sns_copy"},{"type":"sns_copy"}]'); raise exception 'FAIL duplicate type'; exception when unique_violation then null; end;
  begin perform pg_temp.produce('안건', '[{"type":"strategy"}]'); raise exception 'FAIL disabled gemini'; exception when object_not_in_prerequisite_state then
    if sqlerrm not like '%gemini-main AGENT_DISABLED' then raise; end if; end;
  begin perform pg_temp.produce('안건', '[{"type":"sns_copy","agent":"someone"}]'); raise exception 'FAIL unknown agent'; exception when object_not_in_prerequisite_state then null; end;
  begin perform pg_temp.produce('환자 010-1234-5678', '[{"type":"sns_copy"}]'); raise exception 'FAIL phone'; exception when invalid_parameter_value then null; end;
  -- 검수할 다른 AI 가 없으면 받지 않는다
  update public.ai_agents set is_enabled = false where code = 'claude-main';
  begin perform pg_temp.produce('안건', '[{"type":"sns_copy"}]'); raise exception 'FAIL no reviewer'; exception when object_not_in_prerequisite_state then
    if sqlerrm not like '%NO_REVIEWER' then raise; end if; end;
  update public.ai_agents set is_enabled = true where code = 'claude-main';
  -- 모의 회의에서는 제작할 수 없다
  perform pg_temp.cfg('automation.ai_room', '{"enabled":false}');
  begin perform public.room_produce('안건', false, null, '[{"type":"sns_copy"}]'); raise exception 'FAIL mock produce'; exception when object_not_in_prerequisite_state then null; end;
  perform pg_temp.cfg('automation.ai_room', '{"enabled":true}');
  if (select count(*) from public.ai_rooms) <> n or exists (select 1 from public.ai_room_works) then raise exception 'FAIL rejected request left data'; end if;
end $$;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a5', false);
do $$ begin
  begin perform public.room_produce('안건', true, null, '[{"type":"sns_copy"}]'); raise exception 'FAIL viewer produced'; exception when insufficient_privilege then null; end;
  begin perform public.room_work_retry(gen_random_uuid(), 1, 'sns_copy'); raise exception 'FAIL viewer retried'; exception when insufficient_privilege then null; end;
  if not (public.room_work_options() ->> 'enabled')::boolean then raise exception 'FAIL viewer options'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  begin perform public.room_work_options(); raise exception 'FAIL stranger options'; exception when insufficient_privilege then null; end;
end $$;
reset role;

-- 2) 회의만은 작업을 만들지 않는다. 제작은 회의가 끝나는 순간 유형마다 1건 ------------
select pg_temp.as_editor();
do $$ declare v uuid; t public.work_tasks; n int := (select count(*) from public.work_tasks); begin
  v := public.room_send('회의만', true); perform pg_temp.meet(v);
  if (select count(*) from public.work_tasks) <> n then raise exception 'FAIL meeting-only made a task'; end if;

  v := pg_temp.produce('1월 스케일링 안내', '[{"type":"sns_copy"},{"type":"long_form","agent":"gpt-main"}]');
  perform pg_temp.meet(v, 3);
  if (select count(*) from public.work_tasks) <> n or pg_temp.w(v, 1, 'sns_copy') <> 'waiting/gpt-main/default' then raise exception 'FAIL registered early'; end if;
  update public.ai_rooms set lease_expires_at = now() where id = v; perform pg_temp.meet(v);
  if (select count(*) from public.work_tasks) <> n + 2 then raise exception 'FAIL task count'; end if;
  select * into t from public.work_tasks where idempotency_key = format('room:%s:1:sns_copy', v);
  if t.status <> 'assigned' or t.task_type <> 'copywriting' or not t.requires_approval or t.is_test or t.max_attempts <> 3
     or t.assigned_agent_id <> (select id from public.ai_agents where code = 'gpt-main') or t.created_by <> '00000000-0000-0000-0000-000000000004'
     or t.input ->> 'instruction' not like '%1월 스케일링 안내%' or t.input ->> 'instruction' not like '%표지는 질문형%' or t.input ->> 'room_id' <> v::text then raise exception 'FAIL task %', t; end if;
  if pg_temp.w(v, 1, 'long_form') <> 'registered/gpt-main/user' then raise exception 'FAIL user pick'; end if;
  -- 같은 회차를 다시 등록해도 늘지 않는다
  if private.room_work_register(v, 1, 'sns_copy') <> 'registered' then raise exception 'FAIL re-register'; end if;
  begin perform public.room_work_retry(v, 1, 'sns_copy'); raise exception 'FAIL retried registered'; exception when object_not_in_prerequisite_state then null; end;
  if (select count(*) from public.work_tasks) <> n + 2 then raise exception 'FAIL duplicate'; end if;
  perform set_config('test.room', v::text, false); perform set_config('test.task', t.id::text, false);

  -- 다음 회차: 이전 지시도 함께 전달
  perform pg_temp.produce('더 짧게', '[{"type":"sns_copy","agent":"claude-main"}]', v); perform pg_temp.meet(v);
  select * into t from public.work_tasks where idempotency_key = format('room:%s:2:sns_copy', v);
  if t.input ->> 'instruction' not like E'%- 1월 스케일링 안내\n- 더 짧게%' then raise exception 'FAIL history %', t.input; end if;
end $$;

-- 3) 중지·끼어들기·실패·과금 불확실·민감정보 ------------------------------------
do $$ declare v uuid; l uuid; j jsonb; n int := (select count(*) from public.work_tasks); begin
  v := pg_temp.produce('중지', '[{"type":"sns_copy"}]'); perform pg_temp.meet(v, 2); perform public.room_stop(v);
  if pg_temp.w(v, 1, 'sns_copy') <> 'cancelled/STOPPED/gpt-main/default' then raise exception 'FAIL stop'; end if;

  v := pg_temp.produce('끼어들기', '[{"type":"sns_copy"}]'); perform pg_temp.meet(v, 2); perform public.room_send('회의만 다시', true, v); perform pg_temp.meet(v);
  if pg_temp.w(v, 1, 'sns_copy') <> 'cancelled/SUPERSEDED/gpt-main/default' then raise exception 'FAIL supersede'; end if;

  v := pg_temp.produce('실패', '[{"type":"sns_copy"}]'); l := pg_temp.meet(v, 2); perform public.svc_room_fail(v, l, 'TURN_FAILED');
  if pg_temp.w(v, 1, 'sns_copy') not like 'waiting/%' then raise exception 'FAIL failed room'; end if;
  perform public.room_stop(v);
  if (select count(*) from public.work_tasks) <> n then raise exception 'FAIL unfinished meeting made a task'; end if;

  -- 과금 불확실이 남은 회차는 막히고, 대사가 끝나면 회의 없이 다시 등록한다
  v := pg_temp.produce('불확실', '[{"type":"sns_copy"}]'); l := (public.svc_room_begin(v) ->> 'lease')::uuid;
  j := public.svc_room_reserve(v, l, 1, 'gpt', 1000); perform public.svc_room_settle((j ->> 'reservation_id')::uuid, 'uncertain', null, null, null, 'TIMEOUT');
  perform public.svc_room_fail(v, l, 'TIMEOUT'); perform pg_temp.meet(v);
  if pg_temp.w(v, 1, 'sns_copy') not like 'blocked/BILLING_UNCERTAIN/%' or (select status from public.ai_rooms where id = v) <> 'idle' then raise exception 'FAIL uncertain'; end if;
  if public.room_work_retry(v, 1, 'sns_copy') <> 'blocked' then raise exception 'FAIL retry while uncertain'; end if;
  update public.budget_reservations set reconciled_at = now() where id = (j ->> 'reservation_id')::uuid;
  if public.room_work_retry(v, 1, 'sns_copy', 'claude-main') <> 'registered' or pg_temp.w(v, 1, 'sns_copy') <> 'registered/claude-main/user' then raise exception 'FAIL retry'; end if;

  v := pg_temp.produce('민감', '[{"type":"sns_copy"}]'); perform pg_temp.meet(v, 4, '010-1234-5678 로 연락');
  if pg_temp.w(v, 1, 'sns_copy') not like 'blocked/SENSITIVE/%' then raise exception 'FAIL sensitive'; end if;

  -- 회의 도중 담당이 꺼지면 막고, 다른 AI 로 다시 맡길 수 있다
  v := pg_temp.produce('담당 꺼짐', '[{"type":"long_form"}]'); perform pg_temp.meet(v, 3);
  update public.ai_agents set is_enabled = false where code = 'claude-main'; update public.ai_agents set is_enabled = true where code = 'gemini-main';
  update public.ai_rooms set lease_expires_at = now() where id = v; perform pg_temp.meet(v);
  if pg_temp.w(v, 1, 'long_form') not like 'blocked/AGENT_DISABLED/%' then raise exception 'FAIL agent off'; end if;
  begin perform public.room_work_retry(v, 1, 'long_form', 'claude-main'); raise exception 'FAIL retry disabled agent'; exception when object_not_in_prerequisite_state then null; end;
  if public.room_work_retry(v, 1, 'long_form', 'gemini-main') <> 'registered' then raise exception 'FAIL reassign'; end if;
  update public.ai_agents set is_enabled = true where code = 'claude-main';

  -- 등록 중 오류: 결론은 남고 요청만 막힌다
  v := pg_temp.produce('오류', '[{"type":"sns_copy"}]');
  insert into public.work_tasks (title, task_type, idempotency_key) values ('겹침', 'draft', format('room:%s:1:sns_copy', v));
  perform pg_temp.meet(v);
  if pg_temp.w(v, 1, 'sns_copy') not like 'blocked/REGISTER_FAILED/%' or (select status from public.ai_rooms where id = v) <> 'idle' then raise exception 'FAIL error isolation'; end if;
end $$;

-- 4) 검수: 자기 검수 금지(담당을 바꿔도) → 재작업 → 승인 대기, 방에서 추적 --------------
do $$ declare v_task uuid := current_setting('test.task')::uuid; v_run uuid; j jsonb; begin
  v_run := (public.agent_claim_task('gpt-main', v_task) ->> 'run_id')::uuid;
  perform public.agent_submit_result('gpt-main', v_run, '초안', '{"text":"초안 본문"}', 'review');
  begin perform public.agent_submit_review('gpt-main', v_task, 90, true, '좋음'); raise exception 'FAIL self review'; exception when insufficient_privilege then null; end;
  update public.work_tasks set assigned_agent_id = (select id from public.ai_agents where code = 'claude-main') where id = v_task;
  begin perform public.agent_submit_review('gpt-main', v_task, 90, true, '좋음'); raise exception 'FAIL self review after reassign'; exception when insufficient_privilege then null; end;
  update public.work_tasks set assigned_agent_id = (select id from public.ai_agents where code = 'gpt-main') where id = v_task;
  if public.agent_submit_review('claude-main', v_task, 50, false, '근거 부족') ->> 'status' <> 'assigned' then raise exception 'FAIL rework'; end if;
  v_run := (public.agent_claim_task('gpt-main', v_task) ->> 'run_id')::uuid;
  perform public.agent_submit_result('gpt-main', v_run, '수정', '{"text":"수정 본문"}', 'review');
  if public.agent_submit_review('gemini-main', v_task, 90, true, '좋음') ->> 'status' <> 'awaiting_approval' then raise exception 'FAIL approval gate'; end if;
end $$;
set role authenticated;
do $$ declare j jsonb; begin
  j := public.room_work_list(current_setting('test.room')::uuid);
  if jsonb_array_length(j) <> 3 or not exists (select 1 from jsonb_array_elements(j) x where x ->> 'type' = 'sns_copy' and x ->> 'round' = '1'
     and x ->> 'task_status' = 'awaiting_approval' and x ->> 'text' = '수정 본문' and x -> 'review' ->> 'agent' is not null) then raise exception 'FAIL list %', j; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  if public.room_work_list(current_setting('test.room')::uuid) <> '[]' or exists (select 1 from public.ai_room_works) then raise exception 'FAIL stranger reads works'; end if;
end $$;
reset role;

-- 5) 성과 배정: 표본이 충분하고 차이가 분명할 때만 바꾼다 --------------------------
do $$ declare a record; i int; v_task uuid; v_room uuid := current_setting('test.room')::uuid; begin
  perform pg_temp.cfg('automation.ai_room_work', '{"assignment":"performance"}');
  if (select agent_code || picked_by from private.room_work_pick('card_copy')) <> 'gpt-maindefault' then raise exception 'FAIL no samples'; end if;
  for a in select g.id, g.code, (case g.code when 'gpt-main' then 80 else 86 end) score, (select r.id from public.ai_agents r where r.code = 'gemini-main') reviewer
             from public.ai_agents g where g.code in ('gpt-main', 'claude-main') loop
    for i in 1..5 loop
      if a.code = 'gpt-main' and i = 5 and (select picked_by from private.room_work_pick('card_copy')) <> 'default' then raise exception 'FAIL switched early'; end if;
      insert into public.work_tasks (title, task_type, assigned_agent_id) values ('표본', 'copywriting', a.id) returning id into v_task;
      insert into public.task_runs (task_id, agent_id, attempt_no, status, finished_at) values (v_task, a.id, 1, 'succeeded', now() - interval '1 minute');
      insert into public.quality_reviews (task_id, reviewer_type, reviewer_agent_id, total_score, passed) values (v_task, 'agent', a.reviewer, a.score, true);
      insert into public.ai_room_works (room_id, round, work_type, agent_code, picked_by, status, task_id, requested_by)
      values (v_room, 100 + i + a.score, 'card_copy', a.code, 'user', 'registered', v_task, '00000000-0000-0000-0000-000000000004');
    end loop;
  end loop;
  if (select agent_code || picked_by from private.room_work_pick('card_copy')) <> 'claude-mainperformance' then raise exception 'FAIL performance pick'; end if;
  update public.ai_agents set is_enabled = false where code = 'claude-main';
  if (select agent_code from private.room_work_pick('card_copy')) <> 'gpt-main' then raise exception 'FAIL picked disabled agent'; end if;
  update public.ai_agents set is_enabled = true where code = 'claude-main';
  perform pg_temp.cfg('automation.ai_room_work', '{"assignment":"fixed"}');
  if (select agent_code || picked_by from private.room_work_pick('card_copy')) <> 'gpt-maindefault' then raise exception 'FAIL fixed'; end if;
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
