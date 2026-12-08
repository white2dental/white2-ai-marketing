-- Phase 2-C 정기 자동 실행 테스트 (로컬 PostgreSQL + local_supabase_stub.sql 전용, collab_auto_test.sql 이후 실행)
-- 실제 API 호출·유료 비용·운영 DB 접속 없음. 사용자: ...001 owner, ...002 viewer (rls_test), ...006 admin (collab_auto_test)
\set ON_ERROR_STOP 1

-- 시작 상태 고정: 정기 실행 OFF, 워커 모의·꺼짐·비상 정지 해제, 진행 중 tick 없음
update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
update public.system_settings set value = value || '{"mode":"mock","enabled":false,"emergency_stop":false,"tick_interval_minutes":15}'
 where key = 'automation.worker';
update public.worker_ticks set status = 'completed', finished_at = now() where status = 'running';
delete from public.schedule_runs;
delete from public.scheduler_beats;

-- 0) 권한 구조
do $$ begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'svc\_sched\_%'
               and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute')
                    or not has_function_privilege('service_role', p.oid, 'execute'))) then
    raise exception 'FAIL svc_sched_* must be service_role only';
  end if;
  if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname like 'svc\_sched\_%') <> 5 then
    raise exception 'FAIL expected 5 svc_sched_* functions';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'private' and p.proname like 'sched\_%'
               and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute'))) then
    raise exception 'FAIL private.sched_* helpers exposed';
  end if;
  if (select prosecdef from pg_proc where oid = 'public.auto_set_schedule(boolean,text)'::regprocedure)
     or not has_function_privilege('authenticated', 'public.auto_set_schedule(boolean,text)', 'execute')
     or has_function_privilege('anon', 'public.auto_set_schedule(boolean,text)', 'execute') then
    raise exception 'FAIL auto_set_schedule must be an authenticated-only invoker wrapper';
  end if;
  if has_table_privilege('authenticated', 'public.schedule_runs', 'SELECT') or has_table_privilege('anon', 'public.scheduler_beats', 'SELECT')
     or not (select relrowsecurity from pg_class where oid = 'public.schedule_runs'::regclass)
     or not (select relrowsecurity from pg_class where oid = 'public.scheduler_beats'::regclass) then
    raise exception 'FAIL scheduler tables must be RLS + no browser access';
  end if;
  if (select min_role::text || ':' || value::text from public.system_settings where key = 'automation.schedule') <> 'owner:{"enabled": false}' then
    raise exception 'FAIL schedule setting default must be OFF and owner-only';
  end if;
  -- 2-B 보안 상태 유지: authenticated 가 실행 가능한 public SECURITY DEFINER 0개
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute')) then
    raise exception 'FAIL authenticated-executable public definer appeared';
  end if;
  raise notice 'ok: scheduler privileges (svc_sched_* service_role only, helpers hidden, tables RLS, default OFF owner-only)';
end $$;

-- 1) 값 검증 트리거: 주기 5의 배수 · 정기 실행 값 형식
do $$ begin
  begin
    update public.system_settings set value = value || '{"tick_interval_minutes":7}' where key = 'automation.worker';
    raise exception 'FAIL interval 7 accepted';
  exception when invalid_parameter_value then null; end;
  begin
    update public.system_settings set value = '{"enabled":"yes"}' where key = 'automation.schedule';
    raise exception 'FAIL non-boolean schedule accepted';
  exception when invalid_parameter_value then null; end;
  begin
    update public.system_settings set value = '{"enabled":true,"cron":"* * * * *"}' where key = 'automation.schedule';
    raise exception 'FAIL extra schedule key accepted';
  exception when invalid_parameter_value then null; end;
  update public.system_settings set value = value || '{"tick_interval_minutes":20}' where key = 'automation.worker';
  update public.system_settings set value = value || '{"tick_interval_minutes":15}' where key = 'automation.worker';
  raise notice 'ok: settings validation (interval multiple of 5, schedule {enabled})';
