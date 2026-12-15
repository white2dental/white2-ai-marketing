-- Phase 3-A 후속 1: 이미지 비용 가드 테스트 (로컬 PostgreSQL + local_supabase_stub.sql 전용, 다른 테스트 이후 실행)
-- 실제 공급사 호출·유료 비용·운영 DB 접속 없음. 단가·한도는 시험용 가상 값이며 실제 가격이 아니다.
-- 사용자: ...001 owner, ...002 viewer, ...004 editor (rls_test) + 이 파일의 admin(...0e1)
\set ON_ERROR_STOP 1

insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000e1', 'imgadmin@test.local');
insert into public.admin_users (user_id, email, role, is_active)
values ('00000000-0000-0000-0000-0000000000e1', 'imgadmin@test.local', 'admin', true);

-- 시험 콘텐츠(가상): 제작 단계 2건, 승인 단계 1건
create temp table t_ids (k text primary key, id uuid);
grant select on t_ids to service_role, authenticated;
with c as (
  insert into public.contents (content_type, title) values ('image', '[TEST] 이미지 가드 A'), ('image', '[TEST] 이미지 가드 B'),
                                                           ('image', '[TEST] 이미지 가드 승인')
  returning id, title)
insert into t_ids select case title when '[TEST] 이미지 가드 A' then 'a' when '[TEST] 이미지 가드 B' then 'b' else 'approved' end, id from c;
insert into public.studio_briefs (content_id, deliverable, brand, purpose, channel, formats, stage)
select id, 'ad_image', '시험 브랜드', '시험', 'other', '[{"ratio":"1:1","width":1080,"height":1080}]'::jsonb,
       case k when 'approved' then 'approved' else 'production' end
  from t_ids;
-- 예약 도우미: 공급사별 가상 모델·품질 고정
create function pg_temp.rsv(p_key text, p_k text, p_count integer default 1, p_provider text default 'fake_img',
                            p_refs uuid[] default '{}', p_by uuid default null)
returns jsonb language sql as $$
  select public.svc_image_reserve(p_key, (select id from t_ids where k = p_k), p_provider,
    case p_provider when 'fake_img' then 'fake-model' when 'fake_tok' then 'fake-tok' else 'fake-cr' end, '1024x1024',
    case p_provider when 'fake_cr' then 'standard' else 'high' end, p_count, p_refs, p_by);
$$;
grant execute on function pg_temp.rsv(text, text, integer, text, uuid[], uuid) to service_role;
-- 원본 로고 자산(잠금) — 참조 이미지로 보낼 수 없어야 한다
insert into public.content_assets (id, content_id, asset_type, storage_path, asset_role, locked, sha256_source)
select '00000000-0000-0000-0000-00000000a5e1', id, 'image', 'test/logo.png', 'logo', true, 'server_verified' from t_ids where k = 'a';

-- 0) 권한 구조: 표 직접 접근 없음(service_role 포함), svc_image_* 는 service_role 만, anon 실행 불가, 래퍼는 invoker
do $$ begin
  if has_table_privilege('service_role', 'public.image_cost_reservations', 'insert,update,delete,select')
     or has_table_privilege('authenticated', 'public.image_cost_reservations', 'select')
     or has_table_privilege('service_role', 'public.image_price_book', 'insert,update,delete,select')
     or has_table_privilege('authenticated', 'public.image_price_book', 'select') then
    raise exception 'FAIL direct table access must be revoked';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'svc\_image\_%'
               and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute')
                    or not has_function_privilege('service_role', p.oid, 'execute'))) then
    raise exception 'FAIL svc_image_* must be service_role only';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname in ('public', 'private') and (p.proname like 'imgcost\_%' or p.proname like 'image\_cost\_%')
               and has_function_privilege('anon', p.oid, 'execute')) then
    raise exception 'FAIL anon can execute image cost function';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'image\_cost\_%' and p.prosecdef) then
    raise exception 'FAIL public image_cost_* must be security invoker';
  end if;
  if has_function_privilege('authenticated', 'private.imgcost_spend_krw(timestamptz,text,uuid)', 'execute')
     or has_function_privilege('service_role', 'private.imgcost_expire()', 'execute') then
    raise exception 'FAIL private helpers must not be executable';
  end if;
  if private.auto_worker_task_type_ok('image') or private.auto_worker_task_type_ok('content_studio') then
    raise exception 'FAIL text worker would consume image tasks';
  end if;
  if (select count(*) from public.image_price_book) <> 0 then
    raise exception 'FAIL migration must not seed prices';
  end if;
  raise notice 'ok: permissions + no seeded prices + worker boundary';
