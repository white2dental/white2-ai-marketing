-- 이미지 단가 owner RPC 시험
create schema tp; set search_path = tp, public;
create function fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function eq(j jsonb, p text, w text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from w then raise exception 'FAIL % <> %: %', p, w, j; end if; return j; end $$;
create function n(q text, w text) returns jsonb language plpgsql as $$ declare c bigint; begin execute q into c;
  return eq(jsonb_build_object('n', c), 'n', w); end $$;
create function u(i int) returns uuid language sql as $$ select ('00000000-0000-0000-0000-00000000a00' || i)::uuid $$;
create function ev(s text default '1536x1920') returns jsonb language sql as $$ select format('{"sku":{"provider":"runway","model":"gpt_image_2_6_flare",
  "resolution":"1K","aspect_ratio":"%s","size":"%s","quality":"high","output_format":"png","reference_images":0,"output_count":1},
  "credits":%s,"usd_per_credit":0.01,"usd_per_image":%s}', a, s, c, d)::jsonb
  from (values ('1536x1920', '4:5', 8, 0.08), ('1088x1920', '9:16', 5, 0.05)) x(z, a, c, d) where z = s $$;
create function reg(v text, rep uuid default null, s text default '1536x1920') returns jsonb language sql as $$ select
  owner_image_price_register(s, v, 'https://docs.dev.runwayml.com/guides/pricing/#gpt-image-26-flare-and-sunburst', current_date, ev(s), rep) $$;
create function pid(j jsonb) returns uuid language sql as $$ select (eq(j, 'ok', 'true') #>> '{price,id}')::uuid $$;
create function cur(w text, s text default '1536x1920') returns jsonb language sql as $$
  select n(format('select count(*) from image_price_book where size = %L and retired_at is null', s), w) $$;
create function rs(k text, s text) returns jsonb language sql as $$ with c as (insert into contents (content_type, title)
  values ('image', '[T]') returning id) select svc_image_reserve(k, id, 'runway', 'gpt_image_2_6_flare', s, 'high', 1)
  || jsonb_build_object('cid', id) from c $$;
create function bg(q text) returns void language plpgsql as $$ begin perform dblink_send_query('b', q);
  for i in 1..100 loop perform pg_sleep(.05), pg_stat_clear_snapshot();
    if exists (select from pg_stat_activity where wait_event_type = 'Lock' and query = q) then return; end if;
  end loop; raise exception 'FAIL wait %', q; end $$;
create function res() returns jsonb language plpgsql as $$ declare a jsonb[] := array(select j from dblink_get_result('b') r(j jsonb));
begin if cardinality(a) <> 1 then raise exception 'FAIL rows: %', a; end if; perform from dblink_get_result('b') r(j jsonb); return a[1]; end $$;
insert into auth.users (id) select u(i) from generate_series(1, 3) i;
insert into admin_users (user_id, email, role) select u(i::int), i || '@img.test', r::admin_role
  from unnest('{owner,admin,editor}'::text[]) with ordinality x(r, i);
select value g from system_settings where key = 'image.cost_guard' \gset
grant usage on schema tp to authenticated; grant execute on all functions in schema tp to authenticated;
create extension dblink schema tp;

-- 0) 권한·빈 상태
select n($$select count(*) filter (where has_function_privilege(g, oid, 'execute') = (g = 'authenticated' and proname <> 'imgprice_row')
  and prosecdef = (pronamespace = 'private'::regnamespace and proname <> 'imgprice_row')) from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g
  where proname ~ '^(owner_image_price|imgprice)_'$$, '28'), n('select count(*) from image_price_book', '0');

-- 1) 거부
set role authenticated;
select set_config('request.jwt.claim.sub', u(i)::text, false), fails('select reg(''v1'')', '42501'), fails('select owner_image_price_list()', '42501'),
  fails('select owner_image_price_retire(null, null)', '42501') from generate_series(2, 3) i;
select set_config('request.jwt.claim.sub', '', false), fails('select reg(''v1'')', '42501');
select set_config('request.jwt.claim.sub', u(1)::text, false), fails('select * from image_price_book', '42501');

-- 2) i 번째 인자 오류
select fails(format('select owner_image_price_register(%s)', array_to_string(a[:i - 1] || v || a[i + 1:], ',')), '22023')
  from (select array['''1536x1920''', '''v1''', '''https://docs.dev.runwayml.com/guides/pricing/''', 'current_date',
    'ev()'] a) a, (values (1, '''1024x1024'''), (1, '''1088x1920'''), (2, '''v 1'''),
    (3, '''https://docs.dev.runwayml.com/guides/models/'''), (4, 'current_date - 40'), (5, 'null'),
    (5, 'ev() || ''{"usd_per_image":0.09}'''), (5, 'jsonb_set(ev(), ''{sku,quality}'', ''"medium"'')')) x(i, v);

