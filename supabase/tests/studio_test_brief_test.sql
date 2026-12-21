-- 시험 의뢰 표식(20261221000200). 가상 사용자만(rls_test)
\set ON_ERROR_STOP 1
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ begin
  begin perform public.studio_create_test('{"title":"x","deliverable":"ad_image"}'); raise exception 'FAIL viewer created test';
  exception when insufficient_privilege then raise notice 'ok: viewer create blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
-- 잘못된 제목·본문 거부. 제목 사례는 정상 생성되는 본문(good)에서 title 만 바꿔 제목 검증만 입증
do $$
declare
  good jsonb := '{"title":"제목 대조","deliverable":"ad_image","brand":"b","purpose":"p","channel":"instagram_feed","formats":[{"ratio":"1:1","width":1080,"height":1080}]}';
  b jsonb; v_msg text; c int := (select count(*) from public.contents);
begin
  foreach b in array array[good - 'title', good || '{"title":null}', good || '{"title":"   "}', good || '{"title":" [시험]  "}',
    good || '{"title":"\t\n\r"}', good || '{"title":"[시험]\t\n"}', good || '{"title":"\n[시험] \t\r\n"}', good || '{"title":"\t가\n"}']
  loop
    begin perform public.studio_create_test(b); raise exception 'FAIL accepted %', b;
    exception when invalid_parameter_value then
      get stacked diagnostics v_msg = message_text;
      if v_msg <> 'title 2..120 chars required' then raise exception 'FAIL not title error: % / %', b, v_msg; end if;
    end;
    if (select count(*) from public.contents) <> c then raise exception 'FAIL created %', b; end if;
  end loop;
  foreach b in array array[null, 'null', '[]', '"제목"']::jsonb[] loop
    begin perform public.studio_create_test(b); raise exception 'FAIL accepted %', b;
    exception when invalid_parameter_value then null; end;
  end loop;
  if (select count(*) from public.contents) <> c then raise exception 'FAIL created'; end if;
  perform public.studio_create_test(good);  -- 대조: 같은 본문은 정상 생성
  if (select count(*) from public.contents) <> c + 1 then raise exception 'FAIL control body'; end if;
  raise notice 'ok: bad title/brief rejected';
end $$;
do $$
declare f jsonb := '[{"ratio":"1:1","width":1080,"height":1080}]'; r jsonb; n jsonb; p jsonb; q jsonb; x jsonb; t public.work_tasks;
begin
  r := public.studio_create_test(jsonb_build_object('title', 'PNG 적재', 'deliverable', 'ad_image', 'brand', 'b',
    'purpose', 'p', 'channel', 'instagram_feed', 'formats', f));
  n := public.studio_create(jsonb_build_object('title', '[시험] 제목만', 'deliverable', 'ad_image', 'brand', 'b',
    'purpose', 'p', 'channel', 'instagram_feed', 'formats', f));
  p := public.studio_create_test(jsonb_build_object('title', '[시험]가상', 'deliverable', 'ad_image', 'brand', 'b',
    'purpose', 'p', 'channel', 'instagram_feed', 'formats', f));
  q := public.studio_create_test(jsonb_build_object('title', E'\t\n[시험]\t\n가상 제목\r\n\t', 'deliverable', 'ad_image', 'brand', 'b',
    'purpose', 'p', 'channel', 'instagram_feed', 'formats', f));
  if (select title from public.contents where id = (q ->> 'content_id')::uuid) <> '[시험] 가상 제목' then raise exception 'FAIL whitespace title'; end if;
  select * into t from public.work_tasks where id = (r ->> 'task_id')::uuid;
  if not t.is_test or t.task_type <> 'content_studio' or t.content_id <> (r ->> 'content_id')::uuid
     or (select title from public.contents where id = (r ->> 'content_id')::uuid) <> '[시험] PNG 적재'
     or (select title from public.contents where id = (p ->> 'content_id')::uuid) <> '[시험] 가상' then
    raise exception 'FAIL test brief %', to_jsonb(t);
  end if;
  if (select is_test from public.work_tasks where id = (n ->> 'task_id')::uuid) then raise exception 'FAIL normal brief marked'; end if;
  if not public.studio_is_test((r ->> 'content_id')::uuid) then raise exception 'FAIL marker'; end if;
  if public.studio_is_test((n ->> 'content_id')::uuid) then raise exception 'FAIL title prefix trusted'; end if;
  if public.studio_is_test(gen_random_uuid()) then raise exception 'FAIL unknown content'; end if;
  x := public.collab_create_task('[제작] 별도 시험 작업', 'content_studio', '가상', null, 3, true, true, null);
  if public.studio_is_test((n ->> 'content_id')::uuid) then raise exception 'FAIL detached test task trusted'; end if;
  begin update public.work_tasks set is_test = true where id = (n ->> 'task_id')::uuid; raise exception 'FAIL direct update';
  exception when insufficient_privilege then null; end;
  if public.studio_is_test((n ->> 'content_id')::uuid) then raise exception 'FAIL marker after update'; end if;
  perform set_config('w2.test_cid', r ->> 'content_id', false);
  raise notice 'ok: official marker only';
end $$;
-- 표식 조회 = 의뢰 읽기 범위: viewer 허용, stranger·비로그인 차단
do $$ declare u text; begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
  if not public.studio_is_test(current_setting('w2.test_cid')::uuid) then raise exception 'FAIL viewer marker'; end if;
  foreach u in array array['00000000-0000-0000-0000-000000000003', ''] loop
    perform set_config('request.jwt.claim.sub', u, false);
    begin perform public.studio_is_test(current_setting('w2.test_cid')::uuid); raise exception 'FAIL read marker %', u;
    exception when insufficient_privilege then null; end;
  end loop;
  raise notice 'ok: marker scope viewer+';
end $$;
reset role;
do $$ begin
  if (select count(*) from public.audit_logs where action = 'studio.create_test') <> 4
     or (select count(*) from public.audit_logs where action in ('studio.create', 'studio.create_test')
          and entity_id = current_setting('w2.test_cid')) <> 2 then raise exception 'FAIL audit'; end if;
  if has_function_privilege('anon', 'public.studio_is_test(uuid)', 'execute')
     or has_function_privilege('anon', 'public.studio_create_test(jsonb)', 'execute') then raise exception 'FAIL anon'; end if;
  raise notice 'studio_test_brief PASSED';
end $$;