end $$;

-- 2) 정기 실행 스위치: admin 은 켤 수 없음, owner 켜기, admin 끄기, viewer 불가 / 이력·감사
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);  -- admin
do $$ begin
  begin perform public.auto_set_schedule(true, 'admin 시도'); raise exception 'FAIL admin enabled schedule';
  exception when insufficient_privilege then null; end;
  begin perform public.update_setting('automation.schedule', '{"enabled":true}',
          (select version from public.system_settings where key = 'automation.schedule'), 'admin 설정 화면 시도');
    raise exception 'FAIL admin enabled schedule via settings';
  exception when insufficient_privilege then null; end;
  raise notice 'ok: admin cannot enable schedule';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);  -- viewer
do $$ begin
  begin perform public.auto_set_schedule(false, 'viewer'); raise exception 'FAIL viewer changed schedule';
  exception when insufficient_privilege then null; end;
  -- viewer 는 현황 조회 가능, nonce 해시는 어디에도 없음
  if public.auto_get_status() -> 'schedule' is null or public.auto_get_status()::text like '%nonce_hash%' then
    raise exception 'FAIL viewer status / nonce leak';
  end if;
  raise notice 'ok: viewer read-only';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);  -- owner
do $$ declare j jsonb; begin
  begin perform public.auto_set_schedule(true, ''); raise exception 'FAIL empty reason';
  exception when invalid_parameter_value then null; end;
  j := public.auto_set_schedule(true, '테스트 켜기');
  if not (j ->> 'changed')::boolean then raise exception 'FAIL owner enable: %', j; end if;
  j := public.auto_set_schedule(true, '중복');
  if (j ->> 'changed')::boolean then raise exception 'FAIL idempotent enable'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);  -- admin
do $$ begin
  if not (public.auto_set_schedule(false, 'admin 긴급 끄기') ->> 'changed')::boolean then raise exception 'FAIL admin disable'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_set_schedule(true, '테스트 다시 켜기');
reset role;
do $$ begin
  if (select count(*) from public.setting_history where setting_key = 'automation.schedule') < 3
     or (select count(distinct action) from public.audit_logs where action in ('scheduler.enable', 'scheduler.disable')) <> 2 then
    raise exception 'FAIL schedule history/audit';
  end if;
  raise notice 'ok: schedule switch (owner enable, admin disable, history + audit)';
end $$;

-- 3) 차단 사유: 운영 배포 아님 / 워커 스위치 꺼짐 / 비상 정지 / 정기 실행 꺼짐 (슬롯 기록 없음, 신호는 기록)
set role service_role;
do $$ declare j jsonb; begin
  j := public.svc_sched_poll('dep-preview', 'deploy-preview', false, true);
  if (j ->> 'due')::boolean or j ->> 'reason' <> 'NOT_PRODUCTION_DEPLOY' then raise exception 'FAIL preview: %', j; end if;
  j := public.svc_sched_poll('dep-1', 'production', false, true);
  if j ->> 'reason' <> 'NOT_PRODUCTION_DEPLOY' then raise exception 'FAIL unpublished: %', j; end if;
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  if j ->> 'reason' <> 'WORKER_DISABLED' then raise exception 'FAIL worker disabled: %', j; end if;
end $$;
reset role;
update public.system_settings set value = value || '{"enabled":true,"emergency_stop":true}' where key = 'automation.worker';
set role service_role;
do $$ declare j jsonb; begin
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  if j ->> 'reason' <> 'EMERGENCY_STOP' then raise exception 'FAIL emergency stop: %', j; end if;
end $$;
reset role;
update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
set role service_role;
do $$ declare j jsonb; begin
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  if j ->> 'reason' <> 'SCHEDULE_DISABLED' then raise exception 'FAIL schedule off: %', j; end if;
  if (select count(*) from public.schedule_runs) <> 0 then raise exception 'FAIL blocked poll created a run'; end if;
  -- 운영 신호 3회(워커 꺼짐·비상 정지·정기 꺼짐), 비운영 신호 2회(미리보기·미게시)는 따로 기록
  if (select prod_beats from public.scheduler_beats) <> 3 or (select other_beats from public.scheduler_beats) <> 2
     or (select prod_reason from public.scheduler_beats) <> 'SCHEDULE_DISABLED' then raise exception 'FAIL heartbeat record'; end if;
  raise notice 'ok: blocked reasons (not production, worker off, emergency stop, schedule off) — no run, heartbeat recorded';
