-- =====================================================================
-- Phase 3-A Content Studio — 광고 이미지·카드뉴스 제작센터 (docs/CONTENT_STUDIO.md)
--
-- 추가만 한다(기존 마이그레이션·기존 함수 무수정). 기존 테이블에는 열만 추가하고 기존 행에는 영향 없음.
--   1. 제작 의뢰서(studio_briefs) + 단계 이력(studio_stage_events)
--   2. content_versions: 잠금·변형안 이름·서버 검사 결과 / content_assets: 역할·잠금·민감도·모의 여부
--   3. 서버 검사(private.studio_lint): 필수 문구·가격·조건 원문 일치, 금지 표현, 규격, 모의 자산, 민감 자산
--   4. 승인 게이트(private.studio_gate): 검사 통과 + 작성자가 아닌 검수자 2명 이상 합격(에이전트 교차 검수 1 이상)
--      + 불합격 0 + 모의 자산 0 → 관리자 승인 시 버전 잠금. 잠긴 버전은 트리거로 수정 불가
--   5. 비공개 저장소 버킷 content-studio(15MB, png/jpeg/webp) + 경로·역할 정책
--   6. 직접 쓰기 차단: contents·content_versions·content_assets·quality_reviews 는 감사 로그가 남는 함수로만
--      (현재 화면·서버에서 직접 쓰기를 사용하는 곳 없음 — 조회 정책은 유지)
--
-- 자동 워커와의 경계: 제작 작업 유형 'content_studio' 는 private.auto_worker_task_type_ok 목록에 없다
--   → 2-B/2-C 텍스트 워커가 소비하지 않는다(무수정, 테스트로 확인).
-- 실제 이미지 생성 호출: 이미지 단가 기반 비용 가드가 아직 없으므로 이 단계에서는 서버에 실제 호출 경로가 없다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 기존 테이블 확장 (열 추가만)
-- ---------------------------------------------------------------------
alter table public.content_versions
  add column if not exists variant_label text,
  add column if not exists lint          jsonb,
  add column if not exists has_mock      boolean not null default false,
  add column if not exists locked_at     timestamptz,
  add column if not exists locked_by     uuid references auth.users (id) on delete set null;

alter table public.content_assets
  add column if not exists asset_role  text,
  add column if not exists locked      boolean not null default false,
  add column if not exists sensitivity text not null default 'none',
  add column if not exists consent_ref text,
  add column if not exists external_transfer_allowed boolean not null default false,
  add column if not exists is_mock     boolean not null default false,
  add column if not exists sha256      text,
  add column if not exists original_name text,
  add column if not exists uploaded_by uuid references auth.users (id) on delete set null;

alter table public.content_assets
  add constraint content_assets_role_chk check (asset_role is null or asset_role in (
    'logo', 'doctor_photo', 'clinical_photo', 'facility_photo', 'reference', 'final_artwork', 'ai_background', 'other')),
  add constraint content_assets_sensitivity_chk check (sensitivity in ('none', 'staff_face', 'clinical', 'patient_identifiable')),
  -- Phase 3-A: 외부(AI 공급사) 전송 허용은 어떤 자산에도 없다. 별도 권한·동의·보안 검토 후 새 마이그레이션으로만 해제
  add constraint content_assets_no_external_transfer_chk check (external_transfer_allowed = false),
  -- 모의 결과물은 저장소 파일이 없고 실제 산출물로 쓰일 수 없다
  add constraint content_assets_mock_chk check (not is_mock or (storage_path is null and asset_role = 'ai_background'));

-- ---------------------------------------------------------------------
-- 2. 제작 의뢰서 + 단계 이력
-- ---------------------------------------------------------------------
create table public.studio_briefs (
  content_id       uuid primary key references public.contents (id) on delete cascade,
  deliverable      text not null check (deliverable in ('ad_image', 'card_news')),
  brand            text not null,
  branch           text,
  purpose          text not null,
  channel          text not null check (channel in (
                     'instagram_feed', 'instagram_story', 'kakao_channel', 'naver_blog', 'web_banner',
                     'youtube_thumbnail', 'print', 'other')),
  formats          jsonb not null,           -- [{"ratio":"1:1","width":1080,"height":1080}, ...]
  page_count       integer not null default 1 check (page_count between 1 and 20),
  audience         text,
  required_copy    text[] not null default '{}',   -- 결과물에 원문 그대로 들어가야 하는 문구
  price_terms      text[] not null default '{}',   -- 가격·조건 원문(한 글자도 바뀌면 안 됨)
  reference_notes  text,
  tone             text,
  prohibitions     text[] not null default '{}',   -- 의뢰자가 지정한 금지 표현
  delivery_formats text[] not null default '{png}',
  stage            text not null default 'brief' check (stage in (
                     'brief', 'plan', 'copy_concept', 'production', 'review', 'revision', 'approved', 'rejected', 'cancelled')),
  plan             jsonb,                    -- 기획안
  concept          jsonb,                    -- 카피·시각 콘셉트
  task_id          uuid references public.work_tasks (id) on delete set null,  -- 공동 작업실 작업(이력 연결)
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint studio_briefs_formats_chk check (jsonb_typeof(formats) = 'array' and jsonb_array_length(formats) between 1 and 6),
  constraint studio_briefs_pages_chk check (deliverable = 'card_news' or page_count = 1),
  constraint studio_briefs_delivery_chk check (delivery_formats <@ array['png', 'jpg', 'svg', 'pdf', 'json']::text[]
                                               and cardinality(delivery_formats) >= 1)
);
create index studio_briefs_stage_idx on public.studio_briefs (stage, updated_at desc);
create trigger studio_briefs_touch before update on public.studio_briefs
  for each row execute function private.touch_updated_at();

create table public.studio_stage_events (
  id          uuid primary key default gen_random_uuid(),
  content_id  uuid not null references public.contents (id) on delete cascade,
  from_stage  text,
  to_stage    text not null,
  version_id  uuid references public.content_versions (id) on delete set null,
  actor_type  public.actor_type not null,
  actor_user  uuid references auth.users (id) on delete set null,
  actor_agent uuid references public.ai_agents (id) on delete set null,
  note        text,
  created_at  timestamptz not null default now()
);
create index studio_stage_events_content_idx on public.studio_stage_events (content_id, created_at);

alter table public.studio_briefs       enable row level security;
alter table public.studio_stage_events enable row level security;
grant select on public.studio_briefs, public.studio_stage_events to authenticated;
create policy studio_briefs_select on public.studio_briefs for select to authenticated using ((select private.is_admin()));
create policy studio_stage_events_select on public.studio_stage_events for select to authenticated
  using ((select private.is_admin()));

