-- Phase 2-A 공동 협업 엔진 적용 확인 (읽기 전용, 데이터 변경 없음)
-- 20261208000100_collab_engine.sql 실행 후 SQL Editor 에서 실행합니다. 모든 행의 pass = true 여야 합니다.
select check_name, pass from (values
  ('work_tasks 신규 컬럼 9개',
    (select count(*) = 9 from information_schema.columns where table_schema = 'public' and table_name = 'work_tasks'
       and column_name in ('is_test','progress_pct','requires_approval','created_by_actor','idempotency_key',
                           'lock_expires_at','hold_reason','status_before_hold','result_summary'))),
  ('task_messages 질문/답변 연결',
    exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'task_messages' and column_name = 'reply_to_id')),
  ('작업당 실행 1개 제약(중복 실행 방지)',
    exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'task_runs_one_running_per_task')),
  ('collab.policy 설정',
    exists (select 1 from public.system_settings where key = 'collab.policy')),
  ('agent_* 함수 11개',
    (select count(*) = 11 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'agent\_%')),
  ('collab_* 관리자 함수 11개',
    (select count(*) = 11 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'collab\_%')),
  ('브라우저(authenticated)는 agent_* 실행 불가',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'agent\_%' and has_function_privilege('authenticated', p.oid, 'execute'))),
  ('anon 은 어떤 public/private 함수도 실행 불가',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','private') and has_function_privilege('anon', p.oid, 'execute'))),
  ('작업·메시지·승인 직접 쓰기 권한 회수',
    not has_table_privilege('authenticated', 'public.work_tasks', 'INSERT')
    and not has_table_privilege('authenticated', 'public.task_messages', 'INSERT')
    and not has_table_privilege('authenticated', 'public.approvals', 'UPDATE')),
  ('get_my_admin_profile = SECURITY INVOKER',
    not (select prosecdef from pg_proc where oid = 'public.get_my_admin_profile()'::regprocedure)),
  ('에이전트 2개는 기본 참여 중지 상태',
    (select count(*) = 2 from public.ai_agents where code in ('gpt-main','claude-main') and not is_enabled)),
  ('모든 public 테이블 RLS',
    not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity))
) as t(check_name, pass);