end $$;
reset role;
update public.system_settings set value = '{"enabled":true}' where key = 'automation.schedule';

-- 4) 차례 판정·슬롯 멱등·1회용 nonce·재전송 거부·종료
set role service_role;
do $$ declare j jsonb; k jsonb; v_slot timestamptz; begin
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  if not (j ->> 'due')::boolean or length(j ->> 'nonce') <> 64 or j ->> 'mode' <> 'mock' then raise exception 'FAIL due: %', j; end if;
  v_slot := (j ->> 'slot_at')::timestamptz;
  if v_slot <> to_timestamp(floor(extract(epoch from now()) / 900) * 900) then raise exception 'FAIL slot alignment %', v_slot; end if;
  if exists (select 1 from public.schedule_runs where nonce_hash = j ->> 'nonce') then raise exception 'FAIL nonce stored in plain'; end if;
  -- 진행 중인 실행이 있으면 다음 점검은 트리거하지 않음
  k := public.svc_sched_poll('dep-1', 'production', true, true);
  if (k ->> 'due')::boolean or k ->> 'reason' <> 'PREVIOUS_RUN_ACTIVE' then raise exception 'FAIL active guard: %', k; end if;
  -- 잘못된 nonce / 없는 실행
  k := public.svc_sched_start((j ->> 'run_id')::uuid, repeat('0', 64));
  if (k ->> 'ok')::boolean or k ->> 'reason' <> 'BAD_NONCE' then raise exception 'FAIL bad nonce: %', k; end if;
  k := public.svc_sched_start(gen_random_uuid(), j ->> 'nonce');
  if k ->> 'reason' <> 'UNKNOWN_RUN' then raise exception 'FAIL unknown run: %', k; end if;
  -- 정상 시작 → nonce 소모
  k := public.svc_sched_start((j ->> 'run_id')::uuid, j ->> 'nonce');
  if not (k ->> 'ok')::boolean then raise exception 'FAIL start: %', k; end if;
  if (select nonce_hash from public.schedule_runs where id = (j ->> 'run_id')::uuid) is not null then raise exception 'FAIL nonce not consumed'; end if;
  -- 재전송(같은 요청)·플랫폼 재시도 → 거부
  k := public.svc_sched_start((j ->> 'run_id')::uuid, j ->> 'nonce');
  if (k ->> 'ok')::boolean or k ->> 'reason' <> 'ALREADY_STARTED_OR_CLOSED' then raise exception 'FAIL replay: %', k; end if;
  if (select start_attempts from public.schedule_runs where id = (j ->> 'run_id')::uuid) <> 3 then raise exception 'FAIL start attempts count'; end if;
  -- 종료: 잘못된 상태 거부, running 만 종료
  begin perform public.svc_sched_finish((j ->> 'run_id')::uuid, 'completed'); raise exception 'FAIL invalid finish kind';
  exception when invalid_parameter_value then null; end;
  -- tick 이 연결되지 않은 실행은 클라이언트가 tick_done 이라고 보고해도 성공이 아님
  k := public.svc_sched_finish((j ->> 'run_id')::uuid, 'tick_done', null, '{"executed":1}');
  if not (k ->> 'ok')::boolean or k ->> 'status' <> 'failed' or k ->> 'reason' <> 'NO_TICK' then
    raise exception 'FAIL finish without tick must not succeed: %', k;
  end if;
  k := public.svc_sched_finish((j ->> 'run_id')::uuid, 'error');
  if (k ->> 'ok')::boolean then raise exception 'FAIL finish twice'; end if;
  -- 같은 슬롯은 다시 실행하지 않음
  k := public.svc_sched_poll('dep-1', 'production', true, true);
  if (k ->> 'due')::boolean or k ->> 'reason' <> 'SLOT_DONE' then raise exception 'FAIL slot idempotency: %', k; end if;
  begin
    insert into public.schedule_runs (slot_at, interval_minutes, mode) values (v_slot, 15, 'mock');
    raise exception 'FAIL duplicate slot row';
  exception when unique_violation then null; end;
  raise notice 'ok: due → slot once, single-use nonce (hash only), replay/bad nonce rejected, finish running only';
