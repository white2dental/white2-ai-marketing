-- 이미지 단가 owner RPC 시험(가상 값). 이후 기존 회귀도 신규 RPC 설치 상태로 실행
create schema tp; set search_path = tp, public; create schema dbl; create extension dblink schema dbl;
create function tp.fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function tp.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if; return j; end $$;
create function tp.n(q text) returns jsonb language plpgsql as $$ declare c bigint; begin execute q into c; return jsonb_build_object('n', c);
end $$;
create function tp.u(n bigint) returns uuid language sql as $$ select ('00000000-0000-0000-0000-00000000a00' || n)::uuid $$;
create function tp.ev(sz text) returns jsonb language sql as $$ select jsonb_build_object('sku', jsonb_build_object('provider', 'runway',
  'model', 'gpt_image_2_6_flare', 'resolution', '1K', 'aspect_ratio', a, 'size', sz, 'quality', 'high', 'output_format', 'png',
  'reference_images', 0, 'output_count', 1), 'credits', c, 'usd_per_credit', 0.01, 'usd_per_image', usd)
  from (values ('1536x1920', '4:5', 8, 0.08), ('1088x1920', '9:16', 5, 0.05)) x(s, a, c, usd) where s = sz $$;
create function tp.reg(v text, rep uuid default null, sz text default '1536x1920') returns jsonb language sql as $$
  select owner_image_price_register(sz, v,
    'https://docs.dev.runwayml.com/guides/pricing/#gpt-image-26-flare-and-sunburst', current_date, ev(sz), rep) $$;
create function tp.pid(j jsonb) returns uuid language sql as $$ select (eq(j, 'ok', 'true') #>> '{price,id}')::uuid $$;
create function tp.cur(sz text) returns jsonb language sql as $$ select n(format('select count(*) from image_price_book where size = %L
  and retired_at is null', sz)) $$;
create function tp.fp() returns text language sql as $$ select md5(string_agg(oid::regprocedure::text || coalesce(proacl::text, '')
  || prosecdef || md5(prosrc), '|' order by oid::regprocedure::text)) from pg_proc where proname ~ '^(owner_image_price|imgprice)_' $$;
create function tp.rs(k text, sz text) returns jsonb language sql as $$ with c as (insert into contents (content_type, title)
  values ('image', '[TEST-PA]') returning id) select svc_image_reserve(k, id, 'runway', 'gpt_image_2_6_flare', sz, 'high', 1) from c $$;
-- 2세션: 상대가 잠금 대기할 때까지 확인, 결과는 정확히 1행
create function tp.bg(q text) returns void language plpgsql as $$ begin perform dbl.dblink_send_query('b', q);
  for i in 1..100 loop perform pg_sleep(.05), pg_stat_clear_snapshot();
    if exists (select from pg_stat_activity where wait_event_type = 'Lock' and query = q) then return; end if;
  end loop; raise exception 'FAIL wait %', q; end $$;
create function tp.res() returns jsonb language plpgsql as $$ declare a jsonb[] := array(select j from dbl.dblink_get_result('b') r(j jsonb));
begin if cardinality(a) <> 1 then raise exception 'FAIL result rows: %', a; end if;
  perform from dbl.dblink_get_result('b') r(j jsonb); return a[1]; end $$;
insert into auth.users (id) select u(n) from generate_series(1, 3) n;
insert into admin_users (user_id, email, role) select u(n), n || '@img.test', r::admin_role
  from unnest('{owner,admin,editor}'::text[]) with ordinality x(r, n);
create temp table t_before as select value v from system_settings where key = 'image.cost_guard';
grant usage on schema tp to authenticated; grant execute on all functions in schema tp to authenticated;

-- 0) 권한·단가 빈 상태
select eq(jsonb_build_object('g', string_agg(g || ':' || oid::regprocedure::text || prosecdef, ',' order by oid::regprocedure::text)), 'g',
  'authenticated:owner_image_price_list(boolean)false,authenticated:owner_image_price_register(text,text,text,date,jsonb,uuid)false,'
  'authenticated:owner_image_price_retire(uuid,text)false,authenticated:private.imgprice_list(boolean)true,'
  'authenticated:private.imgprice_register(text,text,text,date,jsonb,uuid)true,authenticated:private.imgprice_retire(uuid,text)true')
  from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g
 where proname ~ '^(owner_image_price|imgprice)_' and has_function_privilege(g, oid, 'execute');
select eq(n('select count(*) from pg_proc where proname ~ ''^(owner_image_price|imgprice)_'''), 'n', '7'),
  eq(n('select count(*) from image_price_book'), 'n', '0');

-- 1) 비로그인·editor·admin·직접 접근 거부
set role authenticated;
select set_config('request.jwt.claim.sub', u(n)::text, false), fails('select reg(''v1'')', '42501'), fails('select owner_image_price_list()', '42501') from generate_series(2, 3) n;
select set_config('request.jwt.claim.sub', '', false), fails('select reg(''v1'')', '42501');
select set_config('request.jwt.claim.sub', u(1)::text, false), fails('select * from image_price_book', '42501'), fails('select private.imgprice_row(null)', '42501');

-- 2) 허용 SKU·문서·가격·증빙·확인일(i 번째 인자 교체 → 22023)
select fails(format('select owner_image_price_register(%s)', array_to_string(a[:i - 1] || v || a[i + 1:], ',')), '22023')
  from (select array['''1536x1920''', '''v1''', '''https://docs.dev.runwayml.com/guides/pricing/''', 'current_date',
    'ev(''1536x1920'')'] a) a, (values (1, '''1024x1024'''), (1, '''1088x1920'''), (2, '''v 1'''),
    (3, '''https://docs.dev.runwayml.com/guides/models/'''), (4, 'current_date - 40'), (5, 'null'),
    (5, 'ev(''1536x1920'') || ''{"usd_per_image":0.09}'''), (5, 'jsonb_set(ev(''1536x1920''), ''{sku,quality}'', ''"medium"'')')) x(i, v);

