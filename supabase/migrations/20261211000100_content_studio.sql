-- =====================================================================
-- Phase 3-A Content Studio — 광고 이미지·카드뉴스 제작센터 (docs/CONTENT_STUDIO.md)
--
-- 추가만 한다(기존 마이그레이션·기존 함수 무수정). 기존 테이블에는 열만 추가하고 기존 행에는 영향 없음.
--   1. 제작 의뢰서(studio_briefs) + 단계 이력(studio_stage_events)
--   2. content_versions: 잠금·변형안 이름·서버 검사 결과 / content_assets: 역할·잠금·민감도·모의 여부
--   3. 서버 검사(private.studio_lint): 필수 문구·가격·조건 원문 일치, 금지 표현, 규격, 모의 자산, 민감 자산
--   4. 승인 게이트(private.studio_gate): 검사 통과 + 참조 자산 무결성(같은 저장 객체·서버 SHA-256 검증)
--      + 작성자가 아닌 검수자 2명 이상 합격(AI 교차 검수 1 + 사람 시각 검수 1 이상, 총점·핵심 항목은 서버가 판정)
--      + 불합격 0 + 모의 자산 0 → 관리자 승인 시 버전 잠금 + 불변 승인 매니페스트(본문 해시·페이지 순서·자산 지문)
--   5. 발행 판정(private.studio_publish_check, 실패 시 닫힘) · 승인 철회(studio_withdraw) · 발행 준비 데이터
--      (studio_publish_plans, Instagram·Facebook Pages·Threads 우선 / GBP·YouTube 커뮤니티 조건부, 실제 게시 없음)
--   6. 비공개 저장소 버킷 content-studio(15MB, png/jpeg/webp) + 경로·역할 정책, 진행 중·승인 자산 삭제 불가
--   (GPT 1차 검수 반영: 이 파일은 운영 미적용 상태에서 수정됨 — 운영에는 이 최종본을 1회만 실행)
--   7. 직접 쓰기 차단: contents·content_versions·content_assets·quality_reviews 는 감사 로그가 남는 함수로만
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
  add column if not exists uploaded_by uuid references auth.users (id) on delete set null,
  -- 서버 지문(저장소 메타데이터 기준, 브라우저 신고값 아님): 객체 id·eTag. 삭제 후 재생성·교체되면 달라진다
  add column if not exists storage_object_id uuid,
  add column if not exists storage_etag text,
  -- sha256 출처: client_declared(브라우저 신고) → server_verified(서버가 실제 바이트로 계산·일치) | mismatch
  add column if not exists sha256_source text not null default 'client_declared',
  add column if not exists detected_mime text,
  add column if not exists verified_at timestamptz;

alter table public.content_assets
  add constraint content_assets_role_chk check (asset_role is null or asset_role in (
    'logo', 'doctor_photo', 'clinical_photo', 'facility_photo', 'reference', 'final_artwork', 'ai_background', 'other')),
  add constraint content_assets_sensitivity_chk check (sensitivity in ('none', 'staff_face', 'clinical', 'patient_identifiable')),
  -- Phase 3-A: 외부(AI 공급사) 전송 허용은 어떤 자산에도 없다. 별도 권한·동의·보안 검토 후 새 마이그레이션으로만 해제
  add constraint content_assets_no_external_transfer_chk check (external_transfer_allowed = false),
  -- 모의 결과물은 저장소 파일이 없고 실제 산출물로 쓰일 수 없다
  add constraint content_assets_mock_chk check (not is_mock or (storage_path is null and asset_role = 'ai_background')),
  add constraint content_assets_sha_source_chk check (sha256_source in ('client_declared', 'server_verified', 'mismatch'));
-- 같은 저장 경로·같은 저장 객체는 한 번만 등록(삭제 후 같은 경로 재등록·다른 자산으로 재사용 방지)
create unique index content_assets_storage_path_uq on public.content_assets (storage_path) where storage_path is not null;
create unique index content_assets_storage_object_uq on public.content_assets (storage_object_id) where storage_object_id is not null;

