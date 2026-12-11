-- 개발 협업 자동화(dev loop) 적용 확인 (읽기 전용, 데이터 변경 없음)
-- 20261212000100_dev_loop.sql 실행 후 SQL Editor 에서 실행합니다. 모든 행(12행)의 pass = true 여야 합니다.
-- 기존 확인 SQL(check_collab_automation · check_collab_scheduler · check_content_studio)도 함께 실행하십시오.
select check_name, pass from (values
  ('신규 테이블 4개 + RLS + 브라우저 직접 접근 불가',
    (select count(*) = 4 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('devloop_credentials', 'devloop_requests', 'devloop_dispatches', 'devloop_reviews')
        and c.relrowsecurity)
    and not has_table_privilege('authenticated', 'public.devloop_dispatches', 'SELECT')
    and not has_table_privilege('authenticated', 'public.devloop_credentials', 'SELECT')
    and not has_table_privilege('anon', 'public.devloop_reviews', 'SELECT')),
  ('발사: 작업·시도·발사 순번 유일 + 작업당 진행 중 발사 1개',
    exists (select 1 from pg_constraint where conname = 'devloop_dispatches_task_id_attempt_no_fire_no_key')
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'devloop_dispatches_one_active')),
  ('검수: 결과(run)·순번 유일 + 작업당 진행 중 검수 1개',
    exists (select 1 from pg_constraint where conname = 'devloop_reviews_run_id_review_seq_key')
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'devloop_reviews_one_active')),
  ('설정 존재 · 변경 최소 역할 owner · 값 검증 트리거',
    (select min_role::text = 'owner' from public.system_settings where key = 'automation.devloop')
    and exists (select 1 from pg_trigger where tgname = 'system_settings_devloop_validate' and not tgisinternal)),
  ('적용 직후 OFF · 모의 검수 · CI 강제 OFF · 자기보고 허용 OFF (관리자 승인 전 — 바꾼 뒤에는 false 가 정상)',
    (select (value ->> 'enabled') = 'false' and (value ->> 'review_mode') = 'mock' and (value ->> 'ci_required') = 'false'
            and (value ->> 'allow_self_reported_tests') = 'false' from public.system_settings where key = 'automation.devloop')),
  ('svc_devloop_* 7개는 service_role 만 실행',
    (select count(*) = 7 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'svc\_devloop\_%' and p.prosecdef
        and has_function_privilege('service_role', p.oid, 'execute')
        and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))),
  ('관리자 화면 함수 4개 = public invoker 래퍼(로그인 사용자만)',
    (select count(*) = 4 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('devloop_get_status', 'devloop_update', 'devloop_issue_token', 'devloop_revoke_token')
        and not p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))),
  ('private 헬퍼 외부 실행 불가',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and p.proname in ('devloop_cfg', 'devloop_block_reason', 'devloop_sensitive', 'devloop_eligible', 'devloop_hold',
                                                    'devloop_output_error', 'devloop_review_errors', 'devloop_instruction_snapshot', 'devloop_executor_payload',
                                                    'devloop_validate_settings')
        and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute')))),
  ('텍스트 워커의 development 제외 유지',
    not private.auto_worker_task_type_ok('development')),
  ('민감 정보 탐지 동작(주민등록번호 형식)',
    private.devloop_sensitive('900101-1234567') = 'RRN' and private.devloop_sensitive('2026-12-11') is null),
  ('적용 직후 실행 기록 0건',
    (select count(*) = 0 from public.devloop_dispatches) and (select count(*) = 0 from public.devloop_reviews)),
  ('기존 함수 변경 없음: 2-B svc_budget_reserve · agent_submit_review 는 그대로 존재',
    exists (select 1 from pg_proc where proname = 'svc_budget_reserve') and exists (select 1 from pg_proc where proname = 'agent_submit_review'))
) as t(check_name, pass);
