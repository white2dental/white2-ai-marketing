-- =====================================================================
-- 롤백: 20261211000100_content_studio.sql (Phase 3-A Content Studio)
--
-- 근거: 2026-12-10 운영 DB(white2-ai-marketing) 적용 직전 읽기 전용 조회로 확인한 실제 정의
--   - contents / content_versions / content_assets / quality_reviews 의 *_insert·*_update 정책
--     (authenticated, private.has_min_role('editor')) 과 authenticated INSERT·UPDATE 권한(DELETE 없음)
--   - 적용 전 storage 버킷·storage.objects 정책 0개, studio_* 객체 0개
-- 로컬 검증: main 마이그레이션 DB → 3-A 적용 → 이 롤백 → 적용 전 지문(함수·정책·권한·열·트리거·제약) 일치 확인.
--
-- 주의
--   - 한 트랜잭션으로 실행(SQL Editor 에 파일 전체를 붙여 1회 실행). 중간 실패 시 전체가 취소된다.
--   - content-studio 버킷에 파일이 남아 있으면 중단한다. 먼저 Storage 화면(또는 Storage API)으로 파일을 지운다.
--     (storage.objects 를 SQL 로 직접 지우면 실제 파일이 남으므로 금지)
--   - studio_* 테이블과 추가 열의 데이터는 사라진다. 실제 제작 데이터가 생긴 뒤에는 먼저 백업한다.
--   - contents·content_versions·content_assets·quality_reviews 의 기존 행, 감사 로그, 공동 작업 기록은 지우지 않는다.
-- =====================================================================

do $$
begin
  if exists (select 1 from storage.objects where bucket_id = 'content-studio') then
    raise exception 'content-studio 버킷에 파일이 남아 있습니다. Storage 에서 먼저 삭제한 뒤 다시 실행하십시오.';
  end if;
end $$;

-- 1. 저장소 정책·버킷
drop policy if exists studio_objects_select on storage.objects;
drop policy if exists studio_objects_insert on storage.objects;
drop policy if exists studio_objects_delete on storage.objects;
delete from storage.buckets where id = 'content-studio';

-- 2. 트리거 (함수보다 먼저)
drop trigger if exists content_assets_lock_guard on public.content_assets;
drop trigger if exists content_versions_lock_guard on public.content_versions;
drop trigger if exists studio_briefs_touch on public.studio_briefs;
drop trigger if exists studio_publish_plans_guard on public.studio_publish_plans;
drop trigger if exists studio_release_manifests_immutable on public.studio_release_manifests;
drop trigger if exists studio_release_revocations_immutable on public.studio_release_revocations;

-- 3. 함수 (3-A 에서 추가한 62개만, 테이블 행 형식을 참조하므로 테이블보다 먼저)
drop function if exists public.agent_studio_get(text,uuid);
drop function if exists public.agent_studio_save_version(text,uuid,jsonb,text,text);
drop function if exists public.agent_studio_submit_review(text,uuid,jsonb,numeric,boolean,jsonb,text);
drop function if exists public.studio_add_mock_background(uuid,text,integer);
drop function if exists public.studio_cancel_publish_plan(uuid);
drop function if exists public.studio_create(jsonb);
drop function if exists public.studio_decide(uuid,text,text,integer);
drop function if exists public.studio_get(uuid);
drop function if exists public.studio_is_publishable(uuid);
drop function if exists public.studio_list(integer);
drop function if exists public.studio_publish_check(uuid);
drop function if exists public.studio_register_asset(uuid,text,text,bigint,integer,integer,text,boolean,text,text,text,text);
drop function if exists public.studio_restore_version(uuid,text);
drop function if exists public.studio_save_publish_plan(uuid,jsonb);
drop function if exists public.studio_save_version(uuid,jsonb,text,text);
drop function if exists public.studio_set_stage(uuid,text,text);
drop function if exists public.studio_submit_review(uuid,jsonb,numeric,boolean,jsonb,text);
drop function if exists public.studio_update_plan(uuid,jsonb,jsonb);
drop function if exists public.studio_withdraw(uuid,text);
drop function if exists public.svc_studio_asset_target(uuid);
drop function if exists public.svc_studio_asset_verified(uuid,uuid,uuid,text,bigint,text,text);
drop function if exists private.studio_add_mock_background(uuid,text,integer);
drop function if exists private.studio_asset_guard();
drop function if exists private.studio_asset_integrity(jsonb);
drop function if exists private.studio_asset_issue(uuid);
drop function if exists private.studio_blocked_phrases();
drop function if exists private.studio_body_asset_ids(jsonb);
drop function if exists private.studio_body_valid(jsonb);
drop function if exists private.studio_brief_for_update(uuid);
drop function if exists private.studio_build_manifest(uuid,uuid,uuid);
drop function if exists private.studio_cancel_publish_plan(uuid);
drop function if exists private.studio_channel_ratios(text);
drop function if exists private.studio_create(jsonb);
drop function if exists private.studio_decide(uuid,text,text,integer);
drop function if exists private.studio_gate(uuid);
drop function if exists private.studio_get(uuid);
drop function if exists private.studio_immutable_guard();
drop function if exists private.studio_is_publishable(uuid);
drop function if exists private.studio_lint(uuid,jsonb);
drop function if exists private.studio_list(integer);
drop function if exists private.studio_object_deletable(text);
drop function if exists private.studio_object_insertable(text);
drop function if exists private.studio_publish_check(uuid);
drop function if exists private.studio_ratio_ok(text,integer,integer);
drop function if exists private.studio_register_asset(uuid,text,text,bigint,integer,integer,text,boolean,text,text,text,text);
drop function if exists private.studio_restore_version(uuid,text);
drop function if exists private.studio_review_internal(uuid,uuid,jsonb,numeric,boolean,jsonb,text);
drop function if exists private.studio_review_policy();
drop function if exists private.studio_review_shortfalls(jsonb,jsonb);
drop function if exists private.studio_review_total(jsonb);
drop function if exists private.studio_save_publish_plan(uuid,jsonb);
drop function if exists private.studio_save_version(uuid,jsonb,text,text);
drop function if exists private.studio_save_version_internal(uuid,jsonb,text,text,uuid,uuid);
drop function if exists private.studio_set_stage(uuid,text,text);
drop function if exists private.studio_set_stage_internal(uuid,text,text,uuid,uuid);
drop function if exists private.studio_sha256(jsonb);
drop function if exists private.studio_submit_review(uuid,jsonb,numeric,boolean,jsonb,text);
drop function if exists private.studio_text_of(jsonb);
drop function if exists private.studio_transition_ok(text,text);
drop function if exists private.studio_update_plan(uuid,jsonb,jsonb);
drop function if exists private.studio_version_guard();
drop function if exists private.studio_withdraw(uuid,text);

