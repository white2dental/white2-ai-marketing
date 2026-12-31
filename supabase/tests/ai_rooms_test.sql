-- AI 단톡방(20261231000100). rls_test·collab_test 이후 실행(가상 사용자 사용)
\set ON_ERROR_STOP 1
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a5', 'room-viewer@test.local') on conflict do nothing;
insert into public.admin_users (user_id, email, role, is_active) values ('00000000-0000-0000-0000-0000000000a5', 'room-viewer@test.local', 'viewer', true) on conflict do nothing;
do $$ declare r text; f text; begin
  foreach f in array array['public.svc_room_begin(uuid)', 'public.svc_room_say(uuid,uuid,int,text,text,text,text)', 'public.svc_room_fail(uuid,uuid,text)',
    'public.svc_room_reserve(uuid,uuid,int,text,int)', 'public.svc_room_settle(uuid,text,int,int,text,text)'] loop
    foreach r in array array['anon', 'authenticated'] loop
      if has_function_privilege(r, f, 'execute') then raise exception 'FAIL % can execute %', r, f; end if;
    end loop;
  end loop;
  foreach f in array array['public.room_send(text,boolean,uuid)', 'public.room_stop(uuid)'] loop
    if has_function_privilege('anon', f, 'execute') then raise exception 'FAIL anon can execute %', f; end if;
  end loop;
  foreach f in array array['public.ai_rooms', 'public.ai_room_messages'] loop
    if has_any_column_privilege('anon', f, 'select') then raise exception 'FAIL anon read %', f; end if;
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(r, f, 'insert,update,delete') then raise exception 'FAIL % writes %', r, f; end if;
    end loop;
  end loop;
  if has_column_privilege('authenticated', 'public.ai_rooms', 'lease', 'select') then raise exception 'FAIL lease visible'; end if;
end $$;

set role authenticated;
-- 외부인: 말할 수도 볼 수도 없음 / viewer: 보기만
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  begin perform public.room_send('안건', false); raise exception 'FAIL stranger sent'; exception when insufficient_privilege then null; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a5', false);
do $$ begin
  begin perform public.room_send('안건', false); raise exception 'FAIL viewer sent'; exception when insufficient_privilege then null; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$ declare v uuid; b text; begin
  foreach b in array array['', E' \n ', repeat('가', 2001), '환자 010-1234-5678 상담', '900101-1234567', null] loop
    begin perform public.room_send(b, false); raise exception 'FAIL accepted %', left(b, 20); exception when invalid_parameter_value then null; end;
  end loop;
  v := public.room_send(E'  1월  이벤트\n기획 ', false);
  if (select title || '/' || status || '/' || speaking from public.ai_rooms where id = v) <> '1월 이벤트 기획/queued/gpt' then raise exception 'FAIL room'; end if;
  begin perform public.room_send('x', false, gen_random_uuid()); raise exception 'FAIL unknown room'; exception when no_data_found then null; end;
  perform set_config('test.room', v::text, false);
end $$;
reset role;

set role service_role;
do $$ declare v uuid := current_setting('test.room')::uuid; j jsonb; l uuid; begin
  j := public.svc_room_begin(v); l := (j ->> 'lease')::uuid;
  if j ->> 'turn' <> '0' or jsonb_array_length(j -> 'messages') <> 1 then raise exception 'FAIL begin %', j; end if;
  if public.svc_room_begin(v) is not null then raise exception 'FAIL double begin'; end if;
  if public.svc_room_say(v, gen_random_uuid(), 1, 'gpt', 'plan', 'x', 'gemini') then raise exception 'FAIL wrong lease'; end if;
  begin perform public.svc_room_say(v, l, 2, 'gpt', 'plan', 'x', 'gemini'); raise exception 'FAIL turn skipped'; exception when invalid_parameter_value then null; end;
  begin perform public.svc_room_say(v, l, 1, 'owner', 'plan', 'x', 'gemini'); raise exception 'FAIL forged owner'; exception when check_violation then null; end;
  if not public.svc_room_say(v, l, 1, 'gpt', 'plan', '모의 1', 'gemini') then raise exception 'FAIL say'; end if;
  if not public.svc_room_fail(v, l, 'TEST') then raise exception 'FAIL fail'; end if;
  if public.svc_room_say(v, l, 2, 'gemini', 'critique', 'x', 'claude') then raise exception 'FAIL say after fail'; end if;
  j := public.svc_room_begin(v);  -- 이어하기: 끝난 발언 다음부터
  if j ->> 'turn' <> '1' or jsonb_array_length(j -> 'messages') <> 2 then raise exception 'FAIL resume %', j; end if;
  perform set_config('test.lease', j ->> 'lease', false);
