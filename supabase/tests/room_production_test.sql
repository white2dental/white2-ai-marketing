-- 단톡방 결론 → 자동 제작(20261231090000). ai_rooms_test 이후 실행. ...001 owner, ...002 viewer, ...004 editor
\set ON_ERROR_STOP 1
update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
create temp table keep_p as select key, value from public.system_settings where key in ('automation.room_production', 'automation.ai_room');
create function pg_temp.sw(b boolean) returns void language sql as $$ update public.system_settings set value = jsonb_build_object('enabled', b) where key = 'automation.room_production' $$;
create function pg_temp.sub(p text) returns void language sql as $$ select set_config('request.jwt.claim.sub', p, true) $$;
-- 끝난 실제 회의를 만든다(호출·정산은 ai_rooms_test 가 확인)
create function pg_temp.meet(p_sub text, p_say text, p_end text, p_room uuid default null, p_mock boolean default false) returns uuid language plpgsql as $$
declare v uuid; begin
  perform pg_temp.sub(p_sub);
  v := public.room_send(p_say, (select (value ->> 'enabled')::boolean from public.system_settings where key = 'automation.ai_room'), p_room);
  perform pg_temp.sub('');
  update public.ai_rooms set status = 'idle', turn = 4, speaking = null, is_live = not p_mock where id = v;
  insert into public.ai_room_messages (room_id, round, turn, speaker, kind, body, is_mock) select v, round, 4, 'gpt', 'conclusion', p_end, p_mock from public.ai_rooms where id = v;
  return v;
end $$;
create function pg_temp.camp(p_room uuid, p_round int default 1) returns public.studio_campaigns language sql as $$
  select c.* from public.ai_room_productions p join public.studio_campaigns c on c.id = p.campaign_id where p.room_id = p_room and p.round = p_round $$;

do $$ declare r text; b text; begin
  if has_function_privilege('authenticated', 'public.svc_room_produce(uuid,int,jsonb)', 'execute') or has_function_privilege('authenticated', 'private.campaign_start(jsonb,text)', 'execute')
     or has_function_privilege('authenticated', 'private.room_start_production(uuid,int,jsonb)', 'execute') or has_function_privilege('anon', 'public.room_produce(uuid,int)', 'execute')
     or has_table_privilege('anon', 'public.ai_room_productions', 'select') then raise exception 'FAIL privileges'; end if;
  foreach r in array array['authenticated', 'service_role'] loop
    if has_table_privilege(r, 'public.ai_room_productions', 'insert,update,delete') then raise exception 'FAIL % writes', r; end if;
  end loop;
  if (select value::text || min_role from public.system_settings where key = 'automation.room_production') <> '{"enabled": false}owner' then raise exception 'FAIL default'; end if;
  foreach b in array array['{}', '{"enabled":"true"}', '{"enabled":true,"x":1}'] loop
    begin update public.system_settings set value = b::jsonb where key = 'automation.room_production'; raise exception 'FAIL setting %', b; exception when invalid_parameter_value then null; end;
  end loop;
end $$;

do $$
declare
  o constant text := '00000000-0000-0000-0000-000000000001'; e constant text := '00000000-0000-0000-0000-000000000004';
  v uuid; c public.studio_campaigns; b public.studio_briefs; t text; n int; req jsonb := '{"make":true,"title":" 스케일링  안내 ","channel":"threads","pages":3}';
