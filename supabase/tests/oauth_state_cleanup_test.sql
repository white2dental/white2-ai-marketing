-- 만료 OAuth state 정리(20261229000100). 로컬 전용, 가상 해시만. tiktok_oauth_test 뒤에 실행(owner ...001, 확정 계정 o2)
\set ON_ERROR_STOP 1
\setenv PGDATABASE :DBNAME
delete from private.tiktok_oauth_states;
delete from private.youtube_oauth_states;
insert into auth.sessions (id, user_id) values ('10000000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-000000000001');
create function pg_temp.h(p text) returns text language sql as $$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;
create function pg_temp.eq(got text, want text, what text) returns void language plpgsql as $$
begin if got is distinct from want then raise exception 'FAIL %: got % want %', what, got, want; end if; end $$;
create function pg_temp.tk(p text, p_exp interval, p_used interval default null, p_purpose text default 'connect') returns void language sql as $$
  insert into private.tiktok_oauth_states (state_hash, binder_hash, user_id, purpose, session_id, created_at, expires_at, consumed_at)
  values (pg_temp.h(p), pg_temp.h('b' || p), '00000000-0000-0000-0000-000000000001', p_purpose, '10000000-0000-0000-0000-000000000009',
    now() + p_exp - interval '10 minutes', now() + p_exp, now() + p_used) $$;
create function pg_temp.yt(p text, p_exp interval) returns void language sql as $$
  insert into private.youtube_oauth_states values (pg_temp.h(p), now() + p_exp) $$;
create function pg_temp.has(p text) returns boolean language sql as $$
  select exists (select 1 from private.tiktok_oauth_states where state_hash = pg_temp.h(p))
      or exists (select 1 from private.youtube_oauth_states where state_hash = pg_temp.h(p)) $$;
create function pg_temp.save(p text) returns text language sql as $$
  select coalesce(r ->> 'error', 'ok') from public.svc_tiktok_connection_save(pg_temp.h(p), 'o2', '시험계정', array['user.info.basic'], 'v1.aa.bb.cc', 'v1.dd.ee.ff', 86400, 31536000) r $$;