end $$;

-- 다음 슬롯을 흉내 내기 위해 완료된 실행의 슬롯을 과거로 옮긴다(테스트 전용)
reset role;
update public.schedule_runs set slot_at = slot_at - interval '1 day';
set role service_role;

-- 5) 수동 tick 진행 중이면 슬롯을 쓰지 않음 / 트리거 전송 실패 → 닫힘·늦은 시작 거부
do $$ declare j jsonb; k jsonb; t jsonb; begin
  t := public.svc_worker_begin_tick('test');
  if not (t ->> 'started')::boolean then raise exception 'FAIL begin test tick: %', t; end if;
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  if (j ->> 'due')::boolean or j ->> 'reason' <> 'TICK_RUNNING' then raise exception 'FAIL tick running guard: %', j; end if;
  perform public.svc_worker_end_tick((t ->> 'tick_id')::uuid, 'completed');
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  if not (j ->> 'due')::boolean then raise exception 'FAIL due after manual tick: %', j; end if;
  k := public.svc_sched_abandon((j ->> 'run_id')::uuid, 'TRIGGER_HTTP_503');
  if not (k ->> 'ok')::boolean then raise exception 'FAIL abandon'; end if;
  k := public.svc_sched_start((j ->> 'run_id')::uuid, j ->> 'nonce');
  if (k ->> 'ok')::boolean then raise exception 'FAIL late start after abandon'; end if;
  k := public.svc_sched_abandon((j ->> 'run_id')::uuid, 'again');
  if (k ->> 'ok')::boolean then raise exception 'FAIL abandon twice'; end if;
  raise notice 'ok: manual tick race (slot kept), trigger failure closes run, late start rejected';
end $$;

reset role;
update public.schedule_runs set slot_at = slot_at - interval '2 day';
set role service_role;

-- 6) 트리거 후 시작 전 변경: 정기 실행 끄기 / 모드 변경 → 시작하지 않고 skipped
do $$ declare j jsonb; k jsonb; begin
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  if not (j ->> 'due')::boolean then raise exception 'FAIL due: %', j; end if;
  update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
  k := public.svc_sched_start((j ->> 'run_id')::uuid, j ->> 'nonce');
  if (k ->> 'ok')::boolean or k ->> 'reason' <> 'SCHEDULE_DISABLED'
     or (select status from public.schedule_runs where id = (j ->> 'run_id')::uuid) <> 'skipped' then
    raise exception 'FAIL disabled before start: %', k;
  end if;
  update public.system_settings set value = '{"enabled":true}' where key = 'automation.schedule';
end $$;
reset role;
update public.schedule_runs set slot_at = slot_at - interval '3 day';
set role service_role;
do $$ declare j jsonb; k jsonb; begin
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  update public.system_settings set value = value || '{"mode":"live"}' where key = 'automation.worker';
  k := public.svc_sched_start((j ->> 'run_id')::uuid, j ->> 'nonce');
  update public.system_settings set value = value || '{"mode":"mock"}' where key = 'automation.worker';
  if (k ->> 'ok')::boolean or k ->> 'reason' <> 'MODE_CHANGED' then raise exception 'FAIL mode change before start: %', k; end if;
  raise notice 'ok: switch/mode change between trigger and start → skipped, no tick';
