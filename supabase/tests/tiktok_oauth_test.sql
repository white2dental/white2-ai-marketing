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
create function pg_temp.approve(oid text) returns void language sql as $$
  update private.tiktok_identity set open_id = oid, confirmed_at = now() $$;
create function pg_temp.save(p text, oid text, disp text default '시험계정', enc text default 'v1.aa.bb.cc') returns text language sql as $$
  select coalesce(r ->> 'error', 'ok') from public.svc_tiktok_connection_save(pg_temp.h(p), oid, disp, array['user.info.basic'], enc, 'v1.dd.ee.ff', 86400, 31536000) r $$;
create function pg_temp.reject(p text, oid text) returns text language sql as $$
  select coalesce(r ->> 'error', r ->> 'in_use') from public.svc_tiktok_account_reject(pg_temp.h(p), oid, '시험계정') r $$;
create function pg_temp.eq(got text, want text, what text) returns void language plpgsql as $$
begin if got is distinct from want then raise exception 'FAIL %: got % want %', what, got, want; end if; end $$;

do $$ declare f text; t text; r text; begin
  foreach f in array array['public.svc_tiktok_oauth_begin(text,text,uuid,uuid)', 'public.svc_tiktok_oauth_consume(text,text)',
    'public.svc_tiktok_connection_save(text,text,text,text[],text,text,integer,integer)', 'public.svc_tiktok_connection_status()',
    'public.svc_tiktok_account_reject(text,text,text)',
    'public.svc_tiktok_identity_save(text,text,text)', 'public.svc_tiktok_identity_confirm(uuid,uuid,text)'] loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute')
      or not has_function_privilege('service_role', f, 'execute') then raise exception 'FAIL privilege %', f; end if;
  end loop;
  foreach t in array array['private.tiktok_oauth_states', 'private.tiktok_connections', 'private.tiktok_identity'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(r, t, 'select,insert,update,delete') then raise exception 'FAIL table % %', t, r; end if;
    end loop;
    if not (select relrowsecurity from pg_class where oid = t::regclass) then raise exception 'FAIL rls %', t; end if;
  end loop;
  raise notice 'ok: tiktok privileges';
end $$;

-- 최초 계정 확인: owner 만 시작, 토큰 저장 불가, 본 후보만 확정, 확정 뒤에는 덮어쓰지 못함
create function pg_temp.ident(p text, oid text) returns text language sql as $$
  select coalesce(r ->> 'error', 'ok') from public.svc_tiktok_identity_save(pg_temp.h(p), oid, '후보') r $$;
create function pg_temp.confirm(oid text, u int default 1, s int default 1) returns text language sql as $$
  select coalesce(r ->> 'error', 'ok') from public.svc_tiktok_identity_confirm(('00000000-0000-0000-0000-00000000000' || u)::uuid, ('10000000-0000-0000-0000-00000000000' || s)::uuid, oid) r $$;
do $$ begin
  update public.admin_users set role = 'admin' where user_id = '00000000-0000-0000-0000-000000000004';
  perform pg_temp.eq(pg_temp.start('i0', 4, 4) ->> 'error', 'FORBIDDEN', 'admin cannot identify');
  perform pg_temp.eq(pg_temp.start('i1') ->> 'purpose', 'identify', 'identify first');
  perform pg_temp.eq(pg_temp.ident('i1', 'c1'), 'STATE_INVALID', 'identify before consume');
  perform pg_temp.eat('i1');
  perform pg_temp.eq(pg_temp.save('i1', 'c1'), 'STATE_INVALID', 'identify login cannot store tokens');
  perform pg_temp.eq(pg_temp.ident('i1', 'c1'), 'ok', 'candidate');
  perform pg_temp.eq(pg_temp.ident('i1', 'c1'), 'STATE_INVALID', 'candidate once');
  perform pg_temp.eq(public.svc_tiktok_connection_status() #>> '{identity,open_id}', 'c1', 'candidate shown');
  perform pg_temp.eq(pg_temp.start('i2') ->> 'purpose', 'identify', 'candidate is not approval');
  perform pg_temp.eat('i2'); perform pg_temp.eq(pg_temp.ident('i2', 'o1'), 'ok', 'retry with other account');
  -- 후보 o1 이 있는데 재확인(i3)의 철회가 미확인: 2분이 지나도 예전 후보를 확정할 수 없다
  perform pg_temp.start('i3'); perform pg_temp.eat('i3');
  perform pg_temp.start('i4');
  perform pg_temp.eq(pg_temp.confirm('o1'), 'IDENTIFY_IN_PROGRESS', 'pending revoke blocks confirm, even after a new start');
  -- 동시 확인: 다른 확인의 결과를 모르면 후보를 남기지 않는다
  perform pg_temp.eat('i4');
  perform pg_temp.eq(pg_temp.ident('i4', 'o1'), 'IDENTIFY_IN_PROGRESS', 'no candidate while another revoke is pending');
  update private.tiktok_oauth_states set consumed_at = now() - interval '3 minutes' where state_hash = pg_temp.h('i3');
  perform pg_temp.eq(pg_temp.confirm('o1'), 'CANDIDATE_CHANGED', 'old candidate gone after unconfirmed revoke');
  perform pg_temp.eq(public.svc_tiktok_connection_status() ->> 'identity', null, 'no candidate shown');
  perform pg_temp.start('i6'); perform pg_temp.eat('i6');
  perform pg_temp.eq(pg_temp.ident('i6', 'o1'), 'ok', 'clean retry');
  perform pg_temp.start('i5');
  perform pg_temp.eq(pg_temp.confirm('c1'), 'CANDIDATE_CHANGED', 'stale candidate');
  perform pg_temp.eq(pg_temp.confirm('o1', 4, 4), 'FORBIDDEN', 'admin cannot confirm');
  perform pg_temp.eq(pg_temp.confirm('o1', 1, 4), 'FORBIDDEN', 'other session cannot confirm');
  perform pg_temp.eq(pg_temp.confirm('o1'), 'ok', 'owner confirms');
  perform pg_temp.eq(pg_temp.eat('i5'), 'ALREADY_CONFIRMED', 'late identify callback stops before provider');
  perform pg_temp.eq(pg_temp.confirm('o1'), 'CANDIDATE_CHANGED', 'confirm once');
  perform pg_temp.eq(pg_temp.ident('i3', 'c9'), 'STATE_INVALID', 'expired identify cannot save');
  -- 확정 뒤에도 남은 확인 state 가 있다고 가정해도 확정 계정은 덮어쓰지 못한다
  insert into private.tiktok_oauth_states (state_hash, binder_hash, user_id, purpose, session_id, expires_at, consumed_at)
  values (pg_temp.h('i8'), pg_temp.h('bi8'), '00000000-0000-0000-0000-000000000001', 'identify', '10000000-0000-0000-0000-000000000001', now() + interval '5 minutes', now());
  perform pg_temp.eq(pg_temp.ident('i8', 'c9'), 'ALREADY_CONFIRMED', 'confirmed account kept');
  if exists (select 1 from private.tiktok_connections) then raise exception 'FAIL token stored while identifying'; end if;
  perform pg_temp.eq(pg_temp.start('i7', 4, 4) ->> 'purpose', 'connect', 'admin may connect after confirm');
  update public.admin_users set role = 'editor' where user_id = '00000000-0000-0000-0000-000000000004';
  raise notice 'ok: tiktok identity confirmed by owner, no token stored';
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
  -- 최초 저장: 표시 이름이 같아도 승인된 open_id 가 아니면 저장되지 않는다
  perform pg_temp.eq(pg_temp.save('a', 'o2'), 'ACCOUNT_MISMATCH', 'first save, same name, other open_id');
  perform pg_temp.start('a0'); perform pg_temp.eat('a0');
  update private.tiktok_identity set confirmed_at = null;
  perform pg_temp.eq(pg_temp.save('a0', 'o1'), 'ACCOUNT_MISMATCH', 'no approved id');
  perform pg_temp.approve('o1');
  if exists (select 1 from private.tiktok_connections) then raise exception 'FAIL stored unapproved'; end if;
  perform pg_temp.start('a'); perform pg_temp.eat('a');
  perform pg_temp.eq(pg_temp.save('a', 'o1'), 'ok', 'save');
  perform pg_temp.eq(pg_temp.save('a', 'o1'), 'STATE_INVALID', 'save twice');
  perform pg_temp.start('old'); perform pg_temp.start('new');
  perform pg_temp.eq(pg_temp.eat('old'), 'STATE_INVALID', 'superseded');
  perform pg_temp.eq(pg_temp.eat('new'), 'ok', 'latest');
  perform pg_temp.eq(pg_temp.save('new', 'o2', '새이름'), 'ACCOUNT_MISMATCH', 'name change does not allow other account');
  perform pg_temp.start('n'); perform pg_temp.eat('n');
  perform pg_temp.eq(pg_temp.save('n', 'o1', '바뀐이름'), 'ok', 'same account renamed');
  perform pg_temp.eq(public.svc_tiktok_connection_status() #>> '{connection,display_name}', '바뀐이름', 'name updated');
  perform pg_temp.start('p'); perform pg_temp.eat('p');
  begin perform pg_temp.save('p', 'o1', enc => 'plain-token'); raise exception 'FAIL plaintext accepted';
  exception when check_violation then null; end;
  if public.svc_tiktok_connection_status()::text ~ 'o1|v1\.|token' then raise exception 'FAIL status leaks'; end if;
  perform pg_temp.approve('o2');
  perform pg_temp.start('t'); perform pg_temp.eat('t');
  perform pg_temp.eq(pg_temp.save('t', 'o2'), 'ok', 'approved id changed');
  perform pg_temp.eq(public.svc_tiktok_connection_status() #>> '{connection,approved}', 'true', 'approved');
  perform pg_temp.approve('o1');
  perform pg_temp.eq(public.svc_tiktok_connection_status() #>> '{connection,approved}', 'false', 'not approved any more');
  perform pg_temp.approve('o2');
  perform pg_temp.start('exp');
  raise notice 'ok: tiktok state once, session bound, account pinned';
end $$;

-- 거부 기록: 토큰 없이 식별자만, state 는 1회, 저장된 연결은 그대로
select pg_temp.start('r1');
select pg_temp.eq(pg_temp.reject('r1', 'o3'), 'STATE_INVALID', 'reject before consume');
select pg_temp.eat('r1');
select pg_temp.eq(pg_temp.reject('r1', 'o3'), 'false', 'reject other account');
select pg_temp.eq(pg_temp.reject('r1', 'o3'), 'STATE_INVALID', 'reject once');
select pg_temp.eq(pg_temp.save('r1', 'o2'), 'STATE_INVALID', 'save after reject');
select pg_temp.eq(public.svc_tiktok_connection_status() #>> '{rejected,open_id}', 'o3', 'rejected shown');
select pg_temp.eq(public.svc_tiktok_connection_status() #>> '{connection,approved}', 'true', 'connection kept');
select pg_temp.start('r2');
select pg_temp.eat('r2');
select pg_temp.eq(pg_temp.reject('r2', 'o2'), 'true', 'stored account in use');
select pg_temp.start('r3');
select pg_temp.eat('r3');
select pg_temp.eq(pg_temp.save('r3', 'o2'), 'ok', 'reconnect');
select pg_temp.eq(public.svc_tiktok_connection_status() ->> 'rejected', null, 'rejected cleared by newer connection');
select pg_temp.start('exp');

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
select pg_temp.eq(pg_temp.save('out2', 'o2'), 'SESSION_ENDED', 'logout before save');
do $$ begin
  if (select count(*) from public.audit_logs where action = 'tiktok.connect') <> 4
    or exists (select 1 from public.audit_logs where action = 'tiktok.connect' and details::text ~ 'v1\.|"o[12]"') then raise exception 'FAIL audit'; end if;
  raise notice 'TIKTOK OAUTH TESTS PASSED';
end $$;
