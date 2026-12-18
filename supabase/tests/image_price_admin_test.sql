-- 이미지 단가 owner RPC 시험(가상 사용자·값, seed 아님). 끝에 롤백·재적용 → 이후 기존 이미지 비용 회귀 시험은 신규 RPC 설치 상태로 실행
create schema tp; set search_path = tp, public;
create function tp.fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function tp.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if; return j; end $$;
create function tp.u(n bigint) returns uuid language sql as $$ select ('00000000-0000-0000-0000-00000000a00' || n)::uuid $$;
create function tp.su(n int) returns void language sql as $$ select set_config('request.jwt.claim.sub', u(n)::text, false) $$;
-- 시험 쪽 기대 증빙(공식 가격표 값을 독립 기재)
create function tp.ev(sz text) returns jsonb language sql as $$ select jsonb_build_object('sku', jsonb_build_object('provider', 'runway',
  'model', 'gpt_image_2_6_flare', 'resolution', '1K', 'aspect_ratio', a, 'size', sz, 'quality', 'high', 'output_format', 'png',
  'reference_images', 0, 'output_count', 1), 'credits', c, 'usd_per_credit', 0.01, 'usd_per_image', usd)
  from (values ('1536x1920', '4:5', 8, 0.08), ('1088x1920', '9:16', 5, 0.05)) x(s, a, c, usd) where s = sz $$;
create function tp.reg(v text, rep uuid default null, sz text default '1536x1920') returns jsonb language sql as $$
  select owner_image_price_register('runway', 'gpt_image_2_6_flare', sz, 'high', 'USD', (ev(sz) ->> 'usd_per_image')::numeric, v,
    'https://docs.dev.runwayml.com/guides/pricing/#gpt-image-26-flare-and-sunburst', current_date, ev(sz), rep) $$;
create function tp.pid(j jsonb) returns uuid language sql as $$ select (j #>> '{price,id}')::uuid $$;
create function tp.n(q text) returns jsonb language plpgsql as $$ declare c bigint; begin execute q into c;
  return jsonb_build_object('n', c); end $$;
create function tp.cur(sz text) returns jsonb language sql as $$ select n(format(
  'select count(*) from image_price_book where size = %L and retired_at is null', sz)) $$;
create function tp.fp() returns text language sql as $$ select md5(string_agg(oid::regprocedure::text || coalesce(proacl::text, '')
  || prosecdef || md5(prosrc), '|' order by oid::regprocedure::text)) from pg_proc where proname ~ '^(owner_image_price_|imgprice_)' $$;
insert into auth.users (id) select u(n) from generate_series(1, 3) n;
insert into admin_users (user_id, email, role) select u(n), n || '@img.test', r::admin_role
  from unnest('{owner,admin,editor}'::text[]) with ordinality x(r, n);
create temp table t_before as select value v, (select count(*) from setting_history where setting_key = key) h
  from system_settings where key = 'image.cost_guard';
grant usage on schema tp to authenticated; grant execute on all functions in schema tp to authenticated;

-- 0) 권한(스키마·시그니처)·단가 빈 상태
select eq(jsonb_build_object('g', string_agg(g || ':' || oid::regprocedure::text || prosecdef, ',' order by oid::regprocedure::text)), 'g',
  'authenticated:owner_image_price_list(boolean)false,'
  'authenticated:owner_image_price_register(text,text,text,text,text,numeric,text,text,date,jsonb,uuid)false,'
  'authenticated:owner_image_price_retire(uuid,text)false,authenticated:private.imgprice_list(boolean)true,'
  'authenticated:private.imgprice_register(text,text,text,text,text,numeric,text,text,date,jsonb,uuid)true,'
  'authenticated:private.imgprice_retire(uuid,text)true')
  from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g
 where proname ~ '^(owner_image_price_|imgprice_)' and has_function_privilege(g, oid, 'execute');
select eq(n('select count(*) from pg_proc where proname ~ ''^(owner_image_price_|imgprice_)'''), 'n', '8'),
  eq(n('select count(*) from image_price_book'), 'n', '0');

