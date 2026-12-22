-- 검수 예산 예약 키 회귀 (로컬 전용, devloop_test.sql 뒤에 실행). 합성 데이터만, 실제 호출·과금 없음
\set ON_ERROR_STOP 1
create schema tk;
create extension dblink schema tk;

update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
update public.system_settings set value = value || '{"enabled":true,"emergency_stop":false,"review_mode":"live","allow_self_reported_tests":true}'
 where key = 'automation.devloop';
update public.system_settings set value = '{"daily_krw":1000,"per_task_krw":300,"per_call_max_krw":200,"usd_krw_rate":1500}' where key = 'budget.limits';
update public.system_settings set value = value || '{"total":5000,"by_platform":{"openai":5000,"anthropic":5000}}' where key = 'budget.monthly_krw';
insert into public.ai_models (platform_id, model_code, display_name, modality, is_enabled, pricing)
select platform_id, 'test-model-key', '예약 키 시험 모델', 'text', true, '{"input_usd":1,"output_usd":5}' from public.ai_agents where code = 'gpt-main';
update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
update public.ai_agents set default_model_id = (select id from public.ai_models where model_code = 'test-model-key') where code = 'gpt-main';

-- 새 succeeded run 으로 같은 커밋을 다시 제출한 상태를 만든다
create function tk.resubmit(p_task uuid, p_attempt int) returns uuid language plpgsql as $$
declare v_run uuid;
begin
  insert into public.task_runs (task_id, attempt_no, status, finished_at) values (p_task, p_attempt, 'succeeded', clock_timestamp())
  returning id into v_run;
  update public.work_tasks set status = 'review', attempt_count = p_attempt, output = jsonb_build_object('devloop', jsonb_build_object(
    'run_id', v_run, 'attempt_no', p_attempt, 'branch', 'claude/devloop-' || left(p_task::text, 8),
    'base_sha', repeat('a', 40), 'head_sha', repeat('b', 40), 'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/99',
    'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)) where id = p_task;
  return v_run;
end $$;
create function tk.begin_review(p_task uuid, p_run uuid) returns uuid language plpgsql as $$
declare j jsonb := public.svc_devloop_review_begin(p_task, p_run);
begin
  if not (j ->> 'ok')::boolean then raise exception 'FAIL begin: %', j; end if;
  return (j ->> 'review_id')::uuid;
end $$;

-- 1) 같은 task·head·seq, 다른 run: 구형 키 committed 를 보존한 채 새 예약 성공
do $$
declare t uuid; r1 uuid; r2 uuid; v1 uuid; v2 uuid; j jsonb; b0 jsonb; k text;
begin
  insert into public.work_tasks (title, task_type, status, assigned_agent_id, is_test, input, requires_approval, max_attempts)
  values ('DK 예약 키', 'development', 'assigned', (select id from public.ai_agents where code = 'claude-main'), false,
          '{"devloop":true,"instruction":"합성 시험"}', true, 3) returning id into t;
  r1 := tk.resubmit(t, 1);
  v1 := tk.begin_review(t, r1);
  j := public.svc_devloop_review_reserve(v1, 20000);
  if not (j ->> 'ok')::boolean then raise exception 'FAIL reserve 1: %', j; end if;
  perform public.svc_devloop_review_dispatch(v1);
  j := public.svc_devloop_review_finish(v1, 'failed', 80, '보완', '{}', 'committed', 18000, 900, 'req_k1', null, 10, repeat('d', 64),
                                        repeat('a', 40), '{}');
  if (j ->> 'status') <> 'failed' or (j ->> 'task_status') <> 'assigned' then raise exception 'FAIL finish 1: %', j; end if;
  -- 수정 전 함수가 남긴 원장 행을 재현: 키만 구형 형식
  k := format('devloop-review:%s:%s:%s', t, repeat('b', 40), 1);
  update public.budget_reservations set request_key = k where task_id = t;
  select to_jsonb(b) into b0 from public.budget_reservations b where request_key = k and status = 'committed';
  if b0 is null then raise exception 'FAIL legacy row'; end if;

  r2 := tk.resubmit(t, 2);
  v2 := tk.begin_review(t, r2);
  if (select count(*) from public.devloop_reviews where task_id = t and head_sha = repeat('b', 40) and review_seq = 1) <> 2 then
    raise exception 'FAIL same task/head/seq precondition';
  end if;
  j := public.svc_devloop_review_reserve(v2, 20000);
  if not (j ->> 'ok')::boolean then raise exception 'FAIL reserve after same-SHA resubmit: %', j; end if;
  if (select request_key from public.budget_reservations where id = (j ->> 'reservation_id')::uuid) <> 'devloop-review:' || v2
     or (select to_jsonb(b) from public.budget_reservations b where request_key = k) is distinct from b0 then
    raise exception 'FAIL new key or legacy row changed';
  end if;
  raise notice 'ok: same SHA + new run reserves with review id key; legacy committed row unchanged';

  -- 2) 같은 review 재호출 거부, 상태가 되돌려져도 UNIQUE 가 두 번째 예약을 막음
  j := public.svc_devloop_review_reserve(v2, 20000);
  if (j ->> 'error') <> 'REVIEW_NOT_RESERVABLE' then raise exception 'FAIL duplicate reserve: %', j; end if;
  begin
    update public.budget_reservations set status = 'released' where request_key = 'devloop-review:' || v2;
    update public.devloop_reviews set status = 'started' where id = v2;
    perform public.svc_devloop_review_reserve(v2, 20000);
    raise exception 'FAIL second reservation for one review';
  exception when unique_violation then null;
  end;
  if (select count(*) from public.budget_reservations where task_id = t) <> 2 then raise exception 'FAIL reservation count'; end if;
  raise notice 'ok: one review id never gets a second reservation';

  perform public.svc_devloop_review_dispatch(v2);
  perform public.svc_devloop_review_finish(v2, 'failed', 80, '보완', '{}', 'committed', 18000, 900, 'req_k2', null, 10, repeat('d', 64),
                                           repeat('a', 40), '{}');
  perform set_config('tk.task', t::text, false);
  perform set_config('tk.rv', tk.begin_review(t, tk.resubmit(t, 3))::text, false);
