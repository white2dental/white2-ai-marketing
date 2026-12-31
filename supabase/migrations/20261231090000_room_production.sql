-- AI 단톡방 3단계: 회의 결론 → 자동 제작(studio_campaigns) 연결 (docs/AI_ROOM.md)
-- 새 실행 엔진 없음. 회의가 끝나면 기존 "지시 하나로 만들기"(GPT 카드 문구 + Claude 게시글 → 서로 검수 → 최종 점검 → 게시 준비)를 시작하기만 한다.
-- 실제 업로드는 여전히 없다. 기본 꺼짐(automation.room_production). 운영 적용은 관리자 승인 후.

-- 누가 한 말인지: 자동 제작은 그 사람의 현재 권한으로 시작한다
alter table public.ai_room_messages add column author_id uuid references auth.users (id) on delete set null;
alter table public.ai_room_messages alter column author_id set default auth.uid();
create index ai_room_messages_author_idx on public.ai_room_messages (author_id);

-- 회의 결론은 관리자 지시와 따로 둔다. 금액·비율 검사는 directive 만 근거로 하므로, 회의에서 AI 가 지어낸 가격은 통과하지 못한다
alter table public.studio_campaigns add column brief text check (char_length(brief) <= 4000);
create function private.campaign_direction(c public.studio_campaigns) returns text language sql immutable set search_path = '' as $$
  select c.directive || case when c.brief is null then '' else E'\n\n[회의에서 정한 방향]\n' || c.brief
    || E'\n(참고용입니다. 관리자 지시와 다르면 관리자 지시를, 지시가 여러 줄이면 마지막 말을 따릅니다. 회의에만 나온 가격·할인율·수치·병원 정보는 쓰지 않습니다)' end;
$$;
-- 제작·최종 점검 지시문에 방향을 함께 넣는다(그 밖의 내용 변경 없음)
do $$
declare f text; v_def text;
begin
  foreach f in array array['private.campaign_produce(uuid, text)', 'private.campaign_check(uuid)'] loop
    v_def := pg_get_functiondef(f::regprocedure);
    if array_length(string_to_array(v_def, '|| c.directive'), 1) <> 2 then raise exception '% 이 예상과 다릅니다', f; end if;
    execute replace(v_def, '|| c.directive', '|| private.campaign_direction(c)');
  end loop;
end;
$$;
-- 시작 함수 본체가 방향을 함께 받게 한다. 화면에서 부르는 studio_campaign_start 는 방향을 넣을 수 없고 동작도 그대로다
do $$
declare v_def text := pg_get_functiondef('private.studio_campaign_start(jsonb)'::regprocedure); r text[];
begin
  foreach r slice 1 in array array[
    ['private.studio_campaign_start(p jsonb)', 'private.campaign_start(p jsonb, p_brief text)'],
    ['(content_id, directive, auto_approve, created_by)', '(content_id, directive, auto_approve, created_by, brief)'],
    ['v_dir, v_auto, v_uid) returning', 'v_dir, v_auto, v_uid, p_brief) returning']] loop
    if array_length(string_to_array(v_def, r[1]), 1) <> 2 then raise exception 'studio_campaign_start 가 예상과 다릅니다: %', r[1]; end if;
    v_def := replace(v_def, r[1], r[2]);
  end loop;
  execute v_def;
end;
$$;
create or replace function private.studio_campaign_start(p jsonb) returns jsonb language sql security definer set search_path = '' as $$
  select private.campaign_start(p, null);
$$;

-- 회의 1번당 제작 1건. ready = 제작 요청은 있으나 자동 시작이 꺼져 있음, failed = 시작하지 못함(사람이 다시 누를 수 있음)
create table public.ai_room_productions (
  room_id uuid not null references public.ai_rooms (id) on delete cascade,
  round int not null,
  status text not null default 'ready' check (status in ('ready', 'started', 'failed')),
  request jsonb not null default '{}'::jsonb,   -- {title, channel, pages}
  campaign_id uuid unique references public.studio_campaigns (id) on delete set null,
  error text,
  created_at timestamptz not null default now(),
  primary key (room_id, round)
);
alter table public.ai_room_productions enable row level security;
revoke all on public.ai_room_productions from public, anon, authenticated, service_role;
grant select on public.ai_room_productions to authenticated;
create policy ai_room_productions_select on public.ai_room_productions for select to authenticated using ((select private.is_admin()));

insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
  ('automation.room_production', 'automation', '단톡방 결론 자동 제작',
   '켜면 실제 회의에서 제작을 지시했을 때 결론대로 카드뉴스와 게시글 제작을 바로 시작합니다. 끄면 단톡방의 버튼을 눌러야 시작합니다.',
   '{"enabled":false}'::jsonb, 'owner', true,
   '제작·검수 비용은 자동 협업 워커의 예산 한도 안에서만 발생합니다. 게시 준비까지만 하며 실제 업로드는 하지 않습니다.')
on conflict (key) do nothing;
create function private.room_production_validate() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.key = 'automation.room_production' and new.value is distinct from '{"enabled":true}'::jsonb and new.value is distinct from '{"enabled":false}'::jsonb then
    raise exception 'invalid value: automation.room_production' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger system_settings_room_production before insert or update of value on public.system_settings
  for each row execute function private.room_production_validate();

-- 제작 시작(지금 로그인한 사람의 권한으로). 지시 = 원장이 한 말 원문만, 방향 = 회의 결론
create function private.room_start_production(p_room_id uuid, p_round int, p_request jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_dir text;
  v_brief text;
  v_id uuid;
begin
  select left(body, 4000) into v_brief from public.ai_room_messages
   where room_id = p_room_id and round = p_round and kind = 'conclusion' and not is_mock;
  if not found then raise exception 'no live conclusion' using errcode = '22023'; end if;
  -- 최근 5회의의 말. 금액이 중간에 잘리지 않도록 최근 말부터 통째로 들어가는 만큼만
  select string_agg(s.body, E'\n' order by s.round) into v_dir
    from (select m.round, m.body, sum(char_length(m.body) + 1) over (order by m.round desc) as total from public.ai_room_messages m
           where m.room_id = p_room_id and m.turn = 0 and m.round between p_round - 4 and p_round) s where s.total <= 2001;
  if char_length(v_dir) < 10 then v_dir := '[단톡방 지시] ' || v_dir; end if;
  v_id := (private.campaign_start(jsonb_build_object('directive', v_dir, 'title', p_request ->> 'title',
    'channel', coalesce(p_request ->> 'channel', 'instagram_feed'), 'page_count', coalesce(p_request -> 'pages', '5'::jsonb),
    'auto_approve', private.has_min_role('admin')), v_brief) ->> 'campaign_id')::uuid;
  update public.ai_room_productions set status = 'started', campaign_id = v_id, error = null where room_id = p_room_id and round = p_round;
  perform private.collab_audit('ai_room.produce', 'ai_rooms', p_room_id::text, jsonb_build_object('round', p_round, 'campaign_id', v_id));
  return v_id;
end;
$$;

-- 서버: 회의가 끝난 직후 1회. 결론을 낸 GPT 가 "제작 요청"이라고 답한 회의만 부른다.
-- 로그인이 없는 서버 호출이므로 지시한 사람의 권한을 이 트랜잭션 안에서만 빌린다(그새 권한을 잃었으면 시작하지 못한다).
-- 관리자(admin 이상)의 지시면 AI 승인으로 게시 준비까지, 편집자의 지시면 관리자 승인 대기에서 멈춘다
create function public.svc_room_produce(p_room_id uuid, p_round int, p_request jsonb)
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

-- 사람이 누르는 "이 결론으로 제작". 자동 시작이 꺼져 있거나 실패했을 때, 또는 회의에서 요청하지 않았지만 만들고 싶을 때
create function private.room_produce(p_room_id uuid, p_round int)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_req jsonb;
begin
  perform private.collab_require('editor');
  insert into public.ai_room_productions as x (room_id, round) values (p_room_id, p_round)
  on conflict (room_id, round) do update set error = null where x.status <> 'started' returning request into v_req;
  if not found then raise exception 'production already started' using errcode = '55000'; end if;
  return private.room_start_production(p_room_id, p_round, v_req);
end;
$$;
create function public.room_produce(p_room_id uuid, p_round int)
returns uuid language sql security invoker set search_path = '' as $$ select private.room_produce(p_room_id, p_round) $$;

revoke all on function private.campaign_direction(public.studio_campaigns), private.campaign_start(jsonb, text), private.room_production_validate(),
  private.room_start_production(uuid, int, jsonb), public.svc_room_produce(uuid, int, jsonb), private.room_produce(uuid, int), public.room_produce(uuid, int)
  from public, anon, authenticated, service_role;
grant execute on function private.room_produce(uuid, int), public.room_produce(uuid, int) to authenticated;
grant execute on function public.svc_room_produce(uuid, int, jsonb) to service_role;
