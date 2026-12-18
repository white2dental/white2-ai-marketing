-- 예약 단가 증빙 조회 시험(가상 값). image_cost_rpc_test 전에 실행, 끝에 롤백
create schema t; set search_path = t, public;
grant usage on schema t to anon, authenticated, service_role;
create function t.fails(q text, st text) returns void language plpgsql as $$ begin execute q; raise exception 'FAIL %: %', st, q;
exception when others then if sqlstate <> st then raise; end if; end $$;
create function t.eq(j jsonb, p text, want text) returns jsonb language plpgsql as $$ begin
  if (j #>> string_to_array(p, ',')) is distinct from want then raise exception 'FAIL % <> %: %', p, want, j; end if; return j; end $$;
create function t.ev(i uuid) returns jsonb language sql as $$
  select svc_image_price_evidence(i, request_key) from image_cost_reservations where id = i $$;
-- 실패 응답은 정확히 {ok:false, error:<코드>} — evidence 키 자체가 없어야 한다
create function t.closed(j jsonb, code text) returns void language sql as $$
  select eq(eq(jsonb_build_object('k', (select string_agg(k, ',' order by k) from jsonb_object_keys(j) k)), 'k', 'error,ok')
    || j, 'error', code), eq(j, 'ok', 'false') $$;
create function t.fx(tb text, i uuid, q text) returns void language plpgsql as $$ begin set local session_replication_role = replica;
  execute format('update %I set %s where id = %L', tb, q, i); set local session_replication_role = origin; end $$;

-- 0) 권한: 실행은 service_role 의 svc 만, 표 직접 권한 없음
select eq(jsonb_build_object('g', string_agg(g || proname, ',' order by proname)), 'g', 'service_rolesvc_image_price_evidence')
  from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g
 where proname in ('svc_image_price_evidence', 'imgcost_evidence') and has_function_privilege(g, oid, 'execute');
select eq(jsonb_build_object('n', count(*)), 'n', '0') from unnest('{anon,authenticated,service_role}'::text[]) u,
  unnest('{image_cost_reservations,image_price_book}'::text[]) tb where has_table_privilege(u, 'public.' || tb, 'select,insert,update,delete');
select eq(jsonb_build_object('x', concat_ws(' ', prosecdef, provolatile, proconfig)), 'x', 't s {"search_path=\"\""}')
  from pg_proc p where p.oid = 'public.svc_image_price_evidence(uuid, text)'::regprocedure;