-- ---------------------------------------------------------------------
-- 2. 제작 의뢰서 + 단계 이력
-- ---------------------------------------------------------------------
create table public.studio_briefs (
  content_id       uuid primary key references public.contents (id) on delete cascade,
  deliverable      text not null check (deliverable in ('ad_image', 'card_news')),
  brand            text not null,
  branch           text,
  purpose          text not null,
  -- 채널(관리자 확정 범위 2026-12-10): 우선 Instagram·Facebook Pages·Threads, 조건부 Google 비즈니스 프로필·YouTube 커뮤니티.
  -- Naver·Kakao·TikTok·홈페이지 게시는 범위 밖(옵션 없음). other = 발행 연동 없는 내부·수동 용도
  channel          text not null check (channel in (
                     'instagram_feed', 'instagram_story', 'facebook_page', 'threads',
                     'google_business_profile', 'youtube_community', 'other')),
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
                     'brief', 'plan', 'copy_concept', 'production', 'review', 'revision', 'approved', 'rejected', 'cancelled',
                     'withdrawn')),          -- withdrawn = 승인 철회(발행 불가, 자산 정리·재작업 가능)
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
-- 2-1. 승인 매니페스트(불변) · 승인 철회(추가만) · 발행 준비(Phase 5 연결용 데이터, 발행 엔진 없음)
-- ---------------------------------------------------------------------
create table public.studio_release_manifests (
  id              uuid primary key default gen_random_uuid(),
  content_id      uuid not null references public.contents (id) on delete restrict,
  version_id      uuid not null unique references public.content_versions (id) on delete restrict,
  approval_id     uuid references public.approvals (id) on delete restrict,
  manifest        jsonb not null,          -- w2.release.v1: 본문 해시·페이지 순서·규격·자산 지문·검수·승인
  manifest_sha256 text not null check (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);
create table public.studio_release_revocations (
  id          uuid primary key default gen_random_uuid(),
  manifest_id uuid not null unique references public.studio_release_manifests (id) on delete restrict,
  reason      text not null check (char_length(reason) between 2 and 1000),
  revoked_by  uuid references auth.users (id) on delete set null,
  revoked_at  timestamptz not null default now()
);
create table public.studio_publish_plans (
  id              uuid primary key default gen_random_uuid(),
  content_id      uuid not null references public.contents (id) on delete restrict,
  manifest_id     uuid not null references public.studio_release_manifests (id) on delete restrict,
  channel         text not null check (channel in ('instagram_feed', 'instagram_story', 'facebook_page', 'threads',
                                                   'google_business_profile', 'youtube_community')),
  account_ref     text check (account_ref is null or char_length(account_ref) <= 100),   -- 표시용 참조(자격 증명 아님)
  branch          text check (branch is null or char_length(branch) <= 60),
  language        text not null default 'ko' check (language ~ '^[a-z]{2}(-[A-Z]{2})?$'),
  caption         text not null default '' check (char_length(caption) <= 2200),
  hashtags        text[] not null default '{}' check (cardinality(hashtags) <= 30),
  link_url        text check (link_url is null or (link_url ~ '^https://[^\s]+$' and char_length(link_url) <= 500)),
  cta             text check (cta is null or char_length(cta) <= 60),
  page_order      integer[] not null,
  scheduled_at    timestamptz,
  status          text not null default 'draft' check (status in ('draft', 'cancelled')),  -- 발행 상태는 Phase 5 에서 추가
  snapshot        jsonb not null,
  snapshot_sha256 text not null check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  cancelled_by    uuid references auth.users (id) on delete set null,
  cancelled_at    timestamptz
);
create index studio_publish_plans_content_idx on public.studio_publish_plans (content_id, created_at desc);

alter table public.studio_release_manifests   enable row level security;
alter table public.studio_release_revocations enable row level security;
alter table public.studio_publish_plans       enable row level security;
grant select on public.studio_release_manifests, public.studio_release_revocations, public.studio_publish_plans to authenticated;
create policy studio_release_manifests_select on public.studio_release_manifests for select to authenticated
  using ((select private.is_admin()));
create policy studio_release_revocations_select on public.studio_release_revocations for select to authenticated
  using ((select private.is_admin()));
create policy studio_publish_plans_select on public.studio_publish_plans for select to authenticated
  using ((select private.is_admin()));

-- 매니페스트·철회 기록은 어떤 경로로도 수정·삭제 불가. 발행 준비는 draft → cancelled 만 허용
create or replace function private.studio_immutable_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_table_name = 'studio_publish_plans' and tg_op = 'UPDATE' then
    if to_jsonb(old) ->> 'status' = 'draft' and to_jsonb(new) ->> 'status' = 'cancelled'
       and (to_jsonb(new) - array['status', 'cancelled_by', 'cancelled_at'])
           = (to_jsonb(old) - array['status', 'cancelled_by', 'cancelled_at']) then
      return new;
    end if;
  end if;
  raise exception '% is immutable (%)', tg_table_name, tg_op using errcode = '42501';
end;
$$;
create trigger studio_release_manifests_immutable before update or delete on public.studio_release_manifests
  for each row execute function private.studio_immutable_guard();
create trigger studio_release_revocations_immutable before update or delete on public.studio_release_revocations
  for each row execute function private.studio_immutable_guard();
create trigger studio_publish_plans_guard before update or delete on public.studio_publish_plans
  for each row execute function private.studio_immutable_guard();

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
                     or new.storage_object_id is distinct from old.storage_object_id
                     or new.storage_etag is distinct from old.storage_etag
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
    when '4:5'  then p_w * 5 = p_h * 4
    when '1.91:1' then p_w * 100 between p_h * 190 and p_h * 192   -- 1200×628 등 링크형(근사 비율)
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

-- 본문이 참조하는 자산 id (배경·사진·로고)
create or replace function private.studio_body_asset_ids(p_body jsonb)
returns uuid[]
language sql
immutable
set search_path = ''
as $$
  select coalesce(array_agg(distinct x::uuid), '{}')
  from (
    select pg.page -> 'background' ->> 'asset_id' as x from jsonb_array_elements(coalesce(p_body -> 'pages', '[]'::jsonb)) pg(page)
    union all
    select pg.page -> 'photo' ->> 'asset_id' from jsonb_array_elements(coalesce(p_body -> 'pages', '[]'::jsonb)) pg(page)
    union all
    select p_body -> 'brand' ->> 'logo_asset_id'
  ) s where x is not null and x ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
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
  v_asset_ids := private.studio_body_asset_ids(p_body);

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
-- 4-1. 자산 무결성 (승인·발행 판정용, 실패 시 닫힘)
--   저장 객체가 등록 당시와 같은지: 같은 객체 id·eTag·크기·MIME(저장소 메타데이터) + 서버가 실제 바이트로 계산한
--   SHA-256 이 브라우저 신고값과 일치(server_verified). 삭제·교체·같은 경로 재생성은 객체 id/eTag 가 달라져 실패한다.
-- ---------------------------------------------------------------------
create or replace function private.studio_asset_issue(p_asset_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  a public.content_assets;
  o record;
begin
  select * into a from public.content_assets where id = p_asset_id;
  if not found then return 'ASSET_UNKNOWN'; end if;
  if a.is_mock then return 'ASSET_MOCK'; end if;
  if a.storage_path is null or a.storage_object_id is null then return 'ASSET_NO_FINGERPRINT'; end if;
  select so.id, so.metadata into o from storage.objects so where so.bucket_id = 'content-studio' and so.name = a.storage_path;
  if not found then return 'ASSET_MISSING'; end if;
  if o.id is distinct from a.storage_object_id
     or coalesce(o.metadata ->> 'eTag', '') is distinct from coalesce(a.storage_etag, '')
     or (o.metadata ->> 'size')::bigint is distinct from a.file_size
     or o.metadata ->> 'mimetype' is distinct from a.mime_type then
    return 'ASSET_CHANGED';
  end if;
  if a.sha256_source = 'mismatch' then return 'ASSET_HASH_MISMATCH'; end if;
  if a.sha256_source <> 'server_verified' then return 'ASSET_NOT_VERIFIED'; end if;
  return null;
exception when others then
  return 'ASSET_CHECK_ERROR';   -- 실패 시 닫힘
end;
$$;

-- 본문 참조 자산 전체 점검: [{asset_id, code}]
create or replace function private.studio_asset_integrity(p_body jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('asset_id', x.id, 'code', x.code)), '[]'::jsonb)
  from (select id, private.studio_asset_issue(id) as code from unnest(private.studio_body_asset_ids(p_body)) id) x
  where x.code is not null;
$$;

-- jsonb 해시(jsonb 텍스트 표현은 키 정렬·공백이 정규화되어 같은 값이면 같은 해시)
create or replace function private.studio_sha256(p_value jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(p_value::text, 'UTF8')), 'hex');
$$;