end $$;

-- 3) 미해결 과금·활성 예약·한도는 새 키로 우회되지 않음 (각 경우 되돌림)
do $$
declare t uuid := current_setting('tk.task')::uuid; rv uuid := current_setting('tk.rv')::uuid; c record; j jsonb; n int;
begin
  for c in select * from (values
      ('uncertain',  null::timestamptz, 33.75, 'BILLING_UNCERTAIN'),
      ('committed',  null,              33.75, 'RESULT_NOT_RECORDED'),
      ('dispatched', null,              33.75, 'CALL_IN_FLIGHT'),
      ('reserved',   null,              33.75, 'CALL_IN_PROGRESS'),
      ('committed',  now(),             290,   'TASK_LIMIT')) x(st, acked, krw, want) loop
    begin
      update public.budget_reservations set status = c.st, acked_at = c.acked, actual_krw = c.krw, expires_at = now() + interval '5 minutes'
       where request_key like 'devloop-review:' || t || ':%';  -- 구형 키 행
      get diagnostics n = row_count;
      j := public.svc_devloop_review_reserve(rv, 20000);
      if n <> 1 or (j ->> 'error') is distinct from c.want or (select count(*) from public.budget_reservations where task_id = t) <> 2
         or (select status from public.work_tasks where id = t) <> 'on_hold' then
        raise exception 'FAIL % (rows %): %', c.want, n, j;
      end if;
      raise exception 'undo' using errcode = 'TK000';
    exception when sqlstate 'TK000' then null;
    end;
  end loop;
  raise notice 'ok: unresolved billing, active reservation and task limit still deny (no new row, on_hold)';
end $$;

-- 4) 동시 예약: 두 세션이 같은 review 를 예약 → 먼저 잠근 쪽만 성공
select tk.dblink_connect('b', 'dbname=' || current_database());
begin;
do $$ declare j jsonb := public.svc_devloop_review_reserve(current_setting('tk.rv')::uuid, 20000); begin
  if not (j ->> 'ok')::boolean then raise exception 'FAIL session A: %', j; end if;
  perform tk.dblink_send_query('b', format('select public.svc_devloop_review_reserve(%L, 20000)', current_setting('tk.rv')));
  for i in 1..100 loop
    perform pg_sleep(0.05), pg_stat_clear_snapshot();
    exit when exists (select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock');
    if i = 100 then raise exception 'FAIL session B did not wait'; end if;
  end loop;
end $$;
commit;
do $$ declare j jsonb; begin
  select r.j into j from tk.dblink_get_result('b') r(j jsonb);
  if (j ->> 'error') is distinct from 'REVIEW_NOT_RESERVABLE'
     or (select count(*) from public.budget_reservations where request_key = 'devloop-review:' || current_setting('tk.rv')) <> 1 then
    raise exception 'FAIL concurrent reserve: %', j;
  end if;
  raise notice 'ok: concurrent reserve of one review → exactly one reservation';
end $$;
select tk.dblink_disconnect('b');

-- 정리
delete from public.devloop_reviews;
delete from public.budget_reservations;
delete from public.api_usage;
delete from public.work_tasks where title = 'DK 예약 키';
update public.system_settings set value = value || '{"enabled":false,"review_mode":"mock"}' where key = 'automation.devloop';
update public.ai_agents set default_model_id = null, is_enabled = false;
delete from public.ai_models where model_code = 'test-model-key';
drop schema tk cascade;
\echo ' ALL DEVLOOP RESERVE KEY TESTS PASSED'