end $$;
reset role;
update public.ai_rooms set lease_expires_at = now() where id = current_setting('test.room')::uuid;
set role service_role;
do $$ declare v uuid := current_setting('test.room')::uuid; old uuid := current_setting('test.lease')::uuid; l uuid; begin
  l := (public.svc_room_begin(v) ->> 'lease')::uuid;  -- 멈춘 회의 인계
  if l is null or public.svc_room_say(v, old, 2, 'gemini', 'critique', 'x', 'claude') then raise exception 'FAIL takeover'; end if;
  if not public.svc_room_say(v, l, 2, 'gpt', 'conclusion', '모의 결론', null) then raise exception 'FAIL conclude'; end if;
  if public.svc_room_begin(v) is not null then raise exception 'FAIL begin after end'; end if;
end $$;
reset role;

set role authenticated;
do $$ declare v uuid := current_setting('test.room')::uuid; begin
  if (select status || coalesce(speaking, '-') from public.ai_rooms where id = v) <> 'idle-' then raise exception 'FAIL not idle'; end if;
  if exists (select 1 from public.ai_room_messages where room_id = v and speaker <> 'owner' and not is_mock) then raise exception 'FAIL not marked mock'; end if;
  perform public.room_send('이어서', false, v);
  if (select round || '/' || turn || '/' || status from public.ai_rooms where id = v) <> '2/0/queued' then raise exception 'FAIL round 2'; end if;
  if not public.room_stop(v) or public.room_stop(v) then raise exception 'FAIL stop'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a5', false);
do $$ begin
  if (select count(*) from public.ai_room_messages) <> 4 then raise exception 'FAIL viewer cannot read'; end if;
  begin perform public.room_stop(current_setting('test.room')::uuid); raise exception 'FAIL viewer stopped'; exception when insufficient_privilege then null; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  if exists (select 1 from public.ai_rooms) or exists (select 1 from public.ai_room_messages) then raise exception 'FAIL stranger reads'; end if;
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
  if public.svc_room_begin(current_setting('test.room')::uuid) is not null then raise exception 'FAIL begin after stop'; end if;
  if (select count(*) from public.audit_logs where action like 'ai_room.%') <> 3 then raise exception 'FAIL audit'; end if;
  delete from public.ai_rooms;
end $$;

-- 실제 회의: 설정·한도·정산 --------------------------------------------------
do $$ declare b text; begin
  if (select value ->> 'enabled' || min_role::text from public.system_settings where key = 'automation.ai_room') <> 'falseowner' then raise exception 'FAIL not off by default'; end if;
  foreach b in array array['{}', '{"enabled":true}', '{"enabled":"true","monthly_krw":1,"per_meeting_krw":1,"max_output_tokens":1000}',
    '{"enabled":true,"monthly_krw":-1,"per_meeting_krw":1,"max_output_tokens":1000}', '{"enabled":true,"monthly_krw":1,"per_meeting_krw":1,"max_output_tokens":9000}',
    '{"enabled":true,"monthly_krw":1,"per_meeting_krw":1,"max_output_tokens":1000,"x":1}'] loop
    begin update public.system_settings set value = b::jsonb where key = 'automation.ai_room'; raise exception 'FAIL setting %', b; exception when invalid_parameter_value then null; end;
  end loop;
  if (select is_enabled from public.ai_agents where code = 'gemini-main') then raise exception 'FAIL gemini assignable'; end if;
end $$;
create temp table keep as select key, value from public.system_settings where key in ('automation.ai_room', 'automation.worker', 'budget.limits', 'budget.monthly_krw');
create temp table keep_models as select id, default_model_id from public.ai_agents;
insert into public.ai_models (platform_id, model_code, display_name, modality, pricing, is_enabled)
  select id, 'room-test', 'x', 'text', '{"input_usd":2,"output_usd":10}', true from public.ai_platforms where code in ('openai', 'anthropic');
update public.ai_agents a set default_model_id = m.id from public.ai_models m where m.platform_id = a.platform_id and m.model_code in ('room-test', 'gemini-3.8-flash');  -- 앞선 시험이 모델 지정을 비운다
create function pg_temp.cfg(k text, v jsonb) returns void language sql as $$ update public.system_settings set value = value || v where key = k $$;
create function pg_temp.say(b text, r uuid default null) returns uuid language plpgsql as $$ declare v uuid; begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', true);
  v := public.room_send(b, (select (value ->> 'enabled')::boolean from public.system_settings where key = 'automation.ai_room'), r); perform set_config('request.jwt.claim.sub', '', true); return v; end $$;