end $$;
reset role;
update public.schedule_runs set slot_at = slot_at - interval '4 day';
set role service_role;

-- 7) 회수: 시작 안 된 트리거(10분) / 끝나지 않은 실행(30분) → lost, 늦은 시작 거부
do $$ declare j jsonb; k jsonb; v uuid; begin
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  v := (j ->> 'run_id')::uuid;
  update public.schedule_runs set dispatched_at = now() - interval '9 minutes' where id = v;
  k := public.svc_sched_start(v, j ->> 'nonce');
  if not (k ->> 'ok')::boolean then raise exception 'FAIL start within window: %', k; end if;
  update public.schedule_runs set started_at = now() - interval '31 minutes', slot_at = slot_at - interval '5 day' where id = v;
  j := public.svc_sched_poll('dep-1', 'production', true, true);   -- 회수 후 새 슬롯 트리거
  if (select status || ':' || reason from public.schedule_runs where id = v) <> 'lost:NOT_FINISHED' or (j ->> 'reaped')::int <> 1
     or not (j ->> 'due')::boolean then
    raise exception 'FAIL reap running: % %', (select status from public.schedule_runs where id = v), j;
  end if;
  k := public.svc_sched_finish(v, 'tick_done');
  if (k ->> 'ok')::boolean then raise exception 'FAIL finish after lost'; end if;
  -- 시작 전 10분 초과: START_TOO_LATE
  update public.schedule_runs set dispatched_at = now() - interval '11 minutes' where id = (j ->> 'run_id')::uuid;
  k := public.svc_sched_start((j ->> 'run_id')::uuid, j ->> 'nonce');
  if k ->> 'reason' <> 'START_TOO_LATE' then raise exception 'FAIL too late: %', k; end if;
  raise notice 'ok: reaping (not started / not finished → lost), late start rejected';
end $$;
reset role;

-- 7-1) (GPT 1차 검수) 트리거 준비 안 됨 → 슬롯 미사용·차단 사유
reset role;
delete from public.schedule_runs where status in ('dispatched', 'running');
update public.schedule_runs set slot_at = slot_at - interval '30 day';
set role service_role;
do $$ declare j jsonb; begin
  j := public.svc_sched_poll('dep-1', 'production', true, false);
  if (j ->> 'due')::boolean or j ->> 'reason' <> 'TRIGGER_NOT_CONFIGURED'
     or exists (select 1 from public.schedule_runs where status in ('dispatched', 'running')) then
    raise exception 'FAIL trigger not ready: %', j;
  end if;
  if (select prod_trigger_ready from public.scheduler_beats) then raise exception 'FAIL trigger readiness recorded'; end if;
  raise notice 'ok: trigger not configured → no slot used, reason recorded';
end $$;

