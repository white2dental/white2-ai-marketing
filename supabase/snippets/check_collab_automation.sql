-- Phase 2-B 자동 협업 엔진 적용 확인 (읽기 전용, 데이터 변경 없음)
-- 20261209000100_collab_automation.sql 실행 후 SQL Editor 에서 실행합니다. 모든 행(16행)의 pass = true 여야 합니다.
select check_name, pass from (values
  ('신규 테이블 4개 + RLS',
    (select count(*) = 4 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('agent_credentials','agent_api_requests','worker_ticks','budget_reservations')
        and c.relrowsecurity)),
  ('신규 테이블 브라우저 직접 접근 불가',
    not exists (select 1 from unnest(array['agent_credentials','agent_api_requests','worker_ticks','budget_reservations']) t
      where has_table_privilege('authenticated', 'public.' || t, 'SELECT') or has_table_privilege('anon', 'public.' || t, 'SELECT'))),
  ('설정 3개 존재 (적용 직후 기본값: 꺼짐·모의·한도 미설정 — 운영 중에는 관리자가 바꾼 값일 수 있음)',
    (select count(*) = 3 from public.system_settings where key in ('automation.worker','automation.agent_api','budget.limits'))),
  ('2-B svc_* 8개는 service_role 만 실행 (2-C svc_sched_*·3-A svc_studio_* 는 각 확인 SQL)',
    (select count(*) = 8 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'svc\_%' and p.proname not like 'svc\_sched\_%' and p.proname not like 'svc\_studio\_%'
        and has_function_privilege('service_role', p.oid, 'execute')
        and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))),
  ('2-B auto_* 관리자 래퍼 6개 = SECURITY INVOKER',
    (select count(*) = 6 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('auto_get_status', 'auto_issue_agent_token', 'auto_revoke_agent_token',
        'auto_set_emergency_stop', 'auto_reconcile_reservation', 'auto_set_agent_model') and not p.prosecdef)),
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
    and not has_function_privilege('authenticated', 'private.auto_running_tick(uuid,text)', 'execute')
    and not has_function_privilege('authenticated', 'private.auto_task_unresolved(uuid)', 'execute')
    and not has_function_privilege('authenticated', 'private.auto_limit_violation(numeric,numeric,uuid,text,uuid)', 'execute')),
  ('워커 동시 실행 1개 · 영속 호출 키 · 작업당 진행 중 호출 1개',
    exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'worker_ticks_one_running')
    and exists (select 1 from pg_constraint where conname = 'budget_reservations_request_key_key')
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'budget_reservations_one_active')),
  ('호출 직전 기록(dispatch)·결과 ack·가격 스냅샷 컬럼',
    (select count(*) = 6 from information_schema.columns where table_schema = 'public' and table_name = 'budget_reservations'
      and column_name in ('result_ref', 'call_seq', 'dispatched_at', 'acked_at', 'pricing_snapshot', 'usd_krw_rate'))
    and exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'public' and p.proname = 'svc_budget_dispatch')),
  ('워커 기본값: 호출 제한 25초(최대 40) · 검수 호출 한도 2',
    (select (value ->> 'call_timeout_seconds')::int <= 40 and (value ->> 'max_review_calls')::int between 1 and 5
       from public.system_settings where key = 'automation.worker')),
  ('dispatch 는 실제 송신 입력·출력 상한을 받아 예약과 대조 (함수 1개, 인자 6개)',
    (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'svc_budget_dispatch'
        and pg_get_function_identity_arguments(p.oid) like '%p_input_tokens integer, p_max_output_tokens integer')),
  ('텍스트 워커 허용 작업 유형: 문서형만(development 제외) · 헬퍼 비노출',
    private.auto_worker_task_type_ok('draft_review') and not private.auto_worker_task_type_ok('development')
    and not private.auto_worker_task_type_ok('develop') and not private.auto_worker_task_type_ok(null)
    and not has_function_privilege('authenticated', 'private.auto_worker_task_type_ok(text)', 'execute')
    and not has_function_privilege('service_role', 'private.auto_worker_task_type_ok(text)', 'execute')),
  ('2-A 함수 유지 (agent_* 11개 — 3-A agent_studio_* 제외, collab_* 11개)',
    (select count(*) = 11 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'agent\_%' and p.proname not like 'agent\_studio\_%')
    and (select count(*) = 11 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'collab\_%')),
  ('모든 public 테이블 RLS',
    not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity))
) as t(check_name, pass);
