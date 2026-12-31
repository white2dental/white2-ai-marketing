-- 단톡방 제작: 한 방에서 주제를 바꿔도 앞 주제가 섞이지 않게, 회의가 정한 장수가 OK 때 사라지지 않게 한다 (docs/AI_ROOM.md)
-- 실제 사례(2026-12-31): 스케일링 제작 뒤 같은 방에서 송년 인사 1장을 OK 했는데 스케일링 5장으로 등록됨. 함수 2개만 교체한다.

create or replace function private.room_start_production(p_room_id uuid, p_round int, p_request jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_dir text;
  v_brief text;
  v_id uuid;
begin
  select left(body, 4000) into v_brief from public.ai_room_messages
   where room_id = p_room_id and round = p_round and kind = 'conclusion' and not is_mock;
  if not found then raise exception 'no live conclusion' using errcode = '22023'; end if;
  -- 이 방에서 이미 제작한 회의까지는 끝난 안건이므로 뺀다(다른 주제가 섞이지 않게). 그 뒤의 말 중 최근 5회의까지,
  -- 금액이 중간에 잘리지 않도록 최근 말부터 통째로 들어가는 만큼만
  select string_agg(s.body, E'\n' order by s.round) into v_dir
    from (select m.round, m.body, sum(char_length(m.body) + 1) over (order by m.round desc) as total from public.ai_room_messages m
           where m.room_id = p_room_id and m.turn = 0 and m.round between p_round - 4 and p_round
             and m.round > coalesce((select max(p.round) from public.ai_room_productions p where p.room_id = p_room_id and p.round < p_round and p.status = 'started'), 0)) s where s.total <= 2001;
  if char_length(v_dir) < 10 then v_dir := '[단톡방 지시] ' || v_dir; end if;
  v_id := (private.campaign_start(jsonb_build_object('directive', v_dir, 'title', p_request ->> 'title',
    'channel', coalesce(p_request ->> 'channel', 'instagram_feed'), 'page_count', coalesce(p_request -> 'pages', '5'::jsonb),
    'auto_approve', private.has_min_role('admin')), v_brief) ->> 'campaign_id')::uuid;
  update public.ai_room_productions set status = 'started', campaign_id = v_id, error = null where room_id = p_room_id and round = p_round;
  perform private.collab_audit('ai_room.produce', 'ai_rooms', p_room_id::text, jsonb_build_object('round', p_round, 'campaign_id', v_id));
  return v_id;
end;
$$;

create or replace function public.svc_room_produce(p_room_id uuid, p_round int, p_request jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_rooms;
  v_author uuid;
  v_req jsonb;
  v_sub text := coalesce(current_setting('request.jwt.claim.sub', true), '');
begin
  select * into r from public.ai_rooms where id = p_room_id for update;
  -- 그새 관리자가 다시 말했으면 새 회의의 결론을 따른다
  if not found or r.status <> 'idle' or r.round is distinct from p_round or not r.is_live then return 'skipped'; end if;
  select author_id into v_author from public.ai_room_messages where room_id = p_room_id and round = p_round and turn = 0;
  v_req := jsonb_build_object(
    'title', nullif(left(regexp_replace(trim(coalesce(p_request ->> 'title', '')), '\s+', ' ', 'g'), 60), ''),
    'channel', case when p_request ->> 'channel' in ('instagram_feed', 'instagram_story', 'facebook_page', 'threads') then p_request ->> 'channel' else 'instagram_feed' end,
    'pages', case when p_request ->> 'pages' ~ '^[1-8]$' then (p_request ->> 'pages')::int else 5 end);
  insert into public.ai_room_productions (room_id, round, request) values (p_room_id, p_round, v_req) on conflict do nothing;
  if not found then return 'already'; end if;
  -- 원장이 만들라고 하지 않은 회의: 정한 제목·채널·장수만 남겨 두고, OK 하면 그대로 쓴다
  if p_request ->> 'make' = 'false' then return 'ready'; end if;
  if not coalesce((private.auto_setting('automation.room_production') ->> 'enabled')::boolean, false) then return 'ready'; end if;
  begin
    perform set_config('request.jwt.claim.sub', coalesce(v_author::text, ''), true);
    perform private.room_start_production(p_room_id, p_round, v_req);
    perform set_config('request.jwt.claim.sub', v_sub, true);
  exception when others then
    perform set_config('request.jwt.claim.sub', v_sub, true);
    update public.ai_room_productions set status = 'failed', error = left(sqlerrm, 300) where room_id = p_room_id and round = p_round;
    return 'failed';
  end;
  return 'started';
end;
$$;
