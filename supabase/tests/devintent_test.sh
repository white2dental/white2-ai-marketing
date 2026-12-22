#!/usr/bin/env bash
# 가상 값·전용 임시 클러스터만, 실패·신호에도 삭제
set -emuo pipefail
unset ${!PG*}
cd "$(dirname "$0")/.."
PATH+=$(printf ':%s' /usr/lib/postgresql/*/bin)
C='-p 5432 -U postgres -h' D= H=${HOLD-}
trap 'trap "" INT TERM HUP; kill -INT $(jobs -p) 2>&- || :; wait || :; rm -rf $D' EXIT
trap 'exit 99' INT TERM HUP
bg() { "$@" & wait $!; }
# 하위 셸은 신호 무시, 트랩은 대입 뒤 실행: D = 빈 값/자신이 만든 경로
D=$(trap '' INT TERM HUP; mktemp -d ${B-/tmp}/w2di.$$.XXXXXX)
mktemp() { # 남의 표식 옆 생성 전·실패·직후 신호
  local d=$B/w2di.$$; mkdir $d; >$d/keep
  case $HOLD in before) ;; fail) command mktemp -d $d 2>&- ;; *) command mktemp "$@" ;; esac
  [[ $HOLD = *E* ]] || { kill -s $S $$; [ $HOLD = made ]; }
}
export -f mktemp
# 자신에 신호. 0 = 시한 초과
[ "$H" ] || for c in {before,fail,made,CREATE,VALUES}:{INT,TERM,HUP}:99 VALUES:0:3; do
  IFS=: read -r h S w <<<"$c"
  b=$(command mktemp -d $D/XXX)
  PGHOST=/x PGPORT=1 PGSERVICE=x HOLD="$h" B=$b S=$S tests/devintent_test.sh & p=$! d=$b/w2di.$!
  if [[ $h = *E* ]]; then
    until psql -XAt $C $d.* -c "select 1 from pg_stat_activity where query like '$h%'" 2>&- | grep -q 1; do kill -0 $p; sleep .05; done
    pgrep -f "$d.*: " >/dev/null; kill -s $S $p
  fi
  rc=0; wait $p || rc=$?
  [ "$rc $(cd $b; echo * */*)" = "$w w2di.$p w2di.$p/keep" ] && ! pgrep -af $d || { echo "FAIL $c $rc"; exit 1; }
