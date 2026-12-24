-- TikTok OAuth state·토큰 보관 (로컬 전용, 외부 호출 없음). ...001 owner, ...002 viewer, ...004 editor. 토큰 값은 가상 암호문 형식
\set ON_ERROR_STOP 1
insert into auth.sessions (id, user_id) values
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001'),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000002'),
  ('10000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000004');
create function pg_temp.h(p text) returns text language sql as $$ select encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;
create function pg_temp.start(p text, u int default 1, s int default 1) returns jsonb language sql as $$
  select public.svc_tiktok_oauth_begin(pg_temp.h(p), pg_temp.h('b' || p), ('00000000-0000-0000-0000-00000000000' || u)::uuid, ('10000000-0000-0000-0000-00000000000' || s)::uuid) $$;
create function pg_temp.eat(p text, b text default null) returns text language sql as $$
  select coalesce(r ->> 'error', 'ok') from public.svc_tiktok_oauth_consume(pg_temp.h(p), pg_temp.h(coalesce(b, 'b' || p))) r $$;
create function pg_temp.save(p text, oid text, target text default '시험계정', disp text default null, enc text default 'v1.aa.bb.cc') returns text language sql as $$
  select coalesce(r ->> 'error', 'ok') from public.svc_tiktok_connection_save(pg_temp.h(p), oid, target, coalesce(disp, target), array['user.info.basic'], enc, 'v1.dd.ee.ff', 86400, 31536000) r $$;
create function pg_temp.eq(got text, want text, what text) returns void language plpgsql as $$
begin if got is distinct from want then raise exception 'FAIL %: got % want %', what, got, want; end if; end $$;

do $$ declare f text; t text; r text; begin
  foreach f in array array['public.svc_tiktok_oauth_begin(text,text,uuid,uuid)', 'public.svc_tiktok_oauth_consume(text,text)',
    'public.svc_tiktok_connection_save(text,text,text,text,text[],text,text,integer,integer)', 'public.svc_tiktok_connection_status()'] loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute')
      or not has_function_privilege('service_role', f, 'execute') then raise exception 'FAIL privilege %', f; end if;
  end loop;
  foreach t in array array['private.tiktok_oauth_states', 'private.tiktok_connections'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(r, t, 'select,insert,update,delete') then raise exception 'FAIL table % %', t, r; end if;
    end loop;
    if not (select relrowsecurity from pg_class where oid = t::regclass) then raise exception 'FAIL rls %', t; end if;
  end loop;
  raise notice 'ok: tiktok privileges';
end $$;

do $$ begin
  perform pg_temp.eq(pg_temp.start('v', 2, 2) ->> 'error', 'FORBIDDEN', 'viewer');
  perform pg_temp.eq(pg_temp.start('e', 4, 4) ->> 'error', 'FORBIDDEN', 'editor');
  perform pg_temp.eq(pg_temp.start('x', 1, 2) ->> 'error', 'FORBIDDEN', 'other session');
  perform pg_temp.eq(pg_temp.start('a') ->> 'ok', 'true', 'begin');
  perform pg_temp.eq(pg_temp.eat('a', 'wrong'), 'STATE_INVALID', 'other browser');
  perform pg_temp.eq(pg_temp.save('a', 'o1'), 'STATE_INVALID', 'save before consume');
  perform pg_temp.eq(pg_temp.eat('a'), 'ok', 'consume');
  perform pg_temp.eq(pg_temp.eat('a'), 'STATE_INVALID', 'replay');
  perform pg_temp.eq(pg_temp.save('a', 'o1'), 'ok', 'save');
  perform pg_temp.eq(pg_temp.save('a', 'o1'), 'STATE_INVALID', 'save twice');
  perform pg_temp.start('old'); perform pg_temp.start('new');
  perform pg_temp.eq(pg_temp.eat('old'), 'STATE_INVALID', 'superseded');
  perform pg_temp.eq(pg_temp.eat('new'), 'ok', 'latest');
  perform pg_temp.eq(pg_temp.save('new', 'o2'), 'ACCOUNT_MISMATCH', 'pinned account');
  perform pg_temp.start('n'); perform pg_temp.eat('n');
  perform pg_temp.eq(pg_temp.save('n', 'o1', '시험계정', '다른계정'), 'INVALID_INPUT', 'name mismatch');
  perform pg_temp.start('p'); perform pg_temp.eat('p');
  begin perform pg_temp.save('p', 'o1', enc => 'plain-token'); raise exception 'FAIL plaintext accepted';
  exception when check_violation then null; end;
  if public.svc_tiktok_connection_status()::text ~ 'o1|v1\.|token' then raise exception 'FAIL status leaks'; end if;
  perform pg_temp.start('t'); perform pg_temp.eat('t');
  perform pg_temp.eq(pg_temp.save('t', 'o2', '새계정'), 'ok', 'explicit retarget');
  perform pg_temp.start('exp');
  raise notice 'ok: tiktok state once, session bound, account pinned';
end $$;

update private.tiktok_oauth_states set expires_at = now() - interval '1 second';
select pg_temp.eq(pg_temp.eat('exp'), 'STATE_INVALID', 'expired');
-- 인증 도중 로그아웃: 소비 단계와 저장 단계 모두 거부
select pg_temp.start('out1');
create temp table keep as select * from auth.sessions where id = '10000000-0000-0000-0000-000000000001';
delete from auth.sessions where id = '10000000-0000-0000-0000-000000000001';
select pg_temp.eq(pg_temp.eat('out1'), 'SESSION_ENDED', 'logout before callback');
insert into auth.sessions select * from keep;
select pg_temp.start('out2');
select pg_temp.eq(pg_temp.eat('out2'), 'ok', 'consume before logout');
delete from auth.sessions where id = '10000000-0000-0000-0000-000000000001';
select pg_temp.eq(pg_temp.save('out2', 'o2', '새계정'), 'SESSION_ENDED', 'logout before save');
do $$ begin
  if (select count(*) from public.audit_logs where action = 'tiktok.connect') <> 2
    or exists (select 1 from public.audit_logs where action = 'tiktok.connect' and details::text ~ 'v1\.|"o[12]"') then raise exception 'FAIL audit'; end if;
  raise notice 'TIKTOK OAUTH TESTS PASSED';
end $$;