begin
  -- 꺼져 있으면 요청만 남기고 비용이 드는 작업은 만들지 않는다
  perform pg_temp.sw(false);
  select count(*) into n from public.work_tasks;
  v := pg_temp.meet(o, '스케일링 안내 카드 만들어', '19,000원 이벤트로 3장을 만듭니다');
  if public.svc_room_produce(v, 1, req) <> 'ready' or public.svc_room_produce(v, 1, req) <> 'already' or (select count(*) from public.work_tasks) <> n then raise exception 'FAIL off'; end if;
  -- 사람이 누르면 회의가 정한 제목·채널·장수로 시작하고, 두 번은 시작하지 않는다
  perform pg_temp.sub('00000000-0000-0000-0000-000000000002');
  begin perform public.room_produce(v, 1); raise exception 'FAIL viewer'; exception when insufficient_privilege then null; end;
  perform pg_temp.sub(o);
  perform public.room_produce(v, 1);
  begin perform public.room_produce(v, 1); raise exception 'FAIL twice'; exception when object_not_in_prerequisite_state then null; end;
  perform pg_temp.sub('');
  c := pg_temp.camp(v);
  select * into b from public.studio_briefs where content_id = c.content_id;
  if c.status <> 'producing' or not c.auto_approve or b.channel <> 'threads' or b.page_count <> 3 or (select title from public.contents where id = c.content_id) <> '스케일링 안내' then raise exception 'FAIL request % %', to_jsonb(c), to_jsonb(b); end if;

  -- 지시는 관리자의 말만, 결론은 방향으로 따로 들어간다. 회의에서 나온 가격은 근거가 되지 않는다
  if c.directive <> '스케일링 안내 카드 만들어' or c.brief <> '19,000원 이벤트로 3장을 만듭니다' then raise exception 'FAIL split %', to_jsonb(c); end if;
  if private.campaign_text_issues(b, c.directive, '스케일링 19,000원') <> array['지시에 없는 금액·비율: 19,000원'] and private.campaign_text_issues(b, c.directive, '스케일링 19,000원') <> array['지시에 없는 금액·비율: 19000원'] then
    raise exception 'FAIL invented price %', private.campaign_text_issues(b, c.directive, '스케일링 19,000원'); end if;
  foreach t in array array[(select input ->> 'instruction' from public.work_tasks where id = c.cards_task_id), (select input ->> 'instruction' from public.work_tasks where id = c.caption_task_id)] loop
    if strpos(t, E'[회의에서 정한 방향]\n19,000원') = 0 or strpos(t, '회의에만 나온 가격') = 0 then raise exception 'FAIL brief missing %', t; end if;
  end loop;

  -- 켜져 있으면 회의 직후 시작. 편집자의 지시는 AI 승인 위임이 없다. 짧은 말·잘못된 요청값도 안전한 값으로
  perform pg_temp.sw(true);
  v := pg_temp.meet(e, '카드 만들어', '3장으로 만듭니다');
  if public.svc_room_produce(v, 1, '{"channel":"naver","pages":99}') <> 'started' then raise exception 'FAIL start %', (select error from public.ai_room_productions where room_id = v); end if;
  c := pg_temp.camp(v);
  select * into b from public.studio_briefs where content_id = c.content_id;
  if c.auto_approve or c.created_by::text <> e or b.channel <> 'instagram_feed' or b.page_count <> 5 or c.directive <> '[단톡방 지시] 카드 만들어' then raise exception 'FAIL editor %', to_jsonb(c); end if;
  if coalesce(current_setting('request.jwt.claim.sub', true), '') <> '' then raise exception 'FAIL borrowed identity kept'; end if;

  -- 이어진 회의: 앞의 말까지 지시에 담고 새 건으로 시작한다. 지난 회의·모의 회의·진행 중 회의는 시작하지 않는다
  perform pg_temp.meet(e, '두 번째로 치실 안내도 만들어', '치실 안내', v);
  if public.svc_room_produce(v, 1, '{}') <> 'skipped' or public.svc_room_produce(v, 2, '{}') <> 'started' then raise exception 'FAIL round'; end if;
  if (pg_temp.camp(v, 2)).directive <> '두 번째로 치실 안내도 만들어' then raise exception 'FAIL old topic mixed %', (pg_temp.camp(v, 2)).directive; end if;
  -- 만들라고 하지 않은 회의는 자동으로 시작하지 않고, OK 하면 그 사이의 말과 회의가 정한 장수를 쓴다
  perform pg_temp.meet(e, '송년 인사는 어떤 기획이 좋을지', '한 장이 좋습니다', v);
  perform pg_temp.meet(e, '이미지는 어떤 방식이 좋을지', '글자 중심 한 장', v);
  if public.svc_room_produce(v, 4, '{"make":false,"title":"송년 인사","pages":1}') <> 'ready' then raise exception 'FAIL make false'; end if;
  perform pg_temp.sub(e); perform public.room_produce(v, 4); perform pg_temp.sub('');
  c := pg_temp.camp(v, 4);
  if c.directive <> E'송년 인사는 어떤 기획이 좋을지\n이미지는 어떤 방식이 좋을지' or (select page_count from public.studio_briefs where content_id = c.content_id) <> 1 or (select title from public.contents where id = c.content_id) <> '송년 인사' then raise exception 'FAIL okay after question %', to_jsonb(c); end if;
  v := pg_temp.meet(o, '모의 회의 안건입니다', '모의 결론', null, true);
  if public.svc_room_produce(v, 1, '{}') <> 'skipped' then raise exception 'FAIL mock'; end if;
  perform pg_temp.sub(o);
  begin perform public.room_produce(v, 1); raise exception 'FAIL mock by hand'; exception when invalid_parameter_value then null; end;
  -- 아주 긴 말이 이어져도 금액이 잘리지 않게 최근 말만 통째로 담는다
  v := pg_temp.meet(o, repeat('가', 1500) || '1,239,000원', '결론1');
  perform pg_temp.meet(o, '이번에는 ' || repeat('나', 600), '결론2', v);
  if public.svc_room_produce(v, 2, '{}') <> 'started' or strpos((pg_temp.camp(v, 2)).directive, '원') > 0 then raise exception 'FAIL truncated history'; end if;

  -- 시작할 수 없으면 회의는 그대로 두고 이유를 남기며, 사람이 다시 누를 수 있다. 그새 권한을 잃은 사람의 지시도 시작하지 않는다
  update public.ai_agents set is_enabled = false where code = 'claude-main';
  v := pg_temp.meet(o, '연말 안내 카드 만들어줘', '결론');
  if public.svc_room_produce(v, 1, '{}') <> 'failed' or (select error from public.ai_room_productions where room_id = v) not like '%claude-main%' or (select status from public.ai_rooms where id = v) <> 'idle' then raise exception 'FAIL failure'; end if;
  update public.ai_agents set is_enabled = true where code = 'claude-main';
  perform pg_temp.sub(o); perform public.room_produce(v, 1); perform pg_temp.sub('');
  if (pg_temp.camp(v)).status <> 'producing' then raise exception 'FAIL restart'; end if;
  v := pg_temp.meet(e, '연초 안내 카드 만들어줘', '결론');
  update public.admin_users set is_active = false where user_id::text = e;
  if public.svc_room_produce(v, 1, '{}') <> 'failed' then raise exception 'FAIL revoked author'; end if;
  update public.admin_users set is_active = true where user_id::text = e;
  -- 화면의 "지시 하나로 만들기"는 그대로이고 방향을 넣을 수 없다
  perform pg_temp.sub(o);
  c := (select x from public.studio_campaigns x where x.id = (public.studio_campaign_start('{"directive":"잇몸 건강 안내 카드뉴스 만들어줘","brief":"x"}') ->> 'campaign_id')::uuid);
  perform pg_temp.sub('');
  if c.brief is not null or strpos((select input ->> 'instruction' from public.work_tasks where id = c.cards_task_id), '회의에서 정한') > 0 then raise exception 'FAIL direct start'; end if;
