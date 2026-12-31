-- 릴스·공개 확인(20261231190000). publish_base_test 이후 실행. ...001 owner, ...004 editor
\set ON_ERROR_STOP 1
create temp table keep_r as select value from public.system_settings where key = 'automation.switches';
create function pg_temp.fails(q text, p_like text) returns void language plpgsql as $$
declare ok boolean := false; begin
  begin execute q; ok := true; exception when others then if sqlerrm not like p_like then raise exception 'FAIL % → %', q, sqlerrm; end if; end;
  if ok then raise exception 'FAIL allowed: %', q; end if;
end $$;
create function pg_temp.video(p_ms int, p_w int, p_h int) returns uuid language plpgsql as $$
declare p uuid; v text; m uuid; begin
  p := public.publish_save(null, 'video', '릴스', '새해 인사');
  v := p || '/' || gen_random_uuid() || '.mp4';
  insert into storage.objects (bucket_id, name, metadata) values ('publish-media', v, jsonb_build_object('mimetype', 'video/mp4', 'size', 1000, 'eTag', '"' || md5(v) || '"'));
  m := public.publish_add_media(p, v);
  perform public.svc_publish_media_checked(m, '00000000-0000-0000-0000-000000000001', storage_etag, file_size, jsonb_build_object('sha256', repeat('b', 64), 'width', p_w, 'height', p_h, 'duration_ms', p_ms, 'codec', 'avc1')) from public.publish_media where id = m;
  return p;
end $$;

do $$ declare f text; begin
  foreach f in array array['public.svc_publish_sending(uuid, text)', 'public.svc_publish_check_target(uuid, uuid)', 'public.svc_publish_checked(uuid, text, boolean, text, text)'] loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute') or not has_function_privilege('service_role', f, 'execute') then raise exception 'FAIL grant %', f; end if;
  end loop;
  if has_function_privilege('anon', 'public.publish_confirm(uuid, boolean, text[], timestamptz)', 'execute') or not has_function_privilege('authenticated', 'public.publish_confirm(uuid, boolean, text[], timestamptz)', 'execute') then raise exception 'FAIL confirm grant'; end if;
end $$;