end $$;

-- 텍스트 원장 기준선(이미지 가드가 텍스트 원장을 건드리지 않는지)
create temp table t_base as
  select (select count(*) from public.budget_reservations) as br, (select count(*) from public.api_usage) as au;
grant select on t_base to service_role;

-- 1) 설정 검증: 기본 OFF·미설정, 잘못된 값 거부
do $$
declare v jsonb := (select value from public.system_settings where key = 'image.cost_guard');
begin
  if (v ->> 'enabled')::boolean or (v ->> 'monthly_krw')::numeric <> 0 or (v ->> 'usd_krw_rate')::numeric <> 0 then
    raise exception 'FAIL default must be OFF and unconfigured';
  end if;
  begin update public.system_settings set value = v || '{"daily_krw":-1}' where key = 'image.cost_guard';
    raise exception 'FAIL negative limit';
  exception when invalid_parameter_value then raise notice 'ok: negative limit rejected'; end;
  begin update public.system_settings set value = v || '{"surprise":1}' where key = 'image.cost_guard';
    raise exception 'FAIL unknown key';
  exception when invalid_parameter_value then raise notice 'ok: unknown key rejected'; end;
  begin update public.system_settings set value = v || '{"max_images_per_call":9}' where key = 'image.cost_guard';
    raise exception 'FAIL count range';
  exception when invalid_parameter_value then raise notice 'ok: image count range enforced'; end;
  begin update public.system_settings set value = v - 'daily_krw' where key = 'image.cost_guard';
    raise exception 'FAIL missing key';
  exception when invalid_parameter_value then raise notice 'ok: missing key rejected'; end;
end $$;

-- 2) 기본 상태(OFF): 예약 거부(GUARD_DISABLED), 예약 행 없음 — service_role
set role service_role;
do $$
declare r jsonb;
begin
  r := pg_temp.rsv('t-off-0001', 'a');
  if r ->> 'error' is distinct from 'GUARD_DISABLED' then raise exception 'FAIL off: %', r; end if;
  begin perform 1 from public.image_cost_reservations; raise exception 'FAIL service_role direct read';
  exception when insufficient_privilege then raise notice 'ok: service_role direct table read blocked'; end;
  raise notice 'ok: default OFF blocks reserve';
end $$;
reset role;