-- 승인 매니페스트 w2.release.v1 (승인 시 1회 생성, 이후 불변)
create or replace function private.studio_build_manifest(p_version_id uuid, p_approval_id uuid, p_uid uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'schema', 'w2.release.v1',
    'content_id', v.content_id, 'version_id', v.id, 'version_no', v.version_no, 'variant_label', v.variant_label,
    'approval_id', p_approval_id, 'approved_by', p_uid, 'approved_at', now(),
    'renderer', coalesce(v.body ->> 'renderer', 'w2.render.svg.v1'),
    'body_sha256', private.studio_sha256(v.body),
    'format', v.body -> 'format',
    'page_count', jsonb_array_length(v.body -> 'pages'),
    'pages', (select jsonb_agg(jsonb_build_object('index', o.n, 'template', o.pg ->> 'template',
                                                  'background_asset_id', o.pg -> 'background' ->> 'asset_id',
                                                  'photo_asset_id', o.pg -> 'photo' ->> 'asset_id') order by o.n)
                from jsonb_array_elements(v.body -> 'pages') with ordinality o(pg, n)),
    'assets', coalesce((select jsonb_agg(jsonb_build_object(
                 'asset_id', a.id, 'role', a.asset_role, 'storage_path', a.storage_path,
                 'storage_object_id', a.storage_object_id, 'storage_etag', a.storage_etag, 'file_size', a.file_size,
                 'mime_type', a.mime_type, 'sha256', a.sha256, 'sha256_source', a.sha256_source, 'locked', a.locked) order by a.id)
                from public.content_assets a where a.id = any (private.studio_body_asset_ids(v.body))), '[]'::jsonb),
    'brief', (select jsonb_build_object('deliverable', b.deliverable, 'brand', b.brand, 'branch', b.branch, 'channel', b.channel,
                                        'required_copy', to_jsonb(b.required_copy), 'price_terms', to_jsonb(b.price_terms))
                from public.studio_briefs b where b.content_id = v.content_id),
    'reviews', coalesce((select jsonb_agg(jsonb_build_object('id', q.id, 'reviewer_type', q.reviewer_type,
                                                             'total', q.total_score, 'passed', q.passed) order by q.reviewed_at)
                from public.quality_reviews q where q.version_id = v.id), '[]'::jsonb))
  from public.content_versions v where v.id = p_version_id;
$$;

-- 채널별 권장 비율(참고 — 공식 사양 재확인 필요, 차단하지 않고 경고로만 사용)
create or replace function private.studio_channel_ratios(p_channel text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case p_channel
    when 'instagram_feed' then array['1:1', '4:5', '1.91:1']
    when 'instagram_story' then array['9:16']
    when 'facebook_page' then array['1:1', '4:5', '1.91:1', '9:16']
    when 'threads' then array['1:1', '4:5', '9:16', '1.91:1']
    when 'google_business_profile' then array['1:1', '4:3']
    when 'youtube_community' then array['1:1']
    else '{}'::text[] end;
$$;

-- ---------------------------------------------------------------------
-- 4-2. 검수 점수 정책 (서버가 총점 계산, 핵심 항목 최소 점수, 치명 결함 차단)
--   quality.criteria.pass_score(현재 85) 를 사용. critical_min·criterion_min 은 설정에 없으면 90·60 (설정 변경 없음)
-- ---------------------------------------------------------------------
create or replace function private.studio_review_policy()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'keys', to_jsonb(array['korean_text', 'typography_layout', 'brand_consistency', 'format_spec', 'anatomy_photo',
                           'medical_ad_compliance', 'channel_fit', 'price_terms_match', 'final_visual']),
    'critical_keys', to_jsonb(array['korean_text', 'medical_ad_compliance', 'price_terms_match']),
    'pass_score', coalesce((private.auto_setting('quality.criteria') ->> 'pass_score')::numeric, 85),
    'critical_min', coalesce((private.auto_setting('quality.criteria') ->> 'critical_min')::numeric, 90),
    'criterion_min', coalesce((private.auto_setting('quality.criteria') ->> 'criterion_min')::numeric, 60));
$$;

-- 9개 항목 평균(소수 1자리). 항목 누락·범위 밖이면 null
create or replace function private.studio_review_total(p_scores jsonb)
returns numeric
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  k text;
  v_sum numeric := 0;
  v_n integer := 0;
begin
  if p_scores is null or jsonb_typeof(p_scores) <> 'object' then return null; end if;
  for k in select jsonb_array_elements_text(private.studio_review_policy() -> 'keys') loop
    if not (p_scores ? k) or jsonb_typeof(p_scores -> k) <> 'number' or (p_scores ->> k)::numeric not between 0 and 100 then
      return null;
    end if;
    v_sum := v_sum + (p_scores ->> k)::numeric;
    v_n := v_n + 1;
  end loop;
  return round(v_sum / v_n, 1);
end;
$$;