-- 7-2) (GPT 1차 검수 P1) 원자적 정기 tick 시작: 기록·고정 모드·스위치 확인 + tick 1회 연결
do $$ declare j jsonb; k jsonb; b jsonb; v uuid; begin
  j := public.svc_sched_poll('dep-1', 'production', true, true);
  v := (j ->> 'run_id')::uuid;
  -- 시작(nonce 소모) 전에는 tick 을 만들 수 없음
  b := public.svc_sched_begin_tick(v);
  if (b ->> 'started')::boolean or b ->> 'reason' <> 'SCHEDULE_RUN_NOT_STARTABLE' then raise exception 'FAIL begin before start: %', b; end if;
  k := public.svc_sched_start(v, j ->> 'nonce');
  -- 시작 후 모드가 바뀌면(모의 → 실제) tick 을 만들지 않음
  update public.system_settings set value = value || '{"mode":"live"}' where key = 'automation.worker';
  b := public.svc_sched_begin_tick(v);
  if (b ->> 'started')::boolean or b ->> 'reason' <> 'MODE_CHANGED' then raise exception 'FAIL mode race: %', b; end if;
  update public.system_settings set value = value || '{"mode":"mock"}' where key = 'automation.worker';
  -- 시작 후 정기 실행 OFF → tick 을 만들지 않음
  update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
  b := public.svc_sched_begin_tick(v);
  if (b ->> 'started')::boolean or b ->> 'reason' <> 'SCHEDULE_DISABLED' then raise exception 'FAIL schedule off race: %', b; end if;
  update public.system_settings set value = '{"enabled":true}' where key = 'automation.schedule';
  if exists (select 1 from public.worker_ticks where status = 'running') then raise exception 'FAIL tick created on refusal'; end if;
  -- 정상: tick 생성 + 기록에 1회 연결, 모드 = 기록의 고정 모드
  b := public.svc_sched_begin_tick(v);
  if not (b ->> 'started')::boolean or b ->> 'mode' <> 'mock' or (b ->> 'schedule_run_id')::uuid <> v
     or (select tick_id from public.schedule_runs where id = v) <> (b ->> 'tick_id')::uuid
     or (select trigger from public.worker_ticks where id = (b ->> 'tick_id')::uuid) <> 'scheduled' then
    raise exception 'FAIL begin: %', b;
  end if;
  -- 같은 기록으로 두 번째 tick 불가
  k := public.svc_sched_begin_tick(v);
  if (k ->> 'started')::boolean or k ->> 'reason' <> 'SCHEDULE_RUN_NOT_STARTABLE' then raise exception 'FAIL begin twice: %', k; end if;
  perform set_config('w2s.run', v::text, false);
  perform set_config('w2s.tick', b ->> 'tick_id', false);
  raise notice 'ok: atomic scheduled begin (needs started run, fixed mode, switches; links tick once)';
end $$;
reset role;

-- 7-3) (GPT 1차 검수 P1) 진행 중 정기 tick 차단 검사: 정기 OFF·모드 변경·실제 호출 스위치 OFF·기록 비활성 → 새 단계 거부.
--      수동 tick 은 해당 없음. heartbeat 는 거부(워커는 tick 중단)
do $$ declare t uuid := current_setting('w2s.tick')::uuid; m jsonb; begin
  if private.sched_tick_guard(t) is not null then raise exception 'FAIL guard should pass: %', private.sched_tick_guard(t); end if;
  update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
  if private.sched_tick_guard(t) <> 'SCHEDULE_DISABLED' then raise exception 'FAIL guard schedule off'; end if;
  begin
    perform public.svc_worker_heartbeat(t);
    raise exception 'FAIL heartbeat allowed after schedule off';
  exception when object_not_in_prerequisite_state then null; end;
  update public.system_settings set value = '{"enabled":true}' where key = 'automation.schedule';
  update public.system_settings set value = value || '{"mode":"live"}' where key = 'automation.worker';
  if private.sched_tick_guard(t) <> 'MODE_CHANGED' then raise exception 'FAIL guard mode'; end if;
  update public.system_settings set value = value || '{"mode":"mock","enabled":false}' where key = 'automation.worker';
  if private.sched_tick_guard(t) <> 'WORKER_DISABLED' then raise exception 'FAIL guard worker off'; end if;
  update public.system_settings set value = value || '{"enabled":true}' where key = 'automation.worker';
  perform public.svc_worker_heartbeat(t);   -- 복구되면 다시 진행 가능
  -- 수동 tick 은 정기 검사 대상 아님
  m := public.svc_worker_begin_tick('test');
  if m ->> 'started' = 'true' then raise exception 'FAIL second tick while scheduled running'; end if;
  raise notice 'ok: in-flight guard (schedule off / mode / worker off → heartbeat refused; resumes when restored)';
end $$;

