-- 이미지 비용 가드 분할 2A 시험(로컬, 가상 단가·콘텐츠). image_cost_test 보다 먼저, 끝에 2A 롤백
\set ON_ERROR_STOP 1
create schema t; set search_path = t, public; -- 시험 헬퍼
create function t.fails(q text, st text) returns void language plpgsql as $$
begin
  execute q; raise exception 'FAIL expected %: %', st, q;
exception when others then if sqlstate <> st then raise; end if;
end $$;
create function t.cfg(x text) returns void language sql as $$
  update system_settings set value = value || x::jsonb where key = 'image.cost_guard'; $$;
create function t.price() returns uuid language sql as $$
  insert into image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url,
    source_checked_on, registered_by) values ('fake_img', 'm', '1024x1024', 'high', 'USD', '{"per_image":0.5}', 'v-test',
    'https://x.invalid/p', current_date, gen_random_uuid()) returning id; $$;
create function t.rs(k text, c uuid, n integer, q text default 'high') returns jsonb language sql as $$
  select svc_image_reserve(k, c, 'fake_img', 'm', '1024x1024', q, n); $$;
create function t.id(j jsonb) returns uuid language sql as $$ select (j #>> '{state,reservation_id}')::uuid $$;
create function t.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$
begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if;
  return j;
end $$;
create function t.st(j jsonb, status text, krw text default null) returns void language sql as $$
  select eq(eq(j, 'state,status', status), 'state,actual_krw', krw); $$;
create function t.k(i uuid) returns text language sql as $$ select request_key from image_cost_reservations where id = i $$;
create function t.se(i uuid, o text, n integer default null) returns jsonb language sql as $$
  select svc_image_settle(i, k(i), o, n); $$;
create function t.dp(i uuid) returns jsonb language sql as $$ select svc_image_dispatch(i, k(i)); $$;
create function t.c() returns uuid language sql as $$ insert into contents (content_type, title) values ('image', '[TEST]') returning id $$;
create temp table t_cfg as select value from system_settings where key = 'image.cost_guard';

-- 0) 실행 권한: svc_image_* 는 service_role 만(3개), 헬퍼는 소유자만
select eq(jsonb_build_object('g', string_agg(g || ':' || proname, ',' order by g, proname)), 'g',
  'service_role:svc_image_dispatch,service_role:svc_image_reserve,service_role:svc_image_settle')
  from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g
 where proname ~ '^(svc_image_|imgcost_(state|deny|quote|expire)$)' and has_function_privilege(g, oid, 'execute');

