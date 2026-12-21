-- 시험 의뢰 표식(20261221000200): 공식 생성만 is_test, 일반 의뢰·[시험] 제목은 표식 아님. 가상 사용자만(rls_test)
\set ON_ERROR_STOP 1
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ begin
  begin perform public.studio_create_test('{"title":"x","deliverable":"ad_image"}'); raise exception 'FAIL viewer created test';
  exception when insufficient_privilege then raise notice 'ok: viewer test create blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare f jsonb := '[{"ratio":"1:1","width":1080,"height":1080}]'; r jsonb; n jsonb; t public.work_tasks;
begin
  r := public.studio_create_test(jsonb_build_object('title', 'PNG 적재', 'deliverable', 'ad_image', 'brand', '화이트이치과',
    'purpose', '합성 PNG 내부 적재 시험', 'channel', 'instagram_feed', 'formats', f));
  n := public.studio_create(jsonb_build_object('title', '[시험] 제목만', 'deliverable', 'ad_image', 'brand', '화이트이치과',
    'purpose', 'p', 'channel', 'instagram_feed', 'formats', f));
  select * into t from public.work_tasks where id = (r ->> 'task_id')::uuid;
  if not t.is_test or (select title from public.contents where id = (r ->> 'content_id')::uuid) <> '[시험] PNG 적재' then
    raise exception 'FAIL test brief %', to_jsonb(t);
  end if;
  if not public.studio_is_test((r ->> 'content_id')::uuid) then raise exception 'FAIL marker'; end if;
  if public.studio_is_test((n ->> 'content_id')::uuid) then raise exception 'FAIL title prefix trusted'; end if;
  if public.studio_is_test(gen_random_uuid()) then raise exception 'FAIL unknown content'; end if;
  raise notice 'ok: official test brief marker only (title prefix not trusted)';
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
  if (select count(*) from public.audit_logs where action = 'studio.create_test') <> 1 then raise exception 'FAIL audit'; end if;
  if has_function_privilege('anon', 'public.studio_is_test(uuid)', 'execute') then raise exception 'FAIL anon'; end if;
  raise notice 'studio_test_brief PASSED';
end $$;
