#!/usr/bin/env bash
# 가상 값. 직접 만든 로컬 일회용 DB 에서만 실행하고 실패·신호에도 삭제(남으면 다음 createdb 실패)
set -euo pipefail
unset PGHOST PGHOSTADDR PGSERVICE # 로컬 소켓만
cd "$(dirname "$0")/.."
run() ( # $1 = 주입할 실패·신호
  set -e; export F=$1 R=$BASHPID DB=w2_devintent_$$
  trap '' INT TERM HUP; createdb "$DB"
  trap 'kill ${P-} 2>/dev/null || true; dropdb --force "$DB"' EXIT
  trap 'exit 99' INT TERM HUP
  cat tests/local_supabase_stub.sql migrations/*.sql | psql -qd "$DB" -v ON_ERROR_STOP=1 >/dev/null
  PGOPTIONS='-c search_path=public,private -c statement_timeout=3000 -c request.jwt.claim.sub=00000000-0000-0000-0000-000000000001' \
    psql -qd "$DB" -v ON_ERROR_STOP=1 -v f="$F" >/dev/null <<'SQL' &
insert into auth.users (id) values (auth.uid());
insert into admin_users (user_id, email, role) values (auth.uid(), '', 'owner');
create extension dblink;
create function r(k text, t uuid, p jsonb) returns text language sql as $$ select coalesce(devintent_record(k, t, repeat('b', 40), p) ->> 'error', 'ok') $$;
create function act(d int) returns text language plpgsql as $$ begin return devintent_activate(d, 'x') ->> 'token'; exception when others then return sqlstate; end $$;
create procedure op() language sql as $$ create or replace function private.devintent_ready() returns boolean language sql as 'select true' $$;
create function wr() returns int language sql as $$ select sum(n_tup_ins + n_tup_upd + n_tup_del) from pg_stat_xact_user_tables where relname <> 'audit_logs' $$;
begin;
update system_settings set value = value || '{"enabled":true,"emergency_stop":false,"review_mode":"live","ci_required":true}' where key in ('automation.worker', 'automation.devloop');
do $$
declare c uuid := (select id from ai_agents where code = 'claude-main');
  p uuid; m uuid; t uuid; run uuid := gen_random_uuid(); b uuid; h text := repeat('b', 40); repo text := 'white2dental/white2-ai-marketing';
  tok text; pf jsonb; d jsonb; x text[]; n int := 0;
begin
  insert into ai_models (platform_id, model_code, display_name, modality) select id, '', '', 'text' from ai_platforms limit 1 returning id, platform_id into m, p;
  insert into work_tasks (title, task_type, status, assigned_agent_id, input, output) values ('DI', 'development', 'awaiting_approval', c, '{"devloop":true}',
    format('{"devloop":{"head_sha":"%s","run_id":"%s"}}', h, run)::jsonb) returning id into t;
  insert into task_runs (id, task_id, agent_id, status) values (run, t, c, 'succeeded');
  insert into approvals (task_id) values (t);
  insert into task_messages (task_id, from_actor, message_type, body) values (t, 'user', 'feedback', 'x');
  insert into budget_reservations (request_key, result_ref, agent_id, platform_id, model_id, purpose, max_input_tokens, max_output_tokens, estimated_usd,
    estimated_krw, pricing_snapshot, usd_krw_rate, expires_at, status) values ('', '', (select id from ai_agents where id <> c limit 1), p, m, 'review', 1, 1, 0, 0, '{}', 1, now(), 'committed') returning id into b;
  insert into devloop_reviews (task_id, run_id, attempt_no, mode, repo, branch, base_sha, head_sha, pr_url, status, reservation_id, diff_bytes,
    diff_sha256, review_base_sha, evidence, snapshot_at, score, passed, finished_at) values (t, run, 1, 'live', repo, 'x', h, h,
    '/pull/7', 'passed', b, 10, 'd', h, '{"tests":"ci_passed","ci":{"pr":7,"run_id":5}}', now(), 90, true, now());
  update admin_users set role = 'admin';
  assert act(7) = '42501';
  update admin_users set role = 'owner';
  assert act(7) = '55000';
  insert into devintent_grants (token_hash, created_by, expires_at) values (auto_token_hash('k'), t, now() + interval '1 day');
  assert r('k', t, '{}') = 'VERIFIER_NOT_READY' and not exists (select from audit_logs where action like 'devintent.%');
  delete from devintent_grants;
  call op();
  assert act(8) = '22023' and not exists (select from devintent_grants);
  tok := act(7);
  pf := jsonb_build_object('repo', repo, 'pr', 7, 'branch', 'x', 'head_sha', h, 'base_sha', h, 'diff_sha256', 'd', 'ci_run_id', 5);
  assert array[r(devloop_issue_token('x', 1) ->> 'token', t, pf), r(null, t, pf), svc_devloop_call(tok, 'get_task') ->> 'error']
    = '{INVALID_TOKEN,INVALID_TOKEN,INVALID_TOKEN}';
  for x in select array[a[1], a[2], v] from regexp_matches($c$ -- 하나만 깨고 되돌림
ok approvals status = status
INVALID_TOKEN devintent_grants revoked_at = now(); expires_at = now() + interval '1 us'
DEVLOOP_EMERGENCY_STOP system_settings value = value || '{"emergency_stop":true}' where key = 'automation.devloop'
TASK_NOT_ELIGIBLE work_tasks is_test = true
NOT_AWAITING_APPROVAL work_tasks status = 'done'
NOT_AWAITING_APPROVAL approvals status = 'approved'
REVIEW_NOT_PASSED devloop_reviews score = 89.99; score = null; mode = 'mock'
SHA_MISMATCH devloop_reviews head_sha = repeat('c', 40)
SHA_MISMATCH work_tasks output = null
CHANGED_AFTER_REVIEW devloop_reviews finished_at = now() - interval '1 s'; finished_at = null; snapshot_at = null
CHANGED_AFTER_REVIEW task_messages created_at = clock_timestamp()
REVIEW_NOT_INDEPENDENT budget_reservations status = 'uncertain'
REVIEW_NOT_INDEPENDENT task_runs agent_id = b.agent_id from budget_reservations b
CI_NOT_PROVEN devloop_reviews evidence = '{"tests":"self_reported"}'; pr_url = '/pull/8'
DIFF_INCOMPLETE devloop_reviews diff_bytes = 999999; diff_sha256 = null
$c$, '^(\w+) (\w+) (.+)$', 'gn') a, regexp_split_to_table(a[3], '; ') v loop begin
    n := n + 1;
    execute format('update %s set %s', x[2], x[3]);
    assert r(tok, t, pf) = x[1], x;
    raise sqlstate 'P9999';
  exception when sqlstate 'P9999' then null; end; end loop;
  assert n = 22, n;
  n := wr();
  foreach d in array array['null', '""', '1', 'false', '{}', '[]', '"X"']::jsonb[] loop
    assert r(tok, t, pf || jsonb_build_object('denied', d)) like 'LIVE\_%', d;
  end loop;
  foreach d in array array[null, 'null', '{}', '[]', pf - 'ci_run_id', pf - 'diff_sha256']::jsonb[] loop
    assert devintent_record(tok, t, h, d) = '{"ok":false,"error":"PROOF_MISMATCH"}', d;
  end loop;
  assert not exists (select from audit_logs where action = 'devintent.record');
  assert array[r(tok, t, pf), r(tok, t, pf)] = '{ok,ALREADY_RECORDED}';
  assert wr() = n; -- 감사 외 쓰기 없음
  update admin_users set role = 'admin';
  perform devintent_revoke('x');
  assert r(tok, t, pf) = 'INVALID_TOKEN' and (select count(distinct action) from audit_logs where action like 'devintent.%') = 4;
  assert not exists (select from pg_proc f, unnest('{anon,authenticated,service_role}'::text[]) o where f.proname like 'devintent%' and has_function_privilege(o, f.oid, 'execute')
    or has_table_privilege(o, 'devintent_grants', 'select,insert,update,delete'));
end $$;
rollback;
-- 두 세션: 교체 중 온 철회가 기다렸다가 새 토큰을 철회. 연 잠금은 커밋하지 않음
insert into devintent_grants (token_hash, created_by, expires_at) values ('old', auth.uid(), now() + interval '1 day');
select dblink_connect('b', format('dbname=%s options=-crequest.jwt.claim.sub=%s', current_database(), auth.uid()));
select pg_get_functiondef('devintent_ready'::regproc) as def \gset
begin;
call op();
select devintent_activate(1, 'new');
\! kill -s $F $R 2>/dev/null
select pg_sleep(9) where :'f' <> ''; -- fail 은 시한 초과
select dblink_send_query('b', 'select private.devintent_revoke(''x'')');
do $$ begin while not exists (select from pg_locks where locktype = 'advisory' and not granted) loop perform pg_sleep(0.05); end loop; end $$; -- 대기 없으면 시한 초과
:def;
commit;
do $$ begin
  assert (select j ->> 'revoked' from dblink_get_result('b') r(j jsonb)) = 'true';
  assert not exists (select from devintent_grants where revoked_at is null);
  assert not devintent_ready() and r('x', null, '{}') = 'VERIFIER_NOT_READY' and act(1) = '55000'; end $$;
SQL
  P=$!; wait "$P"
)
for c in fail:3 INT:99 TERM:99 HUP:99 :0; do
  set +e; run "${c%:*}"; rc=$?; set -e
  [ $rc = "${c#*:}" ] || { echo "FAIL $c rc=$rc"; exit 1; }
done
echo ' ALL DEVINTENT TESTS PASSED'
