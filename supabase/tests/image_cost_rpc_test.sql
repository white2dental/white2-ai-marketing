-- 이미지 비용 2A 시험(가상 값)
create schema t; set search_path = t, public;
create function t.fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function t.cfg(x text) returns void language sql as $$
  update system_settings set value = value || x::jsonb where key = 'image.cost_guard'; $$;
create function t.price(v text default '0.5') returns uuid language sql as $$
  insert into image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url,
    source_checked_on, registered_by) values ('fake_img', 'm', '1024x1024', 'high', 'USD', jsonb_build_object('per_image', v::numeric), v,
    'https://x.invalid/p', current_date, gen_random_uuid()) returning id; $$;
create function t.rs(k text, c uuid, n integer, q text default 'high') returns jsonb language sql as $$
  select svc_image_reserve(k, c, 'fake_img', 'm', '1024x1024', q, n); $$;
create function t.id(j jsonb) returns uuid language sql as $$ select (j #>> '{state,reservation_id}')::uuid $$;
create function t.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if; return j; end $$;
create function t.st(j jsonb, status text, krw text default null) returns void language sql as $$
  select eq(eq(j, 'state,status', status), 'state,actual_krw', krw); $$;
create function t.se(i uuid, o text, n integer default null) returns jsonb language sql as $$
  select svc_image_settle(i, request_key, o, n) from image_cost_reservations where id = i; $$;
create function t.dp(i uuid) returns jsonb language sql as $$ select svc_image_dispatch(i, request_key) from image_cost_reservations where id = i $$;
create function t.c() returns uuid language sql as $$ insert into contents (content_type, title) values ('image', '[TEST]') returning id $$;
create function t.fx(i uuid, q text) returns void language plpgsql as $$ begin set local session_replication_role = replica;
  execute format('update image_cost_reservations set %s where id = %L', q, i); set local session_replication_role = origin; end $$;
create temp table t_cfg as select value from system_settings where key = 'image.cost_guard';

-- 0) 권한
select eq(jsonb_build_object('g', string_agg(g || proname, ',' order by proname)), 'g',
  'service_rolesvc_image_dispatch,service_rolesvc_image_reservation_price_proof,service_rolesvc_image_reserve,service_rolesvc_image_settle') from pg_proc,
  unnest('{public,anon,authenticated,service_role}'::text[]) g where proname ~ '^(svc_image_|imgcost_)' and has_function_privilege(g, oid, 'execute');

-- 1) fail-closed·멱등·전이
begin;
do $$
declare c1 uuid; c2 uuid; c3 uuid; r1 uuid; r3 uuid; r4 uuid; x text;
begin
  perform price();
  c1 := c(); c2 := c(); c3 := c();
  foreach x in array array['{}|GUARD_DISABLED', '{"enabled":true}|BUDGET_NOT_CONFIGURED',
    '{"per_call_max_krw":2000,"daily_krw":3000,"monthly_krw":5000}|FX_RATE_NOT_CONFIGURED', '{"usd_krw_rate":1400}|',
    '{"emergency_stop":true}|EMERGENCY_STOP', '{"emergency_stop":false}|'] loop
    perform cfg(split_part(x, '|', 1));
    perform eq(rs('key-0001', c1, 3), 'error', coalesce(nullif(split_part(x, '|', 2), ''), 'PER_CALL_LIMIT'));
  end loop;
  perform eq(rs('key-0001', c1, 1, 'low'), 'error', 'PRICE_NOT_CONFIGURED');
  foreach x in array array['''key-0001'', null, 1', '''key-0001'', c1, 0', '''key-0001'', c1, 5', '''short'', c1, 1'] loop
    perform fails(format('select rs(%s)', replace(x, 'c1', quote_literal(c1))), '22023');
  end loop;
  r1 := id(eq(rs('key-0001', c1, 2), 'state,max_krw', '1400.00'));
  perform eq(rs('key-0002', c1, 1), 'error', 'CALL_IN_PROGRESS'), st(se(id(rs('key-0003', c2, 2)), 'released'), 'released');
  r3 := id(eq(rs('key-0004', c2, 2), 'ok', 'true'));
  perform eq(rs('key-0005', c3, 1), 'error', 'DAILY_LIMIT'), fails(format('select svc_image_dispatch(%L, ''key-0009'')', r1), 'P0002');
  perform eq(se(r1, 'committed', 1), 'error', 'INVALID_TRANSITION'), st(dp(r1), 'dispatched'), eq(dp(r1), 'error', 'NOT_RESERVED');
  perform eq(se(r1, 'released'), 'error', 'INVALID_TRANSITION');
  foreach x in array array['''committed'', -1', '''committed'', null', '''paid'', 1', '''released'', 1'] loop
    perform fails(format('select svc_image_settle(%L, ''key-0001'', %s)', r1, x), '22023');
  end loop;
  perform st(eq(se(r1, 'committed', 1), 'applied', 'true'), 'committed', '700.00');
  perform eq(eq(se(r1, 'committed', 1), 'applied', 'false'), 'ok', 'true');
  perform st(eq(se(r1, 'committed', 2), 'error', 'ALREADY_SETTLED'), 'committed', '700.00'), cfg('{"usd_krw_rate":1500}');
  perform st(eq(dp(r3), 'error', 'PRICING_CHANGED'), 'released'), cfg('{"usd_krw_rate":1400}');
  r4 := id(rs('key-0006', c1, 1));
  perform dp(r4), st(eq(se(r4, 'committed', 3), 'error', 'ACTUAL_EXCEEDS_RESERVED'), 'uncertain');
  perform eq(rs('key-0007', c1, 1), 'error', 'BILLING_UNCERTAIN'), st(se(r4, 'committed', 1), 'committed', '700.00');
  perform eq(jsonb_build_object('n', count(distinct action)), 'n', '5') from audit_logs where action ~ '^image_cost\.';
  -- KST 일·월 경계
  r3 := id(rs('key-0008', c2, 1)); r4 := id(rs('key-0009', c3, 1));
  perform fx(r3, 'reserved_at = reserved_at - interval ''1 day'''), fx(r4, 'reserved_at = reserved_at - interval ''32 days''');
  perform st(dp(id(rs('key-0010', c(), 2))), 'dispatched'), st(eq(dp(r3), 'error', 'DAILY_LIMIT'), 'released');
  perform cfg('{"monthly_krw":3000}'), st(eq(dp(r4), 'error', 'MONTHLY_LIMIT'), 'released');
  -- 단가 폐기·교체 전후 동일 인자 = 기존 상태, 변경 = 충돌
  perform cfg('{"daily_krw":9000,"monthly_krw":9000}');
  r3 := id(rs('key-0011', c2, 1));
  foreach x in array array['', 'r', '0.6'] loop
    if x = 'r' then update image_price_book set retired_at = now(), retired_by = r3; elsif x > '' then perform price(x); end if;
    perform eq(rs('key-0011', c2, 1), 'state,reservation_id', r3::text), eq(rs('key-0001', c1, 2), 'error', 'REQUEST_KEY_USED'),
      eq(rs('key-0011', c2, 2), 'error', 'REQUEST_KEY_CONFLICT'), eq(rs('key-0011', c2, 1, 'low'), 'error', 'REQUEST_KEY_CONFLICT');
  end loop;
  perform eq(rs('key-0012', c(), 1), 'state,max_krw', '840.00');
end $$;
rollback;

-- 2) 2세션
create schema dbl; create extension dblink schema dbl;
create function t.bg(q text) returns void language plpgsql as $$ begin perform dbl.dblink_send_query('b', q);
  for i in 1..100 loop perform pg_sleep(.05), pg_stat_clear_snapshot();
    if exists (select from pg_stat_activity where wait_event_type = 'Lock' and query = q) then return; end if;
  end loop; raise exception 'FAIL wait %', q; end $$;
create function t.res() returns jsonb language plpgsql as $$ declare v jsonb; begin
  select j into v from dbl.dblink_get_result('b') r(j jsonb); perform from dbl.dblink_get_result('b') r(j jsonb); return v; end $$;
select price();
select cfg('{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":2000,"daily_krw":2000,"monthly_krw":5000}');
select c() ca, c() cb, c() cd \gset
select dbl.dblink_connect('b', 'dbname=' || current_database()), dbl.dblink_exec('b', 'set search_path = t, public; set statement_timeout = 9000');

-- 2a) 동시 예약
begin;
select id(rs('key-rc-a', :'ca', 2)) ra \gset
select bg(format('select rs(''key-rc-b'', %L, 1)', :'cb'));
commit; select eq(res(), 'error', 'DAILY_LIMIT');