-- 합격 조건을 만족하지 못하는 이유 목록(빈 배열 = 합격 가능)
create or replace function private.studio_review_shortfalls(p_scores jsonb, p_issues jsonb)
returns text[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  pol jsonb := private.studio_review_policy();
  v_total numeric := private.studio_review_total(p_scores);
  v_out text[] := '{}';
  k text;
begin
  if v_total is null then return array['CRITERIA_INVALID']; end if;
  if v_total < (pol ->> 'pass_score')::numeric then v_out := v_out || ('TOTAL_BELOW_PASS:' || v_total); end if;
  for k in select jsonb_array_elements_text(pol -> 'keys') loop
    if k in (select jsonb_array_elements_text(pol -> 'critical_keys')) then
      if (p_scores ->> k)::numeric < (pol ->> 'critical_min')::numeric then v_out := v_out || ('CRITICAL_BELOW_MIN:' || k); end if;
    elsif (p_scores ->> k)::numeric < (pol ->> 'criterion_min')::numeric then
      v_out := v_out || ('CRITERION_BELOW_MIN:' || k);
    end if;
  end loop;
  if jsonb_typeof(p_issues) = 'array' and exists (
       select 1 from jsonb_array_elements(p_issues) i where i ->> 'severity' in ('fatal', 'block')) then
    v_out := v_out || 'FATAL_ISSUE'::text;
  end if;
  return v_out;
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
    when p_to = 'cancelled' then p_from not in ('approved', 'cancelled')   -- 승인 건은 먼저 철회(studio_withdraw)
    else (p_from, p_to) in (('brief', 'plan'), ('plan', 'copy_concept'), ('copy_concept', 'production'),
                            ('production', 'review'), ('review', 'revision'), ('revision', 'review'),
                            ('plan', 'brief'), ('copy_concept', 'plan'), ('production', 'copy_concept'),
                            ('withdrawn', 'revision'))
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
      when 'cancelled' then 'archived' when 'withdrawn' then 'archived' end::public.content_status,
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
  v_pass_score numeric := (private.studio_review_policy() ->> 'pass_score')::numeric;
  v_passers integer;
  v_agent_passers integer;
  v_human_passers integer;
  v_integrity jsonb;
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

  -- 참조 자산 무결성(저장 객체 존재·같은 객체·서버 SHA-256 검증) — 하나라도 아니면 닫힘
  v_integrity := private.studio_asset_integrity(v.body);
  if jsonb_array_length(v_integrity) > 0 then
    v_reasons := v_reasons || array(select distinct 'ASSET_INTEGRITY:' || (i ->> 'code') from jsonb_array_elements(v_integrity) i);
  end if;

  if exists (select 1 from public.quality_reviews q where q.version_id = v.id and q.passed is false) then
    v_reasons := v_reasons || 'FAILED_REVIEW_EXISTS'::text;
  end if;
  -- 합격 검수: 저장된 9개 점수로 서버가 다시 판정(총점·핵심 항목 최소·치명 결함) + 작성자 본인이 아닌 검수자
  select count(distinct coalesce(q.reviewer_agent_id::text, q.reviewer_user_id::text)),
         count(distinct q.reviewer_agent_id),
         count(distinct q.reviewer_user_id)
    into v_passers, v_agent_passers, v_human_passers
    from public.quality_reviews q
   where q.version_id = v.id and q.passed
     and cardinality(private.studio_review_shortfalls(q.criteria_scores, q.issues)) = 0
     -- 작성자 본인 제외 (NULL 끼리 비교하면 사람 검수자가 빠지므로 NULL 은 따로 처리)
     and (q.reviewer_agent_id is null or q.reviewer_agent_id is distinct from v.created_by_agent)
     and (q.reviewer_user_id is null or q.reviewer_user_id is distinct from v.created_by_user);
  if v_passers < 2 then v_reasons := v_reasons || ('REVIEWS_REQUIRED:' || v_passers || '/2'); end if;
  if v_agent_passers < 1 then v_reasons := v_reasons || 'AGENT_CROSS_REVIEW_REQUIRED'::text; end if;
  -- 에이전트는 레이아웃·문구만 받는다(이미지 파일 미전달). 실제 렌더 결과 시각 검수는 사람 검수자 1명 이상 필요
  if v_human_passers < 1 then v_reasons := v_reasons || 'HUMAN_VISUAL_REVIEW_REQUIRED'::text; end if;

  return jsonb_build_object('ok', cardinality(v_reasons) = 0, 'reasons', to_jsonb(v_reasons), 'lint', v_lint,
                            'integrity', v_integrity, 'policy', private.studio_review_policy(),
                            'pass_score', v_pass_score, 'passing_reviewers', v_passers, 'agent_reviewers', v_agent_passers,
                            'human_reviewers', v_human_passers);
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
  v_total numeric;
  v_short text[];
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
  -- 총점은 서버가 9개 항목 평균으로 계산한다. 보낸 총점은 확인용(0.5점 넘게 다르면 거부)
  v_total := private.studio_review_total(p_scores);
  if v_total is null then
    raise exception 'all 9 criteria must be numbers 0..100' using errcode = '22023';
  end if;
  if p_passed is null then
    raise exception 'pass/fail required' using errcode = '22023';
  end if;
  if p_total is not null and abs(p_total - v_total) > 0.5 then
    raise exception 'total % does not match criteria average %', p_total, v_total using errcode = '22023';
  end if;
  if p_issues is not null and jsonb_typeof(p_issues) <> 'array' then
    raise exception 'issues must be an array' using errcode = '22023';
  end if;
  -- 모순된 합격 거부: 기준 미달·핵심 항목 미달·치명 결함·서버 검사 차단 상태에서 합격 불가 (불합격 판정은 언제나 가능)
  if p_passed then
    v_short := private.studio_review_shortfalls(p_scores, coalesce(p_issues, '[]'::jsonb));
    if not coalesce((private.studio_lint(v.content_id, v.body) ->> 'ok')::boolean, false) then
      v_short := v_short || 'LINT_BLOCKED'::text;
    end if;
    if cardinality(v_short) > 0 then
      raise exception 'contradictory pass: %', array_to_string(v_short, ',') using errcode = '22023';
    end if;
  end if;
  if exists (select 1 from public.quality_reviews q where q.version_id = v.id
               and ((p_agent is not null and q.reviewer_agent_id = p_agent)
                 or (p_agent is null and q.reviewer_user_id = auth.uid()))) then
    raise exception 'already reviewed this version' using errcode = '23505';
  end if;
  insert into public.quality_reviews (content_id, version_id, reviewer_type, reviewer_user_id, reviewer_agent_id,
                                      total_score, passed, criteria_scores, issues, comment, task_id)
  values (v.content_id, v.id, case when p_agent is not null then 'agent' else 'user' end::public.actor_type,
          case when p_agent is null then auth.uid() end, p_agent, v_total, p_passed, p_scores,
          coalesce(p_issues, '[]'::jsonb), left(p_comment, 4000), b.task_id)
  returning id into v_id;
  perform private.collab_audit('studio.review', 'quality_reviews', v_id::text,
    jsonb_build_object('version_id', v.id, 'passed', p_passed, 'total', v_total, 'declared_total', p_total), p_agent);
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
  v_approval uuid;
  v_manifest jsonb;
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
  -- 승인·수정 요청·반려 모두 현재 버전에 대해서만 (이전 버전 id 로 결정 불가)
  if (select current_version_id from public.contents where id = v.content_id) is distinct from v.id then
    raise exception 'decision only for the current version' using errcode = '22023';
  end if;

  if p_decision = 'approve' then
    v_gate := private.studio_gate(v.id);
    if not (v_gate ->> 'ok')::boolean then
      perform private.collab_audit('studio.approve_blocked', 'content_versions', v.id::text, v_gate);
      raise exception 'approval blocked: %', v_gate ->> 'reasons' using errcode = '42501';
    end if;
    update public.content_versions set lint = v_gate -> 'lint', locked_at = now(), locked_by = v_uid where id = v.id;
    insert into public.approvals (content_id, version_id, task_id, status, requested_by_actor, decided_by, decided_at, rating, comment)
    values (v.content_id, v.id, b.task_id, 'approved', 'user', v_uid, now(), p_rating, left(p_comment, 2000))
    returning id into v_approval;
    -- 불변 승인 매니페스트: 이 버전의 본문 해시·페이지 순서·자산 지문을 고정(발행 판정 기준)
    v_manifest := private.studio_build_manifest(v.id, v_approval, v_uid);
    insert into public.studio_release_manifests (content_id, version_id, approval_id, manifest, manifest_sha256, created_by)
    values (v.content_id, v.id, v_approval, v_manifest, private.studio_sha256(v_manifest), v_uid);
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
  if b.stage in ('approved', 'rejected', 'cancelled', 'withdrawn') then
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
  select o.id, (o.metadata ->> 'size')::bigint as size, o.metadata ->> 'mimetype' as mime, o.metadata ->> 'eTag' as etag
    into v_obj
    from storage.objects o where o.bucket_id = 'content-studio' and o.name = p_storage_path;
  if not found then
    raise exception 'storage object not found' using errcode = 'P0002';
  end if;
  if v_obj.size is distinct from p_size or v_obj.mime is distinct from p_mime then
    raise exception 'storage metadata mismatch' using errcode = '22023';
  end if;
  insert into public.content_assets (content_id, asset_type, storage_path, mime_type, file_size, width, height,
                                     asset_role, locked, sensitivity, consent_ref, sha256, original_name, uploaded_by,
                                     generation_meta, storage_object_id, storage_etag, sha256_source)
  values (p_content_id, 'image', p_storage_path, p_mime, p_size, p_width, p_height, p_role,
          -- 로고·의료진·임상 사진·최종 artwork 는 항상 잠금(변형 금지)
          coalesce(p_locked, false) or p_role in ('logo', 'doctor_photo', 'clinical_photo', 'final_artwork'),
          case when p_role = 'clinical_photo' and coalesce(p_sensitivity, 'none') = 'none' then 'clinical'
               when p_role = 'doctor_photo' and coalesce(p_sensitivity, 'none') = 'none' then 'staff_face'
               else coalesce(p_sensitivity, 'none') end,
          nullif(trim(p_consent_ref), ''), p_sha256, left(p_original_name, 200), v_uid, '{}'::jsonb,
          v_obj.id, v_obj.etag, 'client_declared')   -- 서버 SHA-256 검증 전(승인 게이트 ASSET_NOT_VERIFIED)
  returning id into v_id;
  perform private.collab_audit('studio.asset', 'content_assets', v_id::text,
    jsonb_build_object('content_id', p_content_id, 'role', p_role, 'size', p_size, 'mime', p_mime,
                       'storage_object_id', v_obj.id));
  return jsonb_build_object('asset_id', v_id, 'sha256_source', 'client_declared');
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

-- 발행 가능 판정(Phase 5 Publishing Center 가 사용할 단일 기준). 하나라도 확인 못 하면 닫힘(false)
--   승인 단계 + 현재 버전 잠금 + 철회되지 않은 매니페스트 + 매니페스트·본문 해시 재계산 일치
--   + 매니페스트의 모든 자산이 같은 저장 객체(id·eTag·크기·MIME)·서버 SHA-256 검증 상태 + 불합격 검수 없음
create or replace function private.studio_publish_check(p_content_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  b public.studio_briefs;
  v public.content_versions;
  m public.studio_release_manifests;
  x jsonb;
  a public.content_assets;
  v_issue text;
  v_reasons text[] := '{}';
begin
  select * into b from public.studio_briefs where content_id = p_content_id;
  if not found then return jsonb_build_object('ok', false, 'reasons', array['NOT_STUDIO_CONTENT']); end if;
  if b.stage <> 'approved' then v_reasons := v_reasons || ('STAGE_NOT_APPROVED:' || b.stage); end if;
  select cv.* into v from public.content_versions cv join public.contents c on c.current_version_id = cv.id
   where c.id = p_content_id;
  if not found then return jsonb_build_object('ok', false, 'reasons', v_reasons || 'NO_CURRENT_VERSION'::text); end if;
  if v.locked_at is null then v_reasons := v_reasons || 'VERSION_NOT_LOCKED'::text; end if;
  if v.has_mock then v_reasons := v_reasons || 'MOCK_OUTPUT'::text; end if;
  if not exists (select 1 from public.approvals ap where ap.version_id = v.id and ap.status = 'approved') then
    v_reasons := v_reasons || 'NO_APPROVAL'::text;
  end if;
  if exists (select 1 from public.quality_reviews q where q.version_id = v.id and q.passed is false) then
    v_reasons := v_reasons || 'FAILED_REVIEW_EXISTS'::text;
  end if;
  select * into m from public.studio_release_manifests where version_id = v.id;
  if not found then
    return jsonb_build_object('ok', false, 'reasons', v_reasons || 'NO_MANIFEST'::text);
  end if;
  if exists (select 1 from public.studio_release_revocations r where r.manifest_id = m.id) then
    v_reasons := v_reasons || 'MANIFEST_REVOKED'::text;
  end if;
  if private.studio_sha256(m.manifest) <> m.manifest_sha256 then v_reasons := v_reasons || 'MANIFEST_HASH_MISMATCH'::text; end if;
  if m.manifest ->> 'body_sha256' is distinct from private.studio_sha256(v.body)
     or (m.manifest ->> 'version_id')::uuid is distinct from v.id then
    v_reasons := v_reasons || 'BODY_HASH_MISMATCH'::text;
  end if;
  for x in select value from jsonb_array_elements(coalesce(m.manifest -> 'assets', '[]'::jsonb)) loop
    select * into a from public.content_assets where id = (x ->> 'asset_id')::uuid;
    v_issue := private.studio_asset_issue((x ->> 'asset_id')::uuid);
    if v_issue is null and (a.storage_object_id::text is distinct from x ->> 'storage_object_id'
                            or a.storage_etag is distinct from x ->> 'storage_etag'
                            or a.sha256 is distinct from x ->> 'sha256') then
      v_issue := 'ASSET_CHANGED';
    end if;
    if v_issue is not null then v_reasons := v_reasons || ('ASSET_INTEGRITY:' || v_issue || ':' || (x ->> 'asset_id')); end if;
  end loop;
  return jsonb_build_object('ok', cardinality(v_reasons) = 0, 'reasons', to_jsonb(v_reasons),
                            'manifest_id', m.id, 'manifest_sha256', m.manifest_sha256, 'version_id', v.id,
                            'checked_at', now());
exception when others then
  return jsonb_build_object('ok', false, 'reasons', array['CHECK_ERROR']);   -- 실패 시 닫힘
end;
$$;

create or replace function private.studio_is_publishable(p_content_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((private.studio_publish_check(p_content_id) ->> 'ok')::boolean, false);
$$;

-- 승인 철회(admin 이상): 발행 가능 상태를 먼저 폐기(매니페스트 철회 기록·발행 준비 취소) → 이후에만 자산 삭제·재작업 가능
create or replace function private.studio_withdraw(p_content_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  b public.studio_briefs := private.studio_brief_for_update(p_content_id);
  m public.studio_release_manifests;
  v_plans integer;
begin
  if b.stage <> 'approved' then
    raise exception 'only approved content can be withdrawn (현재 %)', b.stage using errcode = '22023';
  end if;
  if char_length(trim(coalesce(p_reason, ''))) < 2 then
    raise exception 'reason required' using errcode = '22023';
  end if;
  select sm.* into m from public.studio_release_manifests sm join public.contents c on c.current_version_id = sm.version_id
   where c.id = p_content_id;
  if found then
    insert into public.studio_release_revocations (manifest_id, reason, revoked_by) values (m.id, left(trim(p_reason), 1000), v_uid)
    on conflict (manifest_id) do nothing;
  end if;
  update public.studio_publish_plans set status = 'cancelled', cancelled_by = v_uid, cancelled_at = now()
   where content_id = p_content_id and status = 'draft';
  get diagnostics v_plans = row_count;
  perform private.studio_set_stage_internal(p_content_id, 'withdrawn', p_reason,
                                            (select current_version_id from public.contents where id = p_content_id));
  perform private.collab_audit('studio.withdraw', 'contents', p_content_id::text,
    jsonb_build_object('manifest_id', m.id, 'cancelled_plans', v_plans, 'reason', left(p_reason, 200)));
  return jsonb_build_object('stage', 'withdrawn', 'manifest_id', m.id, 'cancelled_plans', v_plans);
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
        'sha256_source', a.sha256_source, 'verified_at', a.verified_at, 'storage_object_id', a.storage_object_id,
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
    'gate', case when c.current_version_id is not null then private.studio_gate(c.current_version_id) end,
    'manifests', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'version_id', m.version_id, 'manifest_sha256', m.manifest_sha256, 'created_at', m.created_at,
        'page_count', m.manifest -> 'page_count', 'asset_count', jsonb_array_length(m.manifest -> 'assets'),
        'revoked_at', r.revoked_at, 'revoke_reason', r.reason) order by m.created_at)
        from public.studio_release_manifests m left join public.studio_release_revocations r on r.manifest_id = m.id
       where m.content_id = c.id), '[]'::jsonb),
    'publish_plans', coalesce((select jsonb_agg(jsonb_build_object(
        'id', pp.id, 'channel', pp.channel, 'account_ref', pp.account_ref, 'language', pp.language, 'caption', pp.caption,
        'hashtags', to_jsonb(pp.hashtags), 'link_url', pp.link_url, 'cta', pp.cta, 'page_order', to_jsonb(pp.page_order),
        'scheduled_at', pp.scheduled_at, 'status', pp.status, 'warnings', pp.snapshot -> 'warnings',
        'snapshot_sha256', pp.snapshot_sha256, 'created_at', pp.created_at) order by pp.created_at desc)
        from public.studio_publish_plans pp where pp.content_id = c.id), '[]'::jsonb),
    'publish_check', case when b.stage in ('approved', 'withdrawn') then private.studio_publish_check(c.id) end
  )
  from public.contents c join public.studio_briefs b on b.content_id = c.id
  where c.id = p_content_id;
