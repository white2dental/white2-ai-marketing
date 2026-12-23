-- =====================================================================
-- 지시 1개 → 역할 분배 → 동시 제작 → 교차 검수 → 게시 준비 (docs/CONTENT_STUDIO.md 11절)
--
-- 새 실행 엔진 없음. 기존 자동 협업 워커(문서형 작업 수행 + 다른 AI 검수)와 Content Studio 를 잇기만 한다.
--   지시 → 작업 2개 동시 등록: GPT = 카드 문구, Claude = 게시글·해시태그 (서로 상대 결과를 검수)
--   → 둘 다 통과하면 서버가 검사·조립해 Content Studio 버전으로 저장 → 최종 점검 작업(Claude 9개 항목, GPT 가 재검수)
--   → 통과하면 승인·잠금·게시 준비 저장. 미달이면 의견을 붙여 AI 가 스스로 다시 제작(최대 2회)
--   → 그래도 안 되거나 문제가 될 요인이 보이면 멈추고 알림(notifications)으로 관리자에게 보고한다.
-- 단계 진행은 work_tasks 상태 변경 트리거가 한다. 비용은 기존 워커 예산 한도 안에서만 발생한다.
-- 실제 업로드는 미연동이다. 여기서 만드는 것은 게시 준비 데이터(studio_publish_plans)까지다.
--
-- AI 승인 범위: 관리자(admin 이상)가 지시할 때 "AI 가 통과시키면 게시 준비까지"를 선택한 건만, 사진·이미지 자산이 없는
--   문자 카드에 한한다. 사진이 들어간 건과 기존 수동 제작 건의 사람 시각 검수(studio_gate)는 그대로다.
-- =====================================================================

