-- YouTube 비공개 시험 업로드 원장(20261231000200). 가상 암호문·해시만. ...001 owner, ...002 viewer
\set ON_ERROR_STOP 1
insert into auth.sessions (id, user_id) values
  ('20000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001'),
  ('20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000002');
create function pg_temp.eq(got text, want text, what text) returns void language plpgsql as $$
begin if got is distinct from want then raise exception 'FAIL %: got % want %', what, got, want; end if; end $$;
create function pg_temp.grant_(n int default 1, secs int default 3599) returns text language sql as $$
  select coalesce(r ->> 'error', 'ok') from public.svc_youtube_grant_save(('00000000-0000-0000-0000-00000000000' || n)::uuid, ('20000000-0000-0000-0000-00000000000' || n)::uuid,
    'UCb6Q3lR-8TW-d5q9PvKJ8Bw', 'v1.aa.bb.cc', secs) r $$;
create function pg_temp.begin_(n int default 1) returns text language sql as $$
  select coalesce(r ->> 'error', r ->> 'id') from public.svc_youtube_upload_begin(('00000000-0000-0000-0000-00000000000' || n)::uuid, ('20000000-0000-0000-0000-00000000000' || n)::uuid, repeat('a', 64), 19732) r $$;
create function pg_temp.recheck_(id text, n int default 1) returns text language sql as $$
  select coalesce(r ->> 'error', r ->> 'session_enc') from public.svc_youtube_upload_recheck(('00000000-0000-0000-0000-00000000000' || n)::uuid, ('20000000-0000-0000-0000-00000000000' || n)::uuid, id::uuid) r $$;
create function pg_temp.resolve_(id text, st text, c text, v text default null, n int default 1) returns text language sql as $$
  select coalesce(r ->> 'error', (r ->> 'status') || '/' || (r ->> 'code')) from public.svc_youtube_upload_resolve(('00000000-0000-0000-0000-00000000000' || n)::uuid, ('20000000-0000-0000-0000-00000000000' || n)::uuid, id::uuid, st, c, v) r $$;
create function pg_temp.age(p_id text) returns void language sql as $$
  update private.youtube_uploads set created_at = created_at - interval '4 minutes', session_at = session_at - interval '4 minutes' where id = p_id::uuid $$;

do $$ declare f record; t text; r text; n int := 0; begin
  for f in select p.oid, p.proname, s.nspname from pg_proc p join pg_namespace s on s.oid = p.pronamespace
    where p.proname ~ '^(svc_youtube_(grant|upload)|youtube_(audit|can_recheck|upload_set))' loop
    n := n + 1;
    if has_function_privilege('anon', f.oid, 'execute') or has_function_privilege('authenticated', f.oid, 'execute')
      or has_function_privilege('service_role', f.oid, 'execute') <> (f.nspname = 'public') then raise exception 'FAIL privilege %', f.proname; end if;
  end loop;
  perform pg_temp.eq(n::text, '12', 'function count');
  foreach t in array array['private.youtube_upload_grant', 'private.youtube_uploads'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(r, t, 'select,insert,update,delete') then raise exception 'FAIL table % %', t, r; end if;
    end loop;
    if not (select relrowsecurity from pg_class where oid = t::regclass) then raise exception 'FAIL rls %', t; end if;
  end loop;
end $$;

-- 운영 API 연결은 조건 없는 삭제·수정을 거부한다(safeupdate, SQLSTATE 21000). 로컬에는 그 확장이 없어 최종 함수 본문을 검사한다
create function pg_temp.unscoped(body text) returns boolean language sql as $$
  select exists (select 1 from regexp_split_to_table(regexp_replace(body, '--[^\n]*', '', 'g'), ';') q
    where q ~* '\m(delete\s+from|update)\s+(only\s+)?\w+\.\w+' and q !~* '\mwhere\M') $$;
do $$ declare bad text; begin
  if not pg_temp.unscoped('begin if x then delete from private.t; end if; end') or not pg_temp.unscoped('update private.t set a = 1; -- where')
    or pg_temp.unscoped('delete from private.t where a = 1; insert into private.t values (1) on conflict (a) do update set a = 2;') then raise exception 'FAIL unscoped check'; end if;
  select string_agg(p.oid::regprocedure::text, ', ') into bad from pg_proc p
    where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace) and pg_temp.unscoped(p.prosrc);
  if bad is not null then raise exception 'FAIL delete/update without where: %', bad; end if;
