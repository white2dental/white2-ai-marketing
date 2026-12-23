-- 내부 개발 승인 시험: devloop_test.sql 의 검수 통과 작업(L1)과 저장된 증거를 고치지 않고 사용
update public.agent_api_requests set created_at = created_at - interval '2 minutes';
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select set_config('w2test.ia', public.auto_issue_agent_token('gpt-main', 'ia', 1) ->> 'token', false);
create schema ir;
create extension dblink schema ir;
create function ir.q() returns text language sql as $$ select format('select public.svc_agent_dev_approve(%L, %L)::text', current_setting('w2test.ia'),
  jsonb_build_object('task_id', id, 'head_sha', output -> 'devloop' ->> 'head_sha')) from public.work_tasks where title = 'DL L1' $$;
create function ir.call() returns text language plpgsql as $$ declare j jsonb; begin execute ir.q() into j; return coalesce(j ->> 'error', 'OK'); end $$;
create function ir.msg(t uuid, b text, k text) returns uuid language sql as $$  -- 검수 뒤 에이전트(gpt-main) 메시지 1건
  select private.collab_add_message(t, 'agent', (select id from public.ai_agents where code = 'gpt-main'), null, null, k, b) $$;
do $$ declare x record; begin
  if ir.call() <> 'DELEGATION_OFF' then raise exception 'FAIL default off'; end if;
  for x in select * from (values (6, 'public.dev_approval_set(1)'), (2, 'public.dev_approval_set(0)'), (2, 'public.dev_approval_set(null)'),
    (1, 'public.svc_agent_dev_approve(''x'', ''{}'')')) v(who, f) loop
    begin
      perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000' || x.who, true), set_config('role', 'authenticated', true);
      execute 'select ' || x.f; raise exception 'FAIL allowed %', x;
    exception when insufficient_privilege or invalid_parameter_value then null; end;
  end loop;
end $$;
select public.dev_approval_set(7);

begin;
-- 변경 1개씩 거부 확인 (@t = L1)
create temp table cases (want text, q text);
copy cases from stdin with (delimiter '~');
TASK_NOT_ELIGIBLE~update public.work_tasks set is_test = true where id = @t
NOT_AWAITING_APPROVAL~insert into public.approvals (task_id, status) values (@t, 'pending')
REVIEW_NOT_PASSED~update public.devloop_reviews set mode = 'mock'
EVIDENCE_MISMATCH~update public.devloop_reviews set head_sha = repeat('5', 40)
CI_NOT_PROVEN~update public.devloop_reviews set evidence = jsonb_set(evidence, '{ci,head_sha}', '"x"')
REVIEW_NOT_INDEPENDENT~update public.task_runs set agent_id = (select id from public.ai_agents where code = 'gpt-main')
CHANGED_AFTER_REVIEW~update public.work_tasks set priority = 1 where id = @t
CHANGED_AFTER_REVIEW~insert into public.task_messages (task_id, body, from_actor, message_type) values (@t, 'x', 'user', 'note')
CHANGED_AFTER_REVIEW~select ir.msg(@t, 'x', 'instruction')
CHANGED_AFTER_REVIEW~delete from public.task_messages where task_id = @t and body like '[검수 통과%'; select ir.msg(@t, 'x', 'instruction')
CHANGED_AFTER_REVIEW~select ir.msg(@t, body, 'feedback') from public.task_messages where task_id = @t and body like '[검수 통과%'
\.
create function pg_temp.writes() returns jsonb language sql as $$
  select jsonb_object_agg(relid::regclass, n_tup_ins + n_tup_upd + n_tup_del) from pg_stat_xact_user_tables where schemaname in ('public', 'private') $$;
do $$ declare x record; v text; w jsonb; a text[]; l1 text := quote_literal(current_setting('w2test.l1')); begin
  for x in select * from cases loop
    begin
      execute replace(x.q, '@t', l1);
      v := ir.call(); raise exception 'undo' using errcode = 'P0099';
    exception when sqlstate 'P0099' then null; end;
    if v is distinct from x.want then raise exception 'FAIL got % for %', v, x; end if;
  end loop;
  -- 운영 경계: 쓰는 테이블은 5개뿐(사람 승인·작업·콘텐츠·발행 0건)이고 그 5개에는 트리거(DB webhook 포함)가 없다
  perform set_config('request.jwt.claim.sub', '', true);
  w := pg_temp.writes();
  if ir.call() <> 'OK' then raise exception 'FAIL approve'; end if;
  a := array(select key from jsonb_each(pg_temp.writes()) where value <> w -> key order by 1);
  if a <> '{agent_api_requests,agent_credentials,audit_logs,dev_internal_approvals,task_messages}' or exists (select 1 from pg_trigger
    where not tgisinternal and tgrelid = any (a::regclass[])) then raise exception 'FAIL boundary: %', a; end if;
  if ir.call() <> 'ALREADY_APPROVED' or not exists (select 1 from public.audit_logs l join public.dev_internal_approvals d on d.agent_id = l.actor_agent_id
    where l.action = 'devloop.internal_approve' and l.actor_user_id is null) then raise exception 'FAIL once/identity'; end if;
  raise notice 'ok: internal approval leaves human approval, task and operational tables untouched';
end $$;
rollback;