-- ---------------------------------------------------------------------
-- 3. 직접 쓰기 차단 (모든 쓰기는 아래 함수로 → 역할 검사·감사 로그·게이트 우회 불가)
-- ---------------------------------------------------------------------
drop policy if exists contents_insert on public.contents;
drop policy if exists contents_update on public.contents;
drop policy if exists content_versions_insert on public.content_versions;
drop policy if exists content_versions_update on public.content_versions;
drop policy if exists content_assets_insert on public.content_assets;
drop policy if exists content_assets_update on public.content_assets;
drop policy if exists quality_reviews_insert on public.quality_reviews;
drop policy if exists quality_reviews_update on public.quality_reviews;
revoke insert, update, delete on public.contents, public.content_versions, public.content_assets, public.quality_reviews
  from authenticated;

-- 잠긴(승인된) 버전은 어떤 경로로도 수정·삭제할 수 없다 (함수·서비스 키 포함)
create or replace function private.studio_version_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.locked_at is not null then
    raise exception 'version % is locked (승인된 버전은 수정할 수 없습니다. 새 버전을 만드십시오)', old.id
      using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;
create trigger content_versions_lock_guard before update or delete on public.content_versions
  for each row execute function private.studio_version_guard();

-- 잠금 지정 자산(로고·의료진 사진·실제 임상 사진·최종 artwork)은 파일·메타데이터를 바꿀 수 없다
create or replace function private.studio_asset_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.locked and (new.storage_path is distinct from old.storage_path or new.sha256 is distinct from old.sha256
                     or new.mime_type is distinct from old.mime_type or new.width is distinct from old.width
                     or new.height is distinct from old.height or new.locked is distinct from old.locked) then
    raise exception 'asset % is locked (원본 변경 금지)', old.id using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger content_assets_lock_guard before update on public.content_assets
  for each row execute function private.studio_asset_guard();

-- ---------------------------------------------------------------------
-- 4. 금지 표현·검사
--    의료법 제56조(의료광고 금지 사항)·의료광고 심의 기준을 참고한 보수적 목록. 법률 자문을 대체하지 않는다.
--    화면 미리보기 검사(src/lib/studio/lint.ts STUDIO_BLOCKED_PHRASES)와 같아야 한다 — 테스트로 확인
-- ---------------------------------------------------------------------
create or replace function private.studio_blocked_phrases()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array['완치', '100%', '부작용 없', '부작용이 없', '무통', '통증 없', '통증이 없', '보장', '최고', '최상',
               '유일', '국내 최초', '세계 최초', '1위', '반드시 낫', '영구적', '평생 보증', '전후 비교', '비포 애프터']::text[];
$$;

create or replace function private.studio_ratio_ok(p_ratio text, p_w integer, p_h integer)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_w between 320 and 4096 and p_h between 320 and 4096 and case p_ratio
    when '1:1'  then p_w = p_h
    when '2:1'  then p_w = 2 * p_h
    when '9:16' then p_w * 16 = p_h * 9
    when '10:7' then p_w * 7 = p_h * 10
    when '4:3'  then p_w * 3 = p_h * 4
    when 'custom' then true
    else false end;
$$;