end $$;
-- 초안 확인: 고치기·확정의 권한과 상태. 제작부터 확정까지의 전체 흐름은 tests/e2e/ai-room.e2e.ts
do $$
declare
  o constant text := '00000000-0000-0000-0000-000000000001'; e constant text := '00000000-0000-0000-0000-000000000004';
  v uuid; c public.studio_campaigns; b public.studio_briefs; x jsonb; t text; f text;
begin
  foreach f in array array['public.room_revise(uuid,int,text)', 'public.room_confirm(uuid,int)', 'private.room_revise(uuid,int,text)', 'private.room_confirm(uuid,int)'] loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('service_role', f, 'execute') then raise exception 'FAIL draft privileges %', f; end if;
  end loop;
  v := pg_temp.meet(o, '송년 인사 한 장을 만들어줘', '엽서로 만듭니다');
  if public.svc_room_produce(v, 1, '{"make":true,"title":"송년 인사","pages":1}') <> 'started' then raise exception 'FAIL draft start'; end if;
  c := pg_temp.camp(v);
  select * into b from public.studio_briefs where content_id = c.content_id;
  t := (select input ->> 'instruction' from public.work_tasks where id = c.cards_task_id);
  if strpos(t, 'ivory_gold') = 0 or strpos(t, '"layout":"basic"') = 0 or strpos(t, '[관리자가 본 초안]') > 0 then raise exception 'FAIL design prompt %', t; end if;
  -- 엽서형은 가격이 없는 1장만, 모르는 색은 기본값
  x := private.campaign_body(b, '{"design":"ivory_gold","layout":"postcard","pages":[{"headline":"감사합니다"}]}');
  if x #>> '{pages,0,template}' <> 'postcard' or x #>> '{brand,paper}' <> '#FBF6EA' or x #>> '{brand,name}' <> b.brand then raise exception 'FAIL postcard %', x; end if;
  if private.campaign_body(b, '{"layout":"postcard","pages":[{"headline":"a","price":"1원"}]}') #>> '{pages,0,template}' <> 'offer'
     or private.campaign_body(b, '{"layout":"postcard","pages":[{"headline":"a"},{"headline":"b"}]}') #>> '{pages,0,template}' <> 'cover' then raise exception 'FAIL postcard limits'; end if;
  x := private.campaign_body(b, '{"design":"<x>","pages":[{"headline":"a"}]}');
  if x -> 'style' <> '{"design":"clinic","layout":"basic"}' or x #>> '{brand,accent}' <> '#2BB3A3' then raise exception 'FAIL unknown design %', x; end if;

  perform pg_temp.sub(o);
  begin perform public.room_revise(v, 1, '금빛으로'); raise exception 'FAIL revise while making'; exception when object_not_in_prerequisite_state then null; end;
  begin perform public.room_confirm(v, 1); raise exception 'FAIL confirm while making'; exception when object_not_in_prerequisite_state then null; end;
  begin perform public.room_revise(v, 9, '금빛으로'); raise exception 'FAIL no draft'; exception when no_data_found then null; end;
  update public.studio_campaigns set status = 'blocked', blocked_reason = '확인할 점' where id = c.id;
  foreach t in array array['', ' ', '010-1234-5678 로 문의', repeat('가', 501)] loop
    begin perform public.room_revise(v, 1, t); raise exception 'FAIL note %', t; exception when invalid_parameter_value then null; end;
  end loop;
  perform pg_temp.sub('00000000-0000-0000-0000-000000000002');
  begin perform public.room_revise(v, 1, '금빛으로'); raise exception 'FAIL viewer revise'; exception when insufficient_privilege then null; end;
  -- 편집자가 고치면 AI 승인 위임이 풀리고, 확정은 못 한다
  perform pg_temp.sub(e);
  perform public.room_revise(v, 1, '금빛으로 바꿔줘');
  c := pg_temp.camp(v);
  if c.status <> 'producing' or c.round <> 2 or c.auto_approve or c.directive not like E'%\n[관리자 수정 요청] 금빛으로 바꿔줘' or c.base_draft is not null
     or strpos((select input ->> 'instruction' from public.work_tasks where id = c.cards_task_id), '확인할 점') = 0 then raise exception 'FAIL revise %', to_jsonb(c); end if;
  begin perform public.room_confirm(v, 1); raise exception 'FAIL editor confirm'; exception when insufficient_privilege then null; end;
  perform pg_temp.sub('');
