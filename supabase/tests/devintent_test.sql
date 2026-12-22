-- 승인 의사 위임(20261222000100). 가상 값만, 한 트랜잭션에서 실행 후 되돌림
\set ON_ERROR_STOP 1
begin;
set local search_path = public, private;
update system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
update system_settings set value = value || '{"enabled":true,"emergency_stop":false,"review_mode":"live","ci_required":true}' where key = 'automation.devloop';
create function pg_temp.r(k text, t uuid, p jsonb) returns text language sql as $$ select coalesce(private.devintent_record(k, t, repeat('b', 40), p) ->> 'error', 'ok') $$;
do $$
declare c uuid := (select id from ai_agents where code = 'claude-main'); g uuid := (select id from ai_agents where code = 'gpt-main');
  p uuid := (select id from ai_platforms limit 1); m uuid; t uuid; run uuid; b uuid; h text := repeat('b', 40); u text := '00000000-0000-0000-0000-00000000000';
  tok text; dl text; pf jsonb; j jsonb; d jsonb; x record; q text; f0 text; f1 text; fp text := 'select md5(string_agg(z, '''' order by z)) from (select w::text z
    from work_tasks w union all select a::text from approvals a union all select d::text from devloop_dispatches d) q';
begin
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
  if pg_temp.r('k', t, '{}') <> 'VERIFIER_NOT_READY' or exists (select from audit_logs where action like 'devintent.%') then raise exception 'FAIL locked'; end if;
  delete from devintent_grants;
  create or replace function private.devintent_ready() returns boolean language sql as 'select true'; -- 이하 시험 안에서만 연다
  begin perform devintent_activate(8, 'x'); raise exception 'FAIL days'; exception when invalid_parameter_value then null; end;
  if exists (select from devintent_grants) then raise exception 'FAIL default on'; end if;
  tok := devintent_activate(7, 'x') ->> 'token'; dl := devloop_issue_token('x', 1) ->> 'token';
  execute fp into f0;
  pf := jsonb_build_object('repo', 'white2dental/white2-ai-marketing', 'pr', 7, 'branch', 'x', 'head_sha', h, 'base_sha', h, 'diff_sha256', 'd', 'ci_run_id', 5);
  if array[pg_temp.r(dl, t, pf), pg_temp.r(null, t, pf), svc_devloop_call(tok, 'get_task') ->> 'error']
    <> '{INVALID_TOKEN,INVALID_TOKEN,INVALID_TOKEN}' then raise exception 'FAIL token scope'; end if;

  for x in select * from (values -- 조건 하나만 깨고 되돌림
    ('ok', 'approvals', array['status = status']),
    ('INVALID_TOKEN', 'devintent_grants', array['revoked_at = now()', 'expires_at = now() + interval ''1 us''']),
    ('DEVLOOP_EMERGENCY_STOP', 'system_settings', array['value = value || ''{"emergency_stop":true}'' where key = ''automation.devloop''']),
    ('TASK_NOT_ELIGIBLE', 'work_tasks', array['is_test = true']),
    ('NOT_AWAITING_APPROVAL', 'work_tasks', array['status = ''done''']),
    ('NOT_AWAITING_APPROVAL', 'approvals', array['status = ''approved''']),
    ('REVIEW_NOT_PASSED', 'devloop_reviews', array['score = 89.99', 'score = null', 'mode = ''mock''']),
    ('SHA_MISMATCH', 'devloop_reviews', array['head_sha = repeat(''c'', 40)']),
    ('SHA_MISMATCH', 'work_tasks', array['output = null']),
    ('CHANGED_AFTER_REVIEW', 'devloop_reviews', array['finished_at = now() - interval ''1 s''', 'finished_at = null', 'snapshot_at = null']),
    ('CHANGED_AFTER_REVIEW', 'task_messages', array['created_at = clock_timestamp()']),
    ('REVIEW_NOT_INDEPENDENT', 'budget_reservations', array['status = ''uncertain''']),
    ('REVIEW_NOT_INDEPENDENT', 'task_runs', array['agent_id = (select id from ai_agents where code = ''gpt-main'')']),
    ('CI_NOT_PROVEN', 'devloop_reviews', array['evidence = ''{"tests":"self_reported"}''', 'pr_url = ''/pull/8''']),
    ('DIFF_INCOMPLETE', 'devloop_reviews', array['diff_bytes = 999999', 'diff_sha256 = null'])) v(err, tbl, sets) loop
    foreach q in array x.sets loop begin
      execute format('update %s set %s', x.tbl, q); d := to_jsonb(pg_temp.r(tok, t, pf));
      if d <> to_jsonb(x.err) then raise exception 'FAIL % % -> %', x.tbl, q, d; end if;
      raise exception 'undo' using errcode = 'P9999';
    exception when sqlstate 'P9999' then null; end; end loop;
  end loop;
  -- 거부 값이 null·빈 값·다른 타입이거나, 증거가 없거나 하나만 빠져도 성공 감사 없음. 응답에 기대값 없음
  foreach d in array array['null', '""', '1', 'false', '{}', '[]', '"X"']::jsonb[] loop
    if pg_temp.r(tok, t, jsonb_build_object('denied', d)) not like 'LIVE\_%'
      or pg_temp.r(tok, t, pf || jsonb_build_object('denied', d)) not like 'LIVE\_%' then raise exception 'FAIL denied %', d; end if;
  end loop;
  foreach d in array array[null, 'null', '{}', '[]', pf - 'ci_run_id', pf - 'diff_sha256']::jsonb[] loop
    j := devintent_record(tok, t, h, d);
    if j <> '{"ok":false,"error":"PROOF_MISMATCH"}' then raise exception 'FAIL proof % -> %', d, j; end if;
  end loop;
  if exists (select from audit_logs where action = 'devintent.record') then raise exception 'FAIL false record'; end if;
  if array[pg_temp.r(tok, t, pf), pg_temp.r(tok, t, pf)] <> '{ok,ALREADY_RECORDED}' then raise exception 'FAIL record'; end if;
  execute fp into f1; -- 기록해도 작업·승인·발사 불변
  if f1 is distinct from f0 then raise exception 'FAIL side effect'; end if;
  perform set_config('request.jwt.claim.sub', u || 6, true); perform devintent_revoke('x');
  if pg_temp.r(tok, t, pf) <> 'INVALID_TOKEN' or (select count(distinct action) from audit_logs
    where action like 'devintent.%') <> 4 then raise exception 'FAIL revoke/audit'; end if;