do $$
declare o constant uuid := '00000000-0000-0000-0000-000000000001'; e constant uuid := '00000000-0000-0000-0000-000000000004'; p uuid; d uuid; v jsonb; r record;
begin
  perform set_config('request.jwt.claim.sub', o::text, true);
  update public.system_settings set value = value || '{"publishing":true}' where key = 'automation.switches';
  -- 규격
  p := pg_temp.video(20000, 1080, 1920);
  if private.publish_issues(p) -> 'channels' -> 'facebook' <> '[]' then raise exception 'FAIL fit'; end if;
  p := pg_temp.video(91000, 1080, 1080);
  if jsonb_array_length(private.publish_issues(p) -> 'channels' -> 'facebook') <> 2 then raise exception 'FAIL facebook'; end if;
  p := pg_temp.video(20000, 480, 854);
  if jsonb_array_length(private.publish_issues(p) -> 'channels' -> 'facebook') <> 1 then raise exception 'FAIL small'; end if;
  p := pg_temp.video(20000, 2160, 3840);
  if jsonb_array_length(private.publish_issues(p) -> 'channels' -> 'instagram') <> 1 then raise exception 'FAIL wide'; end if;
  -- 확정과 함께 매체 승인: 맞지 않는 매체는 거부, 확정을 풀면 사라진다
  p := pg_temp.video(120000, 1080, 1920);
  perform pg_temp.fails(format('select public.publish_confirm(%L, true, %L)', p, '{facebook}'), 'not ready: 페이스북%');
  perform pg_temp.fails(format('select public.publish_confirm(%L, true, %L)', p, '{naver}'), 'invalid channel');
  perform pg_temp.fails(format('select public.publish_confirm(%L, true, %L, %L)', p, '{instagram}', '2020-01-01'), 'post is changed');
  perform public.publish_confirm(p, true, '{instagram}', (select updated_at from public.publish_posts where id = p));
  if (select approved_channels from public.publish_posts where id = p) <> '{instagram}' then raise exception 'FAIL approved'; end if;
  perform public.publish_close(p, 'draft');
  if (select approved_channels from public.publish_posts where id = p) is not null then raise exception 'FAIL approval kept'; end if;
  perform public.publish_confirm(p, true);
  if (select approved_channels from public.publish_posts where id = p) is not null then raise exception 'FAIL no channels'; end if;
  perform public.publish_close(p, 'draft');
  perform public.publish_confirm(p, true, '{instagram}');

  -- 공개 요청 직전에 번호를 남기고, 결과 모름은 올라간 것이 확인될 때만 풀린다
  d := (public.svc_publish_claim(p, 'instagram', o) ->> 'delivery_id')::uuid;
  if not exists (select 1 from public.audit_logs where action = 'publish.claim' and entity_id = d::text and details ->> 'approved_at_confirm' = 'true') then raise exception 'FAIL claim audit'; end if;
  perform pg_temp.fails(format('select public.svc_publish_check_target(%L, %L)', d, o), 'nothing to check');
  perform public.svc_publish_sending(d, '555');
  perform pg_temp.fails(format('select public.svc_publish_check_target(%L, %L)', d, o), 'nothing to check');
  perform pg_temp.fails(format('select public.svc_publish_checked(%L, %L, true, null, null)', d, 'public'), 'nothing to check');
  update public.publish_deliveries set updated_at = now() - interval '16 minutes' where id = d;
  perform pg_temp.fails(format('select public.svc_publish_check_target(%L, %L)', d, e), 'user not allowed');
  v := public.svc_publish_check_target(d, o);
  if v ->> 'ref' <> '555' or v ->> 'kind' <> 'video' or (select status from public.publish_deliveries where id = d) <> 'uncertain' then raise exception 'FAIL target %', v; end if;
  if public.svc_publish_checked(d, 'not_public', false, null, null) <> 'uncertain' then raise exception 'FAIL opened'; end if;
  -- 처리 중에는 '올라가지 않음'으로 풀 수 없다
  perform public.svc_publish_checked(d, 'processing', false, null, null);
  perform pg_temp.fails(format('select public.publish_resolve(%L, false)', d), 'still processing');
  if public.svc_publish_claim(p, 'instagram', o) <> '{"blocked":"uncertain"}' then raise exception 'FAIL resend'; end if;
  perform pg_temp.fails(format('select public.svc_publish_checked(%L, %L, false, null, null)', d, 'maybe'), 'invalid state');
  -- 사람이 잘못 정리한 직후 올라간 것이 확인되면 되돌린다
  perform public.svc_publish_checked(d, 'unknown', false, null, null);
  perform public.publish_resolve(d, false);
  perform pg_temp.fails(format('select public.svc_publish_checked(%L, %L, false, null, null)', d, 'unknown'), 'nothing to check');
  if public.svc_publish_checked(d, 'public', true, '777', 'https://www.instagram.com/reel/x') <> 'published' then raise exception 'FAIL published'; end if;
  select * into r from public.publish_deliveries where id = d;
  if r.external_id <> '777' or r.public_state <> 'public' or r.error_code is not null or r.finished_at is null then raise exception 'FAIL row %', r; end if;
  -- 나중에 매체에서 안 보여도 게시 기록과 주소는 남고 다시 보내지 않는다
  if public.svc_publish_checked(d, 'not_public', false, null, null) <> 'published' then raise exception 'FAIL later'; end if;
  if public.svc_publish_claim(p, 'instagram', o) <> '{"blocked":"published"}' then raise exception 'FAIL republish'; end if;
  v := (select x -> 'deliveries' -> 0 from jsonb_array_elements(public.publish_list()) x where x ->> 'id' = p::text);
  if v ->> 'public_state' <> 'not_public' or v ->> 'permalink' is null then raise exception 'FAIL list %', v; end if;
end $$;
update public.system_settings set value = (select value from keep_r) where key = 'automation.switches';
\echo PASSED publish_reels_test
