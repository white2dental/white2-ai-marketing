-- 업로드 공통 기반(20261231180000). room_production_test 이후 실행. ...001 owner, ...002 viewer, ...004 editor
\set ON_ERROR_STOP 1
create temp table keep_u as select value from public.system_settings where key = 'automation.switches';
create function pg_temp.sub(p text) returns void language sql as $$ select set_config('request.jwt.claim.sub', p, true) $$;
create function pg_temp.sw(b boolean) returns void language sql as $$ update public.system_settings set value = value || jsonb_build_object('publishing', b) where key = 'automation.switches' $$;
-- 저장소에 올라온 파일을 흉내 낸다
create function pg_temp.file(p_post uuid, p_mime text default 'image/jpeg', p_size bigint default 1000) returns uuid language plpgsql as $$
declare v text := p_post || '/' || gen_random_uuid() || case p_mime when 'video/mp4' then '.mp4' else '.jpg' end;
begin
  insert into storage.objects (bucket_id, name, metadata) values ('publish-media', v, jsonb_build_object('mimetype', p_mime, 'size', p_size, 'eTag', '"' || md5(v) || '"'));
  return public.publish_add_media(p_post, v);
end $$;
create function pg_temp.checked(p_media uuid, p_info jsonb default '{}') returns text language sql as $$
  select public.svc_publish_media_checked(p_media, '00000000-0000-0000-0000-000000000001', storage_etag, file_size,
    jsonb_build_object('sha256', repeat('a', 64), 'width', 1080, 'height', 1350) || p_info) from public.publish_media where id = p_media $$;
-- 기대한 오류가 나는지
-- 지금 확정한 내용이 파일 검수를 통과한 것으로 만든다(20270102060000 부터 전송의 조건)
create function pg_temp.pass(p_post uuid) returns void language sql as $$
  insert into public.media_reviews (post_id, snapshot_sha256, approved_at, files, agent_id, status, verdict, checks, evidence, requested_by)
  select p.id, p.snapshot_sha256, p.confirmed_at, '[]', a.id, 'done', 'pass', '[]', '{}', p.created_by from public.publish_posts p, public.ai_agents a where p.id = p_post and a.code = 'gemini-main' $$;
create function pg_temp.fails(q text, p_like text) returns void language plpgsql as $$
declare ok boolean := false; begin
  begin execute q; ok := true; exception when others then if sqlerrm not like p_like then raise exception 'FAIL % → %', q, sqlerrm; end if; end;
  if ok then raise exception 'FAIL allowed: %', q; end if;
end $$;

do $$ declare t text; f regprocedure; begin
  foreach t in array array['publish_posts', 'publish_media', 'publish_deliveries'] loop
    if has_table_privilege('anon', 'public.' || t, 'select') or has_table_privilege('authenticated', 'public.' || t, 'insert,update,delete') or has_table_privilege('service_role', 'public.' || t, 'insert,update,delete')
      then raise exception 'FAIL table %', t; end if;
  end loop;
  for f in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private') and (p.proname like 'publish\_%' or p.proname like 'svc\_publish\_%') loop
    if has_function_privilege('anon', f, 'execute') or (f::text like '%svc_publish%' and has_function_privilege('authenticated', f, 'execute')) then raise exception 'FAIL function %', f; end if;
  end loop;
  if (select public or file_size_limit <> 52428800 from storage.buckets where id = 'publish-media') then raise exception 'FAIL bucket'; end if;
end $$;

do $$
declare
  o constant text := '00000000-0000-0000-0000-000000000001'; e constant text := '00000000-0000-0000-0000-000000000004'; w constant text := '00000000-0000-0000-0000-000000000002';
  p uuid; a uuid; b uuid; d uuid; v jsonb; i jsonb; gone text[];