-- 3) 단가 등록 권한·형식: viewer·editor·admin 불가, owner 만. 미등록 단가 → PRICE_NOT_CONFIGURED
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000e1', false);
do $$ begin
  begin perform public.image_cost_register_price('fake_img', 'fake-model', '1024x1024', 'high', 'per_image', 'USD',
          '{"per_image":0.5}', 'test-v1', 'https://example.invalid/pricing', current_date);
    raise exception 'FAIL admin registered price';
  exception when insufficient_privilege then raise notice 'ok: admin cannot register price'; end;
  begin perform public.image_cost_set_emergency_stop(false, 'x'); raise exception 'FAIL admin resume';
  exception when insufficient_privilege then raise notice 'ok: admin cannot resume (owner only)'; end;
  if (public.image_cost_get_status() ->> 'provider_connected')::boolean then raise exception 'FAIL provider connected'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$ begin
  begin perform public.image_cost_get_status(); raise exception 'FAIL editor status';
  exception when insufficient_privilege then raise notice 'ok: editor cannot read image cost status'; end;
  begin perform public.image_cost_set_emergency_stop(true, 'x'); raise exception 'FAIL editor stop';
  exception when insufficient_privilege then raise notice 'ok: editor cannot stop'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$ begin
  begin perform public.image_cost_register_price('fake_img', 'fake-model', '1024x1024', 'high', 'per_image', 'USD',
          '{"per_image":0}', 'test-v1', 'https://example.invalid/pricing', current_date);
    raise exception 'FAIL zero price';
  exception when invalid_parameter_value then raise notice 'ok: zero price rejected'; end;
  begin perform public.image_cost_register_price('fake_img', 'fake-model', '1024x1024', 'high', 'per_token', 'USD',
          '{"per_image":0.5}', 'test-v1', 'https://example.invalid/pricing', current_date);
    raise exception 'FAIL unit mismatch';
  exception when invalid_parameter_value then raise notice 'ok: billing unit shape enforced'; end;
  begin perform public.image_cost_register_price('fake_img', 'fake-model', '1024x1024', 'high', 'per_image', 'USD',
          '{"per_image":0.5}', 'test-v1', 'http://insecure', current_date);
    raise exception 'FAIL non-https source';
  exception when check_violation then raise notice 'ok: official source URL (https) required'; end;
  begin perform public.image_cost_register_price('fake_img', 'fake-model', '1024x1024', 'high', 'per_image', 'USD',
          '{"per_image":0.5}', 'test-v1', 'https://example.invalid/pricing', current_date + 3);
    raise exception 'FAIL future check date';
  exception when invalid_parameter_value then raise notice 'ok: future source date rejected'; end;
  begin insert into public.image_price_book (provider, model_code, size, quality, billing_unit, currency, price, price_version,
                                              source_url, source_checked_on, registered_by)
        values ('fake_img', 'm', '1024x1024', 'high', 'per_image', 'USD', '{"per_image":1}', 'x', 'https://e.invalid', current_date,
                '00000000-0000-0000-0000-000000000001');
    raise exception 'FAIL owner direct insert';
  exception when insufficient_privilege then raise notice 'ok: owner direct insert blocked (function only)'; end;
end $$;
-- owner: 스위치 켬, 한도는 아직 0
select public.update_setting('image.cost_guard',
  (select value from public.system_settings where key = 'image.cost_guard') || '{"enabled":true}'::jsonb,
  (select version from public.system_settings where key = 'image.cost_guard'), '[TEST] 켜기');
reset role;

set role service_role;
do $$
declare r jsonb;
begin
  r := pg_temp.rsv('t-noprice-01', 'a');
  if r ->> 'error' is distinct from 'PRICE_NOT_CONFIGURED' then raise exception 'FAIL no price: %', r; end if;
  raise notice 'ok: unregistered price fails closed';
end $$;
reset role;

-- 단가 등록(가상 값): 장당 USD, 토큰 USD, 크레딧 KRW
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.image_cost_register_price('fake_img', 'fake-model', '1024x1024', 'high', 'per_image', 'USD',
  '{"per_image":0.5}', 'test-v1', 'https://example.invalid/pricing', current_date, '[TEST] 가상 단가');
select public.image_cost_register_price('fake_tok', 'fake-tok', '1024x1024', 'high', 'per_token', 'USD',
  '{"input_per_1m":5,"output_per_1m":40,"max_input_tokens":1000,"max_output_tokens_per_image":5000}', 'test-v1',
  'https://example.invalid/pricing', current_date, '[TEST] 가상 단가');
select public.image_cost_register_price('fake_cr', 'fake-cr', '1024x1024', 'standard', 'per_credit', 'KRW',
  '{"credits_per_image":6,"price_per_credit":15}', 'test-v1', 'https://example.invalid/pricing', current_date, '[TEST] 가상 단가');
reset role;

-- 4) 환율·한도 미설정 → fail closed
set role service_role;
do $$
declare r jsonb;
begin
  r := pg_temp.rsv('t-nofx-0001', 'a');
  if r ->> 'error' is distinct from 'FX_RATE_NOT_CONFIGURED' then raise exception 'FAIL fx: %', r; end if;
  r := pg_temp.rsv('t-nolim-001', 'a', 1, 'fake_cr');
  if r ->> 'error' is distinct from 'BUDGET_NOT_CONFIGURED' then raise exception 'FAIL limits: %', r; end if;
  raise notice 'ok: FX and limits unconfigured fail closed';