end $$;

-- 토큰: 관리자·살아 있는 세션·공식 채널·암호문만, 최대 1시간, 만료되면 삭제
do $$ begin
  perform pg_temp.eq(pg_temp.grant_(2), 'FORBIDDEN', 'viewer grant');
  perform pg_temp.eq(pg_temp.grant_(1, 0), 'INVALID_INPUT', 'zero ttl');
  begin perform public.svc_youtube_grant_save('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'UCaaaaaaaaaaaaaaaaaaaaaa', 'v1.aa.bb.cc', 60);
    raise exception 'FAIL other channel'; exception when check_violation then null; end;
  begin perform public.svc_youtube_grant_save('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'UCb6Q3lR-8TW-d5q9PvKJ8Bw', 'ya29.raw-token', 60);
    raise exception 'FAIL raw token'; exception when check_violation then null; end;
  perform pg_temp.eq(pg_temp.grant_(1, 999999), 'ok', 'grant');
  if (select expires_at from private.youtube_upload_grant) > now() + interval '1 hour' then raise exception 'FAIL ttl cap'; end if;
  perform pg_temp.eq(public.svc_youtube_grant_get(60), 'v1.aa.bb.cc', 'grant get');
  perform pg_temp.eq(public.svc_youtube_grant_get(3601), null, 'not enough time left');
  update private.youtube_upload_grant set expires_at = now();
  perform pg_temp.eq(public.svc_youtube_upload_status() ->> 'grant', null, 'expired hidden');
  perform pg_temp.eq(public.svc_youtube_grant_get(0), null, 'expired');
  if exists (select 1 from private.youtube_upload_grant) then raise exception 'FAIL expired kept'; end if;
end $$;

do $$ declare a text; b text; s jsonb; begin
  perform pg_temp.eq(pg_temp.begin_(2), 'FORBIDDEN', 'viewer begin');
  a := pg_temp.begin_();
  perform pg_temp.eq(pg_temp.begin_(), 'DUPLICATE', 'starting blocks');
  perform pg_temp.eq(pg_temp.recheck_(a), 'NOT_RECHECKABLE', 'starting not recheckable');
  -- 세션 저장 전에 끊긴 기록: 3분 뒤 새로 시작할 수 있고, 늦게 온 세션 저장은 거부(그 요청은 파일을 못 보낸다)
  perform pg_temp.age(a);
  b := pg_temp.begin_();
  if b = 'DUPLICATE' then raise exception 'FAIL stale start'; end if;
  perform pg_temp.eq(public.svc_youtube_upload_session(a::uuid, 'v1.aa.bb.cc')::text, 'false', 'late session');
  perform pg_temp.eq(public.svc_youtube_upload_finish(a::uuid, 'uploaded_private', 'X', 'AbCdEfGhI_1'), null, 'late finish');
  -- 보내는 중
  begin perform public.svc_youtube_upload_session(b::uuid, 'https://www.googleapis.com/x'); raise exception 'FAIL raw session'; exception when check_violation then null; end;
  perform pg_temp.eq(public.svc_youtube_upload_session(b::uuid, 'v1.dd.ee.ff')::text, 'true', 'session');
  perform pg_temp.eq(public.svc_youtube_upload_session(b::uuid, 'v1.dd.ee.ff')::text, 'false', 'session once');
  perform pg_temp.eq(pg_temp.recheck_(b), 'NOT_RECHECKABLE', 'sending too early');
  perform pg_temp.eq(pg_temp.resolve_(b, 'not_sent', 'X'), 'NOT_RECHECKABLE', 'resolve too early');
  begin perform public.svc_youtube_upload_finish(b::uuid, 'uploaded_private', 'X', null); raise exception 'FAIL no video id'; exception when check_violation then null; end;
  begin perform public.svc_youtube_upload_finish(b::uuid, 'public', 'X', null); raise exception 'FAIL bad status'; exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if; end;
  -- 세션이 저장된 뒤의 not_sent 는 uncertain 으로만 기록된다
  perform pg_temp.eq(public.svc_youtube_upload_finish(b::uuid, 'not_sent', 'SESSION_NOT_SAVED', null), 'uncertain', 'finish');
  perform pg_temp.eq(public.svc_youtube_upload_finish(b::uuid, 'uncertain', 'X', null), null, 'finish once');
  -- 불확실: 재조회·시간 경과·직접 갱신 어느 것으로도 재업로드가 열리지 않는다
  perform pg_temp.age(b);
  perform pg_temp.eq(pg_temp.recheck_(b, 2), 'FORBIDDEN', 'viewer recheck');
  perform pg_temp.eq(pg_temp.recheck_(b), 'v1.dd.ee.ff', 'recheck');
  perform pg_temp.eq(pg_temp.resolve_(b, 'not_sent', 'X'), 'INVALID_INPUT', 'recheck cannot release');
  perform pg_temp.eq(pg_temp.resolve_(b, null, 'X'), 'INVALID_INPUT', 'null status');
  perform pg_temp.eq(pg_temp.resolve_(b, 'uncertain', 'UPLOAD_INCOMPLETE', null, 2), 'FORBIDDEN', 'viewer resolve');
  perform pg_temp.eq(pg_temp.resolve_(b, 'uncertain', 'UPLOAD_INCOMPLETE'), 'uncertain/UPLOAD_INCOMPLETE', 'still uncertain');
  begin update private.youtube_uploads set status = 'not_sent', session_enc = null where id = b::uuid; raise exception 'FAIL released';
  exception when check_violation then null; end;
  perform pg_temp.eq(pg_temp.begin_(), 'DUPLICATE', 'uncertain blocks');
  perform pg_temp.eq(pg_temp.recheck_(b), 'v1.dd.ee.ff', 'session kept');
  -- 토큰 삭제: 관리자만, 만료분 포함, 원장은 그대로. 다시 동의하면 이어서 조회
  perform pg_temp.grant_();
  update private.youtube_upload_grant set expires_at = now() - interval '1 second';
  s := public.svc_youtube_upload_status();
  if s -> 'grant' <> 'null'::jsonb or (s ->> 'grant_stored') <> 'true' then raise exception 'FAIL expired status %', s; end if;
  perform pg_temp.eq(public.svc_youtube_grant_delete('00000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000002') ->> 'error', 'FORBIDDEN', 'viewer delete');
  perform pg_temp.eq(public.svc_youtube_grant_delete('00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001') ->> 'ok', 'true', 'delete');
  if exists (select 1 from private.youtube_upload_grant) then raise exception 'FAIL grant not deleted'; end if;
  perform pg_temp.eq(pg_temp.recheck_(b), 'v1.dd.ee.ff', 'ledger kept');
  perform pg_temp.grant_();
  a := b;
  s := public.svc_youtube_upload_status();
  if s::text ~ 'v1\.' or s -> 'grant' = 'null'::jsonb or (s ->> 'grant_stored') <> 'true' or not s @> jsonb_build_object('uploads', jsonb_build_array(jsonb_build_object('id', a, 'status', 'uncertain', 'can_recheck', true))) then raise exception 'FAIL status %', s; end if;
  perform pg_temp.eq(pg_temp.resolve_(a, 'uploaded_private', 'PRIVATE_VERIFIED', 'AbCdEfGhI_1'), 'uploaded_private/PRIVATE_VERIFIED', 'verified');
  if exists (select 1 from private.youtube_upload_grant) then raise exception 'FAIL grant kept'; end if;
  perform pg_temp.eq(pg_temp.begin_(), 'DUPLICATE', 'done blocks');
  perform pg_temp.eq(pg_temp.recheck_(a), 'NOT_RECHECKABLE', 'done');
  if (select count(*) from public.audit_logs where action like 'youtube.upload%') < 8 then raise exception 'FAIL audit'; end if;
  if exists (select 1 from public.audit_logs where action like 'youtube.upload%' and details::text ~ 'v1\.') then raise exception 'FAIL audit secret'; end if;
end $$;
-- 로그아웃한 세션은 거부
delete from auth.sessions where id = '20000000-0000-0000-0000-000000000001';
do $$ begin
  perform pg_temp.eq(pg_temp.grant_(), 'FORBIDDEN', 'ended session');
  delete from private.youtube_uploads;
  raise notice 'youtube_upload PASSED';
end $$;