-- 2b) 늦은 성공
select dp(:'ra');
select fx(:'ra', 'dispatched_at = now() - interval ''11 min''');
begin;
select eq(jsonb_build_object('n', private.imgcost_expire(clock_timestamp())), 'n', '1');
select st(private.imgcost_state(r, null), 'uncertain') from image_cost_reservations r where id = :'ra';
select bg(format('select se(%L, ''committed'', 1)', :'ra'));
commit; select st(eq(res(), 'applied', 'true'), 'committed', '700.00');

-- 2d) 단가 잠금 대기
select cfg('{"daily_krw":5000}');
select id(rs('key-rc-g', :'cd', 1)) rg \gset
select fx(:'rg', 'expires_at = clock_timestamp() + interval ''2 s''');
begin; select from image_price_book for update;
select bg(format('select dp(%L)', :'rg'));
select pg_sleep(2.1);
commit; select st(eq(res(), 'error', 'RESERVATION_EXPIRED'), 'released');
-- 단가 잠금 중 충돌 키 미대기, 대기 중 긴급정지 → 거부·행 0건
begin; select from image_price_book for update;
select eq(j, 'error', 'REQUEST_KEY_CONFLICT') from dbl.dblink('b', format('select rs(''key-rc-a'', %L, 1)', :'ca')) r(j jsonb);
select bg(format('select rs(''key-rc-h'', %L, 1)', :'cd'));
select cfg('{"emergency_stop":true}');
commit; select eq(res(), 'error', 'EMERGENCY_STOP');
select eq(jsonb_build_object('n', count(*)), 'n', '0') from image_cost_reservations where request_key = 'key-rc-h';
select cfg('{"emergency_stop":false}');

-- 2e) 격리 수준
begin isolation level repeatable read;
select fails(format('select rs(''key-rc-f'', %L, 1)', :'cd'), '0A000'), fails(format('select dp(%L)', :'rg'), '0A000'),
  fails(format('select se(%L, ''released'')', :'rg'), '0A000');
rollback;
drop schema dbl, t cascade; reset search_path;
truncate image_cost_reservations, image_price_book;
delete from contents where id in (:'ca', :'cb', :'cd');
update system_settings s set value = t.value from t_cfg t where s.key = 'image.cost_guard';

-- 3) 롤백(분할 1 전)
drop function if exists public.svc_image_reserve(text, uuid, text, text, text, text, integer),
  public.svc_image_dispatch(uuid, text), public.svc_image_settle(uuid, text, text, integer, text),
  private.imgcost_expire(timestamptz), private.imgcost_rc(), private.imgcost_quote(jsonb, public.image_price_book, integer),
  private.imgcost_deny(jsonb, numeric, timestamptz, uuid), private.imgcost_state(public.image_cost_reservations, text);
\echo 'image_cost_rpc_test PASSED'
