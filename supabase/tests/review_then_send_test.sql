-- 확정 → 파일 검수 통과 → 올리기(20270102060000). media_review_test 이후 실행. ...001 owner, ...004 editor
\set ON_ERROR_STOP 1
create temp table keep_s as select value from public.system_settings where key = 'automation.switches';
update public.system_settings set value = value || '{"publishing":true}' where key = 'automation.switches';
create function pg_temp.review(p_post uuid, p_status text, p_verdict text) returns uuid language sql as $$
  insert into public.media_reviews (post_id, snapshot_sha256, approved_at, files, agent_id, status, verdict, checks, evidence, error_code, requested_by)
  select p.id, p.snapshot_sha256, p.confirmed_at, '[]', a.id, p_status, p_verdict, case when p_status = 'done' then '[]'::jsonb end, case when p_status = 'done' then '{}'::jsonb end, case when p_status = 'failed' then 'X' end, p.created_by
    from public.publish_posts p, public.ai_agents a where p.id = p_post and a.code = 'gemini-main' returning id $$;
create function pg_temp.denied(p uuid, p_like text) returns void language plpgsql as $$
begin
  perform public.svc_publish_claim(p, 'facebook', '00000000-0000-0000-0000-000000000001', (select confirm_id from public.publish_posts where id = p), true);
  raise exception 'FAIL sent';
exception when others then if sqlerrm not like p_like then raise; end if;
end $$;
do $$
declare o constant uuid := '00000000-0000-0000-0000-000000000001'; p uuid; f text; m uuid; r uuid; r2 uuid; v jsonb; c uuid;
begin
  if has_function_privilege('anon', 'public.svc_publish_approved(uuid)', 'execute') or has_function_privilege('authenticated', 'public.svc_publish_approved(uuid)', 'execute') or not has_function_privilege('service_role', 'public.svc_publish_approved(uuid)', 'execute') then raise exception 'FAIL grant'; end if;
  perform set_config('request.jwt.claim.sub', o::text, true);
  p := public.publish_save(null, 'image', '검수 뒤 올리기', '처음 글');
  f := p || '/' || gen_random_uuid() || '.jpg';
  insert into storage.objects (bucket_id, name, metadata) values ('publish-media', f, jsonb_build_object('mimetype', 'image/jpeg', 'size', 1000, 'eTag', '"x"'));
  m := public.publish_add_media(p, f);
  perform public.svc_publish_media_checked(m, o, '"x"', 1000, jsonb_build_object('sha256', repeat('a', 64), 'width', 1080, 'height', 1350));
  c := public.publish_confirm(p, true, '{facebook}');

  -- 미검수·검수 중·실패·고칠 점·사람 확인은 모두 거부. 함수를 거치지 않은 기록도 만들 수 없다
  perform pg_temp.denied(p, 'not reviewed');
  r := pg_temp.review(p, 'running', null); perform pg_temp.denied(p, 'not reviewed'); delete from public.media_reviews where id = r;
  foreach f in array array['fix', 'human'] loop
    r := pg_temp.review(p, 'done', f); perform pg_temp.denied(p, 'not reviewed');
    if public.svc_publish_approved(r) is not null then raise exception 'FAIL approved %', f; end if;
    delete from public.media_reviews where id = r;
  end loop;
  r := pg_temp.review(p, 'failed', null); perform pg_temp.denied(p, 'not reviewed');
  begin
    insert into public.publish_deliveries (post_id, channel, snapshot_sha256, requested_by) select p, 'facebook', snapshot_sha256, o from public.publish_posts where id = p;
    raise exception 'FAIL direct insert';
  exception when others then if sqlerrm <> 'not reviewed' then raise; end if; end;

  -- 통과하면 확정 때 승인한 매체와 확정한 사람이 나온다
  r := pg_temp.review(p, 'done', 'pass');
  v := public.svc_publish_approved(r);
  if v <> jsonb_build_object('post_id', p, 'confirm_id', c, 'user_id', o, 'channels', '["facebook"]'::jsonb) then raise exception 'FAIL target %', v; end if;

  -- 승인 없이 다시 확정하면 자동으로 올리지 않는다. 앞선 검수의 승인도 새 확정에 쓰이지 않는다
  perform public.publish_close(p, 'draft');
  if public.svc_publish_approved(r) is not null then raise exception 'FAIL draft'; end if;
  update public.media_reviews set approved_at = approved_at - interval '1 minute' where id = r; -- 한 트랜잭션이라 확정 시각이 같아지는 것을 피한다
  perform public.publish_confirm(p, true, '{facebook}');
  if public.svc_publish_approved(r) is not null then raise exception 'FAIL old confirm'; end if;
  perform public.publish_close(p, 'draft');

  -- 글을 고치면 지난 통과로 올릴 수 없다
  perform public.publish_save(p, null, '검수 뒤 올리기', '고친 글');
  perform public.publish_confirm(p, true, '{facebook}');
  perform pg_temp.denied(p, 'not reviewed');
  r2 := pg_temp.review(p, 'done', 'pass');
  -- 확정한 사람의 권한이 사라졌거나 스위치를 껐으면 통과해도 올리지 않는다
  update public.system_settings set value = value || '{"publishing":false}' where key = 'automation.switches';
  perform pg_temp.denied(p, 'publishing is off');
  update public.system_settings set value = value || '{"publishing":true}' where key = 'automation.switches';
  update public.publish_posts set confirmed_by = '00000000-0000-0000-0000-000000000004' where id = p; -- 지금은 admin 이 아닌 사람
  v := public.svc_publish_approved(r2);
  begin
    perform public.svc_publish_claim(p, 'facebook', (v ->> 'user_id')::uuid, (v ->> 'confirm_id')::uuid, true);
    raise exception 'FAIL demoted';
  exception when insufficient_privilege then null; end;
  update public.publish_posts set confirmed_by = o where id = p;
  v := public.svc_publish_approved(r2);
  if public.svc_publish_claim(p, 'facebook', (v ->> 'user_id')::uuid, (v ->> 'confirm_id')::uuid, true) ->> 'delivery_id' is null then raise exception 'FAIL claim'; end if;
  if public.svc_publish_claim(p, 'facebook', o, (v ->> 'confirm_id')::uuid, true) <> '{"blocked":"preparing"}' then raise exception 'FAIL twice'; end if;
end $$;
update public.system_settings set value = (select value from keep_s) where key = 'automation.switches';
\echo PASSED review_then_send_test
