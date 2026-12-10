-- Phase 2-C 정기 자동 실행 적용 확인 (읽기 전용, 데이터 변경 없음)
-- 20261210000100_collab_scheduler.sql 실행 후 SQL Editor 에서 실행합니다. 모든 행(16행)의 pass = true 여야 합니다.
-- 기존 2-B 확인(check_collab_automation.sql)도 함께 실행해 모든 행이 true 인지 확인하십시오.
select check_name, pass from (values
  ('신규 테이블 2개 + RLS + 브라우저 직접 접근 불가',
    (select count(*) = 2 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('schedule_runs', 'scheduler_beats') and c.relrowsecurity)
    and not has_table_privilege('authenticated', 'public.schedule_runs', 'SELECT')
    and not has_table_privilege('anon', 'public.schedule_runs', 'SELECT')
    and not has_table_privilege('authenticated', 'public.scheduler_beats', 'SELECT')),
  ('슬롯당 1건(유니크) · 진행 중 실행 1개 · tick 은 실행 기록 1건에만 연결',
    exists (select 1 from pg_constraint where conname = 'schedule_runs_slot_at_key')
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'schedule_runs_one_active')
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'schedule_runs_tick_once')),
  ('정기 실행 설정 존재 · 변경 최소 역할 owner',
    (select min_role::text = 'owner' and jsonb_typeof(value -> 'enabled') = 'boolean'
       from public.system_settings where key = 'automation.schedule')),
  ('적용 직후 정기 실행 OFF (관리자 승인 전 켜지 않음) — 관리자가 정기 실행을 켠 뒤에는 false 가 정상',
    (select value = '{"enabled": false}'::jsonb from public.system_settings where key = 'automation.schedule')),
  ('설정 검증 트리거(정기 실행 값 형식 · 간격 5분 단위)',
    exists (select 1 from pg_trigger where tgname = 'system_settings_sched_validate' and not tgisinternal)),
  ('현재 정기 실행 간격이 5분 단위',
    (select (value ->> 'tick_interval_minutes')::numeric % 5 = 0 from public.system_settings where key = 'automation.worker')),
  ('svc_sched_* 5개는 service_role 만 실행',
    (select count(*) = 5 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('svc_sched_poll', 'svc_sched_start', 'svc_sched_begin_tick', 'svc_sched_finish', 'svc_sched_abandon')
        and p.prosecdef and has_function_privilege('service_role', p.oid, 'execute')
        and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))),
  ('auto_set_schedule = public invoker 래퍼(로그인 사용자) + private definer 본체',
    (select not prosecdef from pg_proc where oid = 'public.auto_set_schedule(boolean,text)'::regprocedure)
    and has_function_privilege('authenticated', 'public.auto_set_schedule(boolean,text)', 'execute')
    and not has_function_privilege('anon', 'public.auto_set_schedule(boolean,text)', 'execute')
    and (select prosecdef from pg_proc where oid = 'private.auto_set_schedule(boolean,text)'::regprocedure)),
  ('private.sched_* 헬퍼 비노출',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and p.proname like 'sched\_%'
        and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute')
             or has_function_privilege('anon', p.oid, 'execute')))),
  ('Advisor 0029 유지: authenticated 실행 가능한 public SECURITY DEFINER 함수 0개',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute'))),
  ('anon 은 어떤 public/private 함수도 실행 불가',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','private') and has_function_privilege('anon', p.oid, 'execute'))),
  ('자동화 현황이 근거 있는 정기 실행 값 사용(고정 false 제거)',
    (select pg_get_functiondef(p.oid) like '%private.sched_status()%' and pg_get_functiondef(p.oid) not like '%''scheduled_deployed'', false%'
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private' and p.proname = 'auto_get_status')),
  ('정기 tick 진행 중 차단 검사: heartbeat·예약·dispatch 에만 추가(정산·게이트웨이는 그대로)',
    (select count(*) = 3 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('svc_worker_heartbeat', 'svc_budget_reserve', 'svc_budget_dispatch')
        and pg_get_functiondef(p.oid) like '%private.sched_tick_guard(p_tick_id)%')
    and not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('svc_budget_settle', 'svc_agent_call') and pg_get_functiondef(p.oid) like '%sched_tick_guard%')),
  ('정기 tick 시작은 원자적 함수로(설정 행 잠금 + 기록 연결)',
    (select pg_get_functiondef(p.oid) like '%for share%' and pg_get_functiondef(p.oid) like '%svc_worker_begin_tick(''scheduled''%'
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'svc_sched_begin_tick')),
  ('기존 2-B 예산·워커 함수 유지 (svc_budget_* 3개·svc_worker_* 4개 이상)',
    (select count(*) >= 3 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'svc\_budget\_%')
    and (select count(*) >= 4 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'svc\_worker\_%')),
  ('모든 public 테이블 RLS',
    not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity))
) as t(check_name, pass);

-- (참고, 읽기 전용) 최근 신호·실행 기록
-- select * from public.scheduler_beats;
-- select status, slot_at, mode, reason, start_attempts, tick_id from public.schedule_runs order by dispatched_at desc limit 20;