begin
  perform pg_temp.sw(false);
  perform pg_temp.sub(w);
  perform pg_temp.fails($q$select public.publish_save(null, 'image', '제목', '')$q$, 'insufficient%');
  perform public.publish_list();
  perform pg_temp.sub('');
  perform pg_temp.fails('select public.publish_list()', 'not authorized');

  -- 편집자가 만들고 파일을 담는다
  perform pg_temp.sub(e);
  perform pg_temp.fails($q$select public.publish_save(null, 'image', '제목', '문의 010-1234-5678')$q$, 'personal data%');
  perform pg_temp.fails($q$select public.publish_save(null, 'gif', '제목', '')$q$, 'invalid kind');
  p := public.publish_save(null, 'image', ' 송년 인사 ', '감사합니다');
  a := pg_temp.file(p); b := pg_temp.file(p);
  perform pg_temp.fails(format('select pg_temp.file(%L, %L)', p, 'video/mp4'), 'invalid path');
  perform pg_temp.fails(format('select public.publish_add_media(%L, %L)', p, p || '/' || gen_random_uuid() || '.jpg'), 'storage object not found');
  gone := public.publish_arrange(p, array[b, a]);
  if gone <> '{}' or (select array_agg(id order by position) from public.publish_media where post_id = p) <> array[b, a] then raise exception 'FAIL order'; end if;
  perform pg_temp.fails(format('select public.publish_arrange(%L, array[%L, %L]::uuid[])', p, a, a), 'invalid file list');
  -- 등록된 파일은 지울 수 없고, 빼면 지울 수 있다
  if private.publish_object_deletable((select storage_path from public.publish_media where id = a)) then raise exception 'FAIL deletable'; end if;
  gone := public.publish_arrange(p, array[a]);
  if cardinality(gone) <> 1 or not private.publish_object_deletable(gone[1]) or (select position from public.publish_media where id = a) <> 1 then raise exception 'FAIL remove %', gone; end if;

  -- 확정: 관리자만, 파일 확인과 환자 정보 확인이 끝나야
  perform pg_temp.fails(format('select public.publish_confirm(%L, true)', p), 'insufficient%');
  perform pg_temp.sub(o);
  perform pg_temp.fails(format('select public.publish_confirm(%L, true)', p), 'not ready: 파일 확인%');
  if pg_temp.checked(a, '{"error":"BROKEN"}') <> 'failed' then raise exception 'FAIL broken'; end if;
  perform pg_temp.fails(format('select public.publish_confirm(%L, true)', p), 'not ready: 쓸 수 없는%');
  if pg_temp.checked(a) <> 'verified' then raise exception 'FAIL verified'; end if;
  perform pg_temp.fails(format('select public.publish_confirm(%L, false)', p), 'patient check%');
  perform pg_temp.fails(format('select public.svc_publish_claim(%L, %L, %L)', p, 'instagram', o), 'publishing is off');
  perform pg_temp.sw(true);
  perform pg_temp.fails(format('select public.svc_publish_claim(%L, %L, %L)', p, 'instagram', o), 'post is draft');
  perform public.publish_confirm(p, true);
  perform pg_temp.pass(p);
  perform pg_temp.fails(format('select public.publish_save(%L, null, %L, %L)', p, '바꿈', ''), 'post is confirmed');
  perform pg_temp.fails(format('select pg_temp.file(%L)', p), 'post is confirmed');
  if private.publish_object_insertable(p || '/' || gen_random_uuid() || '.jpg') then raise exception 'FAIL insertable after confirm'; end if;

  -- 전송: 관리자·맞는 매체만, 매체마다 한 번
  perform pg_temp.fails(format('select public.svc_publish_claim(%L, %L, %L)', p, 'instagram', e), 'user not allowed');
  perform pg_temp.fails(format('select public.svc_publish_claim(%L, %L, %L)', p, 'youtube', o), 'not fit: 영상만%');
  perform pg_temp.fails(format('select public.svc_publish_claim(%L, %L, %L)', p, 'naver', o), 'invalid channel');
  v := public.svc_publish_claim(p, 'instagram', o::uuid); d := (v ->> 'delivery_id')::uuid;
  if v ->> 'body' <> '감사합니다' or jsonb_array_length(v -> 'media') <> 1 then raise exception 'FAIL claim %', v; end if;
  if public.svc_publish_claim(p, 'instagram', o::uuid) <> '{"blocked":"preparing"}' then raise exception 'FAIL double'; end if;
  perform pg_temp.fails(format('select public.publish_close(%L, %L)', p, 'draft'), 'already sent');
  perform pg_temp.fails(format('select public.svc_publish_finish(%L, %L, null, null, null)', d, 'published'), 'invalid delivery%');
  -- 준비 중 스위치를 끄면 공개 요청으로 넘어가지 못한다
  perform pg_temp.sw(false);
  perform pg_temp.fails(format('select public.svc_publish_sending(%L)', d), 'publishing is off');
  perform pg_temp.sw(true);
  perform public.svc_publish_finish(d, 'not_sent', null, null, 'PREPARE_FAILED');
  perform pg_temp.fails(format('select public.svc_publish_sending(%L)', d), 'delivery is not preparing');

  -- 보내다 멈추면 결과 모름으로 막히고, 사람이 확인해 정리한다
  d := (public.svc_publish_claim(p, 'instagram', o::uuid) ->> 'delivery_id')::uuid;
  perform public.svc_publish_sending(d);
  perform pg_temp.fails(format('select public.svc_publish_finish(%L, %L, null, null, null)', d, 'not_sent'), 'invalid delivery%');
  update public.publish_deliveries set updated_at = now() - interval '16 minutes' where id = d;
  v := public.svc_publish_claim(p, 'instagram', o::uuid);
  if v <> '{"blocked":"uncertain"}' or (select status from public.publish_deliveries where id = d) <> 'uncertain' then raise exception 'FAIL stalled'; end if;
  perform pg_temp.fails(format('select public.publish_resolve(%L, true, %L)', d, 'javascript:x'), 'invalid result');
  perform pg_temp.sub(e);
  perform pg_temp.fails(format('select public.publish_resolve(%L, true)', d), 'insufficient%');
  perform pg_temp.sub(o);
  perform public.publish_resolve(d, true, 'https://www.instagram.com/p/x');
  if public.svc_publish_claim(p, 'instagram', o::uuid) <> '{"blocked":"published"}' then raise exception 'FAIL republish'; end if;
  -- 다른 매체는 따로. 준비 중 멈춘 기록은 보내지 않은 것으로 정리돼 다시 시작할 수 있다
  d := (public.svc_publish_claim(p, 'facebook', o::uuid) ->> 'delivery_id')::uuid;
  update public.publish_deliveries set updated_at = now() - interval '16 minutes' where id = d;
  v := public.svc_publish_claim(p, 'facebook', o::uuid);
  if v ->> 'delivery_id' is null or (select status from public.publish_deliveries where id = d) <> 'not_sent' then raise exception 'FAIL restart'; end if;
  i := (select x from jsonb_array_elements(public.publish_list()) x where x ->> 'id' = p::text);
  if jsonb_array_length(i -> 'deliveries') <> 4 or i ->> 'title' <> '송년 인사' then raise exception 'FAIL list %', i; end if;

  -- 확정 뒤 저장소 파일이 바뀌면 보내지 않는다
  p := public.publish_save(null, 'image', '교체', ''); a := pg_temp.file(p); perform pg_temp.checked(a); perform public.publish_confirm(p, true);
  update storage.objects set metadata = metadata || '{"eTag":"\"other\""}' where name = (select storage_path from public.publish_media where id = a);
  perform pg_temp.fails(format('select public.svc_publish_claim(%L, %L, %L)', p, 'facebook', o), 'content changed%');
  perform pg_temp.sub(e);
  perform pg_temp.fails(format('select public.publish_close(%L, %L)', p, 'draft'), 'insufficient%');
  perform pg_temp.sub(o);
  perform public.publish_close(p, 'draft');
  if (select status || coalesce(snapshot_sha256, '-') from public.publish_posts where id = p) <> 'draft-' then raise exception 'FAIL reopen'; end if;
  perform public.publish_close(p, 'cancelled');
  perform pg_temp.fails(format('select public.publish_close(%L, %L)', p, 'draft'), 'post is cancelled');

  -- 매체별 조건
  p := public.publish_save(null, 'video', '영상 <1>', repeat('가', 501)); a := pg_temp.file(p, 'video/mp4');
  perform pg_temp.fails(format('select pg_temp.file(%L, %L)', p, 'video/mp4'), 'too many files');
  perform pg_temp.checked(a, '{"duration_ms":2000,"codec":"avc1"}');
  i := private.publish_issues(p) -> 'channels';
  if jsonb_array_length(i -> 'instagram') <> 1 or jsonb_array_length(i -> 'facebook') <> 2 or jsonb_array_length(i -> 'threads') <> 1 or jsonb_array_length(i -> 'youtube') <> 1 or jsonb_array_length(i -> 'tiktok') <> 1 then raise exception 'FAIL video %', i; end if;
  perform pg_temp.checked(a, '{"duration_ms":2000,"codec":"av01"}');
  if private.publish_issues(p) -> 'common' ->> 0 not like '지원하지 않는 영상%' then raise exception 'FAIL codec'; end if;
  p := public.publish_save(null, 'image', '긴 그림', ''); a := pg_temp.file(p, 'image/jpeg', 9000000); perform pg_temp.checked(a, '{"height":1920}');
  if jsonb_array_length(private.publish_issues(p) -> 'channels' -> 'instagram') <> 2 then raise exception 'FAIL image %', private.publish_issues(p); end if;