end $$;
reset role;

-- 한도 설정(가상): 환율 1400, 1회 2,000원, 작업당 3,000원, 일 5,000원, 월 6,000원, 공급사별 월
update public.system_settings set value = value || '{"usd_krw_rate":1400,"per_call_max_krw":2000,"per_job_krw":3000,"daily_krw":5000,
  "monthly_krw":6000,"by_provider_monthly_krw":{"fake_img":4000,"fake_cr":500},"max_images_per_call":2,"max_calls_per_job":3}'::jsonb
 where key = 'image.cost_guard';

set role service_role;
do $$
declare r jsonb; r2 jsonb; d jsonb; s jsonb;
begin
  r := pg_temp.rsv('t-tok-00001', 'a', 1, 'fake_tok');
  if r ->> 'error' is distinct from 'PROVIDER_BUDGET_NOT_CONFIGURED' then raise exception 'FAIL provider budget: %', r; end if;
  r := pg_temp.rsv('t-count-001', 'a', 3);
  if r ->> 'error' is distinct from 'IMAGE_COUNT_LIMIT' then raise exception 'FAIL count: %', r; end if;
  r := pg_temp.rsv('t-appr-0001', 'approved');
  if r ->> 'error' is distinct from 'STAGE_NOT_ALLOWED' then raise exception 'FAIL approved stage: %', r; end if;
  r := pg_temp.rsv('t-ref-00001', 'a', 1, 'fake_img', array['00000000-0000-0000-0000-00000000a5e1']::uuid[]);
  if r ->> 'error' is distinct from 'REFERENCE_TRANSFER_NOT_ALLOWED' then raise exception 'FAIL locked logo ref: %', r; end if;
  r := pg_temp.rsv('t-ref-00002', 'a', 1, 'fake_img', array[gen_random_uuid()]);
  if r ->> 'error' is distinct from 'REFERENCE_TRANSFER_NOT_ALLOWED' then raise exception 'FAIL unknown ref: %', r; end if;
  raise notice 'ok: provider budget, image count, approved stage, locked original reference blocked';

  r := pg_temp.rsv('t-ok-000001', 'a', 2, 'fake_img', '{}', '00000000-0000-0000-0000-000000000004');
  if not (r ->> 'ok')::boolean or (r ->> 'max_krw')::numeric <> 1400 or r ->> 'billing_unit' <> 'per_image'
     or r ->> 'price_version' <> 'test-v1' then raise exception 'FAIL reserve: %', r; end if;
  r2 := pg_temp.rsv('t-ok-000001', 'a', 2);
  if not (r2 ->> 'reused')::boolean or r2 ->> 'reservation_id' <> r ->> 'reservation_id' then raise exception 'FAIL idempotent: %', r2; end if;
  r2 := pg_temp.rsv('t-ok-000001', 'a');
  if r2 ->> 'error' is distinct from 'REQUEST_KEY_CONFLICT' then raise exception 'FAIL key conflict: %', r2; end if;
  r2 := pg_temp.rsv('t-dup-000001', 'a');
  if r2 ->> 'error' is distinct from 'CALL_IN_PROGRESS' then raise exception 'FAIL concurrent same job: %', r2; end if;
  begin perform public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 'wrong-key-000');
    raise exception 'FAIL dispatch wrong key';
  exception when no_data_found then raise notice 'ok: dispatch fenced by request key'; end;
  begin perform public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-ok-000001', 'committed', '{"images":2}');
    raise exception 'FAIL commit before dispatch';
  exception when object_not_in_prerequisite_state then raise notice 'ok: commit requires dispatch'; end;
  d := public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-ok-000001');
  if not (d ->> 'ok')::boolean or d ->> 'provider' <> 'fake_img' or (d ->> 'image_count')::int <> 2 then raise exception 'FAIL dispatch: %', d; end if;
  d := public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-ok-000001');
  if d ->> 'error' is distinct from 'NOT_RESERVED' then raise exception 'FAIL double dispatch: %', d; end if;
  r2 := pg_temp.rsv('t-fly-000001', 'a');
  if r2 ->> 'error' is distinct from 'CALL_IN_FLIGHT' then raise exception 'FAIL in-flight: %', r2; end if;
  begin perform public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-ok-000001', 'released', null, null, 'HTTP_500');
    raise exception 'FAIL release after dispatch';
  exception when object_not_in_prerequisite_state then raise notice 'ok: dispatched cannot be released without NOT_SENT'; end;
  begin perform public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-ok-000001', 'committed', '{"tokens":3}');
    raise exception 'FAIL commit wrong unit';
  exception when invalid_parameter_value then raise notice 'ok: commit requires usage in billing unit'; end;
  s := public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-ok-000001', 'committed', '{"images":1}', 'fake-req-1');
  if (s ->> 'actual_krw')::numeric <> 700 or (s ->> 'over_estimate')::boolean then raise exception 'FAIL settle: %', s; end if;
  s := public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-ok-000001', 'uncertain');
  if not (s ->> 'idempotent')::boolean or s ->> 'status' <> 'committed' then raise exception 'FAIL settle idempotent: %', s; end if;
  r2 := pg_temp.rsv('t-ok-000001', 'a', 2);
  if r2 ->> 'error' is distinct from 'REQUEST_KEY_USED' then raise exception 'FAIL used key: %', r2; end if;
  raise notice 'ok: reserve → idempotent → concurrent blocked → dispatch once → committed (snapshot price)';

  r := pg_temp.rsv('t-job-000002', 'a', 2);
  if not (r ->> 'ok')::boolean then raise exception 'FAIL second reserve: %', r; end if;
  s := public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-job-000002', 'released');   -- 호출 안 함 → 0원
  if s ->> 'status' <> 'released' then raise exception 'FAIL release: %', s; end if;
  r := pg_temp.rsv('t-job-000003', 'a', 2);
  d := public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-job-000003');
  s := public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-job-000003', 'committed', '{"images":2}');
  r := pg_temp.rsv('t-job-000004', 'a', 2);
  if r ->> 'error' is distinct from 'JOB_LIMIT' then raise exception 'FAIL job limit: %', r; end if;
  raise notice 'ok: per-job limit (released reservations cost 0)';
