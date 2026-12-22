-- 승인 의사 위임(20261222000100). 가상 값만, 한 트랜잭션에서 실행 후 되돌림
\set ON_ERROR_STOP 1
begin;
set local search_path = public, private;
update system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
update system_settings set value = value || '{"enabled":true,"emergency_stop":false,"review_mode":"live","ci_required":true}' where key = 'automation.devloop';
create function pg_temp.e(j jsonb) returns text language sql as $$ select coalesce(j ->> 'error', 'ok') $$;
do $$
declare c uuid := (select id from ai_agents where code = 'claude-main'); g uuid := (select id from ai_agents where code = 'gpt-main');
  p uuid := (select id from ai_platforms limit 1); m uuid; t uuid; run uuid; b uuid; h text := repeat('b', 40); u text := '00000000-0000-0000-0000-00000000000';
  tok text; dl text; pf jsonb; j jsonb; d jsonb; tg jsonb; x text[]; f0 text; f1 text; fp text := 'select md5(string_agg(z, '''' order by z)) from (select w::text z
    from work_tasks w union all select a::text from approvals a union all select d::text from devloop_dispatches d) q';
begin
  -- 추적 고정: 승인·작업 트리거는 감사·시각뿐, 의사 기록을 다루는 함수는 이 기능 6개뿐
  if (select array_agg(tgname::text order by tgname) from pg_trigger where not tgisinternal
      and tgrelid in ('approvals'::regclass, 'work_tasks'::regclass)) <> '{audit_approvals,work_tasks_touch}'
    or (select count(*) from pg_proc where prosrc like '%devintent%' or proname = 'devintent_ready') <> 6 then raise exception 'FAIL trace'; end if;
  insert into ai_models (platform_id, model_code, display_name, modality) values (p, 'di', 'di', 'text') returning id into m;
  insert into work_tasks (title, task_type, status, assigned_agent_id, input) values
    ('DI', 'development', 'awaiting_approval', c, '{"devloop":true}') returning id into t;
  insert into task_runs (task_id, agent_id, status) values (t, c, 'succeeded') returning id into run;
  update work_tasks set output = jsonb_build_object('devloop', jsonb_build_object('head_sha', h, 'run_id', run)) where id = t;
  insert into approvals (task_id) values (t);
  insert into task_messages (task_id, from_actor, message_type, body) values (t, 'user', 'feedback', 'x');
  insert into budget_reservations (request_key, result_ref, agent_id, platform_id, model_id, purpose, max_input_tokens, max_output_tokens, estimated_usd,
    estimated_krw, pricing_snapshot, usd_krw_rate, expires_at, status) values ('di', 'di', g, p, m, 'review', 1, 1, 0, 0, '{}', 1, now(), 'committed') returning id into b;
  insert into devloop_reviews (task_id, run_id, attempt_no, mode, repo, branch, base_sha, head_sha, pr_url, status, reservation_id, diff_bytes,
    diff_sha256, review_base_sha, evidence, snapshot_at, score, passed, finished_at) values (t, run, 1, 'live', 'white2dental/white2-ai-marketing', 'x', h, h,
    '/pull/7', 'passed', b, 10, 'd', h, '{"tests":"ci_passed","ci":{"pr":7,"run_id":5}}', now(), 90, true, now());

  perform set_config('request.jwt.claim.sub', u || 6, true); -- admin
  begin perform devintent_activate(7, 'x'); raise exception 'FAIL admin'; exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub', u || 1, true); -- owner
  -- 기본: 발급·기록 잠김(토큰 행이 있어도)
  begin perform devintent_activate(7, 'x'); raise exception 'FAIL ready'; exception when object_not_in_prerequisite_state then null; end;
  insert into devintent_grants (token_hash, created_by, expires_at) values (auto_token_hash('k'), t, now() + interval '1 day');
  if pg_temp.e(svc_devintent('k', t, h)) <> 'VERIFIER_NOT_READY' or pg_temp.e(svc_devintent('k', t, h, '{}')) <> 'VERIFIER_NOT_READY'
    or exists (select from audit_logs where action like 'devintent.%') then raise exception 'FAIL locked'; end if;
  delete from devintent_grants;
  create or replace function private.devintent_ready() returns boolean language sql as 'select true'; -- 이하 시험 안에서만 연다
  begin perform devintent_activate(8, 'x'); raise exception 'FAIL days'; exception when invalid_parameter_value then null; end;
  if exists (select from devintent_grants) then raise exception 'FAIL default on'; end if;
  tok := devintent_activate(7, 'x') ->> 'token'; dl := devloop_issue_token('x', 1) ->> 'token';
  execute fp into f0;
  j := svc_devintent(tok, t, h);
  tg := j -> 'target'; pf := tg || jsonb_build_object('base_sha', h, 'diff_sha256', 'd', 'ci_run_id', 5); -- 서버가 직접 구한 값에 해당
  if array[pg_temp.e(j), pg_temp.e(svc_devintent(tok, t, h)), pg_temp.e(svc_devintent(dl, t, h)), pg_temp.e(svc_devintent(null, t, h)),
      pg_temp.e(svc_devloop_call(tok, 'get_task'))] <> '{ok,RATE_LIMITED,INVALID_TOKEN,INVALID_TOKEN,INVALID_TOKEN}' then raise exception 'FAIL token scope'; end if;

  foreach x slice 1 in array array[ -- 조건 하나만 깨고 되돌림
    ['approvals', 'status = status', 'ok'],
    ['devintent_grants', 'revoked_at = now()', 'INVALID_TOKEN'], ['devintent_grants', 'expires_at = now() + interval ''1 us''', 'INVALID_TOKEN'],
    ['system_settings', 'value = value || ''{"emergency_stop":true}'' where key = ''automation.devloop''', 'DEVLOOP_EMERGENCY_STOP'],
    ['work_tasks', 'is_test = true', 'TASK_NOT_ELIGIBLE'], ['work_tasks', 'status = ''done''', 'NOT_AWAITING_APPROVAL'],
    ['approvals', 'status = ''approved''', 'NOT_AWAITING_APPROVAL'],
    ['devloop_reviews', 'score = 89.99', 'REVIEW_NOT_PASSED'], ['devloop_reviews', 'score = null', 'REVIEW_NOT_PASSED'],
    ['devloop_reviews', 'mode = ''mock''', 'REVIEW_NOT_PASSED'], ['devloop_reviews', 'head_sha = repeat(''c'', 40)', 'SHA_MISMATCH'],
    ['work_tasks', 'output = null', 'SHA_MISMATCH'], ['devloop_reviews', 'finished_at = now() - interval ''1 s''', 'CHANGED_AFTER_REVIEW'],
    ['devloop_reviews', 'finished_at = null', 'CHANGED_AFTER_REVIEW'], ['devloop_reviews', 'snapshot_at = null', 'CHANGED_AFTER_REVIEW'],
    ['task_messages', 'created_at = clock_timestamp()', 'CHANGED_AFTER_REVIEW'],
    ['budget_reservations', 'status = ''uncertain''', 'REVIEW_NOT_INDEPENDENT'],
    ['task_runs', 'agent_id = (select id from ai_agents where code = ''gpt-main'')', 'REVIEW_NOT_INDEPENDENT'],
    ['devloop_reviews', 'evidence = ''{"tests":"self_reported"}''', 'CI_NOT_PROVEN'], ['devloop_reviews', 'pr_url = ''/pull/8''', 'CI_NOT_PROVEN'],
    ['devloop_reviews', 'diff_bytes = 999999', 'DIFF_INCOMPLETE'], ['devloop_reviews', 'diff_sha256 = null', 'DIFF_INCOMPLETE']] loop
    begin
      execute format('update %s set %s', x[1], x[2]); j := svc_devintent(tok, t, h, pf);
      if pg_temp.e(j) <> x[3] then raise exception 'FAIL % -> %', x, j; end if;
      raise exception 'undo' using errcode = 'P9999';
    exception when sqlstate 'P9999' then null; end;
  end loop;
  -- 거부 값이 null·빈 값·다른 타입이거나, 나머지가 모두 맞거나, 응답을 되돌려 보내도 성공 감사 없음
  foreach d in array array['null', '""', '1', 'false', '{}', '[]', '"X"']::jsonb[] loop
    if pg_temp.e(svc_devintent(tok, t, h, jsonb_build_object('denied', d))) not like 'LIVE\_%'
      or pg_temp.e(svc_devintent(tok, t, h, pf || jsonb_build_object('denied', d))) not like 'LIVE\_%' then raise exception 'FAIL denied %', d; end if;
  end loop;
  foreach d in array array['null', '{}', '[]', tg, pf - 'ci_run_id']::jsonb[] loop
    if pg_temp.e(svc_devintent(tok, t, h, d)) <> 'PROOF_MISMATCH' then raise exception 'FAIL proof %', d; end if;
  end loop;
  if exists (select from audit_logs where action = 'devintent.record') then raise exception 'FAIL false record'; end if;
  if array[pg_temp.e(svc_devintent(tok, t, h, pf)), pg_temp.e(svc_devintent(tok, t, h, pf))] <> '{ok,ALREADY_RECORDED}' then raise exception 'FAIL record'; end if;
  execute fp into f1; -- 기록해도 작업·승인·발사 불변
  if f1 is distinct from f0 then raise exception 'FAIL side effect'; end if;
  perform set_config('request.jwt.claim.sub', u || 6, true); perform devintent_revoke('x');
  if pg_temp.e(svc_devintent(tok, t, h, pf)) <> 'INVALID_TOKEN' or (select count(distinct action) from audit_logs
    where action like 'devintent.%') <> 4 then raise exception 'FAIL revoke/audit'; end if;
