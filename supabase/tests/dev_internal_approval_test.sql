-- 내부 개발 승인 위임 시험 (로컬 전용, 가상 데이터). 사용자: ...001 owner, ...002 viewer, ...006 admin
\set ON_ERROR_STOP 1
update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
update public.system_settings set value = value || '{"enabled":true,"emergency_stop":false,"review_mode":"live","ci_required":true}' where key = 'automation.devloop';
delete from public.agent_api_requests;
update public.agent_credentials set revoked_at = now() where revoked_at is null;

-- 0) 권한: 서버 함수는 service_role 만, 위임 테이블은 누구도 직접 접근 불가
do $$ begin
  if has_function_privilege('authenticated', 'public.svc_agent_dev_approve(text,jsonb)', 'execute')
     or has_function_privilege('anon', 'public.svc_agent_dev_approve(text,jsonb)', 'execute')
     or not has_function_privilege('service_role', 'public.svc_agent_dev_approve(text,jsonb)', 'execute')
     or has_function_privilege('service_role', 'public.dev_approval_activate(integer,integer,text)', 'execute')
     or has_function_privilege('anon', 'public.dev_approval_activate(integer,integer,text)', 'execute')
     or has_table_privilege('service_role', 'public.dev_approval_grants', 'select,insert,update')
     or has_table_privilege('authenticated', 'public.dev_approval_grants', 'select,insert,update')
     or not (select relrowsecurity from pg_class where oid = 'public.dev_approval_grants'::regclass)
     or exists (select 1 from public.dev_approval_grants) then raise exception 'FAIL privileges/default off'; end if;
  raise notice 'ok: least privilege, default off (no grant)';
end $$;

-- 검수 통과 상태의 운영 devloop 작업 생성(실제 검수 함수로 종료 → awaiting_approval)
create function pg_temp.mk(p_title text, p_sha text) returns uuid language plpgsql as $$
declare v_t uuid; v_r uuid := gen_random_uuid(); v_b uuid; v_v uuid; j jsonb;
  c public.ai_agents := (select a from public.ai_agents a where code = 'claude-main');
  g public.ai_agents := (select a from public.ai_agents a where code = 'gpt-main');