end $$;

-- 8) 1회 한도·공급사 월 한도·일·월 한도
do $$
declare r jsonb;
begin
  r := pg_temp.rsv('t-cr-000001', 'b', 2, 'fake_cr');
  if not (r ->> 'ok')::boolean or (r ->> 'max_krw')::numeric <> 180 or r ->> 'currency' <> 'KRW' then raise exception 'FAIL credit: %', r; end if;
  perform public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-cr-000001');
  perform public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-cr-000001', 'committed', '{"credits":12}');
  r := pg_temp.rsv('t-cr-000002', 'b', 2, 'fake_cr');
  perform public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-cr-000002');
  perform public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-cr-000002', 'committed', '{"credits":12}');
  r := pg_temp.rsv('t-cr-000003', 'b', 2, 'fake_cr');
  if r ->> 'error' is distinct from 'PROVIDER_MONTHLY_LIMIT' then raise exception 'FAIL provider monthly: %', r; end if;
  raise notice 'ok: per-credit billing + provider monthly limit';
end $$;
reset role;
-- 1회 한도를 낮추면 PER_CALL_LIMIT, 일 한도를 낮추면 DAILY_LIMIT, 월 한도를 낮추면 MONTHLY_LIMIT
update public.system_settings set value = value || '{"per_call_max_krw":1000}'::jsonb where key = 'image.cost_guard';
set role service_role;
do $$ declare r jsonb; begin
  r := pg_temp.rsv('t-pc-000001', 'b', 2);
  if r ->> 'error' is distinct from 'PER_CALL_LIMIT' then raise exception 'FAIL per call: %', r; end if;
  raise notice 'ok: per-call limit';
