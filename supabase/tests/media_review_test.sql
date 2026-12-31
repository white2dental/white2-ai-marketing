-- 실제 파일 검수(20261231200000). publish_base_test 이후 실행. ...001 owner, ...002 viewer, ...004 editor
\set ON_ERROR_STOP 1
create temp table keep_m as select key, value from public.system_settings where key in ('automation.switches', 'automation.worker', 'budget.limits', 'budget.monthly_krw');
update public.ai_agents a set default_model_id = m.id from public.ai_models m where a.code = 'gemini-main' and m.platform_id = a.platform_id and m.model_code = 'gemini-3.8-flash';  -- 앞선 시험이 모델 지정을 비운다
create function pg_temp.sw(b boolean) returns void language sql as $$ update public.system_settings set value = value || jsonb_build_object('quality_review', b) where key = 'automation.switches' $$;
create function pg_temp.sub(p text) returns void language sql as $$ select set_config('request.jwt.claim.sub', p, true) $$;
create function pg_temp.post(p_mime text) returns uuid language plpgsql as $$
declare p uuid; v text; m uuid;
begin
  p := public.publish_save(null, case p_mime when 'video/mp4' then 'video' else 'image' end, '검수 시험', '본문');
  v := p || '/' || gen_random_uuid() || case p_mime when 'video/mp4' then '.mp4' else '.jpg' end;
  insert into storage.objects (bucket_id, name, metadata) values ('publish-media', v, jsonb_build_object('mimetype', p_mime, 'size', 1000, 'eTag', '"x"'));
  m := public.publish_add_media(p, v);
  perform public.svc_publish_media_checked(m, '00000000-0000-0000-0000-000000000001', '"x"', 1000,
    jsonb_build_object('sha256', repeat('a', 64), 'width', 1080, 'height', 1920) || case p_mime when 'video/mp4' then '{"duration_ms":8000,"codec":"avc1"}'::jsonb else '{}' end);
  return p;
end $$;
-- 확정(관리자, 환자 정보 없음 확인). p_body 가 있으면 확정을 풀고 고친 뒤 다시 확정
create function pg_temp.ok(p uuid, p_body text default null) returns void language plpgsql as $$
begin
  perform pg_temp.sub('00000000-0000-0000-0000-000000000001');
  if p_body is not null then perform public.publish_close(p, 'draft'); perform public.publish_save(p, null, '검수 시험', p_body); end if;
  perform public.publish_confirm(p, true);
end $$;
create function pg_temp.want(v jsonb, p text) returns void language plpgsql as $$ begin if v ->> 'error' is distinct from p then raise exception 'FAIL want % got %', p, v; end if; end $$;

do $$ declare f regprocedure; begin
  if has_table_privilege('anon', 'public.media_reviews', 'select') or has_table_privilege('authenticated', 'public.media_reviews', 'insert,update,delete') or has_table_privilege('service_role', 'public.media_reviews', 'select,insert,update,delete') then raise exception 'FAIL table'; end if;
  if not (select relrowsecurity from pg_class where oid = 'public.media_reviews'::regclass) then raise exception 'FAIL rls'; end if;
  for f in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private') and p.proname like '%media\_review%' loop
    if has_function_privilege('anon', f, 'execute') or (f::text like '%svc_%' and has_function_privilege('authenticated', f, 'execute')) then raise exception 'FAIL function %', f; end if;
  end loop;
end $$;

do $$
declare
  o constant uuid := '00000000-0000-0000-0000-000000000001'; e constant uuid := '00000000-0000-0000-0000-000000000004'; w constant uuid := '00000000-0000-0000-0000-000000000002';
  p uuid; i uuid; v jsonb; s text; n int; ok jsonb := '{"verdict":"pass","checks":[],"evidence":{"tokens":{"VIDEO":2000}},"files":[]}';
