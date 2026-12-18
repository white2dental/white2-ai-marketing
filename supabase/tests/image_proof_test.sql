-- 예약 단가 증빙 조회 시험(가상 값, 전부 롤백)
begin;
create schema tp; set local search_path = tp, public;
create function tp.fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function tp.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if; return j; end $$;
create function tp.price(m text, cur text, v numeric, ver text) returns uuid language sql as $$
  insert into image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url, source_checked_on, registered_by)
  values ('fake_img', m, '1024x1024', 'high', cur, jsonb_build_object('per_image', v), ver, 'https://x.invalid/' || ver, '2026-12-01',
    gen_random_uuid()) returning id; $$;
create function tp.rs(k text, m text, n integer) returns uuid language sql as $$
  select (svc_image_reserve(k, c.id, 'fake_img', m, '1024x1024', 'high', n) #>> '{state,reservation_id}')::uuid
  from (select id from contents where title = '[TEST] proof ' || k) c; $$;
create function tp.pf(i uuid) returns jsonb language sql as $$
  select svc_image_reservation_price_proof(i, request_key) from image_cost_reservations where id = i; $$;
-- 트리거 우회 변조(무결성 깨진 원장 모사)
create function tp.tamper(q text) returns void language plpgsql as $$ begin set local session_replication_role = replica;
  execute q; set local session_replication_role = origin; end $$;
create temp table k(i uuid, tag text);

-- 0) 권한·고정 search_path·읽기 전용
select eq(jsonb_build_object('v', string_agg(g, ',' order by g) || '|' || min(p.provolatile) || p.prosecdef::text
  || array_to_string(p.proconfig, ';')), 'v', 'service_role|struesearch_path=""')
from pg_proc p, unnest('{public,anon,authenticated,service_role}'::text[]) g
where p.oid = 'public.svc_image_reservation_price_proof(uuid,text)'::regprocedure and has_function_privilege(g, p.oid, 'execute')
group by p.prosecdef, p.proconfig;

update system_settings set value = value || '{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":9000,"daily_krw":90000,"monthly_krw":90000}'
 where key = 'image.cost_guard';
insert into contents (content_type, title) select 'image', '[TEST] proof key-prf-0' || g from generate_series(1, 9) g;
select price('m', 'USD', 0.33, 'u1');
select price('mk', 'KRW', 333.3, 'k1');
insert into k values (rs('key-prf-01', 'm', 3), 'usd'), (rs('key-prf-02', 'mk', 2), 'krw'), (rs('key-prf-03', 'm', 2), 'com');

-- 1) 정확 ID+키: USD ceil(3*0.33*1400=1386), KRW ceil(2*333.3=666.6)
select eq(eq(eq(eq(eq(eq(pf(i), 'ok', 'true'), 'proof,max_krw', '1386.00'), 'proof,fx_usd_krw', '1400'),
  'proof,price,per_image', '0.33'), 'proof,price,source_url', 'https://x.invalid/u1'), 'proof,price_version', 'u1') from k where tag = 'usd';
select eq(eq(eq(eq(pf(i), 'proof,max_krw', '667.00'), 'proof,fx_usd_krw', null), 'proof,price,currency', 'KRW'),
  'proof,price_snapshot,per_image', '333.3') from k where tag = 'krw';
select eq(pf(i) - 'proof', 'ok', 'true') from k;

-- 2) 잘못된 키·없는 ID·null → P0002, anon/authenticated 거부, service_role 허용
select fails(format('select svc_image_reservation_price_proof(%L, ''key-prf-02'')', i), 'P0002') from k where tag = 'usd';
select fails('select svc_image_reservation_price_proof(gen_random_uuid(), ''key-prf-01'')', 'P0002'),
  fails('select svc_image_reservation_price_proof(null, null)', 'P0002');
grant usage on schema tp to anon, authenticated, service_role;
grant select on k to anon, authenticated, service_role;
grant execute on all functions in schema tp to anon, authenticated, service_role;
set local role anon;
select fails(format('select public.svc_image_reservation_price_proof(%L, ''key-prf-01'')', i), '42501') from k where tag = 'usd';
reset role; set local role authenticated;
select fails(format('select public.svc_image_reservation_price_proof(%L, ''key-prf-01'')', i), '42501') from k where tag = 'usd';
reset role; set local role service_role;
select eq(public.svc_image_reservation_price_proof(i, 'key-prf-01'), 'ok', 'true') from k where tag = 'usd';
reset role;

-- 3) 정산 금액: 같은 예약의 settle 감사(수량 1장) 대조. 2장분 924 등 다른 가능 금액·근거 누락은 실패
select svc_image_dispatch(i, 'key-prf-03') from k where tag = 'com';
select svc_image_settle(i, 'key-prf-03', 'committed', 1) from k where tag = 'com';
select eq(eq(eq(pf(i), 'proof,status', 'committed'), 'proof,actual_krw', '462.00'), 'proof,actual_images', '1') from k where tag = 'com';
do $$
declare x text; v uuid := (select i from k where tag = 'com');
  au text := format('where action = ''image_cost.settle'' and entity_id = %L', v);
