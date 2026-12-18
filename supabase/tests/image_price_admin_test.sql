-- 이미지 단가 owner RPC 시험(가상 사용자·값, seed 아님)
create schema tp; set search_path = tp, public;
create function tp.fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function tp.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if; return j; end $$;
create function tp.u(n bigint) returns uuid language sql as $$ select ('00000000-0000-0000-0000-00000000a00' || n)::uuid $$;
create function tp.su(n int) returns void language sql as $$ select set_config('request.jwt.claim.sub', u(n)::text, false) $$;
create function tp.reg(v text, amt numeric default 0.08, rep uuid default null, sz text default '1536x1920') returns jsonb language sql as $$
  select owner_image_price_register('runway', 'gpt_image_2_6_flare', sz, 'high', 'USD', amt, v,
    'https://docs.dev.runwayml.com/guides/pricing/', current_date, '[TEST] 1K high ref0 x1', rep) $$;
create function tp.pid(j jsonb) returns uuid language sql as $$ select (j #>> '{price,id}')::uuid $$;
create function tp.n(q text) returns jsonb language plpgsql as $$ declare c bigint; begin execute q into c;
  return jsonb_build_object('n', c); end $$;
insert into auth.users (id) select u(n) from generate_series(1, 3) n;
insert into admin_users (user_id, email, role) select u(n), n || '@img.test', r::admin_role
  from unnest('{owner,admin,editor}'::text[]) with ordinality x(r, n);
create temp table t_before as select value v, (select count(*) from setting_history where setting_key = key) h
  from system_settings where key = 'image.cost_guard';
grant usage on schema tp to authenticated; grant execute on all functions in schema tp to authenticated;

-- 0) 권한·단가 빈 상태
select eq(jsonb_build_object('g', string_agg(g || ':' || proname || prosecdef, ',' order by proname)), 'g', 'authenticated:imgcost_price_listtrue,'
  'authenticated:imgcost_price_registertrue,authenticated:imgcost_price_retiretrue,authenticated:owner_image_price_listfalse,'
  'authenticated:owner_image_price_registerfalse,authenticated:owner_image_price_retirefalse')
  from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g
 where proname ~ '^(owner_image_price_|imgcost_)' and has_function_privilege(g, oid, 'execute');
select eq(n('select count(*) from image_price_book'), 'n', '0');

-- 1) 비로그인·editor·admin 거부, 직접 접근 거부
set role authenticated;
select su(n), fails('select reg(''v1'')', '42501'), fails('select owner_image_price_list()', '42501') from generate_series(2, 3) n;
select set_config('request.jwt.claim.sub', '', false), fails('select reg(''v1'')', '42501');
select su(1), fails('select * from image_price_book', '42501'), fails('select private.imgcost_price_row(null)', '42501');

-- 2) 입력 검증(i 번째 인자 교체)
select fails(format('select owner_image_price_register(%s)', array_to_string(a[:i - 1] || v || a[i + 1:], ',')), '22023')
  from (select '{''runway'',''gpt_image_2_6_flare'',''1536x1920'',''high'',''USD'',0.08,''v1'',''https://docs.dev.runwayml.com/guides/pricing/'',current_date,''[TEST] evidence''}'::text[] a) a,
  (values (5, '''EUR'''), (6, '0'), (6, '5.01'), (6, '0.0000001'), (6, '''NaN'''), (8, '''https://blog.example.invalid/p'''),
    (8, '''http://docs.dev.runwayml.com/p'''), (8, '''https://docs.dev.runwayml.com.evil.invalid/x'''), (1, '''fake_img'''),
    (9, 'current_date + 1'), (9, 'current_date - 40'), (10, '''short'''), (3, '''1536:1920'''), (4, '''ultra'''), (7, '''v 1''')) x(i, v);

-- 3) 등록·중복·유효 1개·교체·폐기·조회
create temp table t_ids (k text primary key, id uuid);
insert into t_ids select 'a', pid(eq(eq(reg('t-v1'), 'ok', 'true'), 'price,price,per_image', '0.08'));
insert into t_ids select 'b', pid(eq(reg('t-v1', 0.05, null, '1088x1920'), 'ok', 'true'));
select eq(reg('t-v1'), 'error', 'DUPLICATE_VERSION'), eq(reg('t-v2'), 'error', 'CURRENT_PRICE_EXISTS'),
  eq(reg('t-v2', 0.08, gen_random_uuid()), 'error', 'STALE_CURRENT'), eq(reg('t-v2', 0.08, id), 'error', 'STALE_CURRENT') from t_ids where k = 'b';