-- 7-4) (GPT 1차 검수 P1) 결과는 서버가 저장된 tick 으로 판정 — 실패·오류가 있으면 성공 아님
do $$ declare t uuid := current_setting('w2s.tick')::uuid; v uuid := current_setting('w2s.run')::uuid; k jsonb;
  r uuid; x uuid; i int := 0; c record;
begin
  -- tick 이 아직 running(종료 기록 실패): 클라이언트가 tick_done 이라고 해도 실패
  k := public.svc_sched_finish(v, 'tick_done', null, '{"executed":1}');
  if k ->> 'status' <> 'failed' or k ->> 'reason' <> 'TICK_NOT_CLOSED' then raise exception 'FAIL not closed: %', k; end if;
  update public.worker_ticks set status = 'completed', finished_at = now() where id = t;

  for c in select * from (values
      ('{"executed":1,"reviewed":1,"failed":0,"errors":0,"skipped":0}'::jsonb, 'completed', null::text, 'completed', 'success'),
      ('{"executed":0,"reviewed":0,"failed":0,"errors":0,"skipped":0}', 'completed', null, 'completed', 'no_work'),
      ('{"executed":0,"reviewed":0,"failed":0,"errors":0,"skipped":2}', 'completed', null, 'completed', 'skipped_only'),
      ('{"executed":1,"reviewed":0,"failed":1,"errors":0,"skipped":0}', 'completed', null, 'failed', 'partial_failure'),
      ('{"executed":0,"reviewed":0,"failed":1,"errors":0,"skipped":0}', 'completed', null, 'failed', 'task_failed'),
      ('{"executed":1,"reviewed":1,"failed":0,"errors":1,"skipped":0}', 'completed', null, 'failed', 'partial_failure'),
      ('{"executed":0,"reviewed":0,"failed":0,"errors":1,"skipped":0}', 'failed', 'boom', 'failed', 'error'),
      ('{"executed":0,"reviewed":0,"failed":0,"errors":1,"skipped":0}', 'aborted', 'EMERGENCY_STOP', 'failed', 'error'),
      ('{"executed":0,"reviewed":0,"failed":0,"errors":1,"skipped":0}', 'aborted', '중단: scheduled tick stopped: SCHEDULE_DISABLED', 'skipped', 'stopped')
    ) as q(summary, tick_status, tick_error, want_status, want_outcome)
  loop
    i := i + 1;
    insert into public.worker_ticks (trigger, mode, status, lease_expires_at, finished_at, summary, error)
    values ('scheduled', 'mock', c.tick_status, now(), now(), c.summary, c.tick_error) returning id into x;
    insert into public.schedule_runs (slot_at, interval_minutes, mode, status, started_at, tick_id)
    values (now() - make_interval(days => 100 + i), 15, 'mock', 'running', now(), x) returning id into r;
    -- 클라이언트는 언제나 "끝남"이라고 보고 — 판정은 서버
    k := public.svc_sched_finish(r, 'tick_done', null, '{}');
    if k ->> 'status' <> c.want_status or k ->> 'outcome' <> c.want_outcome then
      raise exception 'FAIL outcome % (tick % %): got %', c.summary, c.tick_status, c.tick_error, k;
    end if;
  end loop;
  if (select reason from public.schedule_runs where summary ->> 'outcome' = 'stopped') <> 'STOPPED_SCHEDULE_DISABLED' then
    raise exception 'FAIL stopped reason';
  end if;
  -- 시작 전 차단(not_started)은 tick 이 없을 때만 skipped
  insert into public.schedule_runs (slot_at, interval_minutes, mode, status, started_at)
  values (now() - interval '300 day', 15, 'mock', 'running', now()) returning id into r;
  k := public.svc_sched_finish(r, 'not_started', 'ALREADY_RUNNING');
  if k ->> 'status' <> 'skipped' or k ->> 'reason' <> 'ALREADY_RUNNING' then raise exception 'FAIL not_started: %', k; end if;
  raise notice 'ok: server-decided outcome (success / no_work / skipped_only / partial / task_failed / tick failed·aborted / stopped / not closed)';