$$;

-- 발행 준비(Phase 5 연결용 데이터). 실제 계정 연결·게시는 없다. 발행 가능 판정 통과 버전만, 스냅샷 해시 고정
create or replace function private.studio_save_publish_plan(p_content_id uuid, p_plan jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  b public.studio_briefs := private.studio_brief_for_update(p_content_id);
  v_check jsonb := private.studio_publish_check(p_content_id);
  m public.studio_release_manifests;
  v_channel text := p_plan ->> 'channel';
  v_pages integer;
  v_order integer[];
  v_tags text[] := coalesce(array(select jsonb_array_elements_text(p_plan -> 'hashtags')), '{}');
  v_caption text := coalesce(p_plan ->> 'caption', '');
  v_cta text := nullif(trim(coalesce(p_plan ->> 'cta', '')), '');
  v_link text := nullif(trim(coalesce(p_plan ->> 'link_url', '')), '');
  v_at timestamptz := nullif(p_plan ->> 'scheduled_at', '')::timestamptz;
  v_text text;
  v_phrase text;
  v_blocked text[] := '{}';
  v_warn text[] := '{}';
  v_snap jsonb;
  v_id uuid;
begin
  if not (v_check ->> 'ok')::boolean then
    raise exception 'not publishable: %', v_check ->> 'reasons' using errcode = '42501';
  end if;
  select * into m from public.studio_release_manifests where id = (v_check ->> 'manifest_id')::uuid;
  if v_channel is null or v_channel not in ('instagram_feed', 'instagram_story', 'facebook_page', 'threads',
                                            'google_business_profile', 'youtube_community') then
    raise exception 'channel not supported (Instagram·Facebook Pages·Threads, 조건부 Google 비즈니스 프로필·YouTube 커뮤니티)'
      using errcode = '22023';
  end if;
  v_pages := (m.manifest ->> 'page_count')::integer;
  v_order := coalesce(array(select jsonb_array_elements_text(p_plan -> 'page_order')::integer),
                      array(select generate_series(1, v_pages)));
  if cardinality(v_order) = 0 then v_order := array(select generate_series(1, v_pages)); end if;
  if cardinality(v_order) <> v_pages
     or (select array_agg(x order by x) from unnest(v_order) x) <> array(select generate_series(1, v_pages)) then
    raise exception 'page_order must be a permutation of 1..%', v_pages using errcode = '22023';
  end if;
  if v_at is not null and v_at <= now() then
    raise exception 'scheduled_at must be in the future' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(v_tags) t where t !~ '^#?[^\s#]{1,50}$') then
    raise exception 'invalid hashtag' using errcode = '22023';
  end if;
  -- 게시 문구도 광고 문구: 공통 금지 표현 + 의뢰서 금지 사항 차단
  v_text := lower(v_caption || ' ' || array_to_string(v_tags, ' ') || ' ' || coalesce(v_cta, ''));
  foreach v_phrase in array (private.studio_blocked_phrases() || b.prohibitions) loop
    if length(trim(v_phrase)) > 0 and strpos(v_text, lower(trim(v_phrase))) > 0 then
      v_blocked := v_blocked || trim(v_phrase);
    end if;
  end loop;
  if cardinality(v_blocked) > 0 then
    raise exception 'blocked phrase in caption: %', array_to_string(v_blocked, ',') using errcode = '22023';
  end if;
  if not (m.manifest -> 'format' ->> 'ratio') = any (private.studio_channel_ratios(v_channel)) then
    v_warn := v_warn || ('RATIO_NOT_RECOMMENDED:' || (m.manifest -> 'format' ->> 'ratio'));
  end if;
  if v_channel in ('google_business_profile', 'youtube_community') then
    v_warn := v_warn || 'CHANNEL_PERMISSION_UNVERIFIED'::text;   -- 권한·API 승인 확인 전(조건부 채널)
  end if;

  v_snap := jsonb_build_object(
    'schema', 'w2.publish_plan.v1', 'content_id', p_content_id, 'manifest_id', m.id, 'manifest_sha256', m.manifest_sha256,
    'version_id', m.version_id, 'channel', v_channel, 'account_ref', nullif(trim(coalesce(p_plan ->> 'account_ref', '')), ''),
    'branch', coalesce(nullif(trim(coalesce(p_plan ->> 'branch', '')), ''), b.branch),
    'language', coalesce(nullif(p_plan ->> 'language', ''), 'ko'), 'caption', v_caption, 'hashtags', to_jsonb(v_tags),
    'link_url', v_link, 'cta', v_cta, 'page_order', to_jsonb(v_order), 'scheduled_at', v_at,
    'format', m.manifest -> 'format', 'warnings', to_jsonb(v_warn));
  insert into public.studio_publish_plans (content_id, manifest_id, channel, account_ref, branch, language, caption, hashtags,
                                           link_url, cta, page_order, scheduled_at, snapshot, snapshot_sha256, created_by)
  values (p_content_id, m.id, v_channel, v_snap ->> 'account_ref', v_snap ->> 'branch', v_snap ->> 'language', v_caption, v_tags,
          v_link, v_cta, v_order, v_at, v_snap, private.studio_sha256(v_snap), v_uid)
  returning id into v_id;
  perform private.collab_audit('studio.publish_plan', 'studio_publish_plans', v_id::text,
    jsonb_build_object('content_id', p_content_id, 'channel', v_channel, 'manifest_id', m.id));
  return jsonb_build_object('plan_id', v_id, 'warnings', to_jsonb(v_warn), 'snapshot_sha256', private.studio_sha256(v_snap));
