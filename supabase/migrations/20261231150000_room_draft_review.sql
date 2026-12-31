-- 단톡방 초안 확인: 만든 이미지를 단톡방에서 보고 → 고칠 점을 말하면 다시 만들고 → 확정한다 (docs/AI_ROOM.md)
-- AI 는 글자만 만들 수 있어 "금빛으로" 같은 말을 반영하지 못했다 → 정해 둔 색·배치 중에서 고르게 한다.
-- 새 실행 엔진·업로드 없음. 수정도 기존 제작·상대 AI 검수·최종 점검·예산 한도를 그대로 거친다.

alter table public.ai_room_productions
  add column edits jsonb not null default '[]'::jsonb,   -- 수정 요청 [{text, at}]
  add column confirmed_at timestamptz,                    -- 관리자가 최종 확정한 시각. 실제 업로드를 연결할 때 이 값이 있어야 한다
  add column confirmed_by uuid references auth.users (id) on delete set null;
create index ai_room_productions_confirmed_by_idx on public.ai_room_productions (confirmed_by);
-- 고치기 전 초안 {card, post}. 요청한 부분만 바꾸도록 제작 지시문에 함께 넣는다
alter table public.studio_campaigns add column base_draft jsonb;

-- 색: 글자 대비를 확인한 조합만(tests/studio-campaign.test.ts). 모르는 이름이면 기본값
create function private.campaign_palette(p_design text) returns jsonb language sql immutable set search_path = '' as $$
  select case p_design
    when 'ivory_gold' then '{"primary":"#6B4E1E","accent":"#8F6A24","ink":"#3A3732","paper":"#FBF6EA"}'
    when 'warm_coral' then '{"primary":"#8A3B2E","accent":"#B2452A","ink":"#2E2320","paper":"#FFF6F0"}'
    when 'fresh_green' then '{"primary":"#0C5A48","accent":"#177A5E","ink":"#17312A","paper":"#F2F8F4"}'
    else '{"primary":"#0B3B60","accent":"#2BB3A3","ink":"#14202B","paper":"#F7F5F0"}' end::jsonb;
$$;