-- 버전 본문(w2.layout.v1)의 모든 텍스트를 이어 붙인다 (원문 일치 검사용)
create or replace function private.studio_text_of(p_body jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce(string_agg(v.value, E'\n'), '')
  from jsonb_array_elements(coalesce(p_body -> 'pages', '[]'::jsonb)) as pg(page)
  cross join lateral jsonb_each_text(coalesce(pg.page -> 'texts', '{}'::jsonb)) as v(key, value);
$$;

-- 서버 검사: {ok, issues:[{code, severity(block|warn), detail}]}
create or replace function private.studio_lint(p_content_id uuid, p_body jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  b public.studio_briefs;
  v_text text := private.studio_text_of(p_body);
  v_issues jsonb := '[]'::jsonb;
  v_phrase text;
  v_page jsonb;
  v_pages integer := jsonb_array_length(coalesce(p_body -> 'pages', '[]'::jsonb));
  v_fmt jsonb := p_body -> 'format';
  v_asset_ids uuid[];
  a record;
begin
  select * into b from public.studio_briefs where content_id = p_content_id;
  if not found then
    return jsonb_build_object('ok', false, 'issues', jsonb_build_array(jsonb_build_object('code', 'NO_BRIEF', 'severity', 'block')));
  end if;
  if coalesce(p_body ->> 'schema', '') <> 'w2.layout.v1' then
    v_issues := v_issues || jsonb_build_object('code', 'BAD_SCHEMA', 'severity', 'block');
  end if;

  -- 규격: 의뢰서에 있는 규격이어야 하고 비율이 맞아야 한다
  if v_fmt is null or not exists (
       select 1 from jsonb_array_elements(b.formats) f
        where f ->> 'ratio' = v_fmt ->> 'ratio'
          and (f ->> 'width')::integer = (v_fmt ->> 'width')::integer
          and (f ->> 'height')::integer = (v_fmt ->> 'height')::integer)
     or not private.studio_ratio_ok(v_fmt ->> 'ratio', (v_fmt ->> 'width')::integer, (v_fmt ->> 'height')::integer) then
    v_issues := v_issues || jsonb_build_object('code', 'FORMAT_MISMATCH', 'severity', 'block', 'detail', v_fmt);
  end if;

  -- 페이지 수
  if v_pages < 1 or v_pages > 20
     or (b.deliverable = 'ad_image' and v_pages <> 1)
     or (b.deliverable = 'card_news' and v_pages <> b.page_count) then
    v_issues := v_issues || jsonb_build_object('code', 'PAGE_COUNT', 'severity', 'block',
      'detail', jsonb_build_object('expected', b.page_count, 'actual', v_pages));
  end if;

  -- 필수 문구·가격·조건: 원문 그대로(공백 포함) 들어 있어야 한다
  foreach v_phrase in array b.required_copy loop
    if strpos(v_text, v_phrase) = 0 then
      v_issues := v_issues || jsonb_build_object('code', 'REQUIRED_COPY_MISSING', 'severity', 'block', 'detail', v_phrase);
    end if;
  end loop;
  foreach v_phrase in array b.price_terms loop
    if strpos(v_text, v_phrase) = 0 then
      v_issues := v_issues || jsonb_build_object('code', 'PRICE_TERM_MISMATCH', 'severity', 'block', 'detail', v_phrase);
    end if;
  end loop;

  -- 금지 표현(공통 + 의뢰서 지정)
  foreach v_phrase in array (private.studio_blocked_phrases() || b.prohibitions) loop
    if length(trim(v_phrase)) > 0 and strpos(lower(v_text), lower(trim(v_phrase))) > 0 then
      v_issues := v_issues || jsonb_build_object('code', 'BLOCKED_PHRASE', 'severity', 'block', 'detail', trim(v_phrase));
    end if;
  end loop;

  -- 가독성(경고): 제목 40자, 본문 160자 초과
  for v_page in select value from jsonb_array_elements(coalesce(p_body -> 'pages', '[]'::jsonb)) loop
    if char_length(coalesce(v_page -> 'texts' ->> 'headline', '')) > 40 then
      v_issues := v_issues || jsonb_build_object('code', 'HEADLINE_TOO_LONG', 'severity', 'warn',
        'detail', left(v_page -> 'texts' ->> 'headline', 20));
    end if;
    if char_length(coalesce(v_page -> 'texts' ->> 'body', '')) > 160 then
      v_issues := v_issues || jsonb_build_object('code', 'BODY_TOO_LONG', 'severity', 'warn');
    end if;
  end loop;

  -- 참조 자산: 같은 콘텐츠의 자산만, 모의 자산·동의 없는 민감 자산 차단
  select array_agg(distinct x::uuid) into v_asset_ids
  from (
    select pg.page -> 'background' ->> 'asset_id' as x from jsonb_array_elements(coalesce(p_body -> 'pages', '[]'::jsonb)) pg(page)
    union all
    select pg.page -> 'photo' ->> 'asset_id' from jsonb_array_elements(coalesce(p_body -> 'pages', '[]'::jsonb)) pg(page)
    union all
    select p_body -> 'brand' ->> 'logo_asset_id'
  ) s where x is not null and x ~ '^[0-9a-f-]{36}$';

  for a in select ca.id, ca.content_id, ca.is_mock, ca.sensitivity, ca.consent_ref, ca.asset_role
           from public.content_assets ca where ca.id = any (coalesce(v_asset_ids, '{}')) loop
    if a.content_id <> p_content_id then
      v_issues := v_issues || jsonb_build_object('code', 'FOREIGN_ASSET', 'severity', 'block', 'detail', a.id);
    end if;
    if a.is_mock then
      v_issues := v_issues || jsonb_build_object('code', 'MOCK_ASSET', 'severity', 'block', 'detail', a.id);
    end if;
    if a.sensitivity <> 'none' and coalesce(trim(a.consent_ref), '') = '' then
      v_issues := v_issues || jsonb_build_object('code', 'SENSITIVE_NO_CONSENT', 'severity', 'block', 'detail', a.id);
    end if;
  end loop;
  if coalesce(cardinality(v_asset_ids), 0) > (select count(*) from public.content_assets where id = any (coalesce(v_asset_ids, '{}'))) then
    v_issues := v_issues || jsonb_build_object('code', 'UNKNOWN_ASSET', 'severity', 'block');
  end if;

  return jsonb_build_object(
    'ok', not exists (select 1 from jsonb_array_elements(v_issues) i where i ->> 'severity' = 'block'),
    'issues', v_issues,
    'has_mock', exists (select 1 from public.content_assets where id = any (coalesce(v_asset_ids, '{}')) and is_mock),
    'checked_at', now());
end;
$$;

-- ---------------------------------------------------------------------
-- 5. 내부 헬퍼
-- ---------------------------------------------------------------------
create or replace function private.studio_brief_for_update(p_content_id uuid)
returns public.studio_briefs
language plpgsql
security definer
set search_path = ''
as $$
declare
  b public.studio_briefs;
begin
  select * into b from public.studio_briefs where content_id = p_content_id for update;
  if not found then
    raise exception 'studio content not found' using errcode = 'P0002';
  end if;
  return b;
end;
$$;

-- 단계 전이표 (승인·불합격은 studio_decide 로만)
create or replace function private.studio_transition_ok(p_from text, p_to text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_to = 'cancelled' then p_from not in ('approved', 'cancelled')
    else (p_from, p_to) in (('brief', 'plan'), ('plan', 'copy_concept'), ('copy_concept', 'production'),
                            ('production', 'review'), ('review', 'revision'), ('revision', 'review'),
                            ('plan', 'brief'), ('copy_concept', 'plan'), ('production', 'copy_concept'))
  end;
$$;

create or replace function private.studio_set_stage_internal(p_content_id uuid, p_to text, p_note text, p_version uuid,
                                                            p_agent uuid default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_from text;
begin
  select stage into v_from from public.studio_briefs where content_id = p_content_id;
  update public.studio_briefs set stage = p_to where content_id = p_content_id;
  update public.contents set status = case p_to
      when 'brief' then 'draft' when 'plan' then 'draft' when 'copy_concept' then 'draft'
      when 'production' then 'in_production' when 'revision' then 'in_production'
      when 'review' then 'in_review' when 'approved' then 'completed' when 'rejected' then 'failed'
      when 'cancelled' then 'archived' end::public.content_status,
      completed_at = case when p_to = 'approved' then now() else completed_at end
   where id = p_content_id;
  insert into public.studio_stage_events (content_id, from_stage, to_stage, version_id, actor_type, actor_user, actor_agent, note)
  values (p_content_id, v_from, p_to, p_version,
          case when p_agent is not null then 'agent' when auth.uid() is not null then 'user' else 'system' end::public.actor_type,
          auth.uid(), p_agent, left(p_note, 1000));
  perform private.collab_audit('studio.stage', 'contents', p_content_id::text,
    jsonb_build_object('from', v_from, 'to', p_to, 'version_id', p_version), p_agent);
end;
$$;

-- 형식 검증: w2.layout.v1 최소 구조·크기 제한(본문 200KB)
create or replace function private.studio_body_valid(p_body jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_body is not null and jsonb_typeof(p_body) = 'object'
     and p_body ->> 'schema' = 'w2.layout.v1'
     and jsonb_typeof(p_body -> 'pages') = 'array'
     and jsonb_array_length(p_body -> 'pages') between 1 and 20
     and jsonb_typeof(p_body -> 'format') = 'object'
     and octet_length(p_body::text) <= 200000;
$$;

create or replace function private.studio_save_version_internal(p_content_id uuid, p_body jsonb, p_note text,
                                                               p_variant text, p_agent uuid, p_task uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  b public.studio_briefs := private.studio_brief_for_update(p_content_id);
  v_no integer;
  v_lint jsonb;
  v_id uuid;
begin
  if b.stage not in ('production', 'revision') then
    raise exception 'versions can be saved only in production/revision stage (현재 %)', b.stage using errcode = '22023';
  end if;
  if not private.studio_body_valid(p_body) then
    raise exception 'invalid layout body (w2.layout.v1, 1~20 pages, 200KB 이하)' using errcode = '22023';
  end if;
  v_lint := private.studio_lint(p_content_id, p_body);
  select coalesce(max(version_no), 0) + 1 into v_no from public.content_versions where content_id = p_content_id;
  insert into public.content_versions (content_id, version_no, body, change_note, created_by_actor, created_by_user,
                                       created_by_agent, task_id, variant_label, lint, has_mock)
  values (p_content_id, v_no, p_body, left(p_note, 1000),
          case when p_agent is not null then 'agent' else 'user' end::public.actor_type,
          case when p_agent is null then auth.uid() end, p_agent, coalesce(p_task, b.task_id),
          nullif(left(trim(coalesce(p_variant, '')), 40), ''), v_lint, coalesce((v_lint ->> 'has_mock')::boolean, false))
  returning id into v_id;
  update public.contents set current_version_id = v_id where id = p_content_id;
  perform private.collab_audit('studio.version_saved', 'content_versions', v_id::text,
    jsonb_build_object('content_id', p_content_id, 'version_no', v_no, 'lint_ok', v_lint -> 'ok'), p_agent);
  return jsonb_build_object('version_id', v_id, 'version_no', v_no, 'lint', v_lint);
end;
$$;

-- 승인 게이트: {ok, reasons[]}
create or replace function private.studio_gate(p_version_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.content_versions;
  b public.studio_briefs;
  v_lint jsonb;
  v_reasons text[] := '{}';
  v_pass_score numeric := coalesce((private.auto_setting('quality.criteria') ->> 'pass_score')::numeric, 85);
  v_passers integer;
  v_agent_passers integer;
begin
  select * into v from public.content_versions where id = p_version_id;
  if not found then
    return jsonb_build_object('ok', false, 'reasons', array['VERSION_NOT_FOUND']);
  end if;
  select * into b from public.studio_briefs where content_id = v.content_id;
  if not found then
    return jsonb_build_object('ok', false, 'reasons', array['NOT_STUDIO_CONTENT']);
  end if;
  if b.stage <> 'review' then v_reasons := v_reasons || ('STAGE_NOT_REVIEW:' || b.stage); end if;
  if (select current_version_id from public.contents where id = v.content_id) is distinct from v.id then
    v_reasons := v_reasons || 'NOT_CURRENT_VERSION'::text;
  end if;
  if v.locked_at is not null then v_reasons := v_reasons || 'ALREADY_LOCKED'::text; end if;

  v_lint := private.studio_lint(v.content_id, v.body);         -- 승인 시점에 다시 검사(자산 상태 변경 반영)
  if not (v_lint ->> 'ok')::boolean then v_reasons := v_reasons || 'LINT_BLOCKED'::text; end if;
  if (v_lint ->> 'has_mock')::boolean then v_reasons := v_reasons || 'MOCK_OUTPUT'::text; end if;

  if exists (select 1 from public.quality_reviews q where q.version_id = v.id and q.passed is false) then
    v_reasons := v_reasons || 'FAILED_REVIEW_EXISTS'::text;
  end if;
  -- 합격 검수: 점수 기준 이상 + 의료광고·가격조건 항목 포함 + 작성자 본인이 아닌 검수자
  select count(distinct coalesce(q.reviewer_agent_id::text, q.reviewer_user_id::text)),
         count(distinct q.reviewer_agent_id)
    into v_passers, v_agent_passers
    from public.quality_reviews q
   where q.version_id = v.id and q.passed and q.total_score >= v_pass_score
     and q.criteria_scores ? 'medical_ad_compliance' and q.criteria_scores ? 'price_terms_match'
     -- 작성자 본인 제외 (NULL 끼리 비교하면 사람 검수자가 빠지므로 NULL 은 따로 처리)
     and (q.reviewer_agent_id is null or q.reviewer_agent_id is distinct from v.created_by_agent)
     and (q.reviewer_user_id is null or q.reviewer_user_id is distinct from v.created_by_user);
  if v_passers < 2 then v_reasons := v_reasons || ('REVIEWS_REQUIRED:' || v_passers || '/2'); end if;
  if v_agent_passers < 1 then v_reasons := v_reasons || 'AGENT_CROSS_REVIEW_REQUIRED'::text; end if;

  return jsonb_build_object('ok', cardinality(v_reasons) = 0, 'reasons', to_jsonb(v_reasons), 'lint', v_lint,
                            'pass_score', v_pass_score, 'passing_reviewers', v_passers, 'agent_reviewers', v_agent_passers);
end;
$$;

create or replace function private.studio_review_internal(p_version_id uuid, p_agent uuid, p_scores jsonb, p_total numeric,
                                                         p_passed boolean, p_issues jsonb, p_comment text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.content_versions;
  b public.studio_briefs;
  v_id uuid;
  v_keys text[] := array['korean_text', 'typography_layout', 'brand_consistency', 'format_spec', 'anatomy_photo',
                         'medical_ad_compliance', 'channel_fit', 'price_terms_match', 'final_visual'];
  k text;
begin
  select * into v from public.content_versions where id = p_version_id;
  if not found then raise exception 'version not found' using errcode = 'P0002'; end if;
  select * into b from public.studio_briefs where content_id = v.content_id for update;
  if not found then raise exception 'not a studio content' using errcode = '22023'; end if;
  if b.stage <> 'review' then
    raise exception 'reviews are accepted only in review stage (현재 %)', b.stage using errcode = '22023';
  end if;
  if (select current_version_id from public.contents where id = v.content_id) is distinct from v.id then
    raise exception 'only the current version can be reviewed' using errcode = '22023';
  end if;
  if (p_agent is not null and p_agent = v.created_by_agent) or (p_agent is null and auth.uid() = v.created_by_user) then
    raise exception 'self review is not allowed (작성자는 자기 결과물을 검수할 수 없습니다)' using errcode = '42501';
  end if;
  if p_scores is null or jsonb_typeof(p_scores) <> 'object' then
    raise exception 'criteria scores required' using errcode = '22023';
  end if;
  foreach k in array v_keys loop
    if not (p_scores ? k) or jsonb_typeof(p_scores -> k) <> 'number' or (p_scores ->> k)::numeric not between 0 and 100 then
      raise exception 'criteria % must be a number 0..100', k using errcode = '22023';
    end if;
  end loop;
  if p_total is null or p_total not between 0 and 100 or p_passed is null then
    raise exception 'total score and pass/fail required' using errcode = '22023';
  end if;
  if exists (select 1 from public.quality_reviews q where q.version_id = v.id
               and ((p_agent is not null and q.reviewer_agent_id = p_agent)
                 or (p_agent is null and q.reviewer_user_id = auth.uid()))) then
    raise exception 'already reviewed this version' using errcode = '23505';
  end if;
  insert into public.quality_reviews (content_id, version_id, reviewer_type, reviewer_user_id, reviewer_agent_id,
                                      total_score, passed, criteria_scores, issues, comment, task_id)
  values (v.content_id, v.id, case when p_agent is not null then 'agent' else 'user' end::public.actor_type,
          case when p_agent is null then auth.uid() end, p_agent, p_total, p_passed, p_scores,
          coalesce(p_issues, '[]'::jsonb), left(p_comment, 4000), b.task_id)
  returning id into v_id;
  perform private.collab_audit('studio.review', 'quality_reviews', v_id::text,
    jsonb_build_object('version_id', v.id, 'passed', p_passed, 'total', p_total), p_agent);
  return jsonb_build_object('review_id', v_id, 'gate', private.studio_gate(v.id));
end;
$$;

-- ---------------------------------------------------------------------
-- 6. 관리자 화면용 함수 (private 본체 + public invoker 래퍼 — 2-B 보안 점검 방식과 같음)
-- ---------------------------------------------------------------------
create or replace function private.studio_create(p_brief jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  v_content uuid;
  v_task jsonb;
  v_deliverable text := p_brief ->> 'deliverable';
  v_title text := trim(coalesce(p_brief ->> 'title', ''));
  f jsonb;
begin
  if char_length(v_title) not between 2 and 120 then
    raise exception 'title 2..120 chars required' using errcode = '22023';
  end if;
  if v_deliverable not in ('ad_image', 'card_news') then
    raise exception 'deliverable must be ad_image or card_news' using errcode = '22023';
  end if;
  if jsonb_typeof(p_brief -> 'formats') <> 'array' then
    raise exception 'formats required' using errcode = '22023';
  end if;
  for f in select value from jsonb_array_elements(p_brief -> 'formats') loop
    if not coalesce(private.studio_ratio_ok(f ->> 'ratio', (f ->> 'width')::integer, (f ->> 'height')::integer), false) then
      raise exception 'invalid format %', f using errcode = '22023';
    end if;
  end loop;

  insert into public.contents (content_type, title, status, target_channels, created_by)
  values (case v_deliverable when 'card_news' then 'card_news' else 'ad_creative' end, v_title, 'draft',
          array[p_brief ->> 'channel'], v_uid)
  returning id into v_content;

  insert into public.studio_briefs (content_id, deliverable, brand, branch, purpose, channel, formats, page_count, audience,
                                    required_copy, price_terms, reference_notes, tone, prohibitions, delivery_formats, created_by)
  values (v_content, v_deliverable, trim(p_brief ->> 'brand'), nullif(trim(p_brief ->> 'branch'), ''),
          trim(p_brief ->> 'purpose'), p_brief ->> 'channel', p_brief -> 'formats',
          coalesce((p_brief ->> 'page_count')::integer, 1), nullif(trim(p_brief ->> 'audience'), ''),
          coalesce(array(select jsonb_array_elements_text(p_brief -> 'required_copy')), '{}'),
          coalesce(array(select jsonb_array_elements_text(p_brief -> 'price_terms')), '{}'),
          nullif(trim(p_brief ->> 'reference_notes'), ''), nullif(trim(p_brief ->> 'tone'), ''),
          coalesce(array(select jsonb_array_elements_text(p_brief -> 'prohibitions')), '{}'),
          coalesce(nullif(array(select jsonb_array_elements_text(p_brief -> 'delivery_formats')), '{}'), '{png}'), v_uid);

  -- 공동 작업실 작업(이력 연결). 유형 content_studio 는 자동 워커 대상이 아니다(배정 없이 대기)
  v_task := private.collab_create_task('[제작] ' || v_title, 'content_studio',
    '콘텐츠 제작 의뢰: ' || v_title || E'\n화면: /content-studio/' || v_content
      || E'\n단계별 결과는 Content Studio 의 버전·검수 기록에 남깁니다.',
    null, 3, false, true, null);
  update public.studio_briefs set task_id = (v_task ->> 'task_id')::uuid where content_id = v_content;
  update public.work_tasks set content_id = v_content where id = (v_task ->> 'task_id')::uuid;

  insert into public.studio_stage_events (content_id, to_stage, actor_type, actor_user, note)
  values (v_content, 'brief', 'user', v_uid, '제작 의뢰 등록');
  perform private.collab_audit('studio.create', 'contents', v_content::text,
    jsonb_build_object('deliverable', v_deliverable, 'task_id', v_task ->> 'task_id'));
  return jsonb_build_object('content_id', v_content, 'task_id', v_task ->> 'task_id');
end;
$$;

create or replace function private.studio_update_plan(p_content_id uuid, p_plan jsonb, p_concept jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  b public.studio_briefs := private.studio_brief_for_update(p_content_id);
begin
  if b.stage not in ('brief', 'plan', 'copy_concept') then
    raise exception 'plan/concept can be edited only before production (현재 %)', b.stage using errcode = '22023';
  end if;
  if octet_length(coalesce(p_plan, 'null')::text) + octet_length(coalesce(p_concept, 'null')::text) > 100000 then
    raise exception 'plan/concept too large' using errcode = '22023';
  end if;
  update public.studio_briefs set plan = coalesce(p_plan, plan), concept = coalesce(p_concept, concept)
   where content_id = p_content_id;
  perform private.collab_audit('studio.plan', 'studio_briefs', p_content_id::text,
    jsonb_build_object('plan', p_plan is not null, 'concept', p_concept is not null, 'by', v_uid));
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function private.studio_set_stage(p_content_id uuid, p_to text, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  b public.studio_briefs := private.studio_brief_for_update(p_content_id);
  v_cur uuid;
begin
  if not private.studio_transition_ok(b.stage, p_to) then
    raise exception 'stage transition % → % not allowed', b.stage, p_to using errcode = '22023';
  end if;
  if p_to = 'cancelled' and not private.has_min_role('admin') then
    raise exception 'cancel requires admin' using errcode = '42501';
  end if;
  select current_version_id into v_cur from public.contents where id = p_content_id;
  if p_to = 'review' and v_cur is null then
    raise exception 'save a version before review' using errcode = '22023';
  end if;
  if p_to = 'copy_concept' and b.stage = 'plan' and b.plan is null then
    raise exception 'plan required' using errcode = '22023';
  end if;
  if p_to = 'production' and b.stage = 'copy_concept' and b.concept is null then
    raise exception 'concept required' using errcode = '22023';
  end if;
  perform private.studio_set_stage_internal(p_content_id, p_to, p_note, v_cur);
  return jsonb_build_object('stage', p_to, 'by', v_uid);
end;
$$;

create or replace function private.studio_save_version(p_content_id uuid, p_body jsonb, p_note text, p_variant text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.collab_require('editor');
  return private.studio_save_version_internal(p_content_id, p_body, p_note, p_variant, null, null);
end;
$$;

-- 이전 버전을 현재 버전으로 되돌린다(새 버전 번호로 복사 → 이력 보존)
create or replace function private.studio_restore_version(p_version_id uuid, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.content_versions;
begin
  perform private.collab_require('editor');
  select * into v from public.content_versions where id = p_version_id;
  if not found then raise exception 'version not found' using errcode = 'P0002'; end if;
  return private.studio_save_version_internal(v.content_id, v.body,
    coalesce(nullif(trim(p_note), ''), 'v' || v.version_no || ' 복원'), v.variant_label, null, null);
end;
$$;

create or replace function private.studio_submit_review(p_version_id uuid, p_scores jsonb, p_total numeric, p_passed boolean,
                                                       p_issues jsonb, p_comment text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.collab_require('editor');
  return private.studio_review_internal(p_version_id, null, p_scores, p_total, p_passed, p_issues, p_comment);
end;
$$;

-- 최종 결정 (admin 이상): approve | changes | reject
create or replace function private.studio_decide(p_version_id uuid, p_decision text, p_comment text, p_rating integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  v public.content_versions;
  b public.studio_briefs;
  v_gate jsonb;
begin
  if p_decision not in ('approve', 'changes', 'reject') then
    raise exception 'decision must be approve|changes|reject' using errcode = '22023';
  end if;
  if p_rating is not null and p_rating not between 1 and 5 then
    raise exception 'rating 1..5' using errcode = '22023';
  end if;
  select * into v from public.content_versions where id = p_version_id;
  if not found then raise exception 'version not found' using errcode = 'P0002'; end if;
  b := private.studio_brief_for_update(v.content_id);
  if b.stage <> 'review' then
    raise exception 'decision only in review stage (현재 %)', b.stage using errcode = '22023';
  end if;

  if p_decision = 'approve' then
    v_gate := private.studio_gate(v.id);
    if not (v_gate ->> 'ok')::boolean then
      perform private.collab_audit('studio.approve_blocked', 'content_versions', v.id::text, v_gate);
      raise exception 'approval blocked: %', v_gate ->> 'reasons' using errcode = '42501';
    end if;
    update public.content_versions set lint = v_gate -> 'lint', locked_at = now(), locked_by = v_uid where id = v.id;
    insert into public.approvals (content_id, version_id, task_id, status, requested_by_actor, decided_by, decided_at, rating, comment)
    values (v.content_id, v.id, b.task_id, 'approved', 'user', v_uid, now(), p_rating, left(p_comment, 2000));
    perform private.studio_set_stage_internal(v.content_id, 'approved', p_comment, v.id);
  elsif p_decision = 'changes' then
    insert into public.approvals (content_id, version_id, task_id, status, requested_by_actor, decided_by, decided_at, rating, comment)
    values (v.content_id, v.id, b.task_id, 'changes_requested', 'user', v_uid, now(), p_rating, left(p_comment, 2000));
    perform private.studio_set_stage_internal(v.content_id, 'revision', p_comment, v.id);
  else
    insert into public.approvals (content_id, version_id, task_id, status, requested_by_actor, decided_by, decided_at, rating, comment)
    values (v.content_id, v.id, b.task_id, 'rejected', 'user', v_uid, now(), p_rating, left(p_comment, 2000));
    perform private.studio_set_stage_internal(v.content_id, 'rejected', p_comment, v.id);
  end if;
  return jsonb_build_object('decision', p_decision, 'version_id', v.id);
end;
$$;

-- 업로드 자산 등록: 저장소에 먼저 올린 파일(content-studio/<content_id>/...)을 검증 후 기록
create or replace function private.studio_register_asset(p_content_id uuid, p_storage_path text, p_mime text, p_size bigint,
                                                        p_width integer, p_height integer, p_role text, p_locked boolean,
                                                        p_sensitivity text, p_consent_ref text, p_sha256 text,
                                                        p_original_name text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  b public.studio_briefs := private.studio_brief_for_update(p_content_id);
  v_id uuid;
  v_obj record;
begin
  if b.stage in ('approved', 'rejected', 'cancelled') then
    raise exception 'content is closed' using errcode = '22023';
  end if;
  if p_storage_path is null or p_storage_path !~ ('^' || p_content_id::text || '/[0-9a-f-]{36}\.(png|jpg|jpeg|webp)$') then
    raise exception 'storage path must be <content_id>/<uuid>.<png|jpg|webp>' using errcode = '22023';
  end if;
  if p_mime not in ('image/png', 'image/jpeg', 'image/webp') then
    raise exception 'mime not allowed (png/jpeg/webp)' using errcode = '22023';
  end if;
  if p_size is null or p_size <= 0 or p_size > 15728640 then
    raise exception 'file size must be 1B..15MB' using errcode = '22023';
  end if;
  if p_role not in ('logo', 'doctor_photo', 'clinical_photo', 'facility_photo', 'reference', 'final_artwork', 'other') then
    raise exception 'invalid asset role' using errcode = '22023';
  end if;
  if p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256 required' using errcode = '22023';
  end if;
  -- 실제 저장소 객체 확인(버킷·크기·MIME 은 저장소 메타데이터 기준)
  select o.id, (o.metadata ->> 'size')::bigint as size, o.metadata ->> 'mimetype' as mime into v_obj
    from storage.objects o where o.bucket_id = 'content-studio' and o.name = p_storage_path;
  if not found then
    raise exception 'storage object not found' using errcode = 'P0002';
  end if;
  if v_obj.size is distinct from p_size or v_obj.mime is distinct from p_mime then
    raise exception 'storage metadata mismatch' using errcode = '22023';
  end if;
  insert into public.content_assets (content_id, asset_type, storage_path, mime_type, file_size, width, height,
                                     asset_role, locked, sensitivity, consent_ref, sha256, original_name, uploaded_by,
                                     generation_meta)
  values (p_content_id, 'image', p_storage_path, p_mime, p_size, p_width, p_height, p_role,
          -- 로고·의료진·임상 사진·최종 artwork 는 항상 잠금(변형 금지)
          coalesce(p_locked, false) or p_role in ('logo', 'doctor_photo', 'clinical_photo', 'final_artwork'),
          case when p_role = 'clinical_photo' and coalesce(p_sensitivity, 'none') = 'none' then 'clinical'
               when p_role = 'doctor_photo' and coalesce(p_sensitivity, 'none') = 'none' then 'staff_face'
               else coalesce(p_sensitivity, 'none') end,
          nullif(trim(p_consent_ref), ''), p_sha256, left(p_original_name, 200), v_uid, '{}'::jsonb)
  returning id into v_id;
  perform private.collab_audit('studio.asset', 'content_assets', v_id::text,
    jsonb_build_object('content_id', p_content_id, 'role', p_role, 'size', p_size, 'mime', p_mime));
  return jsonb_build_object('asset_id', v_id);
end;
$$;

-- 모의 배경(공급사 adapter 'mock'): 파일 없음, 실제 산출물로 승인 불가(게이트 MOCK_OUTPUT)
create or replace function private.studio_add_mock_background(p_content_id uuid, p_prompt text, p_seed integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  b public.studio_briefs := private.studio_brief_for_update(p_content_id);
  v_id uuid;
begin
  if b.stage not in ('production', 'revision') then
    raise exception 'mock background only in production/revision' using errcode = '22023';
  end if;
  insert into public.content_assets (content_id, asset_type, asset_role, is_mock, uploaded_by, generation_meta)
  values (p_content_id, 'image', 'ai_background', true, v_uid,
          jsonb_build_object('provider', 'mock', 'prompt', left(coalesce(p_prompt, ''), 500), 'seed', coalesce(p_seed, 1),
                             'note', '모의 결과물 — 실제 생성 아님, 승인·발행 불가'))
  returning id into v_id;
  perform private.collab_audit('studio.mock_asset', 'content_assets', v_id::text, jsonb_build_object('content_id', p_content_id));
  return jsonb_build_object('asset_id', v_id, 'is_mock', true);
end;
$$;

-- 조회
create or replace function private.studio_list(p_limit integer)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(r order by r.updated_at desc), '[]'::jsonb) from (
    select c.id, c.title, c.content_type, c.status, b.deliverable, b.brand, b.branch, b.channel, b.stage, b.formats,
           b.page_count, b.task_id, greatest(b.updated_at, c.updated_at) as updated_at, c.created_at,
           (select max(version_no) from public.content_versions v where v.content_id = c.id) as versions,
           (select jsonb_build_object('version_no', v.version_no, 'lint_ok', v.lint -> 'ok', 'has_mock', v.has_mock,
                                      'locked', v.locked_at is not null)
              from public.content_versions v where v.id = c.current_version_id) as current
      from public.studio_briefs b join public.contents c on c.id = b.content_id
     order by greatest(b.updated_at, c.updated_at) desc
     limit least(greatest(coalesce(p_limit, 100), 1), 300)
  ) r;
$$;

create or replace function private.studio_get(p_content_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'content', to_jsonb(c),
    'brief', to_jsonb(b),
    'versions', coalesce((select jsonb_agg(jsonb_build_object(
        'id', v.id, 'version_no', v.version_no, 'body', v.body, 'change_note', v.change_note, 'variant_label', v.variant_label,
        'lint', v.lint, 'has_mock', v.has_mock, 'locked_at', v.locked_at, 'created_at', v.created_at,
        'created_by_actor', v.created_by_actor, 'created_by_agent', (select code from public.ai_agents a where a.id = v.created_by_agent))
        order by v.version_no) from public.content_versions v where v.content_id = c.id), '[]'::jsonb),
    'assets', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'asset_role', a.asset_role, 'storage_path', a.storage_path, 'mime_type', a.mime_type, 'file_size', a.file_size,
        'width', a.width, 'height', a.height, 'locked', a.locked, 'sensitivity', a.sensitivity,
        'consent_ref', a.consent_ref is not null, 'is_mock', a.is_mock, 'original_name', a.original_name,
        'generation_meta', a.generation_meta, 'created_at', a.created_at) order by a.created_at)
        from public.content_assets a where a.content_id = c.id), '[]'::jsonb),
    'reviews', coalesce((select jsonb_agg(jsonb_build_object(
        'id', q.id, 'version_id', q.version_id, 'reviewer_type', q.reviewer_type,
        'reviewer_agent', (select code from public.ai_agents a where a.id = q.reviewer_agent_id),
        'reviewer_user', q.reviewer_user_id, 'total_score', q.total_score, 'passed', q.passed,
        'criteria_scores', q.criteria_scores, 'issues', q.issues, 'comment', q.comment, 'reviewed_at', q.reviewed_at)
        order by q.reviewed_at) from public.quality_reviews q where q.content_id = c.id), '[]'::jsonb),
    'approvals', coalesce((select jsonb_agg(to_jsonb(ap) order by ap.requested_at)
        from public.approvals ap where ap.content_id = c.id), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(jsonb_build_object(
        'from_stage', e.from_stage, 'to_stage', e.to_stage, 'version_id', e.version_id, 'actor_type', e.actor_type,
        'actor_agent', (select code from public.ai_agents a where a.id = e.actor_agent), 'note', e.note,
        'created_at', e.created_at) order by e.created_at) from public.studio_stage_events e where e.content_id = c.id), '[]'::jsonb),
    'gate', case when c.current_version_id is not null then private.studio_gate(c.current_version_id) end
  )
  from public.contents c join public.studio_briefs b on b.content_id = c.id
  where c.id = p_content_id;
$$;

-- 발행 가능 여부(Phase 5 Publishing Center 가 사용할 단일 기준): 승인·잠금된 현재 버전, 모의 없음
create or replace function private.studio_is_publishable(p_content_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select b.stage = 'approved' and v.locked_at is not null and not v.has_mock
           and exists (select 1 from public.approvals ap where ap.version_id = v.id and ap.status = 'approved')
           and not exists (select 1 from public.quality_reviews q where q.version_id = v.id and q.passed is false)
      from public.studio_briefs b join public.contents c on c.id = b.content_id
      join public.content_versions v on v.id = c.current_version_id
     where b.content_id = p_content_id), false);
$$;

-- public invoker 래퍼 (조회는 viewer 이상: 함수 안에서 is_admin 확인)
create function public.studio_list(p_limit integer default 100)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
begin
  if not (select private.is_admin()) then raise exception 'not authorized' using errcode = '42501'; end if;
  return private.studio_list(p_limit);
end;
$$;
create function public.studio_get(p_content_id uuid)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare v jsonb;
begin
  if not (select private.is_admin()) then raise exception 'not authorized' using errcode = '42501'; end if;
  v := private.studio_get(p_content_id);
  if v is null then raise exception 'studio content not found' using errcode = 'P0002'; end if;
  return v;
end;
$$;
create function public.studio_create(p_brief jsonb)
returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_create(p_brief); $$;
create function public.studio_update_plan(p_content_id uuid, p_plan jsonb default null, p_concept jsonb default null)
returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_update_plan(p_content_id, p_plan, p_concept); $$;
create function public.studio_set_stage(p_content_id uuid, p_to text, p_note text default null)
returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_set_stage(p_content_id, p_to, p_note); $$;
create function public.studio_save_version(p_content_id uuid, p_body jsonb, p_note text default null, p_variant text default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.studio_save_version(p_content_id, p_body, p_note, p_variant); $$;
create function public.studio_restore_version(p_version_id uuid, p_note text default null)
returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_restore_version(p_version_id, p_note); $$;
create function public.studio_submit_review(p_version_id uuid, p_scores jsonb, p_total numeric, p_passed boolean,
                                            p_issues jsonb default '[]'::jsonb, p_comment text default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.studio_submit_review(p_version_id, p_scores, p_total, p_passed, p_issues, p_comment); $$;
create function public.studio_decide(p_version_id uuid, p_decision text, p_comment text default null, p_rating integer default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.studio_decide(p_version_id, p_decision, p_comment, p_rating); $$;
create function public.studio_register_asset(p_content_id uuid, p_storage_path text, p_mime text, p_size bigint,
  p_width integer, p_height integer, p_role text, p_locked boolean default false, p_sensitivity text default 'none',
  p_consent_ref text default null, p_sha256 text default null, p_original_name text default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.studio_register_asset(p_content_id, p_storage_path, p_mime, p_size, p_width, p_height, p_role, p_locked,
                                       p_sensitivity, p_consent_ref, p_sha256, p_original_name); $$;
create function public.studio_add_mock_background(p_content_id uuid, p_prompt text default null, p_seed integer default 1)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.studio_add_mock_background(p_content_id, p_prompt, p_seed); $$;
create function public.studio_is_publishable(p_content_id uuid)
returns boolean language sql stable security invoker set search_path = '' as $$ select private.studio_is_publishable(p_content_id); $$;

-- ---------------------------------------------------------------------
-- 7. 에이전트 함수 (service_role·소유자만 — 기존 agent_* 와 같은 신원 확인 private.collab_agent)
--    제작(버전 저장)과 검수는 서로 다른 에이전트가 해야 게이트를 통과한다(작성자 본인 검수 거부)
-- ---------------------------------------------------------------------
create function public.agent_studio_get(p_agent text, p_content_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  perform private.collab_agent(p_agent);
  v := private.studio_get(p_content_id);
  if v is null then raise exception 'studio content not found' using errcode = 'P0002'; end if;
  return v - 'assets' || jsonb_build_object('assets',
    (select coalesce(jsonb_agg(x - 'storage_path'), '[]'::jsonb) from jsonb_array_elements(v -> 'assets') x));
end;
$$;
create function public.agent_studio_save_version(p_agent text, p_content_id uuid, p_body jsonb, p_note text default null,
                                                 p_variant text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.ai_agents := private.collab_agent(p_agent);
begin
  return private.studio_save_version_internal(p_content_id, p_body, p_note, p_variant, a.id, null);
end;
$$;
create function public.agent_studio_submit_review(p_agent text, p_version_id uuid, p_scores jsonb, p_total numeric,
                                                  p_passed boolean, p_issues jsonb default '[]'::jsonb, p_comment text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.ai_agents := private.collab_agent(p_agent);
begin
  return private.studio_review_internal(p_version_id, a.id, p_scores, p_total, p_passed, p_issues, p_comment);
end;
$$;

-- ---------------------------------------------------------------------
-- 8. 권한 (최소 권한)
-- ---------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname, n.nspname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where (n.nspname = 'public' and (p.proname like 'studio\_%' or p.proname like 'agent\_studio\_%'))
        or (n.nspname = 'private' and p.proname like 'studio\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.nspname = 'public' and f.proname like 'agent\_studio\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    elsif f.nspname = 'public' then
      execute format('grant execute on function %s to authenticated', f.sig);
    elsif f.proname in ('studio_list', 'studio_get', 'studio_create', 'studio_update_plan', 'studio_set_stage',
                        'studio_save_version', 'studio_restore_version', 'studio_submit_review', 'studio_decide',
                        'studio_register_asset', 'studio_add_mock_background', 'studio_is_publishable') then
      -- invoker 래퍼가 호출하는 private 본체(각 함수 안에서 역할 재검사)
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------
-- 9. 비공개 저장소: content-studio (공개 URL 없음, 15MB, png/jpeg/webp)
--    경로 <content_id>/<uuid>.<ext>. 업로드 editor 이상·존재하는 제작 콘텐츠만, 조회 viewer 이상(서명 URL),
--    덮어쓰기(update) 불가, 삭제 admin 이상. 등록(content_assets)은 studio_register_asset 로만.
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('content-studio', 'content-studio', false, 15728640, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;

create policy studio_objects_select on storage.objects for select to authenticated
  using (bucket_id = 'content-studio' and (select private.is_admin()));
create policy studio_objects_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'content-studio'
    and (select private.has_min_role('editor'))
    and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(png|jpg|jpeg|webp)$'
    and exists (select 1 from public.studio_briefs b
                 where b.content_id::text = split_part(name, '/', 1)
                   and b.stage not in ('approved', 'rejected', 'cancelled')));
create policy studio_objects_delete on storage.objects for delete to authenticated
  using (bucket_id = 'content-studio' and (select private.has_min_role('admin')));