begin
  insert into public.work_tasks (title, task_type, status, assigned_agent_id, is_test, input, requires_approval, attempt_count)
  values (p_title, 'development', 'review', c.id, false, '{"devloop":true,"instruction":"가상 작업"}', true, 1) returning id into v_t;
  insert into public.task_runs (id, task_id, agent_id, attempt_no, status, channel, started_at, finished_at)
  values (v_r, v_t, c.id, 1, 'succeeded', 'devloop', now(), now());
  update public.work_tasks set output = jsonb_build_object('devloop', jsonb_build_object('run_id', v_r, 'attempt_no', 1, 'branch', 'claude/devloop-' || left(v_t::text, 8),
    'base_sha', repeat('a', 40), 'head_sha', p_sha, 'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/7',
    'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)) where id = v_t;
  j := public.svc_devloop_review_begin(v_t, v_r);
  if not (j ->> 'ok')::boolean then raise exception 'FAIL setup begin: %', j; end if;
  v_v := (j ->> 'review_id')::uuid;
  insert into public.budget_reservations (request_key, result_ref, call_seq, task_id, agent_id, platform_id, purpose, max_input_tokens, max_output_tokens,
    estimated_usd, estimated_krw, pricing_snapshot, usd_krw_rate, expires_at, status, dispatched_at, model_id)
  values ('dia:' || v_t, 'sha:' || p_sha, 1, v_t, g.id, g.platform_id, 'review', 100, 100, 0.01, 1, '{"input_usd":1,"output_usd":1}', 1500,
    now() + interval '5 min', 'dispatched', now(), (select id from public.ai_models where model_code = 'dia-model')) returning id into v_b;
  update public.devloop_reviews set status = 'dispatched', reservation_id = v_b where id = v_v;
  j := public.svc_devloop_review_finish(v_v, 'passed', 96, '좋음', '{}', 'committed', 10, 10, 'req', null, 100, repeat('d', 64), repeat('a', 40),
    jsonb_build_object('tests', 'ci_passed', 'ci', jsonb_build_object('run_id', 1, 'pr', 7, 'head_sha', p_sha)));
  if j ->> 'task_status' <> 'awaiting_approval' then raise exception 'FAIL setup finish: %', j; end if;
  return v_t;
end $$;
create function pg_temp.call(p_task text, p_sha text, p_tok text default 'dia.gpt', p_extra jsonb default '{}') returns text language sql as $$
  select case when (j ->> 'ok')::boolean then 'OK' else j ->> 'error' end from public.svc_agent_dev_approve(current_setting(p_tok),
    jsonb_build_object('task_id', current_setting(p_task), 'head_sha', p_sha) || p_extra) j $$;
-- 변경을 적용한 뒤 호출하고 모두 되돌린다(변경이 없으면 OK 여야 각 거부가 그 변경 때문임이 확인됨). 거부 시 작업·승인이 바뀌지 않았는지도 확인
create function pg_temp.deny(p_want text, p_sql text, p_sha text default repeat('1', 40), p_tok text default 'dia.gpt', p_extra jsonb default '{}')
returns void language plpgsql as $$
declare v text; v_done boolean;
begin
  begin
    execute replace(p_sql, '@t', quote_literal(current_setting('dia.t1')));
    v := pg_temp.call('dia.t1', p_sha, p_tok, p_extra);
    v_done := exists (select 1 from public.approvals where scope = 'dev_internal');
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null; end;
  if v is distinct from p_want or v_done <> (p_want = 'OK') then raise exception 'FAIL want % got % (%)', p_want, v, p_sql; end if;
end $$;

insert into public.ai_models (platform_id, model_code, display_name, modality) select platform_id, 'dia-model', 'dia', 'text' from public.ai_agents where code = 'gpt-main';
select set_config('dia.t1', pg_temp.mk('DIA 1', repeat('1', 40))::text, false);
select set_config('dia.t2', pg_temp.mk('DIA 2', repeat('2', 40))::text, false);
select set_config('dia.t3', pg_temp.mk('DIA 3', repeat('3', 40))::text, false);

-- 1) 켜기는 owner 만, 철회는 admin. 범위 밖 값 거부
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select set_config('dia.gpt', public.auto_issue_agent_token('gpt-main', 'dia gpt', 1) ->> 'token', false);
select set_config('dia.claude', public.auto_issue_agent_token('claude-main', 'dia claude', 1) ->> 'token', false);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
do $$ begin
  begin perform public.dev_approval_activate(1, 1, 'x'); raise exception 'FAIL admin activate'; exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
  begin perform public.dev_approval_revoke('x'); raise exception 'FAIL viewer revoke'; exception when insufficient_privilege then null; end;
  begin perform public.dev_approval_status(); raise exception 'FAIL viewer status'; exception when insufficient_privilege then null; end;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
  begin perform public.dev_approval_activate(8, 1, 'x'); raise exception 'FAIL days'; exception when invalid_parameter_value then null; end;
  begin perform public.dev_approval_activate(1, 21, 'x'); raise exception 'FAIL max'; exception when invalid_parameter_value then null; end;
  begin perform public.dev_approval_activate(1, null, 'x'); raise exception 'FAIL null'; exception when invalid_parameter_value then null; end;
  begin perform public.dev_approval_activate(1, 1, ' '); raise exception 'FAIL reason'; exception when invalid_parameter_value then null; end;
  raise notice 'ok: owner-only activation with bounds, admin-only revoke/status';
end $$;
reset role;
do $$ begin
  if pg_temp.call('dia.t1', repeat('1', 40)) <> 'DELEGATION_OFF' then raise exception 'FAIL default off'; end if;
  raise notice 'ok: valid token + passed review is still refused while delegation is off';
end $$;
set role authenticated;
select public.dev_approval_activate(7, 1, '교체 전');
select public.dev_approval_activate(7, 2, '시험 위임');
reset role;
select set_config('request.jwt.claim.sub', '', false);  -- 이후 서버(service_role) 호출처럼 사용자 신원 없음

-- 2) 거부: 위임·신원·정지·입력
do $$ begin
  if (select count(*) from public.dev_approval_grants where revoked_at is null) <> 1 then raise exception 'FAIL one open grant'; end if;
  perform pg_temp.deny('OK', 'select 1');
  perform pg_temp.deny('DELEGATION_OFF', 'update public.dev_approval_grants set created_at = now() - interval ''2 days'', expires_at = now() - interval ''1 second'' where revoked_at is null');
  perform pg_temp.deny('DELEGATION_OFF', 'update public.dev_approval_grants set revoked_at = now()');
  perform pg_temp.deny('AGENT_NOT_DELEGATED', 'select 1', repeat('1', 40), 'dia.claude');
  perform pg_temp.deny('AGENT_NOT_DELEGATED', 'update public.ai_agents set is_enabled = false where code = ''gpt-main''');
  perform pg_temp.deny('TOKEN_REVOKED', 'update public.agent_credentials set revoked_at = now()');
  perform pg_temp.deny('TOKEN_EXPIRED', 'update public.agent_credentials set expires_at = now() - interval ''1 second''');
  perform pg_temp.deny('RATE_LIMITED', 'insert into public.agent_api_requests (agent_id, action, ok) select id, ''x'', true from public.ai_agents, generate_series(1, 600) where code = ''gpt-main''');
  perform pg_temp.deny('DEVLOOP_DISABLED', 'update public.system_settings set value = value || ''{"enabled":false}'' where key = ''automation.devloop''');
  perform pg_temp.deny('DEVLOOP_EMERGENCY_STOP', 'update public.system_settings set value = value || ''{"emergency_stop":true}'' where key = ''automation.devloop''');
  perform pg_temp.deny('WORKER_EMERGENCY_STOP', 'update public.system_settings set value = value || ''{"emergency_stop":true}'' where key = ''automation.worker''');
  perform pg_temp.deny('INVALID_ARGS', 'select 1', 'abc');
  perform pg_temp.deny('INVALID_ARGS', 'select 1', repeat('1', 40), 'dia.gpt', '{"decision":"changes_requested"}');
  perform pg_temp.deny('INVALID_ARGS', 'select 1', repeat('1', 40), 'dia.gpt', '{"merge":true}');
  perform pg_temp.deny('SENSITIVE_CONTENT', 'select 1', repeat('1', 40), 'dia.gpt', jsonb_build_object('comment', 'w2a_' || repeat('0', 64)));
  raise notice 'ok: grant expiry/revoke, identity, token state, rate limit, emergency stops, extra args rejected';
