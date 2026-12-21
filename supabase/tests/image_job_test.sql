-- 이미지 작업 ID 원장 시험(가상 값)
create schema tj; set search_path = tj, public;
create function tj.fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function tj.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if; return j; end $$;
create function tj.c() returns uuid language sql as $$ insert into contents (content_type, title) values ('image', '[TEST] job') returning id $$;
create function tj.k(i uuid) returns text language sql as $$ select request_key from image_cost_reservations where id = i $$;
create function tj.rs(k text, c uuid) returns uuid language sql as $$
  select (svc_image_reserve(k, c, 'fake_img', 'm', '1024x1024', 'high', 1) #>> '{state,reservation_id}')::uuid $$;
create function tj.dp(i uuid) returns jsonb language sql as $$ select svc_image_dispatch(i, k(i)) $$;
create function tj.se(i uuid, o text, n integer default null) returns jsonb language sql as $$ select svc_image_settle(i, k(i), o, n) $$;
create function tj.get(i uuid) returns jsonb language sql as $$ select svc_imgjob_get(i, k(i)) $$;
create function tj.reg(i uuid, t uuid, o jsonb default '{}') returns jsonb language sql as $$
  select svc_imgjob_register(i, coalesce(o ->> 'key', k(i)), coalesce((o ->> 'content')::uuid, r.content_id), t, 'fake_img',
    coalesce(o ->> 'model', 'm'), '1024x1024', coalesce(o ->> 'quality', 'high'), coalesce((o ->> 'count')::int, 1),
    coalesce((o ->> 'max')::numeric, r.max_krw)) from image_cost_reservations r where r.id = i $$;
create function tj.old(i uuid) returns void language plpgsql as $$ begin set local session_replication_role = replica;
  update image_cost_reservations set dispatched_at = dispatched_at - interval '11 min' where id = i;
  set local session_replication_role = origin; end $$;
create temp table tj_cfg as select value from system_settings where key = 'image.cost_guard';
insert into image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url, source_checked_on, registered_by)
select 'fake_img', 'm', '1024x1024', q, 'USD', '{"per_image":0.5}', 'j1', 'https://x.invalid/j', current_date, gen_random_uuid()
from unnest('{high,low}'::text[]) q;
update system_settings set value = value || '{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":9000,"daily_krw":90000,"monthly_krw":90000}'
 where key = 'image.cost_guard';

-- 0) 권한·RLS·저장 열 고정
select eq(jsonb_build_object('v', string_agg(g || ':' || proname, ',' order by proname, g)), 'v',
  'service_role:svc_imgjob_get,service_role:svc_imgjob_register')
from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g where proname ~ 'imgjob_' and has_function_privilege(g, oid, 'execute');
select eq(jsonb_build_object('v', relrowsecurity::text || bool_or(has_table_privilege(g, c.oid, 'select,insert,update,delete'))
  || (select string_agg(attname, ',' order by attnum) from pg_attribute where attrelid = c.oid and attnum > 0)), 'v', 'truefalse'
  || 'reservation_id,content_id,provider_task_id,provider,model_code,size,quality,image_count,max_krw,late,registered_at')
from pg_class c, unnest('{public,anon,authenticated,service_role}'::text[]) g where c.oid = 'private.image_generation_jobs'::regclass
group by c.oid, relrowsecurity;