create or replace function private.campaign_body(b public.studio_briefs, p_cards jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('schema', 'w2.layout.v1', 'format', b.formats -> 0,
    'style', jsonb_build_object('design', case when p_cards ->> 'design' in ('ivory_gold', 'warm_coral', 'fresh_green') then p_cards ->> 'design' else 'clinic' end,
                                'layout', case when p_cards ->> 'layout' = 'postcard' then 'postcard' else 'basic' end),
    'brand', private.campaign_palette(p_cards ->> 'design') || jsonb_build_object('logo_asset_id', null, 'name', b.brand),
    'pages', coalesce(jsonb_agg(
        jsonb_build_object(
          -- 엽서형은 가격·조건이 없는 1장짜리만
          'template', case when o.total = 1 and p_cards ->> 'layout' = 'postcard' and trim(coalesce(o.pg ->> 'price', '') || coalesce(o.pg ->> 'conditions', '')) = '' then 'postcard'
                           when o.total = 1 then 'offer' when o.n = 1 then 'cover' when o.n = o.total then 'closing'
                           when jsonb_typeof(o.pg -> 'items') = 'array' and jsonb_array_length(o.pg -> 'items') > 0 then 'list'
                           else 'headline' end,
          'texts', (select coalesce(jsonb_object_agg(k, trim(o.pg ->> k)), '{}'::jsonb)
                      from unnest(array['eyebrow', 'headline', 'body', 'price', 'conditions', 'cta', 'footnote']) k
                     where jsonb_typeof(o.pg -> k) = 'string' and trim(o.pg ->> k) <> ''))
        || case when jsonb_typeof(o.pg -> 'items') = 'array' and jsonb_array_length(o.pg -> 'items') > 0
                then jsonb_build_object('items', o.pg -> 'items') else '{}'::jsonb end
        order by o.n), '[]'::jsonb))
  from (select e.pg, e.n, count(*) over () as total
          from jsonb_array_elements(case when jsonb_typeof(p_cards -> 'pages') = 'array' then p_cards -> 'pages' else '[]'::jsonb end)
               with ordinality e(pg, n)
         where jsonb_typeof(e.pg) = 'object') o;
$$;

-- 제작·점검 지시문에 색·배치 선택과 고치기 전 초안을 넣는다(그 밖의 내용 변경 없음)
do $do$
declare v_def text; r text[];
begin
  v_def := pg_get_functiondef('private.campaign_produce(uuid, text)'::regprocedure);
  foreach r slice 1 in array array[
    ['{"pages":[{"eyebrow"', '{"design":"clinic","layout":"basic","pages":[{"eyebrow"'],
    ['|| E''\n- 첫 장은 관심을', '|| E''\n- design(색)은 다음 중 하나: clinic(흰 바탕·남색·청록, 기본), ivory_gold(아이보리·금빛), warm_coral(따뜻한 살구색), fresh_green(산뜻한 초록). layout 은 basic(왼쪽 정렬, 기본) 또는 postcard(가운데 정렬에 테두리를 두른 엽서, 1장짜리 인사·공지용). 지시와 방향에 맞는 것을 고릅니다''
    || E''\n- 첫 장은 관심을'],
    ['반드시 반영]\n'' || p_feedback end;', '반드시 반영]\n'' || p_feedback end
    || case when c.base_draft is null then '''' else E''\n\n[관리자가 본 초안]\n'' || c.base_draft::text
         || E''\n(마지막 [관리자 수정 요청]에서 말한 부분만 고치고, 나머지 글·design·layout 은 이 초안 그대로 둡니다. 요청과 상관없는 결과물이면 초안을 그대로 다시 냅니다)'' end;']] loop
    if array_length(string_to_array(v_def, r[1]), 1) <> 2 then raise exception 'campaign_produce 가 예상과 다릅니다: %', r[1]; end if;
    v_def := replace(v_def, r[1], r[2]);
  end loop;
  execute v_def;
  v_def := pg_get_functiondef('private.campaign_check(uuid)'::regprocedure);
  if array_length(string_to_array(v_def, '(v_body ->> ''pages'')'), 1) <> 2 then raise exception 'campaign_check 가 예상과 다릅니다'; end if;
  execute replace(v_def, '(v_body ->> ''pages'')', '(v_body ->> ''pages'') || E''\n색·배치: '' || coalesce(v_body ->> ''style'', ''기본'')');
end;
$do$;

-- 초안 고치기. 게시 준비까지 끝난 건은 승인을 철회하고(관리자만) 다시 만든다
create function private.room_revise(p_room_id uuid, p_round int, p_note text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_note text := trim(coalesce(p_note, ''));
  v_id uuid;
  c public.studio_campaigns;
  v_stage text;
  v_body jsonb;
begin
  perform private.collab_require('editor');
  if char_length(v_note) not between 2 and 500 then raise exception 'note 2..500 chars required' using errcode = '22023'; end if;
  if v_note ~ '01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}' or v_note ~ '[0-9]{6}[- ]?[1-4][0-9]{6}' then
    raise exception 'personal data in directive' using errcode = '22023';
  end if;
  select campaign_id into v_id from public.ai_room_productions where room_id = p_room_id and round = p_round;
  if v_id is null then raise exception 'no draft' using errcode = 'P0002'; end if;
  c := private.campaign_lock(v_id);
  if c.status not in ('ready', 'blocked', 'awaiting_owner') then raise exception 'draft is being made' using errcode = '55000'; end if;
  select stage into v_stage from public.studio_briefs where content_id = c.content_id for update;
  if v_stage = 'approved' then
    perform private.studio_withdraw(c.content_id, '단톡방 수정 요청: ' || v_note);
    v_stage := 'withdrawn';
  end if;
  if v_stage in ('withdrawn', 'review') then
    perform private.studio_set_stage_internal(c.content_id, 'revision', '단톡방 수정 요청 → 다시 제작', null);
  elsif v_stage not in ('brief', 'production', 'revision') then
    raise exception 'draft cannot be revised in stage %', v_stage using errcode = '22023';
  end if;
  select v.body into v_body from public.contents ct join public.content_versions v on v.id = ct.current_version_id where ct.id = c.content_id;
  update public.studio_campaigns set round = c.round + 1, max_round = c.round + 2, publish_plan_id = null,
         auto_approve = c.auto_approve and private.has_min_role('admin'),
         directive = c.directive || E'\n[관리자 수정 요청] ' || v_note,
         base_draft = case when v_body is null then null else jsonb_build_object('card', coalesce(v_body -> 'style', '{}'::jsonb) || jsonb_build_object('pages', v_body -> 'pages'), 'post', c.post) end
   where id = v_id;
  update public.ai_room_productions set edits = edits || jsonb_build_object('text', v_note, 'at', now()), confirmed_at = null, confirmed_by = null
   where room_id = p_room_id and round = p_round;
  perform private.campaign_stop_tasks(c);
  perform private.campaign_produce(v_id, c.blocked_reason);
  perform private.collab_audit('ai_room.revise', 'ai_rooms', p_room_id::text, jsonb_build_object('round', p_round, 'campaign_id', v_id, 'note', v_note));
end;
$$;

-- 최종 확정(관리자만). 기록만 남기며 업로드는 하지 않는다
create function private.room_confirm(p_room_id uuid, p_round int)
returns void language plpgsql security definer set search_path = '' as $$
declare v_id uuid; c public.studio_campaigns;
begin
  perform private.collab_require('admin');
  select campaign_id into v_id from public.ai_room_productions where room_id = p_room_id and round = p_round;
  if v_id is null then raise exception 'no draft' using errcode = 'P0002'; end if;
  c := private.campaign_lock(v_id);
  if c.status <> 'ready' or (select stage from public.studio_briefs where content_id = c.content_id) <> 'approved' then
    raise exception 'draft is not ready' using errcode = '55000';
  end if;
  update public.ai_room_productions set confirmed_at = now(), confirmed_by = auth.uid() where room_id = p_room_id and round = p_round and confirmed_at is null;
  if found then
    perform private.collab_audit('ai_room.confirm', 'ai_rooms', p_room_id::text, jsonb_build_object('round', p_round, 'campaign_id', v_id));
  end if;
end;
$$;
create function public.room_revise(p_room_id uuid, p_round int, p_note text)
returns void language sql security invoker set search_path = '' as $$ select private.room_revise(p_room_id, p_round, p_note) $$;
create function public.room_confirm(p_room_id uuid, p_round int)
returns void language sql security invoker set search_path = '' as $$ select private.room_confirm(p_room_id, p_round) $$;

revoke all on function private.campaign_palette(text), private.room_revise(uuid, int, text), private.room_confirm(uuid, int),
  public.room_revise(uuid, int, text), public.room_confirm(uuid, int) from public, anon, authenticated, service_role;
grant execute on function private.room_revise(uuid, int, text), private.room_confirm(uuid, int),
  public.room_revise(uuid, int, text), public.room_confirm(uuid, int) to authenticated;
