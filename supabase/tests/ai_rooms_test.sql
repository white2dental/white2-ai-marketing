-- AI 단톡방(20261231000100). rls_test·collab_test 이후 실행(가상 사용자 사용)
\set ON_ERROR_STOP 1
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a5', 'room-viewer@test.local') on conflict do nothing;
insert into public.admin_users (user_id, email, role, is_active) values ('00000000-0000-0000-0000-0000000000a5', 'room-viewer@test.local', 'viewer', true) on conflict do nothing;
do $$ declare r text; f text; begin
  foreach f in array array['public.svc_room_begin(uuid)', 'public.svc_room_say(uuid,uuid,int,text,text,text,text)', 'public.svc_room_fail(uuid,uuid,text)'] loop
    foreach r in array array['anon', 'authenticated'] loop
      if has_function_privilege(r, f, 'execute') then raise exception 'FAIL % can execute %', r, f; end if;
    end loop;
  end loop;
  foreach f in array array['public.room_send(text,uuid)', 'public.room_stop(uuid)'] loop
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
  begin perform public.room_send('안건'); raise exception 'FAIL stranger sent'; exception when insufficient_privilege then null; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a5', false);
do $$ begin
  begin perform public.room_send('안건'); raise exception 'FAIL viewer sent'; exception when insufficient_privilege then null; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$ declare v uuid; b text; begin
  foreach b in array array['', E' \n ', repeat('가', 2001), '환자 010-1234-5678 상담', '900101-1234567', null] loop
    begin perform public.room_send(b); raise exception 'FAIL accepted %', left(b, 20); exception when invalid_parameter_value then null; end;
  end loop;
  v := public.room_send(E'  1월  이벤트\n기획 ');
  if (select title || '/' || status || '/' || speaking from public.ai_rooms where id = v) <> '1월 이벤트 기획/queued/gpt' then raise exception 'FAIL room'; end if;
  begin perform public.room_send('또', v); raise exception 'FAIL sent while queued'; exception when object_not_in_prerequisite_state then null; end;
  begin perform public.room_send('x', gen_random_uuid()); raise exception 'FAIL unknown room'; exception when no_data_found then null; end;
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
  perform public.room_send('이어서', v);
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
  begin insert into public.ai_room_messages (room_id, round, turn, speaker, kind, body, is_mock) values (current_setting('test.room')::uuid, 9, 1, 'gemini', 'critique', 'x', false);
    raise exception 'FAIL real AI message recorded'; exception when check_violation then null; end;
  if (select count(*) from public.audit_logs where action like 'ai_room.%') <> 3 then raise exception 'FAIL audit'; end if;
  delete from public.ai_rooms;
  raise notice 'ai_rooms PASSED';
end $$;
