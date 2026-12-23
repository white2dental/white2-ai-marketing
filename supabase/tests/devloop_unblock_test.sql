-- 저위험 통과 기준·자동 승인·자동 병합 점유·정체 경보 시험 (가상 값, 전체 되돌림)
begin;
create schema tu; set search_path = tu, public;
update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
create function tu.cfg(p jsonb) returns void language sql as $$
  update public.system_settings set value = value || p where key = 'automation.devloop' $$;
create function tu.ok(b boolean, m text) returns void language plpgsql as $$ begin if b is not true then raise exception 'FAIL %', m; end if; end $$;
select cfg('{"enabled":true,"emergency_stop":false,"review_mode":"live","ci_required":true,"pass_score":90}');
-- 검수 1건을 준비하고 finish 까지 실행 → review id
create function tu.rv(p_score numeric, p_ev jsonb, p_outcome text default 'passed') returns uuid language plpgsql as $$
declare t uuid; run uuid := gen_random_uuid(); r uuid; h text := md5(random()::text) || '00000000';
begin
  insert into public.work_tasks (title, task_type, status, assigned_agent_id, input, output, attempt_count, max_attempts, requires_approval)
  select 'TU', 'development', 'review', id, '{"devloop":true,"instruction":"x"}',
         jsonb_build_object('devloop', jsonb_build_object('head_sha', h, 'run_id', run)), 1, 9, true
    from public.ai_agents where code = 'claude-main' returning id into t;
  insert into public.task_runs (id, task_id, agent_id, attempt_no, status) select run, t, id, 1, 'succeeded' from public.ai_agents where code = 'claude-main';
  insert into public.devloop_reviews (task_id, run_id, attempt_no, mode, repo, branch, base_sha, head_sha, pr_url, created_at, snapshot_hash)
  values (t, run, 1, 'live', private.devloop_cfg() ->> 'repo', 'claude/devloop-' || left(t::text, 8), repeat('a', 40), h,
          'https://github.com/o/r/pull/7', clock_timestamp(), md5(private.devloop_instruction_snapshot(t)::text)) returning id into r;
  perform public.svc_devloop_review_finish(r, p_outcome, p_score, '의견', '{}', 'none', null, null, null, null, 1, repeat('b', 64), repeat('a', 40), p_ev);
  return r;
end $$;
create function tu.st(r uuid) returns text language sql as $$
  select v.status || '/' || t.status from public.devloop_reviews v join public.work_tasks t on t.id = v.task_id where v.id = r $$;
create temp table ev as select '{"tests":"ci_passed","blocking_count":0,"risk":{"tier":"low","area":"product"}}'::jsonb as low;

-- 1) 저위험 기준: 85 통과, 84 불합격. 등급·CI·차단 결함 중 하나라도 빠지면 90
do $$ declare e jsonb := (select low from ev); begin
  perform ok(st(rv(85, e)) = 'passed/awaiting_approval', 'low 85');
  perform ok(st(rv(84.99, e)) = 'failed/assigned', 'low 84.99');
  perform ok(st(rv(95, e, 'failed')) = 'failed/assigned', 'reviewer rejection wins');
  perform ok(st(rv(89, e || '{"risk":{"tier":"standard"}}')) = 'failed/assigned', 'standard 89');
  perform ok(st(rv(89, e || '{"tests":"self_reported"}')) = 'failed/assigned', 'no ci');
  perform ok(st(rv(89, e || '{"blocking_count":null}')) = 'failed/assigned', 'blocking unknown');
  perform ok(st(rv(89, e || '{"blocking_count":1}')) = 'failed/assigned', 'blocking 1');
  perform ok(st(rv(89, '{}')) = 'failed/assigned', 'no evidence (이전 서버)');
  perform ok(st(rv(90, '{}')) = 'passed/awaiting_approval', 'standard 90');
  perform cfg('{"low_risk_pass_score":90}');
  perform ok(st(rv(89, e)) = 'failed/assigned', 'configurable');
  perform cfg('{"low_risk_pass_score":85}');
  raise notice 'ok: low-risk threshold';
end $$;