end $$;
reset role;
update public.system_settings set value = value || '{"per_call_max_krw":2000,"daily_krw":3500}'::jsonb where key = 'image.cost_guard';
set role service_role;
do $$ declare r jsonb; begin
  r := pg_temp.rsv('t-day-000001', 'b', 2);
  if r ->> 'error' is distinct from 'DAILY_LIMIT' then raise exception 'FAIL daily: %', r; end if;
  raise notice 'ok: daily limit';
end $$;
reset role;
update public.system_settings set value = value || '{"daily_krw":5000,"monthly_krw":3000}'::jsonb where key = 'image.cost_guard';
set role service_role;
do $$ declare r jsonb; begin
  r := pg_temp.rsv('t-mon-000001', 'b');
  if r ->> 'error' is distinct from 'MONTHLY_LIMIT' then raise exception 'FAIL monthly: %', r; end if;
  raise notice 'ok: monthly limit';
end $$;
reset role;
update public.system_settings set value = value || '{"monthly_krw":20000,"daily_krw":20000,"per_job_krw":20000,"max_calls_per_job":10,"by_provider_monthly_krw":{"fake_img":20000,"fake_cr":500,"fake_tok":20000}}'::jsonb
 where key = 'image.cost_guard';

-- 9) 가격·환율 변경 경쟁: 예약 후 환율이 바뀌면 dispatch 거부(호출 없이 해제)
set role service_role;
do $$ declare r jsonb; d jsonb; begin
  r := pg_temp.rsv('t-fx-000001', 'b');
  if not (r ->> 'ok')::boolean then raise exception 'FAIL fx reserve: %', r; end if;
  perform set_config('w2.test_res', r ->> 'reservation_id', false);
end $$;
reset role;
update public.system_settings set value = value || '{"usd_krw_rate":1500}'::jsonb where key = 'image.cost_guard';
set role service_role;
do $$ declare d jsonb; begin
  d := public.svc_image_dispatch(current_setting('w2.test_res')::uuid, 't-fx-000001');
  if d ->> 'error' is distinct from 'PRICING_CHANGED' or d ->> 'status' <> 'released' then raise exception 'FAIL fx change: %', d; end if;
  raise notice 'ok: FX change between reserve and dispatch → released without call';
end $$;
reset role;

-- 10) 가격 폐기·새 버전: 진행 중 예약은 PRICING_CHANGED, 새 예약은 새 버전 사용. 단가 행 불변
set role service_role;
do $$ declare r jsonb; begin
  r := pg_temp.rsv('t-pv-000001', 'b');
  perform set_config('w2.test_res', r ->> 'reservation_id', false);
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.image_cost_register_price('fake_img', 'fake-model', '1024x1024', 'high', 'per_image', 'USD',
  '{"per_image":0.6}', 'test-v2', 'https://example.invalid/pricing', current_date, '[TEST] 가상 단가 변경');
reset role;
do $$ begin
  begin update public.image_price_book set price = '{"per_image":0.01}' where price_version = 'test-v2';
    raise exception 'FAIL price mutable';
  exception when insufficient_privilege then raise notice 'ok: price rows immutable (even for table owner)'; end;
  begin delete from public.image_price_book where price_version = 'test-v1';
    raise exception 'FAIL price deletable';
  exception when insufficient_privilege then raise notice 'ok: price rows cannot be deleted'; end;
end $$;
set role service_role;
do $$ declare d jsonb; r jsonb; begin
  d := public.svc_image_dispatch(current_setting('w2.test_res')::uuid, 't-pv-000001');
  if d ->> 'error' is distinct from 'PRICING_CHANGED' then raise exception 'FAIL price version change: %', d; end if;
  r := pg_temp.rsv('t-pv-000002', 'b');
  if r ->> 'price_version' <> 'test-v2' or (r ->> 'max_krw')::numeric <> 900 then raise exception 'FAIL new version: %', r; end if;
  perform set_config('w2.test_res', r ->> 'reservation_id', false);
  raise notice 'ok: price version snapshot (retired price → dispatch denied, new reserve uses v2)';
end $$;