create table public.studio_campaigns (
  id               uuid primary key default gen_random_uuid(),
  content_id       uuid not null unique references public.contents (id) on delete cascade,
  directive        text not null check (char_length(directive) between 10 and 10000),   -- 멈춘 뒤 관리자 답변이 뒤에 붙는다
  auto_approve     boolean not null default false,
  status           text not null default 'producing' check (status in (
                     'producing', 'checking', 'awaiting_owner', 'ready', 'blocked', 'cancelled')),
  round            integer not null default 1,             -- 제작 회차
  max_round        integer not null default 3,             -- 관리자가 다시 지시하면 늘어난다
  cards_task_id    uuid references public.work_tasks (id) on delete set null,
  caption_task_id  uuid references public.work_tasks (id) on delete set null,
  check_task_id    uuid references public.work_tasks (id) on delete set null,
  post             jsonb,                                  -- {caption, hashtags[], cta}
  blocked_reason   text,
  publish_plan_id  uuid references public.studio_publish_plans (id) on delete set null,
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index studio_campaigns_created_idx on public.studio_campaigns (created_at desc);
create index studio_campaigns_cards_idx   on public.studio_campaigns (cards_task_id);
create index studio_campaigns_caption_idx on public.studio_campaigns (caption_task_id);
create index studio_campaigns_check_idx   on public.studio_campaigns (check_task_id);
create trigger studio_campaigns_touch before update on public.studio_campaigns
  for each row execute function private.touch_updated_at();
alter table public.studio_campaigns enable row level security;
grant select on public.studio_campaigns to authenticated;
revoke insert, update, delete on public.studio_campaigns from authenticated, anon;
create policy studio_campaigns_select on public.studio_campaigns for select to authenticated using ((select private.is_admin()));

-- ---------------------------------------------------------------------
-- 1. 게시 준비 저장: 본체를 사용자 확인과 분리 (내용 변경 없음. 자동 흐름은 p_uid = null)
-- ---------------------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('private.studio_save_publish_plan(uuid, jsonb)'::regprocedure);
  v_new text := v_def;
  r text[];
begin
  foreach r slice 1 in array array[
    ['private.studio_save_publish_plan(p_content_id uuid, p_plan jsonb)',
     'private.studio_save_publish_plan_as(p_content_id uuid, p_plan jsonb, p_uid uuid)'],
    ['v_uid uuid := private.collab_require(''editor'');', 'v_uid uuid := p_uid;']] loop
    if array_length(string_to_array(v_new, r[1]), 1) <> 2 then
      raise exception 'studio_save_publish_plan 이 예상과 다릅니다: %', r[1];
    end if;
    v_new := replace(v_new, r[1], r[2]);
  end loop;
  execute v_new;
end;
$$;
create or replace function private.studio_save_publish_plan(p_content_id uuid, p_plan jsonb)
returns jsonb language sql security definer set search_path = '' as $$
  select private.studio_save_publish_plan_as(p_content_id, p_plan, private.collab_require('editor'));
$$;

-- ---------------------------------------------------------------------
-- 2. AI 결과 해석·검사
-- ---------------------------------------------------------------------
-- 글자 수 한도: 모든 지원 규격에서 카드 글자가 잘리지 않는 값 (tests/studio-campaign.test.ts 가 실제 렌더러로 확인)
create function private.campaign_limits()
returns jsonb language sql immutable set search_path = '' as $$
  select '{"eyebrow":16,"headline":26,"body":80,"price":20,"conditions":50,"cta":14,"footnote":40,"item":22,"items":4,"short_body":36}'::jsonb;
$$;

-- AI 응답에서 JSON 객체 1개를 꺼낸다(코드 울타리·앞뒤 설명 허용). 형식 오류면 null
create function private.campaign_json(p_text text)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare v jsonb;
begin
  v := substring(p_text from '\{.*\}')::jsonb;
  return case when jsonb_typeof(v) = 'object' then v end;
exception when others then
  return null;
end;
$$;

-- 카드 문구 → 레이아웃 본문(w2.layout.v1). 배치·색·규격은 서버가 정하고 AI 값은 글자만 받는다
create function private.campaign_body(b public.studio_briefs, p_cards jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('schema', 'w2.layout.v1', 'format', b.formats -> 0,
    'brand', jsonb_build_object('primary', '#0B3B60', 'accent', '#2BB3A3', 'ink', '#14202B', 'paper', '#F7F5F0',
                                'logo_asset_id', null, 'name', b.brand),
    'pages', coalesce(jsonb_agg(
        jsonb_build_object(
          'template', case when o.total = 1 then 'offer' when o.n = 1 then 'cover' when o.n = o.total then 'closing'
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

-- 문구 속 금액·비율을 통째로 꺼내 표기를 맞춘다(39만9천원, 19,000원, ₩9,900, 50프로 …)
create function private.campaign_amounts(p_text text)
returns text[] language sql immutable set search_path = '' as $$
  select coalesce(array_agg(distinct case when x ~ '^[₩￦]' then rtrim(substr(x, 2), '.') || '원' else regexp_replace(x, '(퍼센트|프로|％)$', '%') end), '{}')
    from (select regexp_replace(m[1], '[\s,]', '', 'g') as x
            from regexp_matches(p_text, '((?:[0-9][0-9,.]*\s*(?:천|백|십)?\s*(?:억|만)?\s*)+(?:원|%|％|퍼센트|프로)|[₩￦]\s*[0-9][0-9,.]*)', 'g') m) s;
$$;

-- 광고 문구 공통 검사: 금지 표현 + 지시에 없는 금액·비율(AI 가 지어낸 가격·수치) + 연락처·주민번호 형태
create function private.campaign_text_issues(b public.studio_briefs, p_directive text, p_text text)
returns text[] language plpgsql stable security definer set search_path = '' as $$
declare
  v_out text[] := '{}';
  v_known text[] := private.campaign_amounts(p_directive || E'\n;' || array_to_string(b.required_copy || b.price_terms, E'\n;'));
  x text;
begin
  foreach x in array (private.studio_blocked_phrases() || b.prohibitions) loop
    if length(trim(x)) > 0 and strpos(lower(p_text), lower(trim(x))) > 0 then
      v_out := v_out || ('금지 표현: ' || trim(x));
    end if;
  end loop;
  foreach x in array private.campaign_amounts(p_text) loop
    if not x = any (v_known) then v_out := v_out || ('지시에 없는 금액·비율: ' || x); end if;
  end loop;
  if p_text ~ '01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}' or p_text ~ '[0-9]{6}[- ]?[1-4][0-9]{6}' then
    v_out := v_out || '개인 연락처·주민등록번호 형태'::text;
  end if;
  return v_out;
end;
$$;

create function private.campaign_cards_issues(b public.studio_briefs, p_directive text, p_body jsonb)
returns text[] language plpgsql stable security definer set search_path = '' as $$
declare
  lim jsonb := private.campaign_limits();
  v_out text[] := '{}';
  v_items text := '';
  pg jsonb; n integer := 0; k text; v_max integer; i jsonb;
begin
  for i in select value from jsonb_array_elements(private.studio_lint(b.content_id, p_body) -> 'issues') loop
    -- 금지 표현은 아래 공통 검사가 항목(items)까지 포함해 본다
    if i ->> 'severity' = 'block' and i ->> 'code' <> 'BLOCKED_PHRASE' then
      v_out := v_out || (case i ->> 'code'
        when 'PAGE_COUNT' then '장수가 다름(필요 ' || b.page_count || '장)'
        when 'REQUIRED_COPY_MISSING' then '필수 문구가 원문 그대로 없음: ' || (i ->> 'detail')
        when 'PRICE_TERM_MISMATCH' then '가격·조건 문구가 원문 그대로 없음: ' || (i ->> 'detail')
        else i ->> 'code' end);
    end if;
  end loop;
  for pg in select value from jsonb_array_elements(p_body -> 'pages') loop
    n := n + 1;
    if coalesce(pg -> 'texts' ->> 'headline', '') = '' then v_out := v_out || (n || '장: 제목 없음'); end if;
    for k in select jsonb_object_keys(pg -> 'texts') loop
      -- 큰 제목(표지)·항목·가격 상자가 있는 장은 본문 자리가 좁다
      v_max := case when k = 'body' and (pg ->> 'template' in ('cover', 'closing', 'list') or pg -> 'texts' ? 'price') then lim ->> 'short_body' else lim ->> k end;
      if char_length(pg -> 'texts' ->> k) > v_max then
        v_out := v_out || (n || '장 ' || k || ': ' || v_max || '자 초과');
      end if;
      if strpos(pg -> 'texts' ->> k, E'\n') > 0 then v_out := v_out || (n || '장 ' || k || ': 줄바꿈 사용'); end if;
    end loop;
    if pg -> 'texts' ? 'price' and (pg ->> 'template' in ('cover', 'closing') or pg -> 'texts' ? 'footnote') then
      v_out := v_out || (n || '장: price 는 가운데 장에만, footnote 없이 쓴다');
    end if;
    if pg ? 'items' then
      if pg ->> 'template' <> 'list' then v_out := v_out || (n || '장: 첫 장·마지막 장·1장짜리에는 items 를 쓸 수 없음'); end if;
      if pg -> 'texts' ? 'price' or pg -> 'texts' ? 'conditions' or pg -> 'texts' ? 'footnote' then
        v_out := v_out || (n || '장: items 가 있는 장에는 price·conditions·footnote 를 쓸 수 없음');
      end if;
      if jsonb_array_length(pg -> 'items') > (lim ->> 'items')::integer then v_out := v_out || (n || '장: items ' || (lim ->> 'items') || '개 초과'); end if;
      for i in select value from jsonb_array_elements(pg -> 'items') loop
        if jsonb_typeof(i) <> 'string' or char_length(i #>> '{}') not between 1 and (lim ->> 'item')::integer then
          v_out := v_out || (n || '장 items: 항목은 1~' || (lim ->> 'item') || '자 글자여야 함');
        end if;
        v_items := v_items || E'\n' || (i #>> '{}');
      end loop;
    end if;
  end loop;
  return v_out || private.campaign_text_issues(b, p_directive, private.studio_text_of(p_body) || v_items);
end;
$$;

create function private.campaign_post_issues(b public.studio_briefs, p_directive text, p_post jsonb)
returns text[] language plpgsql stable security definer set search_path = '' as $$
declare
  v_out text[] := '{}';
  v_text text;
begin
  if p_post is null or jsonb_typeof(p_post -> 'caption') is distinct from 'string' or jsonb_typeof(p_post -> 'hashtags') is distinct from 'array' then
    return array['형식 오류: {"caption","hashtags","cta"} JSON 한 개가 아님'];
  end if;
  v_text := (p_post ->> 'caption') || E'\n' || coalesce(p_post ->> 'cta', '') || E'\n' || (p_post ->> 'hashtags');
  if char_length(p_post ->> 'caption') not between 20 and 1500 then v_out := v_out || 'caption 은 20~1500자'::text; end if;
  if char_length(coalesce(p_post ->> 'cta', '')) > 40 then v_out := v_out || 'cta 는 40자 이하'::text; end if;
  if jsonb_array_length(p_post -> 'hashtags') not between 1 and 15
     or exists (select 1 from jsonb_array_elements(p_post -> 'hashtags') t where jsonb_typeof(t) <> 'string' or t #>> '{}' !~ '^#?[^\s#]{1,50}$') then
    v_out := v_out || 'hashtags 는 띄어쓰기 없는 단어 1~15개'::text;
  end if;
  return v_out || private.campaign_text_issues(b, p_directive, v_text);
end;
$$;

-- ---------------------------------------------------------------------
-- 3. 작업 등록·중단·재제작
-- ---------------------------------------------------------------------
-- 참여 중인 에이전트 조회. 호출자는 관리자·서버이므로 에이전트 신원(require_verified_identity)은 요구하지 않는다
create function private.campaign_agent(p_code text)
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare v uuid;
begin
  select id into v from public.ai_agents where code = p_code and is_enabled;
  if v is null then raise exception 'agent % is not enabled', p_code using errcode = '55000'; end if;
  return v;
end;
$$;

create function private.campaign_task(c public.studio_campaigns, p_agent text, p_kind text, p_type text, p_instruction text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_agent uuid := private.campaign_agent(p_agent);
  b public.studio_briefs;
  v_id uuid;
begin
  select * into b from public.studio_briefs where content_id = c.content_id;
  insert into public.work_tasks (title, task_type, status, priority, assigned_agent_id, created_by, created_by_actor, input,
                                 is_test, requires_approval, max_attempts, parent_task_id, content_id, idempotency_key)
  select left('[' || p_kind || ' ' || c.round || '회차] ' || ct.title, 300), p_type, 'assigned', 2, v_agent, c.created_by, 'system',
         jsonb_build_object('instruction', p_instruction, 'campaign_id', c.id), false, false, 3, b.task_id, c.content_id,
         'campaign:' || c.id || ':' || p_kind || ':' || c.round
    from public.contents ct where ct.id = c.content_id
  returning id into v_id;
  perform private.collab_add_message(v_id, 'system', null, null, v_agent, 'instruction', p_instruction, null, null, 'campaign');
  return v_id;
end;
$$;

create function private.campaign_produce(p_id uuid, p_feedback text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  c public.studio_campaigns;
  b public.studio_briefs;
  lim jsonb := private.campaign_limits();
  v_common text;
  v_cards uuid;
  v_post uuid;
begin
  select * into c from public.studio_campaigns where id = p_id;
  select * into b from public.studio_briefs where content_id = c.content_id;
  v_common := E'[관리자 지시]\n' || c.directive
    || E'\n\n[조건]\n- 브랜드: ' || b.brand || E'\n- 게시할 곳: ' || b.channel
    || case when cardinality(b.required_copy) > 0 then E'\n- 필수 문구(카드에 한 글자도 바꾸지 말고 포함): ' || array_to_string(b.required_copy, ' / ') else '' end
    || case when cardinality(b.price_terms) > 0 then E'\n- 가격·조건(카드에 한 글자도 바꾸지 말고 포함): ' || array_to_string(b.price_terms, ' / ')
            else E'\n- 가격·할인율은 쓰지 않는다(지시에 있는 것만, 적힌 표기 그대로 가능)' end
    || E'\n- 의료광고 금지: 치료 효과 보장·과장, 최상급 표현, 비교, 치료 전후, 환자 후기, 환자 개인정보. 지시에 없는 수치·경력·장비를 지어내지 않는다'
    || E'\n- 쓰면 자동으로 막히는 표현: ' || array_to_string(private.studio_blocked_phrases() || b.prohibitions, ', ')
    || case when p_feedback is null then '' else E'\n\n[지난 회차에서 고쳐야 할 점 — 반드시 반영]\n' || p_feedback end;
  v_cards := private.campaign_task(c, 'gpt-main', '카드 문구', 'copywriting',
    E'카드뉴스에 들어갈 글자를 작성하십시오. JSON 한 개만 출력합니다(설명·코드 울타리 없음).\n\n' || v_common
    || E'\n\n[출력 형식]\n{"pages":[{"eyebrow":"","headline":"","body":"","items":[],"cta":"","footnote":""}]}'
    || E'\n- pages 는 정확히 ' || b.page_count || '개. headline 은 모든 장에 필수, 나머지는 필요할 때만'
    || E'\n- 첫 장은 관심을 끄는 표지, 마지막 장은 정리와 안내. items 는 가운데 장에서만'
    || E'\n- 가격·조건이 있으면 가운데 한 장에 "price"·"conditions" 를 추가(표지·마지막 장, items·footnote 와 같은 장에는 불가)'
    || format(E'\n- 글자 수(공백 포함) 한도: eyebrow %s, headline %s, body %s(첫 장·마지막 장·items 나 price 있는 장은 %s), items 항목 %s자·최대 %s개, price %s, conditions %s, cta %s, footnote %s. 줄바꿈 없음',
              lim ->> 'eyebrow', lim ->> 'headline', lim ->> 'body', lim ->> 'short_body', lim ->> 'item', lim ->> 'items',
              lim ->> 'price', lim ->> 'conditions', lim ->> 'cta', lim ->> 'footnote'));
  v_post := private.campaign_task(c, 'claude-main', '게시글', 'copywriting',
    E'카드뉴스와 함께 올릴 게시글을 작성하십시오. JSON 한 개만 출력합니다(설명·코드 울타리 없음). 카드 문구는 다른 AI 가 동시에 만들고 있습니다.\n\n' || v_common
    || E'\n\n[출력 형식]\n{"caption":"","hashtags":["",""],"cta":""}'
    || E'\n- caption 200~600자, 줄바꿈 가능. hashtags 5~12개(띄어쓰기 없음). cta 40자 이하');
  update public.studio_campaigns set status = 'producing', cards_task_id = v_cards, caption_task_id = v_post, check_task_id = null,
         blocked_reason = null where id = p_id;
end;
$$;

create function private.campaign_notify(c public.studio_campaigns, p_head text, p_body text)
returns void language sql security definer set search_path = '' as $$
  insert into public.notifications (severity, category, title, body, link_path, related_table, related_id)
  select 'high', 'quality', left(p_head || ct.title, 200), left(p_body, 2000), '/content-studio', 'studio_campaigns', c.id
    from public.contents ct where ct.id = c.content_id;
$$;

-- 멈추고 관리자에게 보고
create function private.campaign_block(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare c public.studio_campaigns;
begin
  update public.studio_campaigns set status = 'blocked', blocked_reason = left(p_reason, 2000)
   where id = p_id and status <> 'blocked' returning * into c;
  if not found then return; end if;
  perform private.campaign_notify(c, '확인 필요: ', p_reason);
  perform private.collab_audit('studio.campaign_blocked', 'studio_campaigns', p_id::text, jsonb_build_object('reason', left(p_reason, 500)));
end;
$$;

-- 미달: AI 끼리 의견을 반영해 다시 제작. 회차를 다 쓰면 보고
create function private.campaign_revise(p_id uuid, p_feedback text)
returns void language plpgsql security definer set search_path = '' as $$
declare c public.studio_campaigns;
begin
  select * into c from public.studio_campaigns where id = p_id;
  if c.round >= c.max_round then
    perform private.campaign_block(p_id, 'AI 가 ' || c.round || E'회 만들었지만 기준을 통과하지 못했습니다.\n' || p_feedback);
    return;
  end if;
  update public.studio_campaigns set round = round + 1 where id = p_id;
  perform private.campaign_produce(p_id, p_feedback);
end;
$$;

-- ---------------------------------------------------------------------
-- 4. 최종 점검·승인
-- ---------------------------------------------------------------------
create function private.campaign_check(p_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  c public.studio_campaigns;
  b public.studio_briefs;
  v_body jsonb;
  v_task uuid;
begin
  select * into c from public.studio_campaigns where id = p_id;
  select * into b from public.studio_briefs where content_id = c.content_id;
  select v.body into v_body from public.content_versions v join public.contents ct on ct.current_version_id = v.id where ct.id = c.content_id;
  v_task := private.campaign_task(c, 'claude-main', '최종 점검', 'draft_review',
    E'게시 직전 최종 점검입니다. 아래 카드 문구와 게시글을 함께 보고 JSON 한 개만 출력하십시오(설명·코드 울타리 없음).'
    || E'\n\n[관리자 지시]\n' || c.directive
    || E'\n\n[카드]\n' || (v_body ->> 'pages') || E'\n\n[게시글]\n' || c.post::text
    || E'\n\n[출력 형식]\n{"scores":{' || (select string_agg('"' || k || '":0', ',') from jsonb_array_elements_text(private.studio_review_policy() -> 'keys') k)
    || E'},"passed":true,"issues":[""],"owner_concern":"","comment":""}'
    || E'\n- 점수는 0~100. 합격 조건: 평균 ' || (private.studio_review_policy() ->> 'pass_score') || E' 이상, korean_text·medical_ad_compliance·price_terms_match 는 '
    || (private.studio_review_policy() ->> 'critical_min') || E' 이상, 나머지 ' || (private.studio_review_policy() ->> 'criterion_min') || ' 이상. 하나라도 어긋나면 passed 는 false'
    || E'\n- 사진 없는 문자 카드입니다. anatomy_photo 는 의학·해부학 서술의 정확성으로, final_visual·typography_layout 은 문구의 길이·흐름으로 평가합니다(완성 이미지는 제공되지 않음)'
    || E'\n- issues: 고칠 점을 구체적으로. 없으면 빈 배열'
    || E'\n- owner_concern: 고쳐 써도 해결되지 않고 병원이 직접 판단해야 하는 문제(법적 위험, 사실 확인이 필요한 내용, 지시 자체의 문제)가 있을 때만 한 문장. [관리자 답변]으로 이미 답한 것은 다시 묻지 않습니다. 없으면 빈 문자열');
  update public.studio_campaigns set status = 'checking', check_task_id = v_task where id = p_id;
end;
$$;

create function private.campaign_finish(p_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  c public.studio_campaigns;
  b public.studio_briefs;
  v public.content_versions;
  g jsonb;
  v_reasons text[];
  v_approval uuid;
  v_manifest jsonb;
  v_plan jsonb;
begin
  select * into c from public.studio_campaigns where id = p_id;
  select * into b from public.studio_briefs where content_id = c.content_id for update;
  select cv.* into v from public.content_versions cv join public.contents ct on ct.current_version_id = cv.id where ct.id = c.content_id;
  if not c.auto_approve then
    update public.studio_campaigns set status = 'awaiting_owner' where id = p_id;
    perform private.campaign_notify(c, '승인 대기: ', 'AI 제작과 검수가 끝났습니다. 확인 후 승인해 주십시오.');
    return;
  end if;
  -- 사람 시각 검수 항목만 관리자 위임으로 대신하고, 나머지 승인 조건은 기존 게이트를 그대로 쓴다. 자산이 있으면 위임 대상이 아니다
  g := private.studio_gate(v.id);
  select coalesce(array_agg(r), '{}') into v_reasons from jsonb_array_elements_text(g -> 'reasons') r
   where r <> 'HUMAN_VISUAL_REVIEW_REQUIRED' and r <> 'REVIEWS_REQUIRED:1/2';
  if cardinality(private.studio_body_asset_ids(v.body)) > 0 then v_reasons := v_reasons || 'HUMAN_VISUAL_REVIEW_REQUIRED'::text; end if;
  if cardinality(v_reasons) > 0 then
    perform private.campaign_block(p_id, '승인 조건 미달: ' || array_to_string(v_reasons, ', '));
    return;
  end if;
  update public.content_versions set lint = g -> 'lint', locked_at = now() where id = v.id;
  insert into public.approvals (content_id, version_id, task_id, status, requested_by_actor, decided_at, comment)
  values (c.content_id, v.id, b.task_id, 'approved', 'agent', now(),
          'AI 승인: GPT 제작·Claude 최종 점검·GPT 재검수 통과. 지시할 때 관리자가 위임한 건(campaign ' || c.id || ')')
  returning id into v_approval;
  v_manifest := private.studio_build_manifest(v.id, v_approval, null);
  insert into public.studio_release_manifests (content_id, version_id, approval_id, manifest, manifest_sha256)
  values (c.content_id, v.id, v_approval, v_manifest, private.studio_sha256(v_manifest));
  perform private.studio_set_stage_internal(c.content_id, 'approved', 'AI 승인(관리자 위임)', v.id);
  v_plan := private.studio_save_publish_plan_as(c.content_id, c.post || jsonb_build_object('channel', b.channel), null);
  update public.work_tasks set status = 'done', progress_pct = 100, completed_at = now(),
         result_summary = '지시 1개 자동 제작 완료 — 게시 준비 저장(실제 업로드 미연동)'
   where id = b.task_id and status in ('queued', 'assigned');
  update public.studio_campaigns set status = 'ready', publish_plan_id = (v_plan ->> 'plan_id')::uuid where id = p_id;
end;
$$;

-- ---------------------------------------------------------------------
-- 5. 진행: 작업 상태가 바뀔 때마다 다음 단계를 정한다
-- ---------------------------------------------------------------------
-- 정해진 AI 가 만들고 상대 AI 가 그 결과를 검수해 통과시켰는가. 완료 처리만 된 작업·담당이 바뀐 작업은 통과로 보지 않는다
create function private.campaign_reviewed(p_task uuid, p_author uuid, p_reviewer uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.work_tasks t
      join lateral (select r.agent_id, r.finished_at from public.task_runs r where r.task_id = t.id and r.status = 'succeeded'
                     order by r.attempt_no desc limit 1) run on true
      join lateral (select q.reviewer_agent_id, q.passed, q.reviewed_at from public.quality_reviews q where q.task_id = t.id
                     order by q.reviewed_at desc limit 1) rv on true
     where t.id = p_task and t.assigned_agent_id = p_author and run.agent_id = p_author
       and rv.passed and rv.reviewer_agent_id = p_reviewer and rv.reviewed_at >= run.finished_at);
$$;

create function private.campaign_advance(p_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  c public.studio_campaigns;
  b public.studio_briefs;
  tc public.work_tasks;
  tp public.work_tasks;
  v_gpt uuid;
  v_claude uuid;
  v_out jsonb;
  v_body jsonb;
  v_post jsonb;
  v_issues text[];
  v_iss jsonb;
  v_fb text;
  v_pass boolean;
  v_ver uuid;
  v_stage text;
begin
  select * into c from public.studio_campaigns where id = p_id for update;
  if c.status not in ('producing', 'checking', 'blocked') then return; end if;
  select * into b from public.studio_briefs where content_id = c.content_id for update;
  select id into v_gpt from public.ai_agents where code = 'gpt-main';
  select id into v_claude from public.ai_agents where code = 'claude-main';

  for tc in select * from public.work_tasks where id in (c.cards_task_id, c.caption_task_id, c.check_task_id)
                                              and status in ('on_hold', 'failed', 'cancelled') loop
    perform private.campaign_block(p_id, '"' || tc.title || '" 작업이 멈췄습니다: ' || coalesce(tc.hold_reason, tc.last_error, tc.status::text));
    return;
  end loop;

  if c.check_task_id is null then
    select * into tc from public.work_tasks where id = c.cards_task_id;
    select * into tp from public.work_tasks where id = c.caption_task_id;
    if tc.status is distinct from 'done' or tp.status is distinct from 'done' then return; end if;
    if not private.campaign_reviewed(tc.id, v_gpt, v_claude) or not private.campaign_reviewed(tp.id, v_claude, v_gpt) then
      perform private.campaign_block(p_id, '상대 AI 의 검수 기록 없이 완료된 작업이 있어 멈췄습니다.');
      return;
    end if;
    if b.stage not in ('brief', 'production', 'revision') then
      perform private.campaign_block(p_id, '제작 화면에서 단계가 직접 바뀌어 자동 진행을 멈췄습니다(현재 ' || b.stage || ').');
      return;
    end if;
    v_out := private.campaign_json(tc.output ->> 'text');
    v_post := private.campaign_json(tp.output ->> 'text');
    if v_out is null then
      v_issues := array['카드: JSON 형식 오류 또는 응답이 중간에 잘림'];
    else
      v_body := private.campaign_body(b, v_out);
      select coalesce(array_agg('카드 ' || x), '{}') into v_issues from unnest(private.campaign_cards_issues(b, c.directive, v_body)) x;
    end if;
    v_issues := v_issues || coalesce((select array_agg('게시글 ' || x) from unnest(private.campaign_post_issues(b, c.directive, v_post)) x), '{}');
    if cardinality(v_issues) > 0 then
      perform private.campaign_revise(p_id, array_to_string(v_issues, E'\n'));
      return;
    end if;
    v_post := jsonb_build_object('caption', v_post ->> 'caption', 'hashtags', v_post -> 'hashtags', 'cta', coalesce(v_post ->> 'cta', ''));
    if b.stage = 'brief' then
      update public.studio_briefs set plan = jsonb_build_object('summary', c.directive), concept = jsonb_build_object('copy', v_out -> 'pages')
       where content_id = c.content_id;
      foreach v_stage in array array['plan', 'copy_concept', 'production'] loop
        perform private.studio_set_stage_internal(c.content_id, v_stage, '지시 1개 자동 제작', null, v_gpt);
      end loop;
    end if;
    v_ver := (private.studio_save_version_internal(c.content_id, v_body, '자동 제작 ' || c.round || '회차', null, v_gpt, tc.id) ->> 'version_id')::uuid;
    perform private.studio_set_stage_internal(c.content_id, 'review', '교차 검수 통과 → 최종 점검', v_ver, v_gpt);
    update public.studio_campaigns set post = v_post where id = p_id;
    perform private.campaign_check(p_id);
    return;
  end if;

  select * into tc from public.work_tasks where id = c.check_task_id;
  if tc.status is distinct from 'done' then return; end if;
  if not private.campaign_reviewed(tc.id, v_claude, v_gpt) then
    perform private.campaign_block(p_id, '상대 AI 의 검수 기록 없이 완료된 작업이 있어 멈췄습니다.');
    return;
  end if;
  -- 사람이 하위 작업에 지시를 더한 건은 위임 범위를 벗어난다 → 관리자 승인으로 돌린다
  if exists (select 1 from public.task_messages where task_id in (c.cards_task_id, c.caption_task_id, c.check_task_id) and from_actor = 'user') then
    update public.studio_campaigns set auto_approve = false where id = p_id;
  end if;
  select current_version_id into v_ver from public.contents where id = c.content_id;
  if b.stage <> 'review' or not exists (select 1 from public.content_versions where id = v_ver and created_by_agent = v_gpt and task_id = c.cards_task_id) then
    perform private.campaign_block(p_id, '제작 화면에서 내용이 직접 바뀌어 자동 진행을 멈췄습니다.');
    return;
  end if;
  v_out := private.campaign_json(tc.output ->> 'text');
  if v_out is null or private.studio_review_total(v_out -> 'scores') is null or jsonb_typeof(v_out -> 'passed') is distinct from 'boolean' then
    perform private.campaign_block(p_id, '최종 점검 결과를 읽을 수 없습니다(형식 오류). 다시 지시하면 새로 제작합니다.');
    return;
  end if;
  v_iss := coalesce((select jsonb_agg(jsonb_build_object('detail', x, 'severity', 'warn'))
                       from jsonb_array_elements_text(case when jsonb_typeof(v_out -> 'issues') = 'array' then v_out -> 'issues' else '[]'::jsonb end) x
                      where trim(x) <> ''), '[]'::jsonb);
  v_pass := (v_out ->> 'passed')::boolean and cardinality(private.studio_review_shortfalls(v_out -> 'scores', v_iss)) = 0;
  perform private.studio_review_internal(v_ver, v_claude, v_out -> 'scores', null, v_pass, v_iss, v_out ->> 'comment');
  if trim(coalesce(v_out ->> 'owner_concern', '')) <> '' then
    perform private.campaign_block(p_id, '게시 전에 병원 판단이 필요합니다: ' || (v_out ->> 'owner_concern'));
  elsif v_pass then
    perform private.campaign_finish(p_id);
  else
    perform private.studio_set_stage_internal(c.content_id, 'revision', '최종 점검 미달 → 다시 제작', v_ver, v_claude);
    v_fb := concat_ws(E'\n', (select string_agg(x ->> 'detail', E'\n') from jsonb_array_elements(v_iss) x), v_out ->> 'comment',
                      array_to_string(private.studio_review_shortfalls(v_out -> 'scores', v_iss), ', '));
    perform private.campaign_revise(p_id, v_fb);
  end if;
end;
$$;

-- 진행 중 오류가 나도 AI 의 결과·검수 제출은 성공해야 한다 → 오류는 건을 멈추고 보고로 남긴다
create function private.campaign_task_changed()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  select id into v_id from public.studio_campaigns where new.id in (cards_task_id, caption_task_id, check_task_id);
  if v_id is null then return null; end if;
  begin
    perform private.campaign_advance(v_id);
  exception when others then
    perform private.campaign_block(v_id, '자동 진행 오류: ' || sqlerrm);
  end;
  return null;
end;
$$;
create trigger work_tasks_campaign after update of status on public.work_tasks
  for each row when (old.status is distinct from new.status and new.status in ('done', 'on_hold', 'failed', 'cancelled'))
  execute function private.campaign_task_changed();

-- 상태가 바뀌지 않아 위 트리거가 못 보는 정체(검수 호출 한도·과금 확인 대기·예산 소진 등)를 워커 실행이 끝날 때마다 확인해 보고한다.
-- 뒤늦게 작업이 끝나면 멈춘 건도 이어서 진행된다
create function private.campaign_stall_check()
returns trigger language plpgsql security definer set search_path = '' as $$
declare x record;
begin
  begin
    for x in select c.id, t.title from public.studio_campaigns c
               join public.work_tasks t on t.id in (c.cards_task_id, c.caption_task_id, c.check_task_id)
              where c.status in ('producing', 'checking') and t.status not in ('done', 'cancelled') and t.updated_at < now() - interval '3 hours' loop
      perform private.campaign_block(x.id, '"' || x.title || '" 작업이 3시간 넘게 진행되지 않습니다. 예산 한도나 이전 호출의 과금 확인이 필요할 수 있습니다.');
    end loop;
  exception when others then
    raise warning 'campaign_stall_check: %', sqlerrm;
  end;
  return null;
end;
$$;
create trigger worker_ticks_campaign_stall after update of status on public.worker_ticks
  for each row when (old.status is distinct from new.status) execute function private.campaign_stall_check();

-- ---------------------------------------------------------------------
-- 6. 관리자 화면 함수
-- ---------------------------------------------------------------------
create function private.studio_campaign_start(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('editor');
  v_dir text := trim(coalesce(p ->> 'directive', ''));
  v_pages integer := coalesce((p ->> 'page_count')::integer, 5);
  v_auto boolean := coalesce((p ->> 'auto_approve')::boolean, false);
  v_channel text := coalesce(p ->> 'channel', 'instagram_feed');
  v_fmt jsonb;
  v_long text;
  r jsonb;
  c public.studio_campaigns;
begin
  if char_length(v_dir) not between 10 and 2000 then raise exception 'directive 10..2000 chars required' using errcode = '22023'; end if;
  if v_pages not between 1 and 8 then raise exception 'page_count 1..8' using errcode = '22023'; end if;
  if v_dir ~ '01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}' or v_dir ~ '[0-9]{6}[- ]?[1-4][0-9]{6}' then
    raise exception 'personal data in directive' using errcode = '22023';
  end if;
  if v_auto and not private.has_min_role('admin') then
    raise exception 'auto_approve requires admin' using errcode = '42501';
  end if;
  v_fmt := case v_channel when 'instagram_feed' then '{"ratio":"4:5","width":1080,"height":1350}'
                          when 'instagram_story' then '{"ratio":"9:16","width":1080,"height":1920}'
                          when 'facebook_page' then '{"ratio":"4:5","width":1080,"height":1350}'
                          when 'threads' then '{"ratio":"4:5","width":1080,"height":1350}' end::jsonb;
  if v_fmt is null then raise exception 'channel not supported' using errcode = '22023'; end if;
  perform private.campaign_agent('gpt-main'), private.campaign_agent('claude-main');   -- 둘 다 참여 중이어야 시작
  r := private.studio_create(jsonb_build_object(
    'title', left(coalesce(nullif(trim(p ->> 'title'), ''), split_part(v_dir, E'\n', 1)), 60),
    'deliverable', case when v_pages = 1 then 'ad_image' else 'card_news' end, 'brand', '화이트이치과', 'purpose', v_dir,
    'channel', v_channel, 'formats', jsonb_build_array(v_fmt), 'page_count', v_pages,
    'required_copy', coalesce(p -> 'required_copy', '[]'::jsonb), 'price_terms', coalesce(p -> 'price_terms', '[]'::jsonb)));
  select x into v_long from public.studio_briefs b, unnest(b.required_copy || b.price_terms) x
   where b.content_id = (r ->> 'content_id')::uuid and char_length(x) > 50 limit 1;
  if v_long is not null then raise exception 'required text too long (50): %', left(v_long, 20) using errcode = '22023'; end if;
  insert into public.studio_campaigns (content_id, directive, auto_approve, created_by)
  values ((r ->> 'content_id')::uuid, v_dir, v_auto, v_uid) returning * into c;
  perform private.campaign_produce(c.id, null);
  perform private.collab_audit('studio.campaign_start', 'studio_campaigns', c.id::text,
    jsonb_build_object('content_id', c.content_id, 'auto_approve', v_auto));
  return jsonb_build_object('campaign_id', c.id, 'content_id', c.content_id);
end;
$$;

create function private.studio_campaign_list()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.collab_require('viewer');
  return coalesce((select jsonb_agg(x order by x ->> 'created_at' desc) from (
    select jsonb_build_object('id', c.id, 'content_id', c.content_id, 'title', ct.title, 'channel', b.channel, 'stage', b.stage, 'status', c.status,
             'round', c.round, 'auto_approve', c.auto_approve, 'blocked_reason', c.blocked_reason, 'created_at', c.created_at,
             'updated_at', c.updated_at,
             'tasks', (select jsonb_object_agg(k.kind, jsonb_build_object('id', t.id, 'status', t.status))
                         from (values ('cards', c.cards_task_id), ('caption', c.caption_task_id), ('check', c.check_task_id)) k(kind, id)
                         join public.work_tasks t on t.id = k.id)) as x
      from public.studio_campaigns c join public.contents ct on ct.id = c.content_id
      join public.studio_briefs b on b.content_id = c.content_id
     order by c.created_at desc limit 20) s), '[]'::jsonb);
end;
$$;

-- 잠금 순서 = 작업 → 건 (AI 결과 제출과 같은 순서, 교착 방지)
create function private.campaign_lock(p_id uuid)
returns public.studio_campaigns language plpgsql security definer set search_path = '' as $$
declare
  a public.studio_campaigns;
  c public.studio_campaigns;
begin
  select * into a from public.studio_campaigns where id = p_id;
  if not found then raise exception 'campaign not found' using errcode = 'P0002'; end if;
  perform 1 from public.work_tasks where id in (a.cards_task_id, a.caption_task_id, a.check_task_id) order by id for update;
  select * into c from public.studio_campaigns where id = p_id for update;
  if (c.cards_task_id, c.caption_task_id, c.check_task_id) is distinct from (a.cards_task_id, a.caption_task_id, a.check_task_id) then
    raise exception 'campaign changed, try again' using errcode = '40001';
  end if;
  return c;
end;
$$;

-- 멈춘 건: 관리자가 방향을 적으면 AI 가 이어서 다시 만든다(추가 2회)
create function private.studio_campaign_retry(p_id uuid, p_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.studio_campaigns;
  b public.studio_briefs;
  v_note text := left(trim(coalesce(p_note, '')), 500);
begin
  perform private.collab_require('editor');
  c := private.campaign_lock(p_id);
  if c.status not in ('blocked', 'awaiting_owner') then raise exception 'only waiting campaign can be retried' using errcode = '22023'; end if;
  select * into b from public.studio_briefs where content_id = c.content_id for update;
  if b.stage = 'review' then
    perform private.studio_set_stage_internal(c.content_id, 'revision', '관리자 방향 반영 → 다시 제작', null);
  elsif b.stage not in ('brief', 'production', 'revision') then
    raise exception 'campaign cannot be retried in stage %', b.stage using errcode = '22023';
  end if;
  if v_note ~ '01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}' or v_note ~ '[0-9]{6}[- ]?[1-4][0-9]{6}' then
    raise exception 'personal data in directive' using errcode = '22023';
  end if;
  -- 답변을 지시에 붙여 제작·검사·최종 점검 모두가 본다(이미 답한 문제를 다시 묻지 않도록)
  update public.studio_campaigns set round = c.round + 1, max_round = c.round + 2,
         auto_approve = c.auto_approve and private.has_min_role('admin'),   -- 편집자가 방향을 바꾸면 위임은 풀린다
         directive = c.directive || case when v_note = '' then '' else E'\n[관리자 답변] ' || v_note end where id = p_id;
  perform private.campaign_stop_tasks(c);
  perform private.campaign_produce(p_id, c.blocked_reason);
  perform private.collab_audit('studio.campaign_retry', 'studio_campaigns', p_id::text, jsonb_build_object('note', left(p_note, 500)));
  return jsonb_build_object('ok', true);
end;
$$;

-- 아직 시작하지 않은 하위 작업을 취소(실행 중인 호출은 건드리지 않고 결과만 쓰지 않는다)
create function private.campaign_stop_tasks(c public.studio_campaigns)
returns void language sql security definer set search_path = '' as $$
  update public.work_tasks set status = 'cancelled', hold_reason = null
   where id in (c.cards_task_id, c.caption_task_id, c.check_task_id) and status in ('queued', 'assigned', 'on_hold', 'review');
$$;

create function private.studio_campaign_cancel(p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare c public.studio_campaigns;
begin
  perform private.collab_require('admin');
  c := private.campaign_lock(p_id);
  update public.studio_campaigns set status = 'cancelled' where id = p_id and status not in ('ready', 'cancelled');
  if not found then raise exception 'campaign cannot be cancelled' using errcode = '22023'; end if;
  perform private.campaign_stop_tasks(c);
  perform private.collab_audit('studio.campaign_cancel', 'studio_campaigns', p_id::text, '{}'::jsonb);
  return jsonb_build_object('ok', true);
end;
$$;

create function public.studio_campaign_start(p jsonb) returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_campaign_start(p); $$;
create function public.studio_campaign_list() returns jsonb language sql stable security invoker set search_path = '' as $$ select private.studio_campaign_list(); $$;
create function public.studio_campaign_retry(p_id uuid, p_note text default null) returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_campaign_retry(p_id, p_note); $$;
create function public.studio_campaign_cancel(p_id uuid) returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_campaign_cancel(p_id); $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'private') and (p.proname like 'campaign\_%' or p.proname like 'studio\_campaign\_%'
                                                          or p.proname = 'studio_save_publish_plan_as') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.proname like 'studio\_campaign\_%' then execute format('grant execute on function %s to authenticated', f.sig); end if;
  end loop;
end;
$$;
