-- 이미지 비용 가드 분할 1 시험(로컬 전용). 단가는 가상 값이며 실제 가격이 아니다.
\set ON_ERROR_STOP 1

-- 스키마 지문(p_excl: 이 마이그레이션 객체 제외)
create function pg_temp.fp(p_excl boolean) returns text language sql as $$
  select md5(string_agg(x, '|' order by x)) from (
    select 'f:' || p.oid::regprocedure::text || coalesce(p.proacl::text, '') x from pg_proc p
     where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
    union all select 't:' || relname || coalesce(relacl::text, '') || relrowsecurity from pg_class
     where relnamespace = 'public'::regnamespace and relkind in ('r', 'i')
    union all select 'g:' || tgname from pg_trigger where not tgisinternal
    union all select 'c:' || conname from pg_constraint where connamespace = 'public'::regnamespace
    union all select 's:' || key from public.system_settings
    union all select 'h:' || setting_key || version from public.setting_history) q
  where not p_excl or x !~ '(imgcost|image_price_book|image_cost_|image\.cost_guard)';
$$;

-- 0) 표 직접 접근 없음(service_role 포함), 함수 실행 불가, 단가 미등록, 기본 OFF
do $$ begin
  if exists (select 1 from unnest(array['service_role', 'authenticated', 'anon']) r, unnest(array['image_price_book', 'image_cost_reservations']) t
              where has_table_privilege(r, 'public.' || t, 'insert,update,delete,select'))
     or exists (select 1 from pg_proc p, unnest(array['service_role', 'authenticated', 'anon']) r
                 where p.proname like 'imgcost\_%' and has_function_privilege(r, p.oid, 'execute'))
     or exists (select 1 from public.image_price_book)
     or (select (value ->> 'enabled')::boolean or (value ->> 'monthly_krw')::numeric <> 0
           from public.system_settings where key = 'image.cost_guard') then
    raise exception 'FAIL permissions / seeded prices / default OFF';
  end if;
  raise notice 'ok: permissions + default OFF + no seeded prices';
end $$;

-- q 가 sqlstate st 로 실패해야 한다
create function pg_temp.fails(q text, st text) returns void language plpgsql as $$
begin
  execute q;
  raise exception 'FAIL expected % : %', st, q;
exception when others then
  if sqlstate <> st then raise; end if;
  raise notice 'ok: rejected (%)', st;
end $$;

-- 1) 설정 검증: 음수·알 수 없는 키·형식·정수 아님 거부
select pg_temp.fails(format('update public.system_settings set value = %L where key = ''image.cost_guard''', value || x::jsonb), '22023')
  from public.system_settings, unnest(array['{"daily_krw":-1}', '{"surprise":1}', '{"enabled":"yes"}', '{"max_calls_per_job":1.5}']) x
 where key = 'image.cost_guard';

-- 2) 단가표·예약 원장 보호 (끝에 되돌림)
create function pg_temp.price(q text, unit text, pr text, url text default 'https://example.invalid/p') returns text
language sql as $$
  select format('insert into public.image_price_book (provider, model_code, size, quality, billing_unit, currency, price,
    price_version, source_url, source_checked_on, registered_by) values (''fake_img'', ''m'', ''1024x1024'', %L, %L, ''USD'',
    %L, %L, %L, current_date, gen_random_uuid()) returning id', q, unit, pr, 'v-' || md5(pr || q), url);
$$;
create function pg_temp.rsv(k text, c uuid, p uuid, st text default 'reserved') returns text language sql as $$
  select format('insert into public.image_cost_reservations (request_key, content_id, call_seq, provider, model_code, size, quality,
    image_count, price_id, billing_unit, currency, price_version, price_snapshot, max_amount, max_krw, expires_at, status)
    values (%L, %L, 1, ''fake_img'', ''m'', ''1024x1024'', ''high'', 1, %L, ''per_image'', ''USD'', ''v1'', ''{"per_image":0.5}'',
    0.5, 700, now() + interval ''5 minutes'', %L) returning id', k, c, p, st);
$$;
do $$
declare
  v_price uuid; v_content uuid; v_r uuid; u text;
begin
  begin
    execute pg_temp.price('high', 'per_image', '{"per_image":0.5}') into v_price;
    perform pg_temp.fails(pg_temp.price('low', 'per_token', '{"per_image":0.5}'), '23514');
    perform pg_temp.fails(pg_temp.price('low', 'per_image', '{"per_image":0}'), '23514');
    perform pg_temp.fails(pg_temp.price('low', 'per_image', '{"per_image":1}', 'http://x.invalid/p'), '23514');
    perform pg_temp.fails(pg_temp.price('high', 'per_image', '{"per_image":0.7}'), '23505');
    perform pg_temp.fails(format('update public.image_price_book set price = ''{"per_image":0.1}'' where id = %L', v_price), '42501');
    perform pg_temp.fails(format('delete from public.image_price_book where id = %L', v_price), '42501');

    insert into public.contents (content_type, title) values ('image', '[TEST] 이미지 가드 기초') returning id into v_content;
    execute pg_temp.rsv('test-key-0001', v_content, v_price) into v_r;
    u := format('update public.image_cost_reservations set %%s where id = %L', v_r);
    perform pg_temp.fails(pg_temp.rsv('test-key-0002', v_content, v_price), '23505');
    perform pg_temp.fails(pg_temp.rsv('test-key-0003', null, v_price, 'committed'), '55000');
    perform pg_temp.fails(format(u, 'max_krw = 1'), '42501');
    perform pg_temp.fails(format(u, 'price_snapshot = ''{}'''), '42501');
    perform pg_temp.fails(format(u, 'status = ''committed'''), '55000');
    execute format(u, 'status = ''dispatched'', dispatched_at = now()');
    execute format(u, 'status = ''uncertain'', settled_at = now()');
    execute format(u, 'status = ''committed'', actual_krw = 700');
    perform pg_temp.fails(format(u, 'status = ''released'''), '55000');
    perform pg_temp.fails(format('delete from public.image_cost_reservations where id = %L', v_r), '42501');
    raise exception 'T_UNDO';
  exception when raise_exception then
    if sqlerrm <> 'T_UNDO' then raise; end if;
  end;
  if exists (select 1 from public.image_cost_reservations) or exists (select 1 from public.image_price_book) then
    raise exception 'FAIL test rows left behind';
  end if;
end $$;

-- 3) 롤백 → 이 마이그레이션 객체만 제거(지문) → 재적용 후 지문 일치
create temp table t_fp as select pg_temp.fp(true) as excl, pg_temp.fp(false) as fullv;
\ir ../rollback/20261216000100_image_cost_base_rollback.sql
do $$ begin
  if pg_temp.fp(false) <> (select excl from t_fp) then raise exception 'FAIL rollback must remove exactly the added objects'; end if;
  raise notice 'ok: rollback removed only image cost objects';
end $$;
\ir ../migrations/20261216000100_image_cost_base.sql
do $$ begin
  if pg_temp.fp(false) <> (select fullv from t_fp) then raise exception 'FAIL fingerprint differs after reapply'; end if;
  raise notice 'ok: rollback + reapply fingerprint matches';
end $$;
\echo 'image_cost_test PASSED'