-- 3) 2세션 경쟁: 빈 SKU 최초 등록, 같은 현재 id 교체
reset role;
select dblink_connect('b', 'dbname=' || current_database()), dblink_exec('b', format(
  'set search_path = tp, public; set statement_timeout = 9000; set role authenticated; set request.jwt.claim.sub = %L', u(1)));
begin; set local role authenticated;
select pid(reg('r-v1')) a \gset
reset role; select bg('select reg(''r-v2'')'); commit;
select eq(eq(res(), 'error', 'CURRENT_PRICE_EXISTS'), 'current_id', :'a'), cur('1');
begin; set local role authenticated;
select pid(eq(reg('r-v2', :'a'), 'superseded', :'a')) c \gset
reset role; select bg(format('select reg(''r-v3'', %L)', :'a')); commit;
select eq(eq(res(), 'error', 'STALE_CURRENT'), 'current_id', :'c'), cur('1');

-- 4) 등록·교체·폐기
set role authenticated;
select pid(reg('n-v1', null, '1088x1920')) b \gset
select eq(reg('r-v1', :'c'), 'error', 'DUPLICATE_VERSION'), eq(reg('r-v3'), 'error', 'CURRENT_PRICE_EXISTS'),
  eq(reg('r-v3', gen_random_uuid()), 'error', 'STALE_CURRENT');
select pid(eq(reg('r-v3', :'c'), 'superseded', :'c')) e \gset
select n('select jsonb_array_length(owner_image_price_list())', '2'), n('select jsonb_array_length(owner_image_price_list(true))', '4'),
  n($$select count(*) from jsonb_array_elements(owner_image_price_list(true)) p where p -> 'evidence' = ev(p ->> 'size')
    and (p #>> '{evidence,credits}')::numeric * .01 = (p #>> '{price,per_image}')::numeric$$, '4');
select fails(format('select owner_image_price_retire(%L, ''x'')', :'b'), '22023'), eq(owner_image_price_retire(:'b', '[TEST]'), 'price,retire_reason', '[TEST]'),
  eq(owner_image_price_retire(:'b', '[TEST]'), 'error', 'ALREADY_RETIRED');
select pid(reg('n-v2', null, '1088x1920')) f \gset
reset role;

-- 5) 예약 선행·폐기 선행
update system_settings set value = value || '{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":2000,"daily_krw":9000,"monthly_krw":9000}' where key = 'image.cost_guard';
begin;
select x #>> '{state,reservation_id}' r1, x ->> 'cid' k1 from eq(rs('tkey-pa1', '1536x1920'), 'state,max_krw', '112.00') x \gset
select bg(format('select owner_image_price_retire(%L, ''[TEST]'')', :'e')); commit;
select eq(res(), 'ok', 'true'), cur('0');
select dblink_exec('b', 'reset role');
begin; set local role authenticated;
select eq(owner_image_price_retire(:'f', '[TEST]'), 'ok', 'true');
reset role; select bg('select rs(''tkey-pa2'', ''1088x1920'')'); commit;
select eq(res(), 'error', 'PRICE_NOT_CONFIGURED') ->> 'cid' k2 \gset
select cur('0', '1088x1920'), n('select count(*) from image_cost_reservations where request_key = ''tkey-pa2''', '0');
select dblink_disconnect('b');

-- 정리: fixture 가 만든 정확한 id 만
set session_replication_role = replica;
delete from image_cost_reservations where id = :'r1';
delete from image_price_book where id in (:'a', :'b', :'c', :'e', :'f');
reset session_replication_role;
delete from contents where id in (:'k1', :'k2');
update system_settings set value = :'g' where key = 'image.cost_guard';
-- 감사: 대상 id+테이블+action+actor 일치 행만
with d as (delete from audit_logs where actor_user_id = u(1) and (entity_table, entity_id, action) in (select 'image_price_book', p,
  'image_cost.price_' || x from unnest(array[:'a', :'b', :'c', :'e', :'f']) p, unnest('{register,register_denied,retire}'::text[]) x union all
  values ('image_cost_reservations', :'r1', 'image_cost.reserve'), ('contents', :'k2', 'image_cost.reserve_denied')) returning action)
select eq(jsonb_build_object('s', string_agg(c::text, ',' order by action)), 's', '5,5,3,1,1') from (select action, count(*) c from d group by 1) g;
select n(format('select count(*) from audit_logs where actor_user_id = %L', u(1)), '0');
drop schema tp cascade; reset search_path;
\echo 'image_price_admin_test PASSED'