end $$;

-- 3) 거부: 작업·검수·CI·SHA 증거
do $$ declare rv text := 'update public.devloop_reviews set '; begin
  perform pg_temp.deny('EVIDENCE_MISMATCH', 'select 1', repeat('2', 40));
  perform pg_temp.deny('EVIDENCE_MISMATCH', 'update public.work_tasks set output = jsonb_set(output, ''{devloop,head_sha}'', to_jsonb(repeat(''5'', 40))) where id = @t');
  perform pg_temp.deny('EVIDENCE_MISMATCH', 'update public.work_tasks set output = jsonb_set(output, ''{devloop,pr_url}'', ''"https://github.com/x/y/pull/1"'') where id = @t');
  perform pg_temp.deny('EVIDENCE_MISMATCH', 'insert into public.task_runs (task_id, agent_id, attempt_no, status, started_at) select task_id, agent_id, 2, ''failed'', now() from public.task_runs where task_id = @t');
  perform pg_temp.deny('TASK_NOT_ELIGIBLE', 'update public.work_tasks set task_type = ''write'' where id = @t');
  perform pg_temp.deny('TASK_NOT_ELIGIBLE', 'update public.work_tasks set input = input - ''devloop'' where id = @t');
  perform pg_temp.deny('TASK_NOT_ELIGIBLE', 'update public.work_tasks set is_test = true where id = @t');
  perform pg_temp.deny('NOT_AWAITING_APPROVAL', 'update public.work_tasks set status = ''on_hold'', hold_reason = ''보안'' where id = @t');
  perform pg_temp.deny('NOT_AWAITING_APPROVAL', 'delete from public.approvals where task_id = @t');
  perform pg_temp.deny('RUN_IN_PROGRESS', 'insert into public.devloop_dispatches (task_id, attempt_no, fire_no) values (@t, 2, 1)');
  perform pg_temp.deny('REVIEW_NOT_PASSED', rv || 'mode = ''mock'' where task_id = @t');
  perform pg_temp.deny('REVIEW_NOT_PASSED', rv || 'score = 89 where task_id = @t');
  perform pg_temp.deny('REVIEW_NOT_PASSED', rv || 'passed = null where task_id = @t');
  perform pg_temp.deny('REVIEW_NOT_PASSED', 'insert into public.devloop_reviews (task_id, run_id, review_seq, attempt_no, mode, repo, branch, base_sha, head_sha, status, created_at) '
    || 'select task_id, run_id, 2, 1, mode, repo, branch, base_sha, head_sha, ''failed'', clock_timestamp() from public.devloop_reviews where task_id = @t');
  perform pg_temp.deny('CI_NOT_PROVEN', rv || 'evidence = ''{"tests":"self_reported"}'' where task_id = @t');
  perform pg_temp.deny('CI_NOT_PROVEN', rv || 'evidence = jsonb_set(evidence, ''{ci,head_sha}'', ''"x"'') where task_id = @t');
  perform pg_temp.deny('CI_NOT_PROVEN', rv || 'review_base_sha = null where task_id = @t');
  perform pg_temp.deny('REVIEW_NOT_INDEPENDENT', rv || 'reservation_id = null where task_id = @t');
  perform pg_temp.deny('REVIEW_NOT_INDEPENDENT', 'update public.task_runs set agent_id = (select id from public.ai_agents where code = ''gpt-main'') where task_id = @t');
  perform pg_temp.deny('REVIEW_NOT_INDEPENDENT', 'delete from public.quality_reviews where task_id = @t');
  perform pg_temp.deny('BILLING_UNCERTAIN', 'insert into public.budget_reservations (request_key, result_ref, call_seq, task_id, agent_id, platform_id, model_id, purpose, max_input_tokens, '
    || 'max_output_tokens, estimated_usd, estimated_krw, pricing_snapshot, usd_krw_rate, expires_at, status) select ''dia-u'', ''u'', 9, task_id, agent_id, platform_id, model_id, purpose, 1, 1, '
    || '0.01, 1, pricing_snapshot, 1500, now(), ''uncertain'' from public.budget_reservations where task_id = @t');
  perform pg_temp.deny('CHANGED_AFTER_REVIEW', 'update public.work_tasks set priority = 1 where id = @t');
  perform pg_temp.deny('CHANGED_AFTER_REVIEW', 'insert into public.task_messages (task_id, from_actor, message_type, body) values (@t, ''user'', ''note'', ''잠깐'')');
  perform pg_temp.deny('CHANGED_AFTER_REVIEW', 'insert into public.task_messages (task_id, from_actor, from_agent_id, message_type, body) select @t, ''agent'', id, ''instruction'', ''추가'' from public.ai_agents where code = ''gpt-main''');
  perform pg_temp.deny('CHANGED_AFTER_REVIEW', 'insert into public.task_messages (task_id, from_actor, from_agent_id, message_type, body) select task_id, from_actor, from_agent_id, message_type, body from public.task_messages where task_id = @t and message_type = ''feedback''');
  perform pg_temp.deny('OK', 'insert into public.task_messages (task_id, from_actor, from_agent_id, message_type, body) select @t, ''agent'', id, ''note'', ''참고'' from public.ai_agents where code = ''claude-main''');
  raise notice 'ok: stale/mismatched SHA·run·PR, non-live/failed review, CI, independence, billing, later changes all rejected without writes';