insert into t_ids select 'c', pid(eq(reg('t-v2', 0.09, id), 'superseded', id::text)) from t_ids where k = 'a';
select eq(reg('t-v1', 0.08, id), 'error', 'DUPLICATE_VERSION') from t_ids where k = 'c';
select eq(n('select jsonb_array_length(owner_image_price_list())'), 'n', '2'),
  eq(n('select jsonb_array_length(owner_image_price_list(true))'), 'n', '3'),
  eq(owner_image_price_list(), '0,evidence', '[TEST] 1K high ref0 x1');
select fails(format('select owner_image_price_retire(%L, ''x'')', id), '22023'),
  fails(format('select owner_image_price_retire(%L, ''test retire'')', gen_random_uuid()), 'P0002'),
  eq(owner_image_price_retire(id, '[TEST] 폐기'), 'price,retire_reason', '[TEST] 폐기'),
  eq(owner_image_price_retire(id, '[TEST] 폐기'), 'error', 'ALREADY_RETIRED'),
  eq(reg('t-v3', 0.05, null, '1088x1920'), 'ok', 'true')
  from t_ids where k = 'b';
reset role;
-- 불변·감사(actor)
select fails(format('update image_price_book set retire_reason = ''x'' where id = %L', id), '42501') from t_ids where k = 'b';
select eq(n(format('select count(*) from audit_logs where action = %L and actor_user_id = %L', a, u(1))), 'n', c)
  from (values ('image_cost.price_register', '4'), ('image_cost.price_register_denied', '5'), ('image_cost.price_retire', '1')) x(a, c);

-- 4) 설정 미변경(OFF/0), 기존 update_setting 권한·검증
select eq(jsonb_build_object('same', t.v = s.value and t.h = (select count(*) from setting_history where setting_key = s.key)), 'same', 'true')
  from system_settings s, t_before t where s.key = 'image.cost_guard';
set role authenticated;
select su(n), fails(format('select update_setting(%L, %L, %s)', key, value || x::jsonb, version), c)
  from system_settings, (values (3, '{}', '42501'), (1, '{"daily_krw":-1}', '22023')) v(n, x, c) where key = 'image.cost_guard';
reset role;

-- 5) 2세션: 동시 교체 → 대기 후 STALE_CURRENT, 예약 FOR SHARE 중 폐기 대기
create schema dbl; create extension dblink schema dbl;
create function tp.bg(q text) returns void language plpgsql as $$ begin perform dbl.dblink_send_query('b', q);
  for i in 1..100 loop perform pg_sleep(.05), pg_stat_clear_snapshot();
    if exists (select from pg_stat_activity where wait_event_type = 'Lock' and query = q) then return; end if;
  end loop; raise exception 'FAIL wait %', q; end $$;
select dbl.dblink_connect('b', 'dbname=' || current_database()),
  dbl.dblink_exec('b', 'set search_path = tp, public; set statement_timeout = 9000; set role authenticated'),
  (select x from dbl.dblink('b', 'select tp.su(1)') r(x text));
select id rc from t_ids where k = 'c' \gset
begin; set local role authenticated; select eq(reg('t-v4', 0.10, :'rc'), 'ok', 'true'); reset role;
select bg(format('select reg(''t-v5'', 0.11, %L)', :'rc'));
commit;
select eq(j, 'error', 'STALE_CURRENT') from dbl.dblink_get_result('b') r(j jsonb);
select from dbl.dblink_get_result('b') r(j jsonb);
select eq(n('select count(*) from image_price_book where size = ''1536x1920'' and retired_at is null'), 'n', '1');
select id rw from image_price_book where retired_at is null and size = '1536x1920' \gset
begin; select from image_price_book where id = :'rw' for share;
select bg(format('select owner_image_price_retire(%L, ''[TEST] wait'')', :'rw'));
commit;
select eq(j, 'ok', 'true') from dbl.dblink_get_result('b') r(j jsonb);
select dbl.dblink_disconnect('b');

-- 정리·롤백(이 마이그레이션 객체만)
drop schema dbl cascade; select set_config('request.jwt.claim.sub', '', false);
set session_replication_role = replica; delete from image_price_book; reset session_replication_role;
delete from audit_logs where action like 'image_cost.price_%';
delete from auth.users where id in (select u(n) from generate_series(1, 3) n);
drop schema tp cascade; reset search_path;
drop function public.owner_image_price_register(text, text, text, text, text, numeric, text, text, date, text, uuid),
  public.owner_image_price_retire(uuid, text), public.owner_image_price_list(boolean),
  private.imgcost_price_register(text, text, text, text, text, numeric, text, text, date, text, uuid),
  private.imgcost_price_retire(uuid, text), private.imgcost_price_list(boolean),
  private.imgcost_price_row(public.image_price_book);
\echo 'image_price_admin_test PASSED'