-- 1) fail-closed·멱등·전이·비정상 값(되돌림)
do $$
declare c1 uuid; c2 uuid; c3 uuid; j jsonb; r1 uuid; r3 uuid; r4 uuid; x text;
begin
  begin
    perform price();
    c1 := c(); c2 := c(); c3 := c();
    foreach x in array array['{}|GUARD_DISABLED', '{"enabled":true}|BUDGET_NOT_CONFIGURED',
      '{"per_call_max_krw":2000,"daily_krw":3000,"monthly_krw":5000}|FX_RATE_NOT_CONFIGURED', '{"usd_krw_rate":1400}|',
      '{"emergency_stop":true}|EMERGENCY_STOP', '{"emergency_stop":false}|'] loop
      perform cfg(split_part(x, '|', 1));
      perform eq(rs('key-0001', c1, 3), 'error', coalesce(nullif(split_part(x, '|', 2), ''), 'PER_CALL_LIMIT'));
    end loop; -- 3장 = 2100원 > 2000
    perform eq(rs('key-0001', c1, 1, 'low'), 'error', 'PRICE_NOT_CONFIGURED');
    perform fails(format('select rs(''key-0008'', %L, 1)', gen_random_uuid()), '23503'); -- 없는 콘텐츠
    foreach x in array array['''key-0001'', null, 1', '''key-0001'', gen_random_uuid(), 0', '''key-0001'', gen_random_uuid(), 5',
      '''key-0001'', gen_random_uuid(), null', '''short'', gen_random_uuid(), 1'] loop
      perform fails('select rs(' || x || ')', '22023');
    end loop;
    if exists (select from image_cost_reservations) then raise exception 'FAIL denied rows inserted'; end if;

    r1 := id(eq(rs('key-0001', c1, 2), 'state,max_krw', '1400.00'));
    perform eq(eq(rs('key-0001', c1, 2), 'reused', 'true'), 'state,reservation_id', r1::text);
    perform eq(rs('key-0001', c1, 1), 'error', 'REQUEST_KEY_CONFLICT');
    perform eq(rs('key-0002', c1, 1), 'error', 'CALL_IN_PROGRESS');
    j := rs('key-0003', c2, 2);
    perform st(se(id(j), 'released'), 'released');
    r3 := id(eq(rs('key-0004', c2, 2), 'ok', 'true')); -- released = 0원
    perform eq(rs('key-0005', c3, 1), 'error', 'DAILY_LIMIT'); -- 1400+1400+700 > 3000
    perform fails(format('select svc_image_dispatch(%L, ''key-0009'')', r1), 'P0002');

    perform eq(se(r1, 'committed', 1), 'error', 'INVALID_TRANSITION');
    perform st(dp(r1), 'dispatched');
    perform eq(dp(r1), 'error', 'NOT_RESERVED');
    perform eq(rs('key-0001', c1, 2), 'error', 'REQUEST_KEY_USED');
    perform eq(se(r1, 'released'), 'error', 'INVALID_TRANSITION');
    foreach x in array array['''committed'', -1', '''committed'', null', '''paid'', 1', '''released'', 1', 'null, null'] loop
      perform fails(format('select svc_image_settle(%L, ''key-0001'', %s)', r1, x), '22023');
    end loop;
    perform st(eq(se(r1, 'committed', 1), 'applied', 'true'), 'committed', '700.00');
    perform eq(eq(se(r1, 'committed', 1), 'applied', 'false'), 'ok', 'true');
    perform st(eq(se(r1, 'committed', 2), 'error', 'ALREADY_SETTLED'), 'committed', '700.00');
    perform eq(se(r1, 'uncertain'), 'error', 'ALREADY_SETTLED');

    perform cfg('{"usd_krw_rate":1500}');
    perform st(eq(dp(r3), 'error', 'PRICING_CHANGED'), 'released');
    perform cfg('{"usd_krw_rate":1400}');

    r4 := id(rs('key-0006', c1, 1));
    perform dp(r4);
    perform st(eq(se(r4, 'committed', 3), 'error', 'ACTUAL_EXCEEDS_RESERVED'), 'uncertain');
    perform eq(rs('key-0007', c1, 1), 'error', 'BILLING_UNCERTAIN');
    perform st(se(r4, 'committed', 1), 'committed', '700.00');
    if (select count(distinct action) from audit_logs where action ~ '^image_cost\.(reserve|dispatch|settle)') <> 5 then
      raise exception 'FAIL audit';
    end if;
    raise exception 'T_UNDO';
  exception when raise_exception then
    if sqlerrm <> 'T_UNDO' then raise; end if;
  end;
  raise notice 'ok: fail-closed, idempotency, transitions, abnormal values';
end $$;

-- 2) 2세션 경합(커밋 후 정리)
create schema dbl; create extension dblink schema dbl;
create function t.bg(q text, m text) returns void language plpgsql as $$
begin
  perform dbl.dblink_send_query('b', q);
  for i in 1..100 loop
    perform pg_sleep(.05), pg_stat_clear_snapshot();
    if exists (select from pg_stat_activity where wait_event_type = 'Lock' and query like '%' || m || '%') then return; end if;
  end loop;
  raise exception 'FAIL no wait %', m;
end $$;
create function t.res() returns jsonb language plpgsql as $$
declare v jsonb;
begin
  select j into v from dbl.dblink_get_result('b') r(j jsonb); perform from dbl.dblink_get_result('b') r(j jsonb); return v;
end $$;
select price() is not null;
select cfg('{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":2000,"daily_krw":2000,"monthly_krw":5000}');
select c() ca, c() cb, c() cc \gset
select dbl.dblink_connect('b', 'dbname=' || current_database());

-- 2a) 동시 예약: 앞 예약 커밋까지 대기 후 한도 초과 거부
begin;
select id(rs('key-race-a', :'ca', 2)) ra \gset
select bg(format('select svc_image_reserve(''key-race-b'', %L, ''fake_img'', ''m'', ''1024x1024'', ''high'', 1)', :'cb'), 'race-b');
commit;
select eq(res(), 'error', 'DAILY_LIMIT');

-- 2b) 늦은 성공 응답: 만료(uncertain)가 행을 쥔 동안 도착한 committed 는 대기 후 반영
select dp(:'ra') is not null;
set session_replication_role = replica;
update image_cost_reservations set dispatched_at = now() - interval '11 minutes' where id = :'ra';
reset session_replication_role;
begin;
select private.imgcost_expire() = 1 as expired;
select bg(format('select svc_image_settle(%L, ''key-race-a'', ''committed'', 1)', :'ra'), 'race-a');
commit;
select st(eq(res(), 'applied', 'true'), 'committed', '700.00');
select st(se(:'ra', 'committed', 1), 'committed', '700.00');

-- 2c) 중복 정산 경합: 뒤 호출은 먼저 확정된 실제 상태를 받음
select id(rs('key-race-c', :'cc', 1)) rc \gset
select dp(:'rc') is not null;
begin;
select se(:'rc', 'committed', 1) is not null;
select bg(format('select svc_image_settle(%L, ''key-race-c'', ''committed'', 0)', :'rc'), 'race-c');
commit;
select st(eq(res(), 'error', 'ALREADY_SETTLED'), 'committed', '700.00');
select dbl.dblink_disconnect('b');
drop schema dbl, t cascade; reset search_path;
set session_replication_role = replica;
delete from image_cost_reservations; delete from image_price_book;
reset session_replication_role;
delete from contents where id in (:'ca', :'cb', :'cc');
update system_settings s set value = t.value from t_cfg t where s.key = 'image.cost_guard';
do $$ begin raise notice 'ok: concurrent reserve, late success, duplicate settle'; end $$;

-- 3) 2A 롤백(남은 2A 함수가 있으면 image_cost_test 의 분할 1 롤백이 의존성으로 실패)
\ir rollback/20261217000100_image_cost_rpc_rollback.sql
\echo 'image_cost_rpc_test PASSED'