-- 11) 응답 불명(uncertain) → 같은 콘텐츠·같은 공급사 재호출 차단 → owner 대사 후 해제
do $$ declare d jsonb; s jsonb; r jsonb; begin
  d := public.svc_image_dispatch(current_setting('w2.test_res')::uuid, 't-pv-000002');
  s := public.svc_image_settle(current_setting('w2.test_res')::uuid, 't-pv-000002', 'uncertain', null, null, 'TIMEOUT');
  if s ->> 'status' <> 'uncertain' or (s ->> 'actual_krw')::numeric <> 900 then raise exception 'FAIL uncertain: %', s; end if;
  r := pg_temp.rsv('t-unc-000001', 'b');
  if r ->> 'error' is distinct from 'BILLING_UNCERTAIN' then raise exception 'FAIL uncertain block job: %', r; end if;
  r := pg_temp.rsv('t-unc-000002', 'a');
  if r ->> 'error' is distinct from 'PROVIDER_BILLING_UNCERTAIN' then raise exception 'FAIL uncertain block provider: %', r; end if;
  raise notice 'ok: unknown billing → uncertain at max cost, blocks job and provider';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000e1', false);
do $$ begin
  begin perform public.image_cost_reconcile(current_setting('w2.test_res')::uuid, 0, 'x'); raise exception 'FAIL admin reconcile';
  exception when insufficient_privilege then raise notice 'ok: reconcile is owner only'; end;
  if (public.image_cost_get_status() ->> 'unresolved_uncertain')::int <> 1 then raise exception 'FAIL status unresolved'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.image_cost_reconcile(current_setting('w2.test_res')::uuid, 840, '[TEST] 공급사 청구 화면 대조(가상)');
reset role;

-- 12) 만료: reserved 만료 → released, dispatched 만료 → uncertain(최대 비용)
set role service_role;
do $$ declare r jsonb; r2 jsonb; begin
  r := pg_temp.rsv('t-exp-000001', 'b');
  if not (r ->> 'ok')::boolean then raise exception 'FAIL reserve after reconcile: %', r; end if;
  perform set_config('w2.test_res', r ->> 'reservation_id', false);
end $$;
reset role;
update public.image_cost_reservations set expires_at = now() - interval '1 second' where id = current_setting('w2.test_res')::uuid;
set role service_role;
do $$ declare r jsonb; d jsonb; begin
  d := public.svc_image_dispatch(current_setting('w2.test_res')::uuid, 't-exp-000001');
  if d ->> 'error' is distinct from 'RESERVATION_EXPIRED' then raise exception 'FAIL expired dispatch: %', d; end if;
  r := pg_temp.rsv('t-exp-000002', 'b');
  d := public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-exp-000002');
  perform set_config('w2.test_res', r ->> 'reservation_id', false);
end $$;
reset role;
update public.image_cost_reservations set expires_at = now() - interval '1 second' where id = current_setting('w2.test_res')::uuid;
set role service_role;
do $$ declare r jsonb; s jsonb; begin
  r := pg_temp.rsv('t-exp-000003', 'b');
  if r ->> 'error' is distinct from 'BILLING_UNCERTAIN' then raise exception 'FAIL expired dispatched → uncertain: %', r; end if;
  s := public.svc_image_settle(current_setting('w2.test_res')::uuid, 't-exp-000002', 'committed', '{"images":1}');
  if not (s ->> 'idempotent')::boolean or s ->> 'status' <> 'uncertain' then raise exception 'FAIL late settle: %', s; end if;
  raise notice 'ok: expiry (reserved → released, dispatched → uncertain, late settle idempotent)';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.image_cost_reconcile(current_setting('w2.test_res')::uuid, 900, '[TEST] 대사(가상)');
reset role;

-- 13) 비상 정지: admin 켜기 → 진행 중 예약 해제·새 예약 거부, owner 만 해제. 공유 워커 비상 정지도 차단
set role service_role;
do $$ declare r jsonb; begin
  r := pg_temp.rsv('t-stop-000001', 'b');
  perform set_config('w2.test_res', r ->> 'reservation_id', false);
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000e1', false);
do $$ declare v jsonb; begin
  v := public.image_cost_set_emergency_stop(true, '[TEST] 정지');
  if (v ->> 'released')::int <> 1 then raise exception 'FAIL stop released: %', v; end if;
  if public.image_cost_get_status() ->> 'block_reason' <> 'EMERGENCY_STOP' then raise exception 'FAIL status block reason'; end if;
