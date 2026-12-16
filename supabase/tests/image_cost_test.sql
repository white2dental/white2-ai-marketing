-- 이미지 비용 가드 분할 1 시험(로컬 전용). 단가는 가상 값.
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

-- 0) 설정 행 존재·OFF·한도 0, RLS·트리거 활성, 직접 권한·함수 실행 없음(service_role 포함), 단가 미등록
do $$ declare
  v jsonb := (select value from public.system_settings where key = 'image.cost_guard');
  t regclass[] := '{public.image_price_book,public.image_cost_reservations}'; r text[] := '{service_role,authenticated,anon}';
begin
  if v is null or v -> 'enabled' is distinct from 'false' or v -> 'emergency_stop' is distinct from 'false'
     or exists (select 1 from unnest('{usd_krw_rate,per_call_max_krw,daily_krw,monthly_krw}'::text[]) k where v -> k is distinct from '0')
     or (select count(*) from pg_class where relrowsecurity and oid = any (t)) <> 2
     or (select count(*) from pg_trigger where tgenabled = 'O' and (tgrelid, tgname) in (('public.system_settings'::regclass,
          'system_settings_imgcost_validate'), (t[1], 'image_price_book_immutable'), (t[2], 'image_cost_reservations_guard'))) <> 3
     or exists (select 1 from unnest(r) g, unnest(t) x where has_table_privilege(g, x, 'insert,update,delete,select'))
     or exists (select 1 from pg_proc p, unnest(r) g where p.proname like 'imgcost\_%' and has_function_privilege(g, p.oid, 'execute'))
     or exists (select 1 from public.image_price_book) then
    raise exception 'FAIL base state';
  end if;
  raise notice 'ok: base state';
end $$;

-- q 가 sqlstate st 로 실패해야 한다
create function pg_temp.fails(q text, st text) returns void language plpgsql as $$
begin
  execute q;
  raise exception 'FAIL expected %: %', st, q;
exception when others then
  if sqlstate <> st then raise; end if;
  raise notice 'ok: rejected (%)', st;
end $$;

-- 1) 설정 검증: 음수·알 수 없는 키·형식·정수 아님 거부
select pg_temp.fails(format('update public.system_settings set value = %L where key = ''image.cost_guard''', value || x::jsonb), '22023')
  from public.system_settings, unnest(array['{"daily_krw":-1}', '{"surprise":1}', '{"enabled":"yes"}', '{"daily_krw":"1"}']) x
 where key = 'image.cost_guard';

-- 2) 단가표·예약 원장 보호 (끝에 되돌림)
create function pg_temp.price(q text, pr text, url text default 'https://x.invalid/p') returns text language sql as $$
  select format('insert into public.image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url,
    source_checked_on, registered_by) values (''fake_img'', ''m'', ''1024x1024'', %L, ''USD'', %L, %L, %L, current_date, gen_random_uuid())
    returning id', q, pr, 'v-' || md5(pr || q), url);
$$;
-- 예약 행(price_id 행과 일치, ov 로 변조)
create function pg_temp.rsv(k text, c uuid, p uuid, ov text default '{}') returns text language sql as $$
  select format('insert into public.image_cost_reservations select * from jsonb_populate_record(null::public.image_cost_reservations, %L)
    returning id', jsonb_build_object('id', gen_random_uuid(), 'request_key', k, 'content_id', c, 'image_count', 1,
    'price_id', b.id, 'price_version', b.price_version, 'price_snapshot', b.price, 'max_krw', 700,
    'status', 'reserved', 'reserved_at', now(), 'expires_at', now() + interval '5 minutes') || ov::jsonb)
  from public.image_price_book b where b.id = p;
$$;
do $$
declare
  v_price uuid; v_content uuid; v_r uuid; u text; x text;