end $$;

-- 7-5) 최근 성공은 실제 처리한 실행만(할 일 없음·건너뜀만·실패는 아님)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ declare s jsonb; begin
  s := public.auto_get_status() -> 'schedule';
  if s -> 'last_success' -> 'summary' ->> 'outcome' <> 'success' or s -> 'last_completed' is null then
    raise exception 'FAIL last_success semantics: %', s -> 'last_success';
  end if;
  raise notice 'ok: last_success = real work only';
end $$;
reset role;
delete from public.schedule_runs where slot_at < now() - interval '50 day' and status <> 'lost';

-- 8) 현황(근거 있는 값만): 배포 신호 없음/오래됨/비운영 → 미배포, 다음 예정 없음. 최근 운영 신호 → 배포 확인, 다음 예정
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);  -- viewer
do $$ declare s jsonb; begin
  s := public.auto_get_status();
  if not (s ->> 'scheduled_deployed')::boolean or s -> 'schedule' ->> 'blocked_reason' is not null
     or s ->> 'next_tick_at' is null or (s -> 'schedule' ->> 'interval_minutes')::int <> 15
     or s -> 'schedule' -> 'last_failure' is null then
    raise exception 'FAIL status with recent production beat: %', s -> 'schedule';
  end if;
  if (s ->> 'next_tick_at')::timestamptz < now() - interval '15 minutes' then raise exception 'FAIL next in the past'; end if;
end $$;
reset role;
update public.scheduler_beats set prod_seen_at = now() - interval '13 minutes';
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ declare s jsonb; begin
  s := public.auto_get_status();
  if (s ->> 'scheduled_deployed')::boolean or s -> 'schedule' ->> 'blocked_reason' <> 'NOT_DEPLOYED' or s ->> 'next_tick_at' is not null then
    raise exception 'FAIL stale beat must not count as deployed: %', s -> 'schedule';
  end if;
end $$;
reset role;
-- 비운영 신호만 최근: 운영 신호(오래됨)를 덮어쓰지 않음
select public.svc_sched_poll('dep-branch', 'branch-deploy', true, true);
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ declare s jsonb; begin
  s := public.auto_get_status();
  if (s ->> 'scheduled_deployed')::boolean or s -> 'schedule' -> 'other_signal' ->> 'deploy_context' <> 'branch-deploy'
     or (s -> 'schedule' -> 'heartbeat' ->> 'deploy_id') <> 'dep-1' then raise exception 'FAIL non-production beat counted: %', s -> 'schedule'; end if;
end $$;
reset role;
delete from public.scheduler_beats;
update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ declare s jsonb; begin
  s := public.auto_get_status();
  if (s ->> 'scheduled_deployed')::boolean or s -> 'schedule' -> 'heartbeat' <> 'null'::jsonb
     or (s -> 'schedule' ->> 'enabled')::boolean then raise exception 'FAIL no beat status: %', s -> 'schedule'; end if;
  raise notice 'ok: status evidence (recent production beat only, stale/non-production = not deployed, next only when runnable)';
end $$;
reset role;

-- 9) 감사 로그
do $$ begin
  if (select count(distinct action) from public.audit_logs
      where action in ('scheduler.dispatch', 'scheduler.start_rejected', 'scheduler.start_skipped', 'scheduler.finish',
                       'scheduler.trigger_failed', 'scheduler.enable', 'scheduler.disable')) <> 7 then
    raise exception 'FAIL scheduler audit coverage';
  end if;
  raise notice 'ok: scheduler audit coverage';
end $$;

-- 정리
delete from public.schedule_runs;
delete from public.scheduler_beats;
update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
update public.system_settings set value = value || '{"mode":"mock","enabled":false,"emergency_stop":false}' where key = 'automation.worker';
delete from public.worker_ticks;
select 'ALL SCHEDULER TESTS PASSED' as result;