-- 1) 비로그인·editor·admin 거부, 직접 접근 거부
set role authenticated;
select su(n), fails('select reg(''v1'')', '42501'), fails('select owner_image_price_list()', '42501') from generate_series(2, 3) n;
select set_config('request.jwt.claim.sub', '', false), fails('select reg(''v1'')', '42501');
select su(1), fails('select * from image_price_book', '42501'), fails('select private.imgprice_row(null)', '42501'),
  fails('select private.imgprice_expected(''1536x1920'')', '42501');

-- 2) 허용 SKU 2종·문서 경로·가격·증빙 대조(i 번째 인자 교체 → 모두 22023)
select fails(format('select owner_image_price_register(%s)', array_to_string(a[:i - 1] || v || a[i + 1:], ',')), '22023')
  from (select array['''runway''', '''gpt_image_2_6_flare''', '''1536x1920''', '''high''', '''USD''', '0.08', '''v1''',
    '''https://docs.dev.runwayml.com/guides/pricing/''', 'current_date', 'ev(''1536x1920'')'] a) a,
  (values (1, '''openai'''), (2, '''gpt_image_2_6_sunburst'''), (3, '''1024x1024'''), (3, '''1088x1920'''), (4, '''medium'''),
    (5, '''KRW'''), (6, '0.09'), (6, '0.05'), (6, '0.079'), (6, '''NaN'''), (7, '''v 1'''),
    (8, '''https://docs.dev.runwayml.com/'''), (8, '''https://docs.dev.runwayml.com/guides/models/'''),
    (8, '''https://docs.dev.runwayml.com/guides/pricing/x'''), (8, '''http://docs.dev.runwayml.com/guides/pricing/'''),
    (9, 'current_date + 1'), (9, 'current_date - 40'), (10, 'null'), (10, '''{}'''), (10, 'ev(''1088x1920'')'),
    (10, 'ev(''1536x1920'') || ''{"credits":9}'''), (10, 'ev(''1536x1920'') || ''{"usd_per_credit":0.011}'''),
    (10, 'ev(''1536x1920'') - ''usd_per_image'''), (10, 'ev(''1536x1920'') || ''{"note":"x"}'''),
    (10, 'jsonb_set(ev(''1536x1920''), ''{sku,reference_images}'', ''1'')'),
    (10, 'jsonb_set(ev(''1536x1920''), ''{sku,output_format}'', ''"jpeg"'')')) x(i, v);
-- 정상 인자(0.080·#없는 경로)는 통과하는지 같은 경로로 확인 후 되돌림
begin; select eq(owner_image_price_register('runway', 'gpt_image_2_6_flare', '1536x1920', 'high', 'USD', 0.080, 'v1',
  'https://docs.dev.runwayml.com/guides/pricing/', current_date, ev('1536x1920')), 'price,price,per_image', '0.08'); rollback;

-- 3) 2세션 준비
reset role;
create schema dbl; create extension dblink schema dbl;
create function tp.bg(q text) returns void language plpgsql as $$ begin perform dbl.dblink_send_query('b', q);
  for i in 1..100 loop perform pg_sleep(.05), pg_stat_clear_snapshot();
    if exists (select from pg_stat_activity where wait_event_type = 'Lock' and query = q) then return; end if;
  end loop; raise exception 'FAIL wait %', q; end $$;
-- 결과는 정확히 1행이어야 함(0행·다행이면 실패)
create function tp.res() returns jsonb language plpgsql as $$ declare a jsonb[]; begin
  select array_agg(j) into a from dbl.dblink_get_result('b') r(j jsonb);
  if cardinality(coalesce(a, '{}')) <> 1 then raise exception 'FAIL result rows: %', a; end if;
  perform from dbl.dblink_get_result('b') r(j jsonb); return a[1]; end $$;