begin
  foreach x in array array[
    'update image_cost_reservations set actual_krw = 924 where id = $1#AMOUNT_MISMATCH',
    'update image_cost_reservations set actual_krw = 461 where id = $1#AMOUNT_MISMATCH',
    'update audit_logs set details = details || ''{"actual_images":2}'' ' || au || '#AMOUNT_MISMATCH',
    'update audit_logs set details = details || ''{"actual_krw":924}'' ' || au || '#AMOUNT_MISMATCH',
    'update audit_logs set details = details || ''{"actual_images":3}'' ' || au || '#SETTLE_EVIDENCE_MISSING',
    'update audit_logs set details = details || ''{"actual_images":"1"}'' ' || au || '#SETTLE_EVIDENCE_MISSING',
    'update audit_logs set details = details - ''actual_krw'' ' || au || '#SETTLE_EVIDENCE_MISSING',
    'delete from audit_logs ' || au || '#SETTLE_EVIDENCE_MISSING',
    'insert into audit_logs (actor_type, action, entity_table, entity_id, details) select actor_type, action, entity_table, entity_id, details from audit_logs '
      || au || '#SETTLE_EVIDENCE_MISSING'] loop
    begin
      perform tamper(replace(split_part(x, '#', 1), '$1', quote_literal(v)));
      perform eq(eq(pf(v), 'error', split_part(x, '#', 2)), 'proof', null);
      raise exception using errcode = 'W2RB1';
    exception when sqlstate 'W2RB1' then null;
    end;
  end loop;
  perform eq(pf(v), 'ok', 'true');
end $$;

-- 4) 예약 이후 단가 폐기·교체 + 환율 변경 후에도 예약 당시 행·FX 로 증명, 새 예약은 새 단가
update image_price_book set retired_at = clock_timestamp(), retired_by = gen_random_uuid() where model_code = 'm';
select price('m', 'USD', 0.5, 'u2');
update system_settings set value = value || '{"usd_krw_rate":1500}' where key = 'image.cost_guard';
select eq(eq(eq(eq(pf(i), 'ok', 'true'), 'proof,price_version', 'u1'), 'proof,price,per_image', '0.33'), 'proof,fx_usd_krw', '1400') from k where tag = 'usd';
insert into k values (rs('key-prf-04', 'm', 1), 'new');
select eq(eq(eq(pf(i), 'proof,max_krw', '750.00'), 'proof,price_version', 'u2'), 'proof,fx_usd_krw', '1500') from k where tag = 'new';

-- 5) fail closed: 각 변조 후 해당 오류, 증빙 값 없음
do $$
declare x text; v uuid := (select i from k where tag = 'usd'); w uuid := (select i from k where tag = 'krw');
  au text := format('where action = ''image_cost.reserve'' and entity_id = %L', v);
begin
  foreach x in array array[
    'update image_cost_reservations set price_version = ''u2'' where id = $1#PRICE_VERSION_MISMATCH',
    'update image_cost_reservations set price_snapshot = ''{"per_image":0.5}'' where id = $1#PRICE_SNAPSHOT_MISMATCH',
    'update image_cost_reservations set price_id = (select id from image_price_book where price_version = ''u2'') where id = $1#PRICE_VERSION_MISMATCH',
    'update image_price_book set price = ''{"per_image":0.34}'' where price_version = ''u1''#PRICE_SNAPSHOT_MISMATCH',
    'update image_price_book set registered_at = now() + interval ''1 day'' where price_version = ''u1''#PRICE_NOT_EFFECTIVE',
    'update image_price_book set retired_at = (select reserved_at - interval ''1 second'' from image_cost_reservations where id = $1) where price_version = ''u1''#PRICE_RETIRED_BEFORE_RESERVATION',
    'update image_price_book set currency = ''KRW'' where price_version = ''u1''#AMOUNT_MISMATCH',
    'update image_cost_reservations set max_krw = 1387 where id = $1#AMOUNT_MISMATCH',
    'update image_cost_reservations set image_count = 2 where id = $1#AMOUNT_MISMATCH',
    'update audit_logs set details = details || ''{"fx":1500}'' ' || au || '#AMOUNT_MISMATCH',
    'update audit_logs set details = details || ''{"max_krw":1387}'' ' || au || '#AMOUNT_MISMATCH',
    'update audit_logs set details = details || ''{"fx":0}'' ' || au || '#FX_EVIDENCE_MISSING',
    'update audit_logs set details = details || ''{"fx":"1400"}'' ' || au || '#FX_EVIDENCE_MISSING',
    'update audit_logs set details = details - ''max_krw'' ' || au || '#FX_EVIDENCE_MISSING',
    'delete from audit_logs ' || au || '#FX_EVIDENCE_MISSING',
    'insert into audit_logs (actor_type, action, entity_table, entity_id, details) select actor_type, action, entity_table, entity_id, details from audit_logs '
      || au || '#FX_EVIDENCE_MISSING'] loop
    begin
      perform tamper(replace(split_part(x, '#', 1), '$1', quote_literal(v)));
      perform eq(eq(pf(v), 'error', split_part(x, '#', 2)), 'proof', null);
      raise exception using errcode = 'W2RB1';
    exception when sqlstate 'W2RB1' then null;
    end;
  end loop;
  perform eq(pf(v), 'ok', 'true');
  -- KRW 예약은 FX 불필요하나 감사 근거(max_krw)는 필수
  perform tamper(format('delete from audit_logs where action = ''image_cost.reserve'' and entity_id = %L', w));
  perform eq(pf(w), 'error', 'FX_EVIDENCE_MISSING');
end $$;

-- 6) 조회 전후 원장·감사 불변(쓰기 없음)
create temp table snap as select (select md5(string_agg(to_jsonb(r)::text, '' order by id)) from image_cost_reservations r) a,
  (select count(*) from audit_logs) b;
select pf(i) from k;
select eq(jsonb_build_object('s', (select md5(string_agg(to_jsonb(r)::text, '' order by id)) from image_cost_reservations r) = a
  and (select count(*) from audit_logs) = b), 's', 'true') from snap;
rollback;
\echo 'image_proof_test PASSED'