end $$;
do $$ begin
  if exists (select from pg_proc f, unnest('{anon,authenticated,service_role}'::text[]) o where f.proname like 'devintent%' and has_function_privilege(o, f.oid, 'execute'))
    or exists (select from unnest('{anon,authenticated,service_role}'::text[]) o where has_table_privilege(o, 'private.devintent_grants', 'select,insert,update,delete'))
    then raise exception 'FAIL grants'; end if; end $$;
rollback;
-- 두 세션: 토큰 교체가 끝나기 전에 들어온 철회는 기다렸다가 새 토큰을 철회
set search_path = public, private;
create or replace function private.devintent_ready() returns boolean language sql as 'select true';
create schema dbl; create extension dblink schema dbl;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false) as o \gset
select dbl.dblink_connect('b', 'dbname=' || current_database()), dbl.dblink_exec('b', format('set request.jwt.claim.sub = %L; set statement_timeout = 9000', :'o')) \g /dev/null
select devintent_activate(1, 'old') \g /dev/null
begin;
select devintent_activate(1, 'new') \g /dev/null
select dbl.dblink_send_query('b', 'select private.devintent_revoke(''x'')') \g /dev/null
do $$ begin for i in 1..80 loop perform pg_sleep(0.05), pg_stat_clear_snapshot();
  if exists (select from pg_locks where locktype = 'advisory' and not granted) then return; end if; end loop; raise exception 'FAIL not serialized'; end $$;
commit;
do $$ begin if (select r.j ->> 'revoked' from dbl.dblink_get_result('b') r(j jsonb)) is distinct from 'true' then raise exception 'FAIL race'; end if;
  if exists (select from private.devintent_grants where revoked_at is null) then raise exception 'FAIL open'; end if; end $$;
\echo ' ALL DEVINTENT TESTS PASSED'