end;
$$;

create or replace function private.studio_cancel_publish_plan(p_plan_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
begin
  update public.studio_publish_plans set status = 'cancelled', cancelled_by = v_uid, cancelled_at = now()
   where id = p_plan_id and status = 'draft';
  if not found then raise exception 'draft plan not found' using errcode = 'P0002'; end if;
  perform private.collab_audit('studio.publish_plan_cancel', 'studio_publish_plans', p_plan_id::text, '{}'::jsonb);
  return jsonb_build_object('plan_id', p_plan_id, 'status', 'cancelled');
end;
$$;

-- 저장소 정책 헬퍼
--   업로드: editor 이상, 경로 형식, 진행 중 제작 건, 이미 등록된 경로 재생성 불가
create or replace function private.studio_object_insertable(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_min_role('editor')
     and p_name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(png|jpg|jpeg|webp)$'
     and exists (select 1 from public.studio_briefs b
                  where b.content_id::text = split_part(p_name, '/', 1)
                    and b.stage not in ('approved', 'rejected', 'cancelled', 'withdrawn'))
     and not exists (select 1 from public.content_assets a where a.storage_path = p_name);
$$;
--   삭제: admin 이상 + (미등록 고아 객체) 또는 (종료·철회된 건이면서 철회되지 않은 매니페스트가 참조하지 않음)
--   → 진행 중·승인된 건의 등록 자산(잠금 원본 포함)은 삭제·교체 불가
create or replace function private.studio_object_deletable(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_min_role('admin') and not exists (
    select 1 from public.content_assets a join public.studio_briefs b on b.content_id = a.content_id
     where a.storage_path = p_name
       and (b.stage not in ('cancelled', 'rejected', 'withdrawn')
            or exists (select 1 from public.studio_release_manifests m
                        where m.content_id = a.content_id
                          and m.manifest -> 'assets' @> jsonb_build_array(jsonb_build_object('asset_id', a.id))
                          and not exists (select 1 from public.studio_release_revocations r where r.manifest_id = m.id))));
$$;

-- 서버 SHA-256 검증(Netlify 함수 studio-asset-verify 전용, service_role)
--   1) 대상 조회: 저장 경로·지문 2) 서버가 실제 바이트로 계산한 SHA-256·감지 MIME 기록
create or replace function public.svc_studio_asset_target(p_asset_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  a public.content_assets;
begin
  select * into a from public.content_assets where id = p_asset_id;
  if not found or a.is_mock or a.storage_path is null then
    raise exception 'asset not verifiable' using errcode = 'P0002';
  end if;
  return jsonb_build_object('asset_id', a.id, 'content_id', a.content_id, 'storage_path', a.storage_path,
                            'storage_object_id', a.storage_object_id, 'storage_etag', a.storage_etag,
                            'file_size', a.file_size, 'mime_type', a.mime_type, 'sha256_source', a.sha256_source);
end;
$$;

create or replace function public.svc_studio_asset_verified(p_asset_id uuid, p_user uuid, p_object_id uuid, p_etag text,
                                                             p_size bigint, p_sha256 text, p_detected_mime text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.content_assets;
  o record;
  v_status text;
begin
  -- 요청 사용자: 함수가 사용자 토큰으로 확인했더라도 DB 에서 다시 확인(활성 editor 이상)
  if not exists (select 1 from public.admin_users u join public.roles r on r.code = u.role
                  where u.user_id = p_user and u.is_active
                    and r.rank >= (select rank from public.roles where code = 'editor')) then
    raise exception 'user not allowed' using errcode = '42501';
  end if;
  if p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256 required' using errcode = '22023';
  end if;
  select * into a from public.content_assets where id = p_asset_id for update;
  if not found or a.is_mock then raise exception 'asset not found' using errcode = 'P0002'; end if;
  select so.id, so.metadata into o from storage.objects so where so.bucket_id = 'content-studio' and so.name = a.storage_path;
  -- 내려받은 객체가 등록 당시 객체와 같아야 한다(중간에 교체되면 검증 거부)
  if not found or o.id is distinct from a.storage_object_id or p_object_id is distinct from a.storage_object_id
     or coalesce(o.metadata ->> 'eTag', '') is distinct from coalesce(a.storage_etag, '')
     or coalesce(p_etag, '') is distinct from coalesce(a.storage_etag, '')
     or p_size is distinct from a.file_size then
    raise exception 'storage object changed since registration' using errcode = '22023';
  end if;
  v_status := case when p_sha256 = a.sha256 and p_detected_mime = a.mime_type then 'server_verified' else 'mismatch' end;
  update public.content_assets
     set sha256_source = v_status, detected_mime = left(p_detected_mime, 60), verified_at = now()
   where id = a.id;
  perform private.collab_audit('studio.asset_verify', 'content_assets', a.id::text,
    jsonb_build_object('status', v_status, 'by_user', p_user, 'detected_mime', p_detected_mime,
                       'sha_match', p_sha256 = a.sha256));
  return jsonb_build_object('asset_id', a.id, 'sha256_source', v_status);
end;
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
create function public.studio_publish_check(p_content_id uuid)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
begin
  if not (select private.is_admin()) then raise exception 'not authorized' using errcode = '42501'; end if;
  return private.studio_publish_check(p_content_id);
end;
$$;
create function public.studio_withdraw(p_content_id uuid, p_reason text)
returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_withdraw(p_content_id, p_reason); $$;
create function public.studio_save_publish_plan(p_content_id uuid, p_plan jsonb)
returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_save_publish_plan(p_content_id, p_plan); $$;
create function public.studio_cancel_publish_plan(p_plan_id uuid)
returns jsonb language sql security invoker set search_path = '' as $$ select private.studio_cancel_publish_plan(p_plan_id); $$;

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
                        'studio_register_asset', 'studio_add_mock_background', 'studio_is_publishable',
                        'studio_publish_check', 'studio_withdraw', 'studio_save_publish_plan', 'studio_cancel_publish_plan',
                        'studio_object_insertable', 'studio_object_deletable') then
      -- invoker 래퍼가 호출하는 private 본체(각 함수 안에서 역할 재검사)
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
  end loop;
  -- 서버 검증 함수: service_role 전용
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'svc\_studio\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------
-- 9. 비공개 저장소: content-studio (공개 URL 없음, 15MB, png/jpeg/webp)
--    경로 <content_id>/<uuid>.<ext>. 업로드 editor 이상·진행 중 제작 건·미등록 경로만, 조회 viewer 이상,
--    덮어쓰기·이동(update) 정책 없음 = 불가, 삭제는 admin 이상 + 진행 중·승인된 건의 등록 자산 제외(먼저 철회).
--    등록(content_assets)은 studio_register_asset 로만.
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('content-studio', 'content-studio', false, 15728640, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do nothing;

create policy studio_objects_select on storage.objects for select to authenticated
  using (bucket_id = 'content-studio' and (select private.is_admin()));
create policy studio_objects_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'content-studio' and private.studio_object_insertable(name));
create policy studio_objects_delete on storage.objects for delete to authenticated
  using (bucket_id = 'content-studio' and private.studio_object_deletable(name));