-- 4. 신규 테이블 (참조 순서대로, CASCADE 없음)
drop table if exists public.studio_publish_plans;
drop table if exists public.studio_release_revocations;
drop table if exists public.studio_release_manifests;
drop table if exists public.studio_stage_events;
drop table if exists public.studio_briefs;

-- 5. 기존 테이블에 추가한 인덱스·제약·열
drop index if exists public.content_assets_storage_path_uq;
drop index if exists public.content_assets_storage_object_uq;
alter table public.content_assets
  drop constraint if exists content_assets_role_chk,
  drop constraint if exists content_assets_sensitivity_chk,
  drop constraint if exists content_assets_no_external_transfer_chk,
  drop constraint if exists content_assets_mock_chk,
  drop constraint if exists content_assets_sha_source_chk,
  drop column if exists asset_role,
  drop column if exists locked,
  drop column if exists sensitivity,
  drop column if exists consent_ref,
  drop column if exists external_transfer_allowed,
  drop column if exists is_mock,
  drop column if exists sha256,
  drop column if exists original_name,
  drop column if exists uploaded_by,
  drop column if exists storage_object_id,
  drop column if exists storage_etag,
  drop column if exists sha256_source,
  drop column if exists detected_mime,
  drop column if exists verified_at;
alter table public.content_versions
  drop column if exists variant_label,
  drop column if exists lint,
  drop column if exists has_mock,
  drop column if exists locked_at,
  drop column if exists locked_by;

-- 6. 적용 전 직접 쓰기 정책·권한 복원 (운영 실제 정의 그대로)
grant insert, update on public.contents, public.content_versions, public.content_assets, public.quality_reviews to authenticated;
create policy contents_insert on public.contents for insert to authenticated
  with check ((select private.has_min_role('editor'::public.admin_role)));
create policy contents_update on public.contents for update to authenticated
  using ((select private.has_min_role('editor'::public.admin_role)))
  with check ((select private.has_min_role('editor'::public.admin_role)));
create policy content_versions_insert on public.content_versions for insert to authenticated
  with check ((select private.has_min_role('editor'::public.admin_role)));
create policy content_versions_update on public.content_versions for update to authenticated
  using ((select private.has_min_role('editor'::public.admin_role)))
  with check ((select private.has_min_role('editor'::public.admin_role)));
create policy content_assets_insert on public.content_assets for insert to authenticated
  with check ((select private.has_min_role('editor'::public.admin_role)));
create policy content_assets_update on public.content_assets for update to authenticated
  using ((select private.has_min_role('editor'::public.admin_role)))
  with check ((select private.has_min_role('editor'::public.admin_role)));
create policy quality_reviews_insert on public.quality_reviews for insert to authenticated
  with check ((select private.has_min_role('editor'::public.admin_role)));
create policy quality_reviews_update on public.quality_reviews for update to authenticated
  using ((select private.has_min_role('editor'::public.admin_role)))
  with check ((select private.has_min_role('editor'::public.admin_role)));