-- 실제 세션 경합: b1(첫 건은 b2 도) 승인 요청 → 대기 확인 → 커밋 → 결과. n < 5: 작업 행 대기 중 변경(정지를 막지 않음), n >= 5: 커밋 전 변경을 기다림
set statement_timeout = '30s';
select ir.dblink_connect(n, 'dbname=' || current_database()) from unnest('{b1,b2}'::text[]) n;
create function ir.ask(s text, q text default ir.q()) returns void language plpgsql as $$ declare p int := (select x from ir.dblink(s, 'select pg_backend_pid()') r(x int)); begin
  perform ir.dblink_send_query(s, q);
  while not exists (select 1 from pg_locks where pid = p and not granted) loop perform pg_sleep(0.02); end loop; end $$;
create function ir.res(s text) returns text language plpgsql as $$ declare v jsonb; begin
  select x into v from ir.dblink_get_result(s) r(x text); perform from ir.dblink_get_result(s) r(x text); return coalesce(v ->> 'error', 'OK'); end $$;
create table ir.races (n serial, want text, q text);
copy ir.races (want, q) from stdin with (delimiter '~');
OK+ALREADY_APPROVED~select 1
DELEGATION_OFF~update public.dev_approval_grants set expires_at = clock_timestamp() + interval '0.1 s'
TOKEN_EXPIRED~update public.agent_credentials set expires_at = clock_timestamp() + interval '0.1 s' where label = 'ia'
WORKER_EMERGENCY_STOP~select public.auto_set_emergency_stop(true, 'x')
DEVLOOP_EMERGENCY_STOP~select public.devloop_update('{"emergency_stop":true}', 'x')
NOT_AWAITING_APPROVAL~select public.collab_decide_approval(id, 'approved') from public.work_tasks where title = 'DL L1'
DELEGATION_OFF~select public.dev_approval_set(0)
\.
do $$ declare x record; v text; begin
  for x in select * from ir.races order by n loop
    if x.n < 5 then perform from public.work_tasks where title = 'DL L1' for update; else execute x.q; end if;
    perform ir.ask('b1');
    if x.n = 1 then perform ir.ask('b2'); end if;
    if x.n < 5 then execute x.q; end if;
    perform pg_sleep(0.15);
    commit;
    v := ir.res('b1');
    if x.n = 1 then v := v || '+' || ir.res('b2'); end if;
    if v <> x.want or (select count(*) from public.dev_internal_approvals) <> (x.n = 1)::int then raise exception 'FAIL race %: %', x, v; end if;
    delete from public.dev_internal_approvals;
    update public.dev_approval_grants set expires_at = created_at + interval '1 day';
    update public.agent_credentials set expires_at = now() + interval '1 day' where label = 'ia';
    update public.system_settings set value = value || '{"emergency_stop":false}' where key in ('automation.devloop', 'automation.worker');
    commit;
  end loop;
  raise notice 'ok: expiry, stop, revoke, human decision during lock wait are refused; concurrent approvals write one row';
end $$;

-- 위임 교체(미커밋)를 기다리던 철회: 새 위임까지 철회되어 활성 0건, 후속 승인 거부
select public.dev_approval_set(1);
select ir.dblink_exec('b1', 'set request.jwt.claim.sub = ''00000000-0000-0000-0000-000000000006''');
do $$ declare v text; n int; begin
  perform public.dev_approval_set(7);
  perform ir.ask('b1', 'select to_jsonb(public.dev_approval_set(0))::text');
  commit;
  v := ir.res('b1');  -- 철회 완료까지 대기(다음 문장이 새 스냅샷으로 결과를 본다)
  n := (select count(*) from public.dev_approval_grants where revoked_at is null);
  if v <> 'OK' or n <> 0 or ir.call() <> 'DELEGATION_OFF' then raise exception 'FAIL revoke lost to replacement: % %', v, n; end if;
  raise notice 'ok: revoke waiting on a replacement also revokes the new grant';
end $$;

-- 무효·폐기·만료 토큰: 공유 잠금이 모두 잡혀 있어도 기다리지 않고 거부. 대조: 유효 토큰은 같은 상황에서 잠금 대기
select public.dev_approval_set(1);
create table ir.bad (want text, tok text);
insert into ir.bad values ('INVALID_TOKEN', 'w2a_' || repeat('0', 64)), ('TOKEN_REVOKED', public.auto_issue_agent_token('gpt-main', 'ir-r', 1) ->> 'token');
update public.agent_credentials set revoked_at = now() where label = 'ir-r';
insert into ir.bad values ('TOKEN_EXPIRED', public.auto_issue_agent_token('gpt-main', 'ir-e', 1) ->> 'token');
update public.agent_credentials set expires_at = now() where label = 'ir-e';
select ir.dblink_exec('b1', 'set lock_timeout = ''1s''');
do $$ declare x record; v text; waited boolean := false; begin
  perform from public.work_tasks where title = 'DL L1' for update;
  perform from public.dev_approval_grants for update;
  perform from public.system_settings for update;
  perform pg_advisory_xact_lock(hashtext('w2.agent_rate'), hashtext(id::text)) from public.ai_agents;
  for x in select * from ir.bad loop
    select j::jsonb ->> 'error' into v from ir.dblink('b1', replace(ir.q(), current_setting('w2test.ia'), x.tok)) r(j text);
    if v is distinct from x.want then raise exception 'FAIL bad token: % <> %', v, x.want; end if;
  end loop;
  begin perform from ir.dblink('b1', ir.q()) r(j text); exception when lock_not_available then waited := true; end;
  if not waited then raise exception 'FAIL control: valid token did not wait'; end if;
  raise notice 'ok: invalid, revoked, expired tokens are refused without waiting on shared locks';
end $$;
reset statement_timeout;
drop schema ir cascade;
delete from public.dev_approval_grants;
