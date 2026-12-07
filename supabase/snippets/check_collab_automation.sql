-- Phase 2-B 자동 협업 엔진 적용 확인 (읽기 전용, 데이터 변경 없음)
-- 20261209000100_collab_automation.sql 실행 후 SQL Editor 에서 실행합니다. 모든 행의 pass = true 여야 합니다.
select check_name, pass from (values
  ('신규 테이블 4개 + RLS',
    (select count(*) = 4 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('agent_credentials','agent_api_requests','worker_ticks','budget_reservations')
        and c.relrowsecurity)),
  ('신규 테이블 브라우저 직접 접근 불가',
    not exists (select 1 from unnest(array['agent_credentials','agent_api_requests','worker_ticks','budget_reservations']) t
      where has_table_privilege('authenticated', 'public.' || t, 'SELECT') or has_table_privilege('anon', 'public.' || t, 'SELECT'))),
  ('설정 3개 (안전한 기본값: 꺼짐·모의·한도 미설정)',
    (select count(*) = 3 from public.system_settings where key in ('automation.worker','automation.agent_api','budget.limits'))
    and (select value ->> 'mode' = 'mock' and value ->> 'enabled' = 'false' from public.system_settings where key = 'automation.worker')),
  ('svc_* 7개는 service_role 만 실행',
    (select count(*) = 7 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'svc\_%' and has_function_privilege('service_role', p.oid, 'execute')
        and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))),
  ('auto_* 관리자 래퍼 6개 = SECURITY INVOKER',
    (select count(*) = 6 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'auto\_%' and not p.prosecdef)),
  ('Advisor 0029: authenticated 실행 가능한 public SECURITY DEFINER 함수 0개',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute'))),
  ('관리자 함수 10개 본체는 private, public 은 invoker 래퍼',
    (select count(*) = 10 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and p.prosecdef and p.proname in ('collab_create_task','collab_update_task','collab_post_message',
        'collab_decide_approval','collab_set_hold','collab_retry_task','collab_cancel_task','collab_set_agent_enabled','update_setting','restore_setting'))
    and (select count(*) = 10 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and not p.prosecdef and p.proname in ('collab_create_task','collab_update_task','collab_post_message',
        'collab_decide_approval','collab_set_hold','collab_retry_task','collab_cancel_task','collab_set_agent_enabled','update_setting','restore_setting'))),
  ('anon 은 어떤 public/private 함수도 실행 불가',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','private') and has_function_privilege('anon', p.oid, 'execute'))),
  ('내부 헬퍼(private.auto_*) 로그인 사용자 실행 불가',
    not has_function_privilege('authenticated', 'private.auto_spend_krw(timestamptz,uuid,uuid)', 'execute')
    and not has_function_privilege('authenticated', 'private.auto_running_tick(uuid,text)', 'execute')),
  ('워커 동시 실행 1개 제약 · 예산 멱등 키',
    exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'worker_ticks_one_running')
    and exists (select 1 from pg_constraint where conname = 'budget_reservations_request_key_key')),
  ('2-A 함수 유지 (agent_* 11개, collab_* 11개)',
    (select count(*) = 11 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'agent\_%')
    and (select count(*) = 11 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'collab\_%')),
  ('모든 public 테이블 RLS',
    not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity))
) as t(check_name, pass);
