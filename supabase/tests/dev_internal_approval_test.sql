-- 내부 개발 승인 시험: devloop_test.sql 10-b 의 실제 검수 통과 작업(L1) 재사용, 전부 되돌림
begin;
update public.devloop_reviews set evidence = evidence || jsonb_build_object('ci', jsonb_build_object('head_sha', head_sha));
delete from public.agent_api_requests;
delete from public.agent_credentials;
create function pg_temp.call(p_extra jsonb default '{}') returns text language sql as $$
  select coalesce(j ->> 'error', 'OK') from public.svc_agent_dev_approve(current_setting('w2test.ia_gpt'), jsonb_build_object('task_id',
    current_setting('w2test.l1'), 'head_sha', (select output -> 'devloop' ->> 'head_sha' from public.work_tasks where title = 'DL L1')) || p_extra) j $$;
-- 변경 1개 적용 → 호출 → 되돌림 (W 작업 · R 검수 · S 설정 · M 메시지, @t = L1)
create function pg_temp.try(p text, p_extra jsonb) returns text language plpgsql as $$
declare v text; begin
  execute replace(case left(p, 2) when 'W ' then 'update public.work_tasks set ' || substr(p, 3) || ' where id = @t'
    when 'R ' then 'update public.devloop_reviews set ' || substr(p, 3)
    when 'S ' then 'update public.system_settings set value = value || ' || substr(p, 3)
    when 'M ' then 'insert into public.task_messages (task_id, body, from_actor, message_type) values (@t, ''x'', ' || substr(p, 3) || ')'
    else p end, '@t', quote_literal(current_setting('w2test.l1')));
  v := pg_temp.call(p_extra);
  if (v = 'OK') <> exists (select 1 from public.approvals where dev_review_id is not null and comment <> 'x') then v := 'WRITE_MISMATCH'; end if;
  raise exception 'undo' using errcode = 'P0099';
exception when sqlstate 'P0099' then return v; end $$;

-- 권한·범위, 켜기 전 거부
set local role authenticated;
do $$ declare x record; begin
  for x in select * from (values (6, 1, 'r', '42501'), (2, 0, 'r', '42501'), (2, null, null, '42501'), (1, 8, 'r', '22023'), (1, 1, null, '22023')) v(who, days, reason, want) loop
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000' || x.who, true);
    begin perform public.dev_approval_set(x.days, x.reason); raise exception 'FAIL set %', x;
    exception when insufficient_privilege or invalid_parameter_value then if sqlstate <> x.want then raise; end if; end;
  end loop;
end $$;
select set_config('w2test.ia_gpt', public.auto_issue_agent_token('gpt-main', 'g', 1) ->> 'token', true);
do $$ begin perform public.svc_agent_dev_approve('x', '{}'); raise exception 'FAIL browser access'; exception when insufficient_privilege then null; end $$;
reset role;
do $$ begin if pg_temp.call() <> 'DELEGATION_OFF' then raise exception 'FAIL default off'; end if; end $$;
set local role authenticated;
select public.dev_approval_set(1, '교체'), public.dev_approval_set(7, '시험');
reset role;
select set_config('request.jwt.claim.sub', '', true);

-- 변경이 없으면 OK 이므로 각 거부는 그 변경 때문이다
create temp table cases (want text, sql text, extra jsonb default '{}');
insert into cases (want, extra) values ('INVALID_ARGS', '{"head_sha":null}'), ('INVALID_ARGS', '{"merge":true}'),
  ('EVIDENCE_MISMATCH', jsonb_build_object('head_sha', repeat('2', 40)));