end $$;
-- 즉시 실행: 할 일이 있을 때만, 정기 실행과 같은 차단 규칙으로 1건씩. 정기 차례는 쓰지 않는다
create temp table keep_s as select key, value from public.system_settings where key in ('automation.schedule', 'automation.worker');
do $$
declare j jsonb; k jsonb; s text; begin
  delete from public.schedule_runs;
  update public.worker_ticks set status = 'completed', finished_at = now() where status = 'running';
  update public.system_settings set value = value || '{"mode":"mock","enabled":true,"emergency_stop":false,"tick_interval_minutes":5}' where key = 'automation.worker';
  update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
  if public.svc_sched_kick('d', 'production', true, true) ->> 'reason' <> 'SCHEDULE_DISABLED' then raise exception 'FAIL kick switch'; end if;
  update public.system_settings set value = '{"enabled":true}' where key = 'automation.schedule';
  if public.svc_sched_kick('d', 'deploy-preview', false, true) ->> 'reason' <> 'NOT_PRODUCTION_DEPLOY' or public.svc_sched_kick('d', 'production', true, false) ->> 'reason' <> 'TRIGGER_NOT_CONFIGURED' then raise exception 'FAIL kick guards'; end if;
  update public.system_settings set value = value || '{"emergency_stop":true}' where key = 'automation.worker';
  if public.svc_sched_kick('d', 'production', true, true) ->> 'reason' <> 'EMERGENCY_STOP' then raise exception 'FAIL kick emergency'; end if;
  update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
  j := public.svc_sched_kick('d', 'production', true, true);
  if not (j ->> 'due')::boolean or length(j ->> 'nonce') <> 64 or public.svc_sched_kick('d', 'production', true, true) ->> 'reason' <> 'PREVIOUS_RUN_ACTIVE' then raise exception 'FAIL kick %', j; end if;
  if not (public.svc_sched_start((j ->> 'run_id')::uuid, j ->> 'nonce') ->> 'ok')::boolean then raise exception 'FAIL kick start'; end if;
  perform public.svc_sched_finish((j ->> 'run_id')::uuid, 'not_started', 'x');
  k := public.svc_sched_poll('d', 'production', true, true);
  if not (k ->> 'due')::boolean then raise exception 'FAIL kick used the regular slot %', k; end if;
  delete from public.schedule_runs;
  update public.studio_campaigns set status = 'cancelled' where status in ('producing', 'checking');
  if public.svc_sched_kick('d', 'production', true, true) ->> 'reason' <> 'NO_WORK' then raise exception 'FAIL kick without work'; end if;
  delete from public.scheduler_beats;
end $$;
update public.system_settings s set value = k.value from keep_s k where k.key = s.key;
delete from public.ai_rooms;
update public.system_settings s set value = k.value from keep_p k where k.key = s.key;
do $$ begin raise notice 'room_production PASSED'; end $$;