-- 1) 단일 세션
begin;
do $$
declare c1 uuid := c(); c2 uuid := c(); r1 uuid; r2 uuid; r3 uuid; t1 uuid := gen_random_uuid(); t2 uuid := gen_random_uuid(); j1 jsonb; x text;
begin
  r1 := rs('key-job-0001', c1);
  perform eq(reg(r1, t1), 'error', 'NOT_DISPATCHED'), dp(r1);
  foreach x in array array['{"content":"' || c2 || '"}#CONTENT_MISMATCH', '{"model":"mx"}#SPEC_MISMATCH',
    '{"quality":"low"}#SPEC_MISMATCH', '{"count":2}#SPEC_MISMATCH', '{"max":701}#AMOUNT_MISMATCH'] loop
    perform eq(reg(r1, t1, split_part(x, '#', 1)::jsonb), 'error', split_part(x, '#', 2));
  end loop;
  perform fails(format('select reg(%L, %L, ''{"key":"key-job-9999"}'')', r1, t1), 'P0002');
  j1 := eq(eq(eq(reg(r1, t1), 'job,late', 'false'), 'job,provider_task_id', t1::text), 'job,max_krw', '700.00');
  -- 멱등(정산 후에도)·충돌 거부·재발사 불가·불변
  if reg(r1, t1) <> j1 or get(r1) -> 'job' <> j1 -> 'job' then raise exception 'FAIL not idempotent'; end if;
  perform eq(reg(r1, t2), 'error', 'JOB_ALREADY_REGISTERED'), eq(reg(r1, t1, jsonb_build_object('content', c2)), 'error', 'JOB_MISMATCH');
  r2 := rs('key-job-0002', c2); perform dp(r2);
  perform eq(reg(r2, t1), 'error', 'TASK_ID_CONFLICT'), eq(eq(get(r2), 'error', 'JOB_NOT_REGISTERED'), 'reservation,status', 'dispatched');
  perform eq(dp(r1), 'error', 'NOT_RESERVED'), eq(svc_image_reserve('key-job-0001', c1, 'fake_img', 'm', '1024x1024', 'high', 1), 'error', 'REQUEST_KEY_USED'), se(r1, 'committed', 1);
  if reg(r1, t1) <> j1 then raise exception 'FAIL changed after settle'; end if;
  perform fails('update private.image_generation_jobs set late = true', '42501'), fails('delete from private.image_generation_jobs', '42501');
  r3 := rs('key-job-0003', c1); perform se(r3, 'released'), eq(reg(r3, t2), 'error', 'RESERVATION_RELEASED');
  r3 := rs('key-job-0004', c1); perform dp(r3), se(r3, 'committed', 1), eq(reg(r3, t2), 'error', 'RESERVATION_SETTLED');
  -- 늦은 응답 → late
  perform old(r2), eq(reg(r2, t2), 'job,late', 'true'), eq(get(r2), 'reservation,status', 'dispatched');
  r3 := rs('key-job-0005', c1); perform dp(r3), old(r3), private.imgcost_expire(clock_timestamp());
  perform eq(reg(r3, gen_random_uuid()), 'job,late', 'true'), eq(se(r3, 'committed', 1), 'state,status', 'committed');
  -- 저장 실패(롤백) → 재발사 불가, 같은 task 로 복구
  r3 := rs('key-job-0006', c1); perform dp(r3); x := gen_random_uuid();
  begin perform reg(r3, x::uuid); raise exception using errcode = 'W2JB1'; exception when sqlstate 'W2JB1' then null; end;
  perform eq(get(r3), 'error', 'JOB_NOT_REGISTERED'), eq(dp(r3), 'error', 'NOT_RESERVED'), eq(reg(r3, x::uuid), 'job,provider_task_id', x);
  perform eq(jsonb_build_object('v', count(*) filter (where action = 'image_job.register') || ':'
    || bool_and(details - 'late' - 'reason' - 'db_session_user' = '{}') || count(*) filter (where action ~ 'denied$')), 'v', '4:true11')
    from audit_logs where action ~ '^image_job\.';
end $$;
rollback;

-- 2) 2세션: 같은 예약(다른/같은 task)·다른 예약 같은 task 동시 등록, 선행 커밋·롤백
create schema dbl; create extension dblink schema dbl;
create function tj.bg(q text) returns void language plpgsql as $$ begin perform dbl.dblink_send_query('b', q);
  for i in 1..100 loop perform pg_sleep(.05), pg_stat_clear_snapshot();
    if exists (select from pg_stat_activity where wait_event_type = 'Lock' and query = q) then return; end if;
  end loop; raise exception 'FAIL wait %', q; end $$;
create function tj.res() returns jsonb language plpgsql as $$ declare v jsonb; begin
  select j into v from dbl.dblink_get_result('b') r(j jsonb); perform from dbl.dblink_get_result('b') r(j jsonb); return v; end $$;