select dbl.dblink_connect('b', 'dbname=' || current_database()),
  dbl.dblink_exec('b', 'set search_path = tp, public; set statement_timeout = 9000; set role authenticated'),
  (select x from dbl.dblink('b', 'select tp.su(1)') r(x text));
create temp table t_ids (k text primary key, id uuid); grant all on t_ids to authenticated;
grant execute on all functions in schema tp to authenticated;

-- 3a) 빈 SKU 동시 최초 등록 → 승자 1, 패자 대기 후 CURRENT_PRICE_EXISTS, 유효 1행
begin; set local role authenticated;
insert into t_ids select 'a', pid(eq(reg('r-v1'), 'ok', 'true'));
reset role;
select bg('select reg(''r-v2'')');
commit;
select eq(eq(res(), 'error', 'CURRENT_PRICE_EXISTS'), 'current_id', id::text) from t_ids where k = 'a';
select eq(cur('1536x1920'), 'n', '1'), eq(n('select count(*) from image_price_book where price_version = ''r-v2'''), 'n', '0');

-- 4) 등록·중복·교체·조회·폐기
set role authenticated;
insert into t_ids select 'b', pid(eq(reg('n-v1', null, '1088x1920'), 'price,price,per_image', '0.05'));
select eq(reg('r-v1'), 'error', 'DUPLICATE_VERSION'), eq(reg('r-v3'), 'error', 'CURRENT_PRICE_EXISTS'),
  eq(reg('r-v3', gen_random_uuid()), 'error', 'STALE_CURRENT'), eq(reg('r-v3', id), 'error', 'STALE_CURRENT') from t_ids where k = 'b';
insert into t_ids select 'c', pid(eq(reg('r-v3', id), 'superseded', id::text)) from t_ids where k = 'a';
select eq(reg('r-v1', id), 'error', 'DUPLICATE_VERSION') from t_ids where k = 'c';
select eq(n('select jsonb_array_length(owner_image_price_list())'), 'n', '2'),
  eq(n('select jsonb_array_length(owner_image_price_list(true))'), 'n', '3');