do $$ declare v uuid; v2 uuid; l uuid; j jsonb; b public.budget_reservations; k text; begin
  perform pg_temp.cfg('automation.worker', '{"emergency_stop":false}');
  perform pg_temp.cfg('budget.limits', '{"daily_krw":100000,"per_task_krw":500,"per_call_max_krw":220,"usd_krw_rate":1500}');
  perform pg_temp.cfg('budget.monthly_krw', '{"total":1000000,"by_platform":{"openai":1000000,"anthropic":1000000}}');
  perform pg_temp.cfg('automation.ai_room', '{"enabled":true,"monthly_krw":100000,"per_meeting_krw":200,"max_output_tokens":1000}');
  -- 화면이 본 모드와 설정이 다르면 아무것도 만들지 않는다(양방향·모름)
  v := pg_temp.say('모드 시험');
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', true);
  foreach k in array array['false', null] loop
    begin perform public.room_send('x', k::boolean, v); raise exception 'FAIL stale mode %', k; exception when object_not_in_prerequisite_state then null; end;
    begin perform public.room_send('x', k::boolean); raise exception 'FAIL stale mode new %', k; exception when object_not_in_prerequisite_state then null; end;
  end loop;
  perform pg_temp.cfg('automation.ai_room', '{"enabled":false}');
  begin perform public.room_send('x', true, v); raise exception 'FAIL live while off'; exception when object_not_in_prerequisite_state then null; end;
  perform set_config('request.jwt.claim.sub', '', true);
  perform pg_temp.cfg('automation.ai_room', '{"enabled":true}');
  if (select count(*) || max(round)::text from public.ai_rooms) <> '11' or (select count(*) from public.ai_room_messages) <> 1 then raise exception 'FAIL stale mode wrote'; end if;
  v := pg_temp.say('실제 안건');
  j := public.svc_room_begin(v); l := (j ->> 'lease')::uuid;
  if not (j ->> 'live')::boolean then raise exception 'FAIL not live'; end if;
  begin perform public.svc_room_say(v, l, 1, 'gpt', 'plan', 'x', 'gemini'); raise exception 'FAIL unpaid live message'; exception when object_not_in_prerequisite_state then null; end;
  if public.svc_room_reserve(v, gen_random_uuid(), 1, 'gpt', 1000) ->> 'error' <> 'NOT_YOUR_TURN' or public.svc_room_reserve(v, l, 1, 'gemini', 1000) ->> 'error' <> 'NOT_YOUR_TURN'
     or public.svc_room_reserve(v, l, 2, 'gpt', 1000) ->> 'error' <> 'NOT_YOUR_TURN' then raise exception 'FAIL turn guard'; end if;
  if public.svc_room_reserve(v, l, 1, 'gpt', 40001) ->> 'error' <> 'INPUT_TOO_LARGE' then raise exception 'FAIL input'; end if;
  perform pg_temp.cfg('automation.worker', '{"emergency_stop":true}');
  if public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'error' <> 'EMERGENCY_STOP' then raise exception 'FAIL stop'; end if;
  perform pg_temp.cfg('automation.worker', '{"emergency_stop":false}');
  perform pg_temp.cfg('automation.ai_room', '{"monthly_krw":0}');
  if public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'error' <> 'BUDGET_NOT_CONFIGURED' then raise exception 'FAIL unset'; end if;
  perform pg_temp.cfg('automation.ai_room', '{"monthly_krw":10}');
  if public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'error' <> 'ROOM_MONTHLY_LIMIT' then raise exception 'FAIL room month'; end if;
  perform pg_temp.cfg('automation.ai_room', '{"monthly_krw":100000,"per_meeting_krw":10}');
  if public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'error' <> 'MEETING_LIMIT' then raise exception 'FAIL meeting'; end if;
  perform pg_temp.cfg('automation.ai_room', '{"per_meeting_krw":60}');
  perform pg_temp.cfg('budget.limits', '{"per_call_max_krw":5}');
  if public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'error' <> 'PER_CALL_LIMIT' then raise exception 'FAIL per call'; end if;
  perform pg_temp.cfg('budget.limits', '{"per_call_max_krw":220}');
  if exists (select 1 from public.budget_reservations where result_ref like 'room:%') then raise exception 'FAIL denied call reserved'; end if;

  j := public.svc_room_reserve(v, l, 1, 'gpt', 1000);  -- (1000*2 + 1000*10)/1M * 1500 = 18원
  select * into b from public.budget_reservations where id = (j ->> 'reservation_id')::uuid;
  if not (j ->> 'ok')::boolean or j ->> 'model' <> 'room-test' or b.status <> 'dispatched' or b.estimated_krw <> 18 then raise exception 'FAIL reserve % %', j, b; end if;
  if public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'error' <> 'CALL_IN_PROGRESS' then raise exception 'FAIL double call'; end if;
  if public.svc_room_settle(b.id, 'committed', 1000, 500, 'q1', null) <> 'committed' then raise exception 'FAIL settle'; end if;
  select * into b from public.budget_reservations where id = b.id;
  if b.actual_krw <> 10.5 or b.acked_at is null or (select cost_krw from public.api_usage where id = b.usage_id) <> 10.5 then raise exception 'FAIL cost %', b; end if;
  if not public.svc_room_say(v, l, 1, 'gpt', 'plan', '실제 발언', 'gemini') or (select is_mock from public.ai_room_messages where room_id = v and turn = 1) then raise exception 'FAIL live say'; end if;
  -- Gemini: 월 한도를 정하기 전에는 부르지 않는다
  if public.svc_room_reserve(v, l, 2, 'gemini', 1000) ->> 'error' <> 'BUDGET_NOT_CONFIGURED' then raise exception 'FAIL gemini without budget'; end if;
  perform pg_temp.cfg('budget.monthly_krw', '{"by_platform":{"openai":1000000,"anthropic":1000000,"google":1000000}}');
  j := public.svc_room_reserve(v, l, 2, 'gemini', 1000);
  if j ->> 'platform' <> 'google' or j ->> 'model' <> 'gemini-3.8-flash' then raise exception 'FAIL gemini %', j; end if;
  if public.svc_room_settle((j ->> 'reservation_id')::uuid, 'uncertain', null, null, null, 'TIMEOUT') <> 'uncertain' then raise exception 'FAIL uncertain'; end if;
  begin perform public.svc_room_say(v, l, 2, 'gemini', 'critique', 'x', 'claude'); raise exception 'FAIL uncertain message'; exception when object_not_in_prerequisite_state then null; end;
  -- 사람이 이어하기: 두 번째 호출도 회의 한도(60원)에 합산된다
  j := public.svc_room_reserve(v, l, 2, 'gemini', 1000);
  perform public.svc_room_settle((j ->> 'reservation_id')::uuid, 'committed', 1000, 1000, null, null);
  if not public.svc_room_say(v, l, 2, 'gemini', 'critique', '비판', 'claude') then raise exception 'FAIL gemini say'; end if;
  if public.svc_room_reserve(v, l, 3, 'claude', 2000) ->> 'error' <> 'MEETING_LIMIT' then raise exception 'FAIL meeting sum'; end if;
  -- 회의 중 끼어들기: 옛 진행권은 무효, 지금까지의 말은 이어진다
  if pg_temp.say('이 의견도 넣어줘', v) <> v or public.svc_room_say(v, l, 3, 'claude', 'improve', 'x', 'gpt') then raise exception 'FAIL interrupt'; end if;
  j := public.svc_room_begin(v); l := (j ->> 'lease')::uuid;
  if jsonb_array_length(j -> 'messages') <> 4 or j ->> 'turn' <> '0' then raise exception 'FAIL interrupt history %', j; end if;
  -- 답을 못 받고 서버가 죽으면 2분 뒤 과금 불확실로 남는다
  j := public.svc_room_reserve(v, l, 1, 'gpt', 1000);
  update public.budget_reservations set expires_at = now() where id = (j ->> 'reservation_id')::uuid;
  if not (public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'ok')::boolean then raise exception 'FAIL retry after expiry'; end if;
  if (select status from public.budget_reservations where id = (j ->> 'reservation_id')::uuid) <> 'uncertain' then raise exception 'FAIL expiry'; end if;
  -- 끄면 다음 발언부터 멈추고, 새 회의는 모의로 열린다
  perform pg_temp.cfg('automation.ai_room', '{"enabled":false}');
  if public.svc_room_reserve(v, l, 1, 'gpt', 1000) ->> 'error' <> 'ROOM_DISABLED' then raise exception 'FAIL off'; end if;
  v2 := pg_temp.say('모의 안건');
  j := public.svc_room_begin(v2);
  if (j ->> 'live')::boolean or public.svc_room_reserve(v2, (j ->> 'lease')::uuid, 1, 'gpt', 1000) ->> 'ok' <> 'false' then raise exception 'FAIL mock room called'; end if;
  begin perform public.svc_room_settle(gen_random_uuid(), 'released', null, null, null, null); raise exception 'FAIL foreign settle'; exception when invalid_parameter_value then null; end;
end $$;
delete from public.ai_rooms;
delete from public.budget_reservations where result_ref like 'room:%';
delete from public.api_usage where model_id in (select id from public.ai_models where model_code in ('room-test', 'gemini-3.8-flash'));
update public.ai_agents a set default_model_id = k.default_model_id from keep_models k where k.id = a.id;
delete from public.ai_models where model_code = 'room-test';
update public.system_settings s set value = k.value from keep k where k.key = s.key;
do $$ begin raise notice 'ai_rooms PASSED'; end $$;