begin;
do $$
declare c uuid; p8 uuid; r uuid; r2 uuid; e jsonb; before jsonb; n bigint; x text; r0 image_cost_reservations; b0 image_price_book;
begin
  update system_settings set value = value || '{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":1000,"daily_krw":5000,"monthly_krw":9000}'
   where key = 'image.cost_guard';
  -- PR #11 대조 계약 형태(가상 공급사·가상 출처)
  insert into image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url, source_checked_on, registered_by)
  values ('fake_img', 'gpt_image_2_6_flare', '1536x1920', 'high', 'USD', '{"per_image":0.08}', 'v-test', 'https://x.invalid/p', '2026-12-17', gen_random_uuid()),
    ('fake_img', 'gpt_image_2_6_flare', '1088x1920', 'high', 'USD', '{"per_image":0.05}', 'v-test', 'https://x.invalid/p', '2026-12-17', gen_random_uuid());
  select id into p8 from image_price_book where size = '1536x1920';
  insert into contents (content_type, title) values ('image', '[TEST]') returning id into c;
  r := (svc_image_reserve('key-ev-0001', c, 'fake_img', 'gpt_image_2_6_flare', '1536x1920', 'high', 1) #>> '{state,reservation_id}')::uuid;

  -- 1) 정상 증빙 + 읽기 전용(행·감사 로그 불변)
  select to_jsonb(x.*) into before from image_cost_reservations x where id = r;
  select count(*) into n from audit_logs;
  e := eq(ev(r), 'ok', 'true');
  perform eq(jsonb_build_object('m', e = jsonb_build_object('ok', true, 'error', null, 'evidence', jsonb_build_object('reservation_id', r,
    'status', 'reserved', 'price_id', p8, 'provider', 'fake_img', 'model_code', 'gpt_image_2_6_flare', 'size', '1536x1920',
    'quality', 'high', 'currency', 'USD', 'per_image', 0.08, 'price_version', 'v-test', 'source_url', 'https://x.invalid/p',
    'source_checked_on', '2026-12-17', 'image_count', 1, 'max_krw', 112.00, 'price_retired', false))), 'm', 'true');
  perform eq(jsonb_build_object('s', (select to_jsonb(x.*) = before from image_cost_reservations x where id = r)
    and (select count(*) = n from audit_logs)), 's', 'true');

  -- 2) 잘못된 ID/키 → fail closed
  foreach x in array array['null, ''key-ev-0001''|22023', format('%L, null|22023', r), format('%L, ''short''|22023', r),
    format('%L, ''key-ev-0001 ''|22023', r), format('%L, ''key-ev-0002''|P0002', r), format('%L, ''key-ev-0001''|P0002', gen_random_uuid())] loop
    perform fails(format('select svc_image_price_evidence(%s)', split_part(x, '|', 1)), split_part(x, '|', 2));
  end loop;

  -- 3) 예약 상태 반영, 정상 경로로는 스냅샷 변경 불가
  perform svc_image_dispatch(r, 'key-ev-0001');
  perform eq(ev(r), 'evidence,status', 'dispatched');
  perform fails(format('update image_cost_reservations set price_snapshot = ''{"per_image":0.01}'' where id = %L', r), '42501');
  perform fails(format('update image_price_book set price = ''{"per_image":0.01}'' where id = %L', p8), '42501');
  perform svc_image_settle(r, 'key-ev-0001', 'committed', 1);
  perform eq(eq(ev(r), 'evidence,status', 'committed'), 'evidence,max_krw', '112.00');

  -- 4) 폐기된 단가도 예약 당시 원행이면 증빙(폐기 표시)
  update image_price_book set retired_at = now(), retired_by = gen_random_uuid(), retire_reason = 'test' where id = p8;
  perform eq(ev(r), 'evidence,price_retired', 'true');

  -- 5) 스냅샷·원행 불일치(트리거 우회 변조) → SNAPSHOT_MISMATCH, 증빙 미반환
  foreach x in array array['image_cost_reservations|price_snapshot = ''{"per_image":0.05}''',
    'image_cost_reservations|price_version = ''v-other''', 'image_price_book|price = ''{"per_image":0.09}''',
    'image_price_book|price_version = ''v-x'''] loop
    r2 := case when split_part(x, '|', 1) = 'image_price_book' then p8 else r end;
    perform fx(split_part(x, '|', 1), r2, split_part(x, '|', 2));
    perform closed(ev(r), 'SNAPSHOT_MISMATCH');
    perform fx('image_cost_reservations', r, 'price_snapshot = ''{"per_image":0.08}'', price_version = ''v-test''');
    perform fx('image_price_book', p8, 'price = ''{"per_image":0.08}'', price_version = ''v-test''');
    perform eq(ev(r), 'ok', 'true');
  end loop;
  perform fx('image_cost_reservations', r, format('price_id = %L', (select id from image_price_book where size = '1088x1920')));
  perform closed(ev(r), 'SNAPSHOT_MISMATCH');
  perform fx('image_cost_reservations', r, format('price_id = %L', p8));

  -- 5b) 표 제약은 통과하지만 출력 계약 밖인 값(트리거 우회) → 공개 RPC 가 EVIDENCE_INVALID, evidence 키 없음
  foreach x in array array['source_checked_on = ''infinity''', 'source_checked_on = ''-infinity''',
    'source_checked_on = ''1999-12-31''', 'source_checked_on = ''2100-01-01''', 'source_url = ''https://????''',
    'source_url = ''https://abcd''', 'source_url = ''https://-x.io/p''', 'source_url = ''https://x.io:/p''',
    'source_url = ''https://x.io:99999/p''', 'source_url = ''https://x.io:65536/p''', 'source_url = ''https://x.io:0/p''',
    'source_url = ''https://x.io:00443/p''', 'source_url = ''https://10.0.0.1/p''', 'source_url = ''https://1.2.3.4:443'''] loop
    perform fx('image_price_book', p8, x);
    perform closed(ev(r), 'EVIDENCE_INVALID');
    perform fx('image_price_book', p8, 'source_checked_on = ''2026-12-17'', source_url = ''https://x.invalid/p''');
    perform eq(ev(r), 'ok', 'true');
  end loop;
  perform eq(eq(ev(r), 'evidence,source_checked_on', '2026-12-17'), 'evidence,source_url', 'https://x.invalid/p');
  -- 5c) 허용 경계: 포트 1·443·65535, 숫자 포함 도메인 → 저장 값 그대로
  foreach x in array array['https://x.io:1/p', 'https://x.io:443', 'https://a.x.io:65535/p?q=1', 'https://1.2.3.x4/p'] loop
    perform fx('image_price_book', p8, format('source_url = %L', x));
    perform eq(ev(r), 'evidence,source_url', x);
  end loop;
  perform fx('image_price_book', p8, 'source_url = ''https://x.invalid/p''');
  -- 5d) 세션 TimeZone 무관: 하루가 통째로 없는 시간대(Pacific/Apia 2011-12-30)에서도 저장 날짜 그대로
  set local timezone = 'Pacific/Apia';
  foreach x in array array['2011-12-30', '2000-01-01', '2099-12-31', '2026-12-17'] loop
    perform fx('image_price_book', p8, format('source_checked_on = %L', x));
    perform eq(ev(r), 'evidence,source_checked_on', x);
  end loop;
  reset timezone;

  -- 6) 출력 이상(제약 밖 값) → helper null
  select * into r0 from image_cost_reservations where id = r;
  select * into b0 from image_price_book where id = p8;
  foreach x in array array['{"max_krw":"NaN"}|{}', '{"status":"bogus"}|{}', '{"image_count":0}|{}', '{"price_id":null}|{}',
    '{}|{"price":{"per_image":"0.08"}}', '{}|{"price":{"per_image":0.08,"x":1}}', '{}|{"currency":"EUR"}', '{}|{"source_url":"http://x"}'] loop
    e := private.imgcost_evidence(jsonb_populate_record(r0, split_part(x, '|', 1)::jsonb), jsonb_populate_record(b0, split_part(x, '|', 2)::jsonb));
    perform eq(jsonb_build_object('e', e), 'e', null);
  end loop;
end $$;

-- 7) 역할별 호출: service_role 은 함수로만, 표 직접 조회·다른 역할 실행 거부
grant execute on all functions in schema t to anon, authenticated, service_role;
select id as rid, request_key as rkey from image_cost_reservations where request_key = 'key-ev-0001' \gset
set local role service_role;
select eq(svc_image_price_evidence(:'rid', :'rkey'), 'ok', 'true');
select fails('select 1 from public.image_cost_reservations', '42501'), fails('select 1 from public.image_price_book', '42501');
reset role;
set local role authenticated;
select fails(format('select public.svc_image_price_evidence(%L, %L)', :'rid', :'rkey'), '42501');
reset role;
set local role anon;
select fails(format('select public.svc_image_price_evidence(%L, %L)', :'rid', :'rkey'), '42501');
reset role;
rollback;

-- 8) 롤백(이 마이그레이션만)
drop schema t cascade; reset search_path;
drop function public.svc_image_price_evidence(uuid, text),
  private.imgcost_evidence(public.image_cost_reservations, public.image_price_book);
\echo 'image_price_evidence_test PASSED'