-- 2) 자동 승인: 기본 OFF, 켜도 저위험만, 정지 중 없음, 사람 이름으로 기록하지 않음. 병합 점유는 1회
do $$ declare e jsonb := (select low from ev); r uuid; j jsonb; a public.approvals; begin
  r := rv(95, e);
  perform ok((public.svc_devloop_merge_begin(r) ->> 'error') = 'AUTO_MERGE_OFF', 'merge off');
  begin perform cfg('{"auto_merge_low_risk":true}'); raise exception 'FAIL merge without approve';
  exception when invalid_parameter_value then null; end;
  begin perform cfg('{"low_risk_pass_score":70}'); raise exception 'FAIL low score floor';
  exception when invalid_parameter_value then null; end;
  perform cfg('{"auto_approve_low_risk":true,"auto_merge_low_risk":true}');
  perform ok((public.svc_devloop_merge_begin(r) ->> 'error') = 'NOT_MERGEABLE', 'human-pending review not mergeable');
  perform ok(st(rv(99, e || '{"risk":{"tier":"standard"}}')) = 'passed/awaiting_approval', 'standard never auto');
  perform cfg('{"emergency_stop":true}');
  perform ok(st(rv(95, e)) = 'passed/awaiting_approval', 'stopped');
  perform cfg('{"emergency_stop":false}');
  r := rv(95, e);
  perform ok(st(r) = 'passed/done', 'auto approved');
  select p.* into a from public.approvals p join public.devloop_reviews v on v.task_id = p.task_id where v.id = r;
  perform ok(a.status = 'approved' and a.decided_by is null and a.comment like '자동 승인(사람 결정 아님)%', 'not a human decision');
  perform cfg('{"emergency_stop":true}');
  perform ok((public.svc_devloop_merge_begin(r) ->> 'error') = 'DEVLOOP_EMERGENCY_STOP', 'merge stop');
  perform cfg('{"emergency_stop":false}');
  j := public.svc_devloop_merge_begin(r);
  perform ok((j ->> 'ok')::boolean and (j ->> 'pr')::int = 7, 'merge begin');
  perform ok((public.svc_devloop_merge_begin(r) ->> 'error') = 'NOT_MERGEABLE', 'merge once');
  perform ok((public.svc_devloop_merge_finish(r, 'merged', repeat('c', 40), null) ->> 'ok')::boolean, 'merge finish');
  perform ok(not (public.svc_devloop_merge_finish(r, 'failed', null, 'x') ->> 'ok')::boolean, 'finish once');
  raise notice 'ok: auto approve + merge claim';
end $$;

-- 2-b) 두 AI 승인 범위: 사람 확인 사유가 null 로 명시된 통과만. 사유 있음·누락·CI 없음·차단 결함·낮은 점수는 제외
do $$ declare e jsonb := '{"tests":"ci_passed","blocking_count":0,"risk":{"tier":"standard","area":"product","human":null}}'; begin
  perform ok(st(rv(95, e)) = 'passed/awaiting_approval', 'scope default low');
  begin perform cfg('{"auto_approve_scope":"all"}'); raise exception 'FAIL scope value';
  exception when invalid_parameter_value then null; end;
  perform cfg('{"auto_approve_scope":"reviewed"}');
  perform ok(st(rv(90, e)) = 'passed/done', 'reviewed 90');
  perform ok(st(rv(89, e)) = 'failed/assigned', 'reviewed 89');
  perform ok(st(rv(95, jsonb_set(e, '{risk,human}', '"GUARDED_PATH"'))) = 'passed/awaiting_approval', 'human reason');
  perform ok(st(rv(95, e #- '{risk,human}')) = 'passed/awaiting_approval', 'human missing');
  perform ok(st(rv(95, e || '{"tests":"self_reported"}')) = 'passed/awaiting_approval', 'no ci');
  perform ok(st(rv(95, e || '{"blocking_count":null}')) = 'passed/awaiting_approval', 'blocking unknown');
  perform cfg('{"auto_approve_low_risk":false,"auto_merge_low_risk":false}');
  perform ok(st(rv(95, e)) = 'passed/awaiting_approval', 'switch off wins');
  raise notice 'ok: two-AI approval scope';
end $$;

-- 3) 경보: 불합격·근소 미달·내부 작업 쏠림, 알림 6시간 1회, 이의는 다른 쪽이 답하면 닫힘. 실행기 payload·화면에도 같은 값
do $$ declare e jsonb := '{"tests":"ci_passed","blocking_count":0,"risk":{"tier":"standard","area":"internal"}}'; t uuid; codes text; begin
  for i in 1..12 loop perform rv(88, e); end loop;
  select string_agg(x ->> 'code', ',') into codes from jsonb_array_elements(private.devloop_alerts()) x;
  perform ok(codes = 'INTERNAL_OVERLOAD,NEAR_MISS,REWORK_HEAVY', 'alerts: ' || coalesce(codes, '-'));
  perform ok((select count(*) from public.task_messages where body like '[정체 경보]%') = 1, 'alert message once');
  select id into t from public.work_tasks where title = 'TU' and status = 'assigned' limit 1;
  perform ok((select private.devloop_executor_payload(w) -> 'alerts' from public.work_tasks w where id = t) = private.devloop_alerts(), 'payload');
  insert into public.task_messages (task_id, from_actor, from_agent_id, message_type, body, created_at)
  select t, 'agent', id, 'question', '[이의] 방향 확인', now() + interval '1 s' from public.ai_agents where code = 'claude-main';
  perform ok(private.devloop_alerts() @> '[{"code":"OBJECTION_OPEN","count":1}]', 'objection open');
  insert into public.task_messages (task_id, from_actor, from_agent_id, message_type, body, created_at)
  select t, 'agent', id, 'answer', '[이의 답변] 범위 축소', now() + interval '2 s' from public.ai_agents where code = 'gpt-main';
  perform ok(not private.devloop_alerts() @> '[{"code":"OBJECTION_OPEN"}]', 'objection answered');
  raise notice 'ok: stall alerts';
end $$;

-- 4) 권한: 새 private 함수는 아무도 직접 실행 못 함
do $$ begin
  perform ok(not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest('{anon,authenticated,service_role}'::text[]) g
    where n.nspname = 'private' and p.proname in ('devloop_low_risk', 'devloop_pass_score', 'devloop_alerts', 'devloop_after_review', 'devloop_auto_ok')
      and has_function_privilege(g, p.oid, 'execute')), 'private exposed');
end $$;
rollback;
\echo ' ALL DEVLOOP UNBLOCK TESTS PASSED'