-- 증빙(감사 기록) ↔ 등록 행 대조: SKU·크레딧×환산 = 단가
select eq(jsonb_build_object('ok', bool_and(p -> 'evidence' = ev(p ->> 'size') and p #> '{evidence,sku,size}' = p -> 'size'
    and (p #>> '{evidence,credits}')::numeric * (p #>> '{evidence,usd_per_credit}')::numeric = (p #>> '{price,per_image}')::numeric
    and p ->> 'model_code' = p #>> '{evidence,sku,model}' and p ->> 'quality' = p #>> '{evidence,sku,quality}'), 'n', count(*)),
  'ok', 'true') from jsonb_array_elements(owner_image_price_list(true)) p;
select fails(format('select owner_image_price_retire(%L, ''x'')', id), '22023'),
  fails(format('select owner_image_price_retire(%L, ''test retire'')', gen_random_uuid()), 'P0002'),
  eq(owner_image_price_retire(id, '[TEST] 폐기'), 'price,retire_reason', '[TEST] 폐기'),
  eq(owner_image_price_retire(id, '[TEST] 폐기'), 'error', 'ALREADY_RETIRED')
  from t_ids where k = 'b';
insert into t_ids select 'd', pid(eq(reg('n-v2', null, '1088x1920'), 'ok', 'true'));

-- 4b) 동시 교체 → 패자 STALE_CURRENT
reset role; select id rc from t_ids where k = 'c' \gset
begin; set local role authenticated;
insert into t_ids select 'e', pid(eq(reg('r-v4', :'rc'), 'ok', 'true'));
reset role;
select bg(format('select reg(''r-v5'', %L)', :'rc'));
commit;
select eq(res(), 'error', 'STALE_CURRENT'), eq(cur('1536x1920'), 'n', '1');

-- 불변·설정 미변경(OFF/0)·기존 update_setting 권한·검증
select fails(format('update image_price_book set retire_reason = ''x'' where id = %L', id), '42501') from t_ids where k = 'b';
select eq(jsonb_build_object('same', t.v = s.value and t.h = (select count(*) from setting_history where setting_key = s.key)), 'same', 'true')
  from system_settings s, t_before t where s.key = 'image.cost_guard';
set role authenticated;
select su(n), fails(format('select update_setting(%L, %L, %s)', key, value || x::jsonb, version), c)
  from system_settings, (values (3, '{}', '42501'), (1, '{"daily_krw":-1}', '22023')) v(n, x, c) where key = 'image.cost_guard';
reset role;

-- 5) 실제 예약 RPC(svc_image_reserve) 대 폐기. 시험 설정은 끝에 원복
update system_settings set value = value || '{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":2000,"daily_krw":9000,"monthly_krw":9000}'
 where key = 'image.cost_guard';
create function tp.c() returns uuid language sql as $$ insert into contents (content_type, title) values ('image', '[TEST-PA]') returning id $$;
create function tp.rs(k text, sz text) returns jsonb language sql as $$
  select svc_image_reserve(k, c(), 'runway', 'gpt_image_2_6_flare', sz, 'high', 1) $$;
-- 5a) 예약 선행: 등록 단가로 1K high PNG 참조0 출력1 예약(0.08×1400=112), 폐기는 대기 후 성공, dispatch 는 PRICING_CHANGED
select id rw from t_ids where k = 'e' \gset
begin;
select (eq(eq(rs('test-key-pa1', '1536x1920'), 'state,max_krw', '112.00'), 'ok', 'true') #>> '{state,reservation_id}') r1 \gset
select bg(format('select owner_image_price_retire(%L, ''[TEST] race'')', :'rw'));
commit;
select eq(res(), 'ok', 'true'), eq(cur('1536x1920'), 'n', '0'),
  eq(svc_image_dispatch(:'r1', 'test-key-pa1'), 'error', 'PRICING_CHANGED');
-- 5b) 폐기 선행: 예약은 대기 후 PRICE_NOT_CONFIGURED, 예약 0행
select dbl.dblink_exec('b', 'reset role'), id rd from t_ids where k = 'd' \gset
begin; set local role authenticated;
select eq(owner_image_price_retire(:'rd', '[TEST] race'), 'ok', 'true');
reset role;
select bg('select rs(''test-key-pa2'', ''1088x1920'')');
commit;
select eq(res(), 'error', 'PRICE_NOT_CONFIGURED'), eq(cur('1088x1920'), 'n', '0'),
  eq(n('select count(*) from image_cost_reservations where request_key = ''test-key-pa2'''), 'n', '0');
select dbl.dblink_disconnect('b');

-- 감사(actor = owner) 건수
select eq(n(format('select count(*) from audit_logs where action = %L and actor_user_id = %L', a, u(1))), 'n', c)
  from (values ('image_cost.price_register', '5'), ('image_cost.price_register_denied', '7'), ('image_cost.price_retire', '3')) x(a, c);

-- 정리(시험 데이터·설정 원복)
drop schema dbl cascade; select set_config('request.jwt.claim.sub', '', false);
set session_replication_role = replica;
delete from image_cost_reservations where request_key like 'test-key-pa%'; delete from image_price_book;
reset session_replication_role;
delete from contents where title = '[TEST-PA]';
update system_settings s set value = t.v from t_before t where s.key = 'image.cost_guard';
delete from audit_logs where action like 'image_cost.%';
delete from auth.users where id in (select u(n) from generate_series(1, 3) n);

-- 6) 롤백·재적용 지문(재적용 후 신규 RPC 설치 상태 유지)
create temp table t_fp as select fp() v;
\ir rollback/20261218000100_image_price_admin_rollback.sql
select eq(n('select count(*) from pg_proc where proname ~ ''^(owner_image_price_|imgprice_)'''), 'n', '0');
\ir ../migrations/20261218000100_image_price_admin.sql
select eq(jsonb_build_object('same', fp() = v), 'same', 'true') from t_fp;
drop schema tp cascade; reset search_path;
\echo 'image_price_admin_test PASSED'