-- 3) 2세션 경쟁
reset role;
select dbl.dblink_connect('b', 'dbname=' || current_database()), dbl.dblink_exec('b', format(
  'set search_path = tp, public; set statement_timeout = 9000; set role authenticated; set request.jwt.claim.sub = %L', u(1)));
-- 3a) 빈 SKU 동시 최초 등록 → 패자 CURRENT_PRICE_EXISTS, 유효 1행
begin; set local role authenticated;
select pid(reg('r-v1')) a \gset
reset role; select bg('select reg(''r-v2'')'); commit;
select eq(eq(res(), 'error', 'CURRENT_PRICE_EXISTS'), 'current_id', :'a'), eq(cur('1536x1920'), 'n', '1');
-- 3b) 같은 현재 id 동시 교체 → 승자 1건, 패자 STALE_CURRENT, 유효 1행
begin; set local role authenticated;
select pid(eq(reg('r-v2', :'a'), 'superseded', :'a')) c \gset
reset role; select bg(format('select reg(''r-v3'', %L)', :'a')); commit;
select eq(eq(res(), 'error', 'STALE_CURRENT'), 'current_id', :'c'), eq(cur('1536x1920'), 'n', '1');

-- 4) 등록·중복·교체·조회·폐기
set role authenticated;
select pid(reg('n-v1', null, '1088x1920')) b \gset
select eq(reg('r-v1', :'c'), 'error', 'DUPLICATE_VERSION'), eq(reg('r-v3'), 'error', 'CURRENT_PRICE_EXISTS'),
  eq(reg('r-v3', gen_random_uuid()), 'error', 'STALE_CURRENT'), eq(reg('r-v3', :'b'), 'error', 'STALE_CURRENT');