end $$;
reset role;
set role service_role;
do $$ declare r jsonb; d jsonb; begin
  d := public.svc_image_dispatch(current_setting('w2.test_res')::uuid, 't-stop-000001');
  if d ->> 'error' is distinct from 'NOT_RESERVED' then raise exception 'FAIL dispatch after stop: %', d; end if;
  r := pg_temp.rsv('t-stop-000002', 'b');
  if r ->> 'error' is distinct from 'EMERGENCY_STOP' then raise exception 'FAIL reserve after stop: %', r; end if;
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.image_cost_set_emergency_stop(false, '[TEST] 해제');
reset role;
update public.system_settings set value = value || '{"emergency_stop":true}'::jsonb where key = 'automation.worker';
set role service_role;
do $$ declare r jsonb; begin
  r := pg_temp.rsv('t-stop-000003', 'b');
  if r ->> 'error' is distinct from 'WORKER_EMERGENCY_STOP' then raise exception 'FAIL shared stop: %', r; end if;
  raise notice 'ok: emergency stop (image + shared worker), admin stop / owner resume';
end $$;
reset role;
update public.system_settings set value = value || '{"emergency_stop":false}'::jsonb where key = 'automation.worker';

-- 14) 토큰 과금 최대 비용: (1000×5 + 2×5000×40)/1e6 = 0.405 USD × 1500 = 607.5 → 608원(올림), 실제 토큰 정산·초과 표시
set role service_role;
do $$ declare r jsonb; s jsonb; begin
  r := pg_temp.rsv('t-tok-000002', 'b', 2, 'fake_tok');
  if (r ->> 'max_krw')::numeric <> 608 or r ->> 'billing_unit' <> 'per_token' then raise exception 'FAIL token max: %', r; end if;
  perform public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-tok-000002');
  s := public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-tok-000002', 'committed', '{"input_tokens":2000,"output_tokens":12000}');
  if not (s ->> 'over_estimate')::boolean then raise exception 'FAIL over estimate flag: %', s; end if;
  r := pg_temp.rsv('t-ns-000001', 'b');
  perform public.svc_image_dispatch((r ->> 'reservation_id')::uuid, 't-ns-000001');
  s := public.svc_image_settle((r ->> 'reservation_id')::uuid, 't-ns-000001', 'released', null, null, 'NOT_SENT');
  if s ->> 'status' <> 'released' then raise exception 'FAIL not sent release: %', s; end if;
  raise notice 'ok: per-token max cost, actual token settle with over-estimate flag, NOT_SENT release';
end $$;
reset role;

-- 15) 감사 로그·텍스트 원장 분리·회귀
do $$ begin
  if (select count(*) from public.audit_logs where action like 'image\_cost.%') < 20
     or not exists (select 1 from public.audit_logs where action = 'image_cost.reserve_denied' and details ->> 'reason' = 'JOB_LIMIT')
     or not exists (select 1 from public.audit_logs where action = 'image_cost.reconcile')
     or not exists (select 1 from public.audit_logs where action = 'image_cost.over_estimate')
     or not exists (select 1 from public.audit_logs where action = 'image_cost.price_register') then
    raise exception 'FAIL audit trail incomplete';
  end if;
  if (select count(*) from public.budget_reservations) <> (select br from t_base)
     or (select count(*) from public.api_usage) <> (select au from t_base) then
    raise exception 'FAIL image guard touched text ledger';
  end if;
  if exists (select 1 from public.image_cost_reservations where status in ('reserved', 'dispatched')) then
    raise exception 'FAIL leftover in-flight reservations';
  end if;
  raise notice 'ok: audit trail + separate from text ledger';
end $$;

-- 정리: 시험 설정 원복(다음 테스트 영향 방지)
update public.system_settings set value = (select new_value from public.setting_history where setting_key = 'image.cost_guard' and version = 1)
 where key = 'image.cost_guard';
select 'image_cost_test PASSED' as result;
