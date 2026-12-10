-- Phase 3-A Content Studio 적용 확인 (읽기 전용, 데이터 변경 없음)
-- 20261211000100_content_studio.sql 실행 후 SQL Editor 에서 실행합니다. 모든 행의 pass = true 여야 합니다.
-- 기존 2-B/2-C 확인(check_collab_automation.sql · check_collab_scheduler.sql)도 함께 실행해 모두 true 인지 확인하십시오.
select check_name, pass from (values
  ('신규 테이블 5개 + RLS',
    (select count(*) = 5 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relrowsecurity
        and c.relname in ('studio_briefs', 'studio_stage_events', 'studio_release_manifests',
                          'studio_release_revocations', 'studio_publish_plans'))),
  ('콘텐츠 4개 테이블 브라우저 직접 쓰기 없음',
    not has_table_privilege('authenticated', 'public.contents', 'INSERT')
    and not has_table_privilege('authenticated', 'public.content_versions', 'UPDATE')
    and not has_table_privilege('authenticated', 'public.content_assets', 'INSERT')
    and not has_table_privilege('authenticated', 'public.quality_reviews', 'INSERT')
    and not has_table_privilege('authenticated', 'public.studio_release_manifests', 'INSERT')
    and not has_table_privilege('authenticated', 'public.studio_publish_plans', 'INSERT')),
  ('잠금·불변 트리거 4개',
    (select count(*) = 4 from pg_trigger where not tgisinternal and tgname in (
      'content_versions_lock_guard', 'content_assets_lock_guard', 'studio_release_manifests_immutable',
      'studio_release_revocations_immutable'))
    and exists (select 1 from pg_trigger where tgname = 'studio_publish_plans_guard' and not tgisinternal)),
  ('외부 전송 금지 CHECK · 저장 경로/객체 1회 등록 유니크',
    exists (select 1 from pg_constraint where conname = 'content_assets_no_external_transfer_chk')
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'content_assets_storage_path_uq')
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'content_assets_storage_object_uq')),
  ('채널 범위: Naver·Kakao·TikTok 없음',
    (select pg_get_constraintdef(oid) !~* 'naver|kakao|tiktok' from pg_constraint
      where conrelid = 'public.studio_briefs'::regclass and pg_get_constraintdef(oid) like '%instagram_feed%' limit 1)),
  ('버킷 content-studio 비공개 · 15MB · png/jpeg/webp',
    (select not public and file_size_limit = 15728640
            and allowed_mime_types @> array['image/png', 'image/jpeg', 'image/webp'] and cardinality(allowed_mime_types) = 3
       from storage.buckets where id = 'content-studio')),
  ('storage.objects 정책 3개(조회·업로드·삭제) · 수정(update) 정책 없음',
    (select count(*) = 3 from pg_policies where schemaname = 'storage' and tablename = 'objects'
      and policyname in ('studio_objects_select', 'studio_objects_insert', 'studio_objects_delete'))
    and not exists (select 1 from pg_policies where schemaname = 'storage' and tablename = 'objects'
                     and cmd = 'UPDATE' and qual::text like '%content-studio%')),
  ('public studio_* 는 invoker 래퍼 · anon 실행 불가',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public' and p.proname like 'studio\_%'
                   and (p.prosecdef or has_function_privilege('anon', p.oid, 'execute')))),
  ('agent_studio_* · svc_studio_* 는 service_role 만',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public' and (p.proname like 'agent\_studio\_%' or p.proname like 'svc\_studio\_%')
                   and (has_function_privilege('authenticated', p.oid, 'execute')
                        or has_function_privilege('anon', p.oid, 'execute')
                        or not has_function_privilege('service_role', p.oid, 'execute')))),
  ('텍스트 워커가 content_studio·image·development 를 소비하지 않음',
    not private.auto_worker_task_type_ok('content_studio') and not private.auto_worker_task_type_ok('image')
    and not private.auto_worker_task_type_ok('development')),
  ('검수 정책 기본값(통과 점수는 운영 설정 quality.criteria)',
    (select (private.studio_review_policy() ->> 'critical_min')::numeric >= 90
            and jsonb_array_length(private.studio_review_policy() -> 'keys') = 9)),
  ('적용 직후 승인·발행 준비 데이터 없음(가짜 데이터 금지)',
    (select count(*) = 0 from public.studio_release_manifests) and (select count(*) = 0 from public.studio_publish_plans))
) t(check_name, pass);