-- state 두 표를 뺀 public·private·auth 모든 표의 내용 지문
create function pg_temp.others() returns text language plpgsql as $$
declare t regclass; v text; acc text := ''; begin
  for t in select c.oid::regclass from pg_class c where c.relkind = 'r' and c.relnamespace in ('public'::regnamespace, 'private'::regnamespace, 'auth'::regnamespace)
    and c.oid not in ('private.tiktok_oauth_states'::regclass, 'private.youtube_oauth_states'::regclass) order by c.oid loop
    execute format('select md5(coalesce(string_agg(x::text, chr(10) order by x::text), '''')) from %s x', t) into v;
    acc := acc || t || v;
  end loop;
  return md5(acc);
end $$;

-- 권한: service_role 만 실행, 표 직접 접근은 여전히 없음, search_path 고정
do $$ declare r text; t text; f regprocedure := 'public.svc_oauth_state_cleanup()'; begin
  foreach r in array array['anon', 'authenticated'] loop
    if has_function_privilege(r, f, 'execute') then raise exception 'FAIL % can execute', r; end if;
    begin
      execute format('set local role %I', r);
      perform public.svc_oauth_state_cleanup();
      raise exception 'FAIL % executed', r;
    exception when insufficient_privilege then null; end;
  end loop;
  if exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = f and a.grantee not in (p.proowner, 'service_role'::regrole)) then
    raise exception 'FAIL extra grantee'; end if;
  if not (select prosecdef and proconfig = array['search_path=""'] from pg_proc where oid = f) then raise exception 'FAIL definer/search_path'; end if;
  foreach t in array array['private.tiktok_oauth_states', 'private.youtube_oauth_states'] loop
    if has_table_privilege('service_role', t, 'select,insert,update,delete') then raise exception 'FAIL table %', t; end if;
  end loop;
end $$;
set role service_role;
select public.svc_oauth_state_cleanup() = '{"tiktok": 0, "youtube": 0}' as empty_ok \gset
reset role;
\if :empty_ok
\else
  do $$ begin raise exception 'FAIL empty cleanup as service_role'; end $$;
\endif

-- 경계: 한 트랜잭션 안에서 now() 는 고정이므로 1마이크로초 차이까지 확인한다
do $$ declare us interval := interval '1 microsecond'; before text; k text; begin
  perform pg_temp.tk('live', us), pg_temp.tk('live-used-old', us, interval '-6 minutes'), pg_temp.tk('used-in-window', '-4 minutes', interval '-5 minutes' + us),
    pg_temp.tk('identify-in-window', '-1 minute', '-90 seconds', 'identify'),
    pg_temp.tk('dead', '0'), pg_temp.tk('dead-old', '-2 days'), pg_temp.tk('used-out', '-4 minutes', '-5 minutes'), pg_temp.tk('identify-out', '-1 hour', '-1 hour', 'identify'),
    pg_temp.yt('y-live', us), pg_temp.yt('y-dead', '0'), pg_temp.yt('y-old', '-2 days');
  before := pg_temp.others();
  perform pg_temp.eq(public.svc_oauth_state_cleanup()::text, '{"tiktok": 4, "youtube": 2}', 'counts only');
  foreach k in array array['live', 'live-used-old', 'used-in-window', 'identify-in-window', 'y-live'] loop
    if not pg_temp.has(k) then raise exception 'FAIL usable or unexpired state removed: %', k; end if; end loop;
  foreach k in array array['dead', 'dead-old', 'used-out', 'identify-out', 'y-dead', 'y-old'] loop
    if pg_temp.has(k) then raise exception 'FAIL expired state kept: %', k; end if; end loop;
  perform pg_temp.eq(public.svc_oauth_state_cleanup()::text, '{"tiktok": 0, "youtube": 0}', 'second run');
  perform pg_temp.eq(pg_temp.others(), before, 'other tables unchanged');
  -- 정리 뒤에도: 완료 창 마지막 순간의 저장은 성공, 활성 state 는 1회만, 지워진 state 는 재사용 불가
  perform pg_temp.eq(pg_temp.save('used-in-window'), 'ok', 'completion at the end of the window');
  perform pg_temp.eq(pg_temp.save('used-out'), 'STATE_INVALID', 'removed state cannot finish');
  perform pg_temp.eq(public.svc_tiktok_oauth_consume(pg_temp.h('live'), pg_temp.h('blive')) ->> 'ok', 'true', 'live consumes');
  perform pg_temp.eq(public.svc_tiktok_oauth_consume(pg_temp.h('live'), pg_temp.h('blive')) ->> 'error', 'STATE_INVALID', 'live replay');
  perform pg_temp.eq(public.svc_tiktok_oauth_consume(pg_temp.h('dead'), pg_temp.h('bdead')) ->> 'error', 'STATE_INVALID', 'removed state');
  perform pg_temp.eq(public.svc_youtube_oauth_state_consume(pg_temp.h('y-live'))::text, 'true', 'youtube live');
  perform pg_temp.eq(public.svc_youtube_oauth_state_consume(pg_temp.h('y-live'))::text, 'false', 'youtube replay');
  perform pg_temp.eq(public.svc_youtube_oauth_state_consume(pg_temp.h('y-dead'))::text, 'false', 'youtube removed');
  raise notice 'ok: only unusable states removed, boundaries exact';
end $$;

-- 동시성 1: 만료 직전 콜백이 소비하는 중이면 정리는 기다렸다가, 확정된 소비 시각을 보고 남긴다(별도 접속)
delete from private.tiktok_oauth_states;
select pg_temp.tk('race', '1 minute');
begin;
select pg_temp.eq(public.svc_tiktok_oauth_consume(pg_temp.h('race'), pg_temp.h('brace')) ->> 'ok', 'true', 'race consume');
update private.tiktok_oauth_states set expires_at = now(); -- 처리 중 만료 시각이 지난 상황
\! psql -X -q -v ON_ERROR_STOP=1 -c "create table private.cleanup_race as select public.svc_oauth_state_cleanup() as r" &
do $$ begin
  for i in 1..200 loop
    if exists (select 1 from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())) then return; end if;
    perform pg_sleep(0.05);
  end loop;
  raise exception 'FAIL cleanup did not wait for the tiktok_identity lock';
end $$;
commit;
do $$ declare v text; begin
  for i in 1..200 loop exit when to_regclass('private.cleanup_race') is not null; perform pg_sleep(0.05); end loop;
  execute 'select r::text from private.cleanup_race' into v;
  perform pg_temp.eq(v, '{"tiktok": 0, "youtube": 0}', 'cleanup after concurrent consume');
  perform pg_temp.eq(pg_temp.save('race'), 'ok', 'callback finishes after cleanup');
end $$;
drop table private.cleanup_race;

-- 동시성 2: 다른 접속이 잡은 행은 기다리지 않고 건너뛰며, 나머지만 지운다. 다음 정리에서 지운다
select pg_temp.tk('held', '-1 hour'), pg_temp.tk('free', '-1 hour'), pg_temp.yt('y-held', '-1 hour'), pg_temp.yt('y-free', '-1 hour');
begin;
select 1 from private.tiktok_oauth_states where state_hash = pg_temp.h('held') for update \g /dev/null
select 1 from private.youtube_oauth_states where state_hash = pg_temp.h('y-held') for update \g /dev/null
\set got `psql -X -Atq -v ON_ERROR_STOP=1 -c "set lock_timeout = '2s'" -c "select public.svc_oauth_state_cleanup()"`
select pg_temp.eq(:'got', '{"tiktok": 1, "youtube": 1}', 'locked rows skipped');
commit;
select pg_temp.eq(public.svc_oauth_state_cleanup()::text, '{"tiktok": 1, "youtube": 1}', 'skipped rows removed next time');
delete from auth.sessions where id = '10000000-0000-0000-0000-000000000009';
do $$ begin raise notice 'OAUTH STATE CLEANUP TESTS PASSED'; end $$;