end $$;

-- 단톡방 초안: 확정한 것만, 그 뒤 초안이 바뀌면 확정 불가, 같은 확정본은 한 꾸러미
do $$
declare o constant text := '00000000-0000-0000-0000-000000000001'; r record; p uuid; a uuid;
begin
  perform pg_temp.sub(o);
  insert into public.ai_rooms (title, created_by) values ('업로드 시험', o::uuid) returning id into p;
  insert into public.ai_room_productions (room_id, round) values (p, 1);
  select room_id, round, confirmed_at into r from public.ai_room_productions where room_id = p;
  update public.ai_room_productions set confirmed_at = null where room_id = r.room_id and round = r.round;
  perform pg_temp.fails(format('select public.publish_save(null, %L, %L, %L, %L, %s)', 'image', '단톡방', '', r.room_id, r.round), 'room draft is not confirmed');
  update public.ai_room_productions set confirmed_at = now() where room_id = r.room_id and round = r.round;
  p := public.publish_save(null, 'image', '단톡방', '', r.room_id, r.round);
  if public.publish_save(null, 'image', '또', '', r.room_id, r.round) <> p then raise exception 'FAIL twice'; end if;
  a := pg_temp.file(p); perform pg_temp.checked(a);
  update public.ai_room_productions set confirmed_at = null where room_id = r.room_id and round = r.round;
  perform pg_temp.fails(format('select public.publish_confirm(%L, true)', p), 'not ready: 단톡방 초안%');
  update public.ai_room_productions set confirmed_at = r.confirmed_at where room_id = r.room_id and round = r.round;
end $$;

-- 저장소 정책(RLS)
do $$
declare p uuid; n int;
begin
  perform pg_temp.sub('00000000-0000-0000-0000-000000000004');
  p := public.publish_save(null, 'image', 'RLS', '');
  set local role authenticated;
  insert into storage.objects (bucket_id, name) values ('publish-media', p || '/' || gen_random_uuid() || '.jpg');
  begin insert into storage.objects (bucket_id, name) values ('publish-media', p || '/x.html'); raise exception 'FAIL path'; exception when insufficient_privilege then null; end;
  update storage.objects set name = name where bucket_id = 'publish-media'; get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL overwrite'; end if;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
  begin insert into storage.objects (bucket_id, name) values ('publish-media', p || '/' || gen_random_uuid() || '.jpg'); raise exception 'FAIL viewer upload'; exception when insufficient_privilege then null; end;
  reset role;
end $$;
update public.system_settings set value = (select value from keep_u) where key = 'automation.switches';
\echo PASSED publish_base_test