end $$;

-- 4) 승인: 실제 에이전트 신원, 사람 결정자 없음, 설정·권한 무변경, 재호출 멱등, 건수 한도
do $$
declare a public.approvals; v_before text; v_sql constant text := 'select md5(coalesce((select string_agg(s::text, '','' order by key) from public.system_settings s), '''')
  || coalesce((select string_agg(u::text, '','' order by user_id) from public.admin_users u), '''') || (select count(*) from public.budget_reservations) || (select count(*) from public.contents))';
  v_after text; gpt uuid := (select id from public.ai_agents where code = 'gpt-main');
begin
  execute v_sql into v_before;
  if pg_temp.call('dia.t1', repeat('1', 40), 'dia.gpt', '{"comment":"확인"}') <> 'OK' then raise exception 'FAIL approve'; end if;
  execute v_sql into v_after;
  select * into strict a from public.approvals where task_id = current_setting('dia.t1')::uuid;
  if a.scope <> 'dev_internal' or a.status <> 'approved' or a.decided_by is not null or a.decided_by_agent_id <> gpt
     or a.comment <> '[GPT 내부 개발 승인 · 운영 승인 아님] 확인' then raise exception 'FAIL approval row %', a; end if;
  if (select status from public.work_tasks where id = a.task_id) <> 'done' or v_after <> v_before then raise exception 'FAIL done/no side effects'; end if;
  if not exists (select 1 from public.audit_logs where action = 'devloop.internal_approve' and actor_type = 'agent' and actor_agent_id = gpt
                   and actor_user_id is null and entity_id = a.task_id::text)
     or not exists (select 1 from public.task_messages where task_id = a.task_id and from_agent_id = gpt and from_user_id is null and body like '[GPT 내부 개발 승인%') then
    raise exception 'FAIL identity';
  end if;
  if pg_temp.call('dia.t1', repeat('1', 40)) <> 'OK' or (select count(*) from public.approvals where scope = 'dev_internal') <> 1
     or (select count(*) from public.audit_logs where action = 'devloop.internal_approve') <> 1 then raise exception 'FAIL replay'; end if;
  if pg_temp.call('dia.t2', repeat('2', 40)) <> 'OK' or pg_temp.call('dia.t3', repeat('3', 40)) <> 'DELEGATION_LIMIT' then raise exception 'FAIL limit'; end if;
  begin insert into public.approvals (task_id, content_id, status, scope, decided_by_agent_id, decided_at, dev_grant_id, dev_review_id)
    values (a.task_id, gen_random_uuid(), 'approved', 'dev_internal', gpt, now(), a.dev_grant_id, gen_random_uuid()); raise exception 'FAIL content scope';
  exception when check_violation then null; end;
  begin update public.approvals set decided_by = '00000000-0000-0000-0000-000000000001' where id = a.id; raise exception 'FAIL human impersonation';
  exception when check_violation then null; end;
  raise notice 'ok: internal approval = agent identity only, no side effects, idempotent, count-limited, never a content/human approval';
end $$;

-- 5) admin 철회 즉시 거부, 사람 승인 경로는 그대로
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
do $$ declare j jsonb := public.dev_approval_status(); begin
  if (j -> 'grant' ->> 'used')::int <> 2 or jsonb_array_length(j -> 'recent') <> 2 then raise exception 'FAIL status %', j; end if;
  if not (public.dev_approval_revoke('시험 철회') ->> 'revoked')::boolean then raise exception 'FAIL revoke'; end if;
  if public.dev_approval_status() -> 'grant' <> 'null'::jsonb then raise exception 'FAIL status after revoke'; end if;
  perform public.collab_decide_approval(current_setting('dia.t3')::uuid, 'approved', '사람 승인', 5);
end $$;
reset role;
do $$ begin
  if pg_temp.call('dia.t3', repeat('3', 40)) <> 'DELEGATION_OFF' then raise exception 'FAIL after revoke'; end if;
  if (select scope || (decided_by is not null) from public.approvals where task_id = current_setting('dia.t3')::uuid) <> 'humantrue' then raise exception 'FAIL human path'; end if;
  raise notice 'ok: admin revoke is immediate; human approval path unchanged (scope=human)';
end $$;
\echo ' ALL DEV INTERNAL APPROVAL TESTS PASSED'
