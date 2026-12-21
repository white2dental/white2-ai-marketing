-- 시험 의뢰 표식(20261221000200): 공식 생성만 is_test, 일반 의뢰·[시험] 제목·별도 시험 작업은 표식 아님. 가상 사용자만(rls_test)
\set ON_ERROR_STOP 1
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ begin
  begin perform public.studio_create_test('{"title":"x","deliverable":"ad_image"}'); raise exception 'FAIL viewer created test';
  exception when insufficient_privilege then raise notice 'ok: viewer test create blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare f jsonb := '[{"ratio":"1:1","width":1080,"height":1080}]'; r jsonb; n jsonb; x jsonb; t public.work_tasks;
begin
  r := public.studio_create_test(jsonb_build_object('title', 'PNG 적재', 'deliverable', 'ad_image', 'brand', '화이트이치과',
    'purpose', '합성 PNG 내부 적재 시험', 'channel', 'instagram_feed', 'formats', f));
  n := public.studio_create(jsonb_build_object('title', '[시험] 제목만', 'deliverable', 'ad_image', 'brand', '화이트이치과',
    'purpose', 'p', 'channel', 'instagram_feed', 'formats', f));
  select * into t from public.work_tasks where id = (r ->> 'task_id')::uuid;
  if not t.is_test or t.task_type <> 'content_studio' or t.content_id <> (r ->> 'content_id')::uuid
     or (select title from public.contents where id = (r ->> 'content_id')::uuid) <> '[시험] PNG 적재' then
    raise exception 'FAIL test brief %', to_jsonb(t);
  end if;
  if (select is_test from public.work_tasks where id = (n ->> 'task_id')::uuid) then raise exception 'FAIL normal brief marked'; end if;
  if not public.studio_is_test((r ->> 'content_id')::uuid) then raise exception 'FAIL marker'; end if;
  if public.studio_is_test((n ->> 'content_id')::uuid) then raise exception 'FAIL title prefix trusted'; end if;
  if public.studio_is_test(gen_random_uuid()) then raise exception 'FAIL unknown content'; end if;
  -- 별도로 만든 시험 작업(is_test)은 일반 의뢰에 연결되지 않음 → 표식 아님
  x := public.collab_create_task('[제작] 별도 시험 작업', 'content_studio', '가상', null, 3, true, true, null);
  if public.studio_is_test((n ->> 'content_id')::uuid) then raise exception 'FAIL detached test task trusted'; end if;
  -- 직접 쓰기 차단 유지: 사후 표식 부여 불가
  begin update public.work_tasks set is_test = true where id = (n ->> 'task_id')::uuid; raise exception 'FAIL direct update';
  exception when insufficient_privilege then null; end;
  if public.studio_is_test((n ->> 'content_id')::uuid) then raise exception 'FAIL marker after update'; end if;
  perform set_config('w2.test_cid', r ->> 'content_id', false);
  raise notice 'ok: official test brief marker only (title prefix not trusted)';
end $$;
-- 미인가: 활성 관리자 아님(stranger)·비로그인은 표식 조회 불가
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  begin perform public.studio_is_test(current_setting('w2.test_cid')::uuid); raise exception 'FAIL stranger read marker';
  exception when insufficient_privilege then raise notice 'ok: stranger marker blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
  begin perform public.studio_is_test(current_setting('w2.test_cid')::uuid); raise exception 'FAIL anonymous read marker';
  exception when insufficient_privilege then raise notice 'ok: unauthenticated marker blocked'; end;
end $$;
reset role;
do $$ begin
  -- 시험 의뢰도 기존 studio_create 감사(studio.create)를 그대로 남기고 studio.create_test 를 추가로 남김
  if (select count(*) from public.audit_logs where action = 'studio.create_test') <> 1
     or (select count(*) from public.audit_logs where action in ('studio.create', 'studio.create_test')
          and entity_id = current_setting('w2.test_cid')) <> 2 then raise exception 'FAIL audit'; end if;
  if has_function_privilege('anon', 'public.studio_is_test(uuid)', 'execute')
     or has_function_privilege('anon', 'public.studio_create_test(jsonb)', 'execute') then raise exception 'FAIL anon'; end if;
  raise notice 'studio_test_brief PASSED';
end $$;