select pid(eq(reg('r-v3', :'c'), 'superseded', :'c')) e \gset
select eq(n('select jsonb_array_length(owner_image_price_list())'), 'n', '2');
-- 전체 4행 모두 감사 증빙 존재(NULL 은 false)·SKU 일치·크레딧×환산 = 단가
select eq(eq(jsonb_build_object('ok', bool_and(coalesce(p -> 'evidence' = ev(p ->> 'size') and p ->> 'model_code' = p #>> '{evidence,sku,model}'
    and (p #>> '{evidence,credits}')::numeric * .01 = (p #>> '{price,per_image}')::numeric, false)), 'n', count(*)), 'ok', 'true'), 'n', '4')
  from jsonb_array_elements(owner_image_price_list(true)) p;
select fails(format('select owner_image_price_retire(%L, ''x'')', :'b'), '22023'), eq(owner_image_price_retire(:'b', '[TEST] 폐기'), 'price,retire_reason', '[TEST] 폐기'),
  eq(owner_image_price_retire(:'b', '[TEST] 폐기'), 'error', 'ALREADY_RETIRED');
select pid(reg('n-v2', null, '1088x1920')) f \gset
select fails(format('update image_price_book set retire_reason = ''x'' where id = %L', :'b'), '42501');
reset role;

-- 5) 실제 svc_image_reserve 대 폐기
update system_settings set value = value || '{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":2000,"daily_krw":9000,"monthly_krw":9000}'
 where key = 'image.cost_guard';
-- 5a) 예약 선행(0.08×1400=112) → 폐기 대기 후 성공, dispatch PRICING_CHANGED
begin;
select (eq(eq(rs('test-key-pa1', '1536x1920'), 'state,max_krw', '112.00'), 'ok', 'true') #>> '{state,reservation_id}') r1 \gset
select bg(format('select owner_image_price_retire(%L, ''[TEST] race'')', :'e')); commit;
select eq(res(), 'ok', 'true'), eq(cur('1536x1920'), 'n', '0'), eq(svc_image_dispatch(:'r1', 'test-key-pa1'), 'error', 'PRICING_CHANGED');
-- 5b) 폐기 선행 → 예약 대기 후 PRICE_NOT_CONFIGURED, 0행
select dbl.dblink_exec('b', 'reset role');
begin; set local role authenticated;
select eq(owner_image_price_retire(:'f', '[TEST] race'), 'ok', 'true');
reset role; select bg('select rs(''test-key-pa2'', ''1088x1920'')'); commit;
select eq(res(), 'error', 'PRICE_NOT_CONFIGURED'), eq(cur('1088x1920'), 'n', '0'),
  eq(n('select count(*) from image_cost_reservations where request_key = ''test-key-pa2'''), 'n', '0');
select dbl.dblink_disconnect('b');

-- 감사 건수(actor = owner)
select eq(n(format('select count(*) from audit_logs where action = %L and actor_user_id = %L', a, u(1))), 'n', c)
  from (values ('image_cost.price_register', '5'), ('image_cost.price_register_denied', '6'), ('image_cost.price_retire', '3')) x(a, c);

-- 정리
drop schema dbl cascade;
set session_replication_role = replica;
delete from image_cost_reservations where request_key like 'test-key-pa%'; delete from image_price_book;
reset session_replication_role;
delete from contents where title = '[TEST-PA]';
update system_settings s set value = t.v from t_before t where s.key = 'image.cost_guard';
delete from audit_logs where action like 'image_cost.%';

-- 6) 롤백·재적용 지문
create temp table t_fp as select fp() v;
\ir rollback/20261218000100_image_price_admin_rollback.sql
select eq(n('select count(*) from pg_proc where proname ~ ''^(owner_image_price|imgprice)_'''), 'n', '0');
\ir ../migrations/20261218000100_image_price_admin.sql
select eq(jsonb_build_object('same', fp() = v), 'same', 'true') from t_fp;
drop schema tp cascade; reset search_path;
\echo 'image_price_admin_test PASSED'