copy cases (want, sql) from stdin with (delimiter '|');
OK|select 1
OK|M 'agent', 'note'
INVALID_TOKEN|select set_config('w2test.ia_gpt', 'x', true)
AGENT_NOT_DELEGATED|update public.agent_credentials set agent_id = (select id from public.ai_agents where code = 'claude-main')
TOKEN_REVOKED|update public.agent_credentials set revoked_at = now()
TOKEN_EXPIRED|update public.agent_credentials set expires_at = now()
RATE_LIMITED|insert into public.agent_api_requests (agent_id, action, ok) select id, 'x', true from public.ai_agents, generate_series(1, 600)
DELEGATION_OFF|update public.dev_approval_grants set revoked_at = now()
DELEGATION_OFF|update public.dev_approval_grants set expires_at = now()
DELEGATION_LIMIT|insert into public.approvals (task_id, status, scope, comment, decided_by_agent_id, decided_at, dev_grant_id, dev_review_id) select @t, 'approved', 'dev_internal', 'x', agent_id, now(), id, gen_random_uuid() from public.dev_approval_grants, generate_series(1, 20) where revoked_at is null
DEVLOOP_DISABLED|S '{"enabled":false}' where key = 'automation.devloop'
DEVLOOP_EMERGENCY_STOP|S '{"emergency_stop":true}' where key = 'automation.devloop'
WORKER_EMERGENCY_STOP|S '{"emergency_stop":true}' where key = 'automation.worker'
TASK_NOT_ELIGIBLE|W task_type = 'write'
TASK_NOT_ELIGIBLE|W is_test = true
NOT_AWAITING_APPROVAL|W status = 'on_hold'
REVIEW_NOT_PASSED|R mode = 'mock'
REVIEW_NOT_PASSED|R score = 89
REVIEW_NOT_PASSED|R created_at = now(), status = 'failed' where error_code is not null
EVIDENCE_MISMATCH|W output = jsonb_set(output, '{devloop,head_sha}', to_jsonb(repeat('5', 40)))
EVIDENCE_MISMATCH|R pr_url = null
EVIDENCE_MISMATCH|insert into public.task_runs (task_id, attempt_no, status) values (@t, 9, 'failed')
CI_NOT_PROVEN|R evidence = '{"tests":"self_reported"}'
CI_NOT_PROVEN|R evidence = jsonb_set(evidence, '{ci,head_sha}', '"x"')
REVIEW_NOT_INDEPENDENT|R reservation_id = null
REVIEW_NOT_INDEPENDENT|update public.task_runs set agent_id = (select id from public.ai_agents where code = 'gpt-main')
RESULT_NOT_RECORDED|update public.budget_reservations set acked_at = null, reconciled_at = null where status = 'committed'
CHANGED_AFTER_REVIEW|W priority = 1
CHANGED_AFTER_REVIEW|M 'user', 'note'
CHANGED_AFTER_REVIEW|M 'system', 'instruction'
\.
do $$ declare x record; v text; begin
  for x in select * from cases loop
    v := pg_temp.try(coalesce(x.sql, 'select 1'), x.extra);
    if v is distinct from x.want then raise exception 'FAIL got % for %', v, x; end if;
  end loop;
end $$;

-- 에이전트 신원만 기록, 사람·콘텐츠 승인으로 변경 불가, 철회 즉시 반영
do $$ declare a public.approvals; bad text; begin
  if pg_temp.call() <> 'OK' or pg_temp.call() <> 'NOT_AWAITING_APPROVAL' then raise exception 'FAIL approve once'; end if;
  select * into strict a from public.approvals where scope = 'dev_internal';
  if a.decided_by is not null or (select status from public.work_tasks where id = a.task_id) <> 'done' or not exists (select 1 from public.audit_logs
       where action = 'devloop.internal_approve' and actor_agent_id = a.decided_by_agent_id and actor_user_id is null) then raise exception 'FAIL identity'; end if;
  foreach bad in array array['decided_by = ''00000000-0000-0000-0000-000000000001''', 'scope = ''human''', 'content_id = gen_random_uuid()'] loop
    begin execute 'update public.approvals set ' || bad || ' where scope = ''dev_internal'''; raise exception 'FAIL %', bad; exception when check_violation then null; end;
  end loop;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', true);
  if public.dev_approval_set(null, null) ->> 'used' <> '1' or public.dev_approval_set(0, '철회') ->> 'expires_at' is not null
     or pg_temp.call() <> 'DELEGATION_OFF' then raise exception 'FAIL revoke'; end if;
  raise notice 'ok: internal approval delegation';
end $$;
rollback;