begin
  begin
    execute pg_temp.price('high', '{"per_image":0.5}') into v_price;
    perform pg_temp.fails('select private.imgcost_rollback_guard()', '55000'); -- 단가만 있어도 롤백 거부
    perform pg_temp.fails(pg_temp.price('low', '{"per_image":0}'), '23514');
    perform pg_temp.fails(pg_temp.price('low', '{"per_image":1}', 'http://x.invalid/p'), '23514');
    perform pg_temp.fails(pg_temp.price('high', '{"per_image":0.7}'), '23505');
    perform pg_temp.fails(format('update public.image_price_book set price = ''{"per_image":0.1}'' where id = %L', v_price), '42501');
    perform pg_temp.fails(format('delete from public.image_price_book where id = %L', v_price), '42501');

    insert into public.contents (content_type, title) values ('image', '[TEST] 이미지 가드 기초') returning id into v_content;
    -- 단가 참조·스냅샷 불일치, 음수·0 금액, reserved 의 확정 비용 거부
    foreach x in array array['{"price_version":"v1"}', '{"price_snapshot":{"per_image":0.1}}',
        '{"max_krw":-1}', '{"max_krw":0}', '{"actual_krw":1}'] loop
      perform pg_temp.fails(pg_temp.rsv('test-key-bad1', v_content, v_price, x), '23514');
    end loop;
    perform pg_temp.fails(pg_temp.rsv('test-key-0003', null, v_price, '{"status":"committed"}'), '55000');
    execute pg_temp.rsv('test-key-0001', v_content, v_price) into v_r;
    perform pg_temp.fails('select private.imgcost_rollback_guard()', '55000');
    u := format('update public.image_cost_reservations set %%s where id = %L', v_r);
    perform pg_temp.fails(pg_temp.rsv('test-key-0002', v_content, v_price), '23505');
    -- 'SET 절|기대 sqlstate'(빈 값 = 성공)
    foreach x in array array['max_krw = 1|42501', 'price_snapshot = ''{}''|42501', 'status = ''committed''|55000',
        'status = ''dispatched''|23514', 'status = ''dispatched'', dispatched_at = now()|', 'actual_krw = 5|23514',
        'dispatched_at = now() + interval ''1 minute''|42501', 'status = ''uncertain'', settled_at = now()|',
        'status = ''committed''|23514', 'status = ''committed'', actual_krw = 700|', 'actual_krw = 1|42501',
        'settled_at = now() + interval ''1 day''|42501', 'status = ''released''|42501'] loop
      if split_part(x, '|', 2) = '' then execute format(u, split_part(x, '|', 1));
      else perform pg_temp.fails(format(u, split_part(x, '|', 1)), split_part(x, '|', 2)); end if;
    end loop;
    perform pg_temp.fails(format('delete from public.image_cost_reservations where id = %L', v_r), '42501');
    delete from public.contents where id = v_content; -- 종결 행은 content_id null 처리만 허용
    update public.image_price_book set retired_at = now(), retired_by = gen_random_uuid(), retire_reason = 't' where id = v_price;
    perform pg_temp.fails(pg_temp.rsv('test-key-0004', null, v_price), '23514'); -- 폐기 단가
    raise exception 'T_UNDO';
  exception when raise_exception then
    if sqlerrm <> 'T_UNDO' then raise; end if;
  end;
  if exists (select 1 from public.image_cost_reservations) or exists (select 1 from public.image_price_book) then
    raise exception 'FAIL test rows left behind';
  end if;
end $$;

-- 3) 롤백은 이 마이그레이션 객체만 제거, 재적용 후 지문 일치
create temp table t_fp as select pg_temp.fp(true) as excl, pg_temp.fp(false) as fullv;
\ir rollback/20261216000100_image_cost_base_rollback.sql
do $$ begin
  if pg_temp.fp(false) <> (select excl from t_fp) then raise exception 'FAIL rollback scope'; end if;
  raise notice 'ok: rollback scope';
end $$;
\ir ../migrations/20261216000100_image_cost_base.sql
do $$ begin
  if pg_temp.fp(false) <> (select fullv from t_fp) then raise exception 'FAIL reapply'; end if;
  raise notice 'ok: reapply fingerprint';
end $$;
\echo 'image_cost_test PASSED'