end $$;
set local role service_role;
do $$ begin perform 1 from private.devintent_grants; raise exception 'FAIL table'; exception when insufficient_privilege then null; end $$;
do $$ begin perform devintent_activate(1, 'x'); raise exception 'FAIL svc'; exception when insufficient_privilege then null; end $$;
set local role authenticated;
do $$ begin perform svc_devintent('x', null, 'x'); raise exception 'FAIL auth'; exception when insufficient_privilege then null; end $$;
rollback;
-- 두 세션: 토큰 교체가 끝나기 전에 들어온 철회는 기다렸다가 새 토큰을 철회
create or replace function private.devintent_ready() returns boolean language sql as 'select true';
create schema dbl; create extension dblink schema dbl;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false) as o \gset
select dbl.dblink_connect('b', 'dbname=' || current_database()), dbl.dblink_exec('b', format('set request.jwt.claim.sub = %L; set statement_timeout = 9000', :'o')) \g /dev/null
select devintent_activate(1, 'old') \g /dev/null
begin;
select devintent_activate(1, 'new') \g /dev/null
select dbl.dblink_send_query('b', 'select public.devintent_revoke(''x'')') \g /dev/null
do $$ begin for i in 1..80 loop perform pg_sleep(0.05), pg_stat_clear_snapshot();
  if exists (select from pg_locks where locktype = 'advisory' and not granted) then return; end if; end loop; raise exception 'FAIL not serialized'; end $$;
commit;
do $$ begin if (select r.j ->> 'revoked' from dbl.dblink_get_result('b') r(j jsonb)) is distinct from 'true' then raise exception 'FAIL race'; end if;
  if exists (select from private.devintent_grants where revoked_at is null) then raise exception 'FAIL open'; end if; end $$;
\echo ' ALL DEVINTENT TESTS PASSED'