select rs('key-jrc-a', c()) ra, rs('key-jrc-b', c()) rb, rs('key-jrc-c', c()) rc, rs('key-jrc-d', c()) rd, rs('key-jrc-e', c()) re,
  rs('key-jrc-f', c()) rf, rs('key-jrc-g', c()) rg, gen_random_uuid() ta, gen_random_uuid() tb, gen_random_uuid() tc,
  gen_random_uuid() td, gen_random_uuid() te, gen_random_uuid() tf \gset
select dp(:'ra'), dp(:'rb'), dp(:'rc'), dp(:'rd'), dp(:'re'), dp(:'rf'), dp(:'rg');
select dbl.dblink_connect('b', 'dbname=' || current_database()), dbl.dblink_exec('b', 'set search_path = tj, public; set statement_timeout = 9000');
begin; select eq(reg(:'ra', :'ta'), 'ok', 'true');
select bg(format('select reg(%L, %L)', :'ra', :'tb'));
commit; select eq(res(), 'error', 'JOB_ALREADY_REGISTERED');
begin; select reg(:'rb', :'tb') jb \gset
select bg(format('select reg(%L, %L)', :'rb', :'tb'));
commit; select eq(jsonb_build_object('v', res() = :'jb'::jsonb), 'v', 'true');
begin; select eq(reg(:'rc', :'tc'), 'ok', 'true');
select bg(format('select reg(%L, %L)', :'rc', :'td'));
rollback; select eq(res(), 'job,provider_task_id', :'td');
-- 다른 예약·같은 task: 선행 커밋 → 순차와 같은 TASK_ID_CONFLICT + 거부 감사(23505 아님)
begin; select eq(reg(:'rd', :'te'), 'ok', 'true');
select bg(format('select reg(%L, %L)', :'re', :'te'));
commit; select eq(res(), 'error', 'TASK_ID_CONFLICT'), eq(get(:'re'), 'error', 'JOB_NOT_REGISTERED');
select eq(jsonb_build_object('v', count(*)), 'v', '1') from audit_logs
 where action = 'image_job.register_denied' and entity_id = :'re' and details ->> 'reason' = 'TASK_ID_CONFLICT';
-- 다른 예약·같은 task: 선행 롤백 → 후행 등록
begin; select eq(reg(:'rf', :'tf'), 'ok', 'true');
select bg(format('select reg(%L, %L)', :'rg', :'tf'));
rollback; select eq(res(), 'job,provider_task_id', :'tf'), eq(get(:'rf'), 'error', 'JOB_NOT_REGISTERED');
select dbl.dblink_disconnect('b');

-- 3a) 원장 데이터가 있으면 롤백은 55000 으로 중단, 원장·두 RPC 보존(아래 ERROR 1줄은 의도된 것)
select count(*) jn from private.image_generation_jobs \gset
\set ON_ERROR_STOP 0
\set VERBOSITY sqlstate
\ir rollback/20261221000100_image_job_ledger_rollback.sql
\set VERBOSITY default
\set ON_ERROR_STOP 1
select 1 / (:'LAST_ERROR_SQLSTATE' = '55000' and :jn = 5 and (select count(*) from private.image_generation_jobs) = :jn
  and to_regproc('public.svc_imgjob_register') is not null and to_regproc('public.svc_imgjob_get') is not null
  and to_regproc('private.imgjob_guard') is not null)::int;
select eq(get(:'ra'), 'job,provider_task_id', :'ta');

-- 정리 후 3b) 롤백(원장만 삭제)·재적용
set session_replication_role = replica;
delete from private.image_generation_jobs;
delete from image_cost_reservations where request_key like 'key-jrc-%';
delete from image_price_book where price_version = 'j1';
delete from contents where title = '[TEST] job';
reset session_replication_role;
update system_settings s set value = c.value from tj_cfg c where s.key = 'image.cost_guard';
drop schema dbl, tj cascade; reset search_path;
\ir rollback/20261221000100_image_job_ledger_rollback.sql
select 1 / (to_regclass('private.image_generation_jobs') is null and to_regproc('public.svc_imgjob_get') is null
  and to_regclass('public.image_cost_reservations') is not null)::int;
\ir ../migrations/20261221000100_image_job_ledger.sql
\echo 'image_job_test PASSED'