begin
  ok := jsonb_set(ok, '{files}', jsonb_build_array(repeat('a', 64)));
  perform pg_temp.sub(e::text);
  p := pg_temp.post('video/mp4');
  perform pg_temp.sw(false);
  perform pg_temp.want(public.svc_media_review_begin(p, e), 'SWITCH_OFF');
  perform pg_temp.sw(true);
  begin perform public.svc_media_review_begin(p, w); raise exception 'FAIL viewer'; exception when insufficient_privilege then null; end;
  if public.media_review_get(p) is not null then raise exception 'FAIL empty'; end if;
  -- 환자 정보 없음을 확인한 확정이 없으면 외부로 보낼 요청을 만들 수 없다
  perform pg_temp.want(public.svc_media_review_begin(p, o), 'NOT_CONFIRMED');
  perform pg_temp.ok(p);
  update public.publish_posts set body = '문의 010-0000-0000' where publish_posts.id = p;
  perform pg_temp.want(public.svc_media_review_begin(p, o), 'CHANGED');
  update public.publish_posts set snapshot_sha256 = private.publish_snapshot(p) where publish_posts.id = p;
  perform pg_temp.want(public.svc_media_review_begin(p, o), 'PERSONAL_DATA');
  update public.publish_posts set body = '본문' where publish_posts.id = p;
  update public.publish_posts set snapshot_sha256 = private.publish_snapshot(p) where publish_posts.id = p;
  if exists (select 1 from public.media_reviews where post_id = p) then raise exception 'FAIL request without approval'; end if;
  i := (public.svc_media_review_begin(p, e) ->> 'id')::uuid;
  perform pg_temp.want(public.svc_media_review_begin(p, e), 'IN_PROGRESS');
  v := public.svc_media_review_take(i);
  if v #>> '{files,0,sha256}' <> repeat('a', 64) or v ->> 'kind' <> 'video' then raise exception 'FAIL take %', v; end if;
  if public.svc_media_review_take(i) is not null then raise exception 'FAIL take twice'; end if;

  -- 한도가 없으면 부르지 않고, 있으면 한 번만 잡는다
  update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
  update public.system_settings set value = '{"usd_krw_rate":1500,"daily_krw":100000,"per_task_krw":100000,"per_call_max_krw":220}' where key = 'budget.limits';
  update public.system_settings set value = '{"total":1000000,"by_platform":{"openai":1000000,"anthropic":1000000}}' where key = 'budget.monthly_krw';
  perform pg_temp.want(public.svc_media_review_reserve(i, 5000), 'BUDGET_NOT_CONFIGURED');
  update public.system_settings set value = '{"total":1000000,"by_platform":{"openai":1000000,"anthropic":1000000,"google":1000000}}' where key = 'budget.monthly_krw';
  perform pg_temp.want(public.svc_media_review_reserve(i, 200000), 'PER_CALL_LIMIT');
  update public.system_settings set value = value || '{"emergency_stop":true}' where key = 'automation.worker';
  perform pg_temp.want(public.svc_media_review_reserve(i, 5000), 'EMERGENCY_STOP');
  update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
  v := public.svc_media_review_reserve(i, 5000);
  if v ->> 'platform' <> 'google' or not (v ->> 'ok')::boolean then raise exception 'FAIL reserve %', v; end if;
  perform pg_temp.want(public.svc_media_review_reserve(i, 5000), 'NOT_RUNNING');
  if public.svc_media_review_finish(i, 'committed', 4000, 500, 'rq', null, ok) <> 'done' then raise exception 'FAIL finish %', (select error_code from public.media_reviews x where x.id = i); end if;
  if (select status || ack_action from public.budget_reservations where request_key = 'media:' || i) <> 'committedmedia_review' then raise exception 'FAIL settle'; end if;
  v := public.media_review_get(p);
  if v ->> 'verdict' <> 'pass' or not (v ->> 'current')::boolean then raise exception 'FAIL get %', v; end if;
  -- 결과는 다시 쓰이지 않고, 같은 내용은 다시 부르지 않는다
  perform public.svc_media_review_finish(i, 'committed', 1, 1, null, 'X', null);
  if public.media_review_get(p) is distinct from v then raise exception 'FAIL overwrite'; end if;
  perform pg_temp.want(public.svc_media_review_begin(p, e), 'ALREADY_REVIEWED');

  -- 글이 바뀌면 지난 검수가 되고 다시 검수할 수 있다. 시작 전에 또 바뀌면 부르지 않는다
  perform pg_temp.ok(p, '고친 글');
  if (public.media_review_get(p) ->> 'current')::boolean then raise exception 'FAIL stale'; end if;
  i := (public.svc_media_review_begin(p, o) ->> 'id')::uuid;
  perform pg_temp.ok(p, '또 고친 글');
  if public.svc_media_review_take(i) is not null or public.media_review_get(p) ->> 'error' <> 'CHANGED' then raise exception 'FAIL changed'; end if;

  -- 파일을 읽는 사이 확정이 풀리거나 내용이 바뀌면 호출 직전에 막힌다. 같은 글로 되돌려 다시 확정해도 새 확정이다
  for s, v in values ('NOT_CONFIRMED', '1'::jsonb), ('CHANGED', '2') loop
    i := (public.svc_media_review_begin(p, o) ->> 'id')::uuid;
    perform public.svc_media_review_take(i);
    if s = 'CHANGED' then
      perform pg_temp.ok(p, '다른 글');
      perform pg_temp.want(public.svc_media_review_reserve(i, 5000), 'CHANGED');
      perform pg_temp.ok(p, '또 고친 글');
      update public.publish_posts set confirmed_at = now() + interval '1 second' where publish_posts.id = p;
    else perform public.publish_close(p, 'draft'); end if;
    perform pg_temp.want(public.svc_media_review_reserve(i, 5000), s);
    if exists (select 1 from public.budget_reservations where request_key = 'media:' || i) then raise exception 'FAIL reserved'; end if;
    perform public.svc_media_review_finish(i, null, null, null, null, s, null);
    if s = 'NOT_CONFIRMED' then perform public.publish_confirm(p, true); end if;
  end loop;

  -- 파일을 읽은 근거가 없거나 다른 파일이거나 정산되지 않으면 완료가 아니다. 비용 기록은 남는다
  for s, v in values ('NOT_OPENED', jsonb_set(ok, '{evidence,tokens}', '{}')), ('NOT_OPENED', jsonb_set(ok, '{evidence,tokens}', '{"IMAGE":5}')),
      ('FILE_MISMATCH', jsonb_set(ok, '{files}', jsonb_build_array(repeat('b', 64)))), ('BAD_ANSWER', ok - 'verdict'), ('BILLING_UNCERTAIN', ok) loop
    i := (public.svc_media_review_begin(p, o) ->> 'id')::uuid;
    perform public.svc_media_review_take(i); perform public.svc_media_review_reserve(i, 5000);
    if public.svc_media_review_finish(i, case s when 'BILLING_UNCERTAIN' then 'uncertain' else 'committed' end, 10, 10, null, null, v) <> 'failed' or public.media_review_get(p) ->> 'error' <> s
       or public.media_review_get(p) -> 'verdict' <> 'null'::jsonb then raise exception 'FAIL % %', s, public.media_review_get(p); end if;
  end loop;
  select count(*) into n from public.api_usage u join public.budget_reservations b on b.usage_id = u.id where b.result_ref like 'media:%';
  if n <> 6 then raise exception 'FAIL usage %', n; end if;
  -- 예약 없이 완료할 수 없다
  i := (public.svc_media_review_begin(p, o) ->> 'id')::uuid;
  perform public.svc_media_review_take(i);
  if public.svc_media_review_finish(i, 'committed', 1, 1, null, null, ok) <> 'failed' then raise exception 'FAIL no reservation'; end if;

  -- 멈춘 검수는 15분 뒤 정리되고 다시 할 수 있다
  i := (public.svc_media_review_begin(p, o) ->> 'id')::uuid;
  update public.media_reviews x set updated_at = now() - interval '16 minutes' where x.id = (select y.id from public.media_reviews y where y.post_id = p and y.status = 'queued');
  if not (public.media_review_get(p) ->> 'stalled')::boolean then raise exception 'FAIL stalled'; end if;
  if public.svc_media_review_begin(p, o) ->> 'id' is null or (select x.error_code from public.media_reviews x where x.id = i) <> 'STALLED' then raise exception 'FAIL reclaim'; end if;
end $$;
update public.system_settings s set value = k.value from keep_m k where k.key = s.key;
\echo PASSED media_review_test