done
bg initdb -D $D/d -U postgres -A trust --no-locale -E UTF8 -N >/dev/null
postgres -D $D/d -k $D -p 5432 -c listen_addresses= -c cluster_name=$D &>/dev/null &
C+=" $D"
until pg_isready -q $C; do kill -0 $!; sleep .1; done
[ "$H" = CREATE ] && T=template1 || T=postgres # 접속 = 생성 대기
bg psql -X $C -d $T -c "\! createdb $C -T template1 t"
cat tests/local_supabase_stub.sql migrations/*.sql - >$D/q <<'SQL'
alter database t set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
\c
set search_path = public, private;
set statement_timeout = 5000;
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
  t uuid; run uuid := gen_random_uuid(); b uuid; h text := repeat('b', 40); repo text := devloop_cfg() ->> 'repo';
  tok text; pf jsonb; x text[]; n int := 0;
begin
alter table budget_reservations alter platform_id drop not null, alter model_id drop not null;
insert into work_tasks (title, task_type, status, assigned_agent_id, input, output) values ('DI', 'development', 'awaiting_approval', c, '{"devloop":true}',
  format('{"devloop":{"head_sha":"%s","run_id":"%s"}}', h, run)::jsonb) returning id into t;
insert into task_runs values (run, t, c, null, 1, 'succeeded');
insert into approvals (task_id) values (t);
insert into task_messages (task_id, from_actor, message_type, body) values (t, 'user', 'feedback', 'x');
insert into budget_reservations values (default, '', '', 1, null, null, null, (select id from ai_agents where id <> c limit 1), null, null,
  'review', 1, 1, 0, 0, '{}', 1, 'committed', null, null, null, null, null, null, null, now(), now()) returning id into b;
insert into devloop_reviews values (default, t, run, 1, 1, 'live', repo, 'x', h, h, '/pull/7', 'passed', b, 10, 'd', h,
  '{"tests":"ci_passed","ci":{"pr":7,"run_id":5}}', null, now(), 90, true, null, null, now(), now());
update admin_users set role = 'admin';
assert act(7) = '42501';
update admin_users set role = 'owner';
assert act(7) = '55000';
insert into devintent_grants values (default, auto_token_hash('k'), t, now(), now() + interval '1 day');
assert r('k', t, '{}') = 'VERIFIER_NOT_READY' and not exists (select from audit_logs where action like 'devintent.%');
delete from devintent_grants;
call op();
assert act(8) = '22023' and not exists (select from devintent_grants);
tok := act(7);
pf := jsonb_build_object('repo', repo, 'pr', 7, 'branch', 'x', 'head_sha', h, 'base_sha', h, 'diff_sha256', 'd', 'ci_run_id', 5);
assert array_remove(array[r(devloop_issue_token('x', 1) ->> 'token', t, pf), r(null, t, pf), svc_devloop_call(tok, 'get_task') ->> 'error'], 'INVALID_TOKEN') = '{}';
for x in select array[a[1], a[2], v] from regexp_matches($c$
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
assert (select bool_and(r(tok, t, pf || jsonb_build_object('denied', v)) like 'LIVE\_%') from jsonb_array_elements('[null, "", 1, false, {}, [], "X"]') v);
assert (select bool_and(devintent_record(tok, t, h, v) = '{"ok":false,"error":"PROOF_MISMATCH"}') from unnest(array[null, 'null', '{}', '[]', pf - 'ci_run_id', pf - 'diff_sha256']::jsonb[]) v);
assert not exists (select from audit_logs where action = 'devintent.record');
assert array[r(tok, t, pf), r(tok, t, pf)] = '{ok,ALREADY_RECORDED}';
assert wr() = n;
update admin_users set role = 'admin';
perform devintent_revoke('x');
assert r(tok, t, pf) = 'INVALID_TOKEN' and (select count(distinct action) from audit_logs where action like 'devintent.%') = 4;
assert not exists (select from pg_proc f, unnest('{anon,authenticated,service_role}'::text[]) o where f.proname like 'devintent%' and has_function_privilege(o, f.oid, 'execute')
  or has_table_privilege(o, 'devintent_grants', 'select,insert,update,delete'));
end $$;
rollback;
insert into devintent_grants values (default, 'old', auth.uid(), now(), now() + interval '1 day');
select dblink_connect('b', format('host=%s port=%s user=postgres dbname=t', current_setting('unix_socket_directories'), current_setting('port')));
select set_config('t.b', pid, false) from dblink('b', 'select pg_backend_pid()') r(pid text);
select pg_get_functiondef('devintent_ready'::regproc) as def \gset
begin;
call op();
select devintent_activate(1, 'new');
select dblink_send_query('b', 'select private.devintent_revoke(''x'')');
do $$ begin while pg_blocking_pids(current_setting('t.b')::int) <> array[pg_backend_pid()] loop perform pg_sleep(0.05); end loop; end $$;
VALUES (pg_sleep(9*(:'f' <> '')::int));
:def;
commit;
do $$ begin assert (select j ->> 'revoked' from dblink_get_result('b') r(j jsonb)) = 'true';
  assert not exists (select from devintent_grants where revoked_at is null)
  and not devintent_ready() and r('x', null, '{}') = 'VERIFIER_NOT_READY' and act(1) = '55000'; end $$;
SQL
bg psql -Xq $C -d t -v ON_ERROR_STOP=1 -v f="$H" -f $D/q >/dev/null
echo ' ALL DEVINTENT TESTS PASSED'
