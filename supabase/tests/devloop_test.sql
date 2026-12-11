-- 개발 협업 자동화(dev loop) 테스트 (로컬 PostgreSQL + local_supabase_stub.sql 전용, studio_test.sql 이후 실행)
-- 실제 API 호출·유료 비용·운영 DB 접속 없음. 사용자: ...001 owner, ...002 viewer, ...006 admin
\set ON_ERROR_STOP 1

update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';

-- 0) 권한 구조·기본값
do $$ begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'svc\_devloop\_%'
               and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute')
                    or not has_function_privilege('service_role', p.oid, 'execute'))) then
    raise exception 'FAIL svc_devloop_* must be service_role only';
  end if;
  if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname like 'svc\_devloop\_%') <> 7 then
    raise exception 'FAIL expected 7 svc_devloop_* functions';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname in ('devloop_get_status', 'devloop_update', 'devloop_issue_token', 'devloop_revoke_token')
               and (p.prosecdef or has_function_privilege('anon', p.oid, 'execute') or not has_function_privilege('authenticated', p.oid, 'execute'))) then
    raise exception 'FAIL devloop_* wrappers must be authenticated-only invoker';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'private' and p.proname in ('devloop_cfg', 'devloop_block_reason', 'devloop_sensitive', 'devloop_eligible',
                                                           'devloop_hold', 'devloop_output_error', 'devloop_validate_settings')
               and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute'))) then
    raise exception 'FAIL private devloop helpers exposed';
  end if;
  if has_table_privilege('authenticated', 'public.devloop_dispatches', 'SELECT') or has_table_privilege('anon', 'public.devloop_reviews', 'SELECT')
     or has_table_privilege('authenticated', 'public.devloop_credentials', 'SELECT')
     or not (select relrowsecurity from pg_class where oid = 'public.devloop_requests'::regclass) then
    raise exception 'FAIL devloop tables must be RLS + no browser access';
  end if;
  if (select min_role::text from public.system_settings where key = 'automation.devloop') <> 'owner'
     or (select value ->> 'enabled' from public.system_settings where key = 'automation.devloop') <> 'false'
     or (select value ->> 'review_mode' from public.system_settings where key = 'automation.devloop') <> 'mock' then
    raise exception 'FAIL default devloop setting must be owner / off / mock';
  end if;
  if not exists (select 1 from public.work_tasks where false) and
     (select count(*) from pg_proc where proname = 'auto_worker_task_type_ok') <> 1 then
    raise exception 'FAIL text worker allowlist function changed';
  end if;
  raise notice 'ok: devloop privileges + defaults (off, mock, owner)';
end $$;

-- 텍스트 워커 허용 목록은 그대로(development 제외 유지)
do $$ begin
  if private.auto_worker_task_type_ok('development') then raise exception 'FAIL text worker must still exclude development'; end if;
  raise notice 'ok: text worker still excludes development';
end $$;

-- 1) 민감 정보 탐지 (sensitive.ts 와 같은 목록)
do $$ begin
  if private.devloop_sensitive('key sk-' || 'proj-' || repeat('a', 24)) <> 'OPENAI_KEY' then raise exception 'FAIL openai'; end if;
  if private.devloop_sensitive('sk-' || 'ant-api03-' || repeat('b', 22)) <> 'ANTHROPIC_KEY' then raise exception 'FAIL anthropic'; end if;
  if private.devloop_sensitive('w2d_' || repeat('a', 64)) <> 'AGENT_TOKEN' then raise exception 'FAIL w2d'; end if;
  if private.devloop_sensitive('ghp_' || repeat('A', 36)) <> 'GITHUB_TOKEN' then raise exception 'FAIL ghp'; end if;
  if private.devloop_sensitive('환자 900101-1234567 기록') <> 'RRN' then raise exception 'FAIL rrn'; end if;
  if private.devloop_sensitive('연락처 010-1234-5678') <> 'PHONE' then raise exception 'FAIL phone'; end if;
  if private.devloop_sensitive('-----BEGIN RSA ' || 'PRIVATE KEY-----') <> 'PRIVATE_KEY' then raise exception 'FAIL pk'; end if;
  if private.devloop_sensitive('postgres://u:' || 'secretpw@host/db') <> 'DB_URL_PASSWORD' then raise exception 'FAIL dburl'; end if;
  if private.devloop_sensitive('commit 0123456789abcdef0123456789abcdef01234567, 버전 2026-12-11, 1234567890123') is not null then
    raise exception 'FAIL false positive';
  end if;
  raise notice 'ok: sensitive patterns (keys, tokens, RRN, phone) without false positive on SHA/date';
end $$;

-- 2) 설정 변경 권한: 켜기는 owner, 끄기·정지는 admin, 잘못된 값 거부
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);  -- admin
do $$ begin
  begin perform public.devloop_update('{"enabled":true}', 't'); raise exception 'FAIL admin enable';
  exception when insufficient_privilege then raise notice 'ok: admin cannot enable devloop'; end;
  perform public.devloop_update('{"emergency_stop":true}', '정지 시험');
  begin perform public.devloop_issue_token('x', 30); raise exception 'FAIL admin issue';
  exception when insufficient_privilege then raise notice 'ok: admin cannot issue devloop token'; end;
  if (public.devloop_get_status() ->> 'block_reason') <> 'DEVLOOP_DISABLED' then raise exception 'FAIL status'; end if;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);  -- viewer
do $$ begin
  begin perform public.devloop_get_status(); raise exception 'FAIL viewer status';
  exception when insufficient_privilege then raise notice 'ok: viewer cannot read devloop status'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);  -- owner
do $$ declare j jsonb; begin
  begin perform public.devloop_update('{"unknown":1}', 't'); raise exception 'FAIL unknown key';
  exception when invalid_parameter_value then raise notice 'ok: unknown setting key rejected'; end;
  begin perform public.devloop_update('{"reviewer_agent":"claude-main"}', 't'); raise exception 'FAIL same agents';
  exception when invalid_parameter_value then raise notice 'ok: executor and reviewer must differ'; end;
  begin perform public.devloop_update('{"pass_score":30}', 't'); raise exception 'FAIL pass score';
  exception when invalid_parameter_value then raise notice 'ok: pass score range'; end;
  j := public.devloop_issue_token('routine', 30);
  perform set_config('w2test.dl_token', j ->> 'token', false);
  j := public.devloop_issue_token('spare', 30);
  perform set_config('w2test.dl_token2', j ->> 'token', false);
  perform set_config('w2test.dl_token2_id', j ->> 'id', false);
  begin perform public.devloop_issue_token('third', 30); raise exception 'FAIL 3rd token';
  exception when object_not_in_prerequisite_state then raise notice 'ok: max 2 active devloop tokens'; end;
  perform public.devloop_revoke_token(current_setting('w2test.dl_token2_id')::uuid, '시험 폐기');
end $$;
reset role;

-- 작업 준비: T1(테스트·모의 검수), T2(stale), T3(발사 회수), N1(devloop 아님), L1(운영·실제 검수)
do $$
declare c uuid := (select id from public.ai_agents where code = 'claude-main');
        g uuid := (select id from public.ai_agents where code = 'gpt-main');
begin
  insert into public.work_tasks (title, task_type, status, assigned_agent_id, requested_by_agent_id, is_test, input, requires_approval, created_at)
  values ('DL T1', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"테스트 기능 추가"}', true, now() - interval '5 min'),
         ('DL T2', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"stale 시험"}', true, now() - interval '4 min'),
         ('DL T3', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"발사 회수 시험"}', true, now() - interval '3 min'),
         ('DL N1', 'development', 'assigned', c, g, true, '{"instruction":"수동 개발 작업"}', true, now() - interval '2 min'),
         ('DL L1', 'development', 'assigned', c, g, false, '{"devloop":true,"instruction":"운영 작업"}', true, now() - interval '1 min');
  perform set_config('w2test.t1', (select id::text from public.work_tasks where title = 'DL T1'), false);
  perform set_config('w2test.t2', (select id::text from public.work_tasks where title = 'DL T2'), false);
  perform set_config('w2test.t3', (select id::text from public.work_tasks where title = 'DL T3'), false);
  perform set_config('w2test.n1', (select id::text from public.work_tasks where title = 'DL N1'), false);
  perform set_config('w2test.l1', (select id::text from public.work_tasks where title = 'DL L1'), false);
end $$;

-- 3) 꺼짐·비운영·정지 상태에서는 발사 없음
set role service_role;
do $$ declare j jsonb; begin
  j := public.svc_devloop_poll('d1', true);
  if (j ->> 'reason') <> 'DEVLOOP_DISABLED' or jsonb_array_length(j -> 'fire') <> 0 then raise exception 'FAIL disabled poll: %', j; end if;
  raise notice 'ok: disabled → no dispatch';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.devloop_update('{"enabled":true,"max_fires_per_hour":20}', '시험 켜기');
reset role;
set role service_role;
do $$ declare j jsonb; begin
  j := public.svc_devloop_poll('d1', true);
  if (j ->> 'reason') <> 'DEVLOOP_EMERGENCY_STOP' or jsonb_array_length(j -> 'fire') <> 0 then raise exception 'FAIL stop poll: %', j; end if;
  raise notice 'ok: emergency stop → no dispatch';
end $$;
reset role;
set role authenticated;
select public.devloop_update('{"emergency_stop":false}', '정지 해제');
reset role;
set role service_role;
do $$ declare j jsonb; begin
  j := public.svc_devloop_poll('d1', false);
  if (j ->> 'reason') <> 'NOT_PRODUCTION' then raise exception 'FAIL non-production: %', j; end if;
  -- 정상: 테스트 작업 1건 발사(모의 모드 → 운영 작업 L1·비대상 N1 제외)
  j := public.svc_devloop_poll('d1', true);
  if jsonb_array_length(j -> 'fire') <> 1 or (j -> 'fire' -> 0 ->> 'task_id') <> current_setting('w2test.t1') then
    raise exception 'FAIL first fire: %', j;
  end if;
  perform set_config('w2test.d1', j -> 'fire' -> 0 ->> 'dispatch_id', false);
  raise notice 'ok: mock mode dispatches test devloop task only (one per poll)';
end $$;

-- 4) 브리지: 토큰·대상·발사 기록 검사
do $$ declare j jsonb; tok text := current_setting('w2test.dl_token'); begin
  j := public.svc_devloop_call('w2d_' || repeat('0', 64), 'preflight', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if (j ->> 'error') <> 'INVALID_TOKEN' then raise exception 'FAIL bad token: %', j; end if;
  j := public.svc_devloop_call(current_setting('w2test.dl_token2'), 'preflight', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if (j ->> 'error') <> 'INVALID_TOKEN' then raise exception 'FAIL revoked token: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit_review', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if (j ->> 'ok')::boolean or (j ->> 'error') <> '42501' then raise exception 'FAIL action allowlist: %', j; end if;
  j := public.svc_devloop_call(tok, 'preflight', jsonb_build_object('task_id', current_setting('w2test.n1')));
  if (j ->> 'error') <> '42501' then raise exception 'FAIL non-devloop task: %', j; end if;
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if (j ->> 'ok')::boolean or (j ->> 'message') not like 'NO_FIRED_DISPATCH%' then raise exception 'FAIL claim before fired: %', j; end if;
  j := public.svc_devloop_call(tok, 'preflight', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if not (j ->> 'ok')::boolean or (j -> 'result' -> 'devloop' ->> 'branch_prefix') <> 'claude/devloop-' || left(current_setting('w2test.t1'), 8)
     or (j -> 'result' -> 'system') is null then
    raise exception 'FAIL preflight: %', j;
  end if;
  raise notice 'ok: bridge rejects bad/revoked tokens, other actions, non-devloop tasks, unfired claims; preflight works';
end $$;

do $$ declare j jsonb; tok text := current_setting('w2test.dl_token'); begin
  j := public.svc_devloop_fired(current_setting('w2test.d1')::uuid, true, 200, 'https://claude.ai/code/session_x', null);
  j := public.svc_devloop_fired(current_setting('w2test.d1')::uuid, true, 200, null, null);
  if not (j ->> 'idempotent')::boolean then raise exception 'FAIL fired idempotent'; end if;
  j := public.svc_devloop_poll('d1', true);
  if jsonb_array_length(j -> 'fire') <> 1 or (j -> 'fire' -> 0 ->> 'task_id') = current_setting('w2test.t1') then
    raise exception 'FAIL duplicate fire for T1 or no next task: %', j;
  end if;
  perform set_config('w2test.d2', j -> 'fire' -> 0 ->> 'dispatch_id', false);
  perform set_config('w2test.d2_task', j -> 'fire' -> 0 ->> 'task_id', false);
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1'), 'session', 's1'));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL claim: %', j; end if;
  perform set_config('w2test.run1', j -> 'result' ->> 'run_id', false);
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if (j ->> 'ok')::boolean then raise exception 'FAIL double claim'; end if;
  if (select status from public.devloop_dispatches where id = current_setting('w2test.d1')::uuid) <> 'claimed' then
    raise exception 'FAIL dispatch claimed';
  end if;
  raise notice 'ok: fired → single claim, no duplicate fire for the same task';
end $$;

-- 5) 결과 제출 검증
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); run text := current_setting('w2test.run1');
        br text := 'claude/devloop-' || left(current_setting('w2test.t1'), 8);
        ok_dev jsonb;
begin
  ok_dev := jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat('b', 40),
                               'tests', jsonb_build_object('check', 'pass', 'build', 'pass', 'db', 'pass'));
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 's',
         'devloop', ok_dev || '{"branch":"main"}'));
  if (j ->> 'message') <> 'BRANCH_NOT_ALLOWED' then raise exception 'FAIL branch: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 's',
         'devloop', ok_dev || '{"tests":{"check":"fail","build":"pass","db":"pass"}}'));
  if (j ->> 'message') <> 'TESTS_NOT_PASSED' then raise exception 'FAIL tests: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 'key sk-' || 'proj-' || repeat('c', 24),
         'devloop', ok_dev));
  if (j ->> 'message') <> 'SENSITIVE_CONTENT:OPENAI_KEY' then raise exception 'FAIL secret: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 's',
         'devloop', ok_dev || '{"pr_url":"https://github.com/evil/repo/pull/1"}'));
  if (j ->> 'message') <> 'PR_URL_INVALID' then raise exception 'FAIL pr url: %', j; end if;
  j := public.svc_devloop_call(tok, 'progress', jsonb_build_object('run_id', run, 'progress', 50, 'note', '구현 중'));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL progress: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', '기능 추가 완료',
         'output', '{"artifacts":[]}'::jsonb, 'devloop', ok_dev || jsonb_build_object('pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/12', 'attempt_no', 99)));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL submit: %', j; end if;
  if (select status::text from public.work_tasks where id = current_setting('w2test.t1')::uuid) <> 'review'
     or (select output -> 'devloop' ->> 'attempt_no' from public.work_tasks where id = current_setting('w2test.t1')::uuid) <> '1'
     or (select output -> 'devloop' ->> 'run_id' from public.work_tasks where id = current_setting('w2test.t1')::uuid) <> run then
    raise exception 'FAIL submitted state';
  end if;
  raise notice 'ok: submit requires allowed branch, SHAs, passing tests, repo PR URL, no secrets; server sets attempt/run';
end $$;

-- 6) 검수 1차 불합격 → 자동 재작업
do $$ declare j jsonb; begin
  j := public.svc_devloop_poll('d1', true);
  if jsonb_array_length(j -> 'review') <> 1 or (j -> 'review' -> 0 ->> 'task_id') <> current_setting('w2test.t1') then
    raise exception 'FAIL review pick: %', j;
  end if;
  j := public.svc_devloop_review_begin(current_setting('w2test.t1')::uuid, current_setting('w2test.run1')::uuid);
  if not (j ->> 'ok')::boolean or (j ->> 'head_sha') <> repeat('b', 40) or (j ->> 'mode') <> 'mock' then raise exception 'FAIL begin: %', j; end if;
  perform set_config('w2test.rv1', j ->> 'review_id', false);
  j := public.svc_devloop_review_begin(current_setting('w2test.t1')::uuid, current_setting('w2test.run1')::uuid);
  if (j ->> 'error') <> 'REVIEW_IN_PROGRESS' then raise exception 'FAIL concurrent begin: %', j; end if;
  begin perform public.svc_devloop_review_finish(current_setting('w2test.rv1')::uuid, 'failed', 70, 'm', '{}', 'committed', 1, 1, null, null, 10, 'x');
    raise exception 'FAIL billing without reservation';
  exception when invalid_parameter_value then raise notice 'ok: billing requires reservation'; end;
  j := public.svc_devloop_review_finish(current_setting('w2test.rv1')::uuid, 'failed', 70, '테스트 누락', '{"tests":60}', 'none',
                                        null, null, null, null, 1200, repeat('c', 64));
  if (j ->> 'status') <> 'failed' or (j ->> 'task_status') <> 'assigned' then raise exception 'FAIL first review: %', j; end if;
  j := public.svc_devloop_review_finish(current_setting('w2test.rv1')::uuid, 'passed', 99, 'x', '{}', 'none', null, null, null, null, 1, 'x');
  if not (j ->> 'idempotent')::boolean then raise exception 'FAIL finish idempotent'; end if;
  if (select count(*) from public.quality_reviews q join public.ai_agents a on a.id = q.reviewer_agent_id
       where q.task_id = current_setting('w2test.t1')::uuid and a.code = 'gpt-main' and not q.passed) <> 1 then
    raise exception 'FAIL quality review record';
  end if;
  raise notice 'ok: failed review → existing rework rule (assigned), recorded by gpt-main, finish idempotent';
end $$;

-- 7) 2차: 다시 발사 → 점수 85(기준 90 미만) 통과 요청도 서버가 불합격 처리 → 3차 통과 → 관리자 승인 대기
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); i int; run text; rv text; score numeric;
        br text := 'claude/devloop-' || left(current_setting('w2test.t1'), 8);
begin
  -- 앞서 발사된 다른 작업(d2)은 정리: 실패 기록 → 한도 미만이므로 다음 점검에서 재발사 가능
  perform public.svc_devloop_fired(current_setting('w2test.d2')::uuid, false, 500, null, 'test');
  for i in 2..3 loop
    j := public.svc_devloop_poll('d1', true);
    select x into j from jsonb_array_elements(j -> 'fire') x where x ->> 'task_id' = current_setting('w2test.t1');
    if j is null or (j ->> 'attempt_no')::int <> i then raise exception 'FAIL refire attempt %: %', i, j; end if;
    perform public.svc_devloop_fired((j ->> 'dispatch_id')::uuid, true, 200, null, null);
    j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1')));
    run := j -> 'result' ->> 'run_id';
    j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', '보완 ' || i,
           'devloop', jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat(i::text, 40),
                                         'tests', '{"check":"pass","build":"pass","db":"not_needed"}'::jsonb)));
    if not (j ->> 'ok')::boolean then raise exception 'FAIL resubmit %: %', i, j; end if;
    j := public.svc_devloop_review_begin(current_setting('w2test.t1')::uuid, run::uuid);
    if not (j ->> 'ok')::boolean then raise exception 'FAIL begin %: %', i, j; end if;
    rv := j ->> 'review_id';
    score := case i when 2 then 85 else 95 end;
    j := public.svc_devloop_review_finish(rv::uuid, 'passed', score, '검수 ' || i, '{}', 'none', null, null, null, null, 100, repeat('d', 64));
    if i = 2 and ((j ->> 'status') <> 'failed' or (j ->> 'task_status') <> 'assigned') then raise exception 'FAIL pass_score: %', j; end if;
    if i = 3 and ((j ->> 'status') <> 'passed' or (j ->> 'task_status') <> 'awaiting_approval') then raise exception 'FAIL final: %', j; end if;
  end loop;
  if not exists (select 1 from public.approvals where task_id = current_setting('w2test.t1')::uuid and status = 'pending') then
    raise exception 'FAIL pending approval';
  end if;
  j := public.svc_devloop_poll('d1', true);
  if exists (select 1 from jsonb_array_elements(j -> 'fire') x where x ->> 'task_id' = current_setting('w2test.t1')) then
    raise exception 'FAIL fire after approval wait';
  end if;
  raise notice 'ok: rework loop (fail → server-enforced pass score → pass) ends in existing admin approval wait';
end $$;

-- 8) stale SHA → 보류, 검수 대기 중 작업 취소 → 판정 기록 안 함
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); run text; t2 uuid := current_setting('w2test.t2')::uuid;
begin
  -- poll 이 이미 만든 T2 발사가 있으면 사용
  select x into j from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = t2::text;
  if j is null then
    select jsonb_build_object('dispatch_id', id) into j from public.devloop_dispatches where task_id = t2 and status = 'pending';
  end if;
  perform public.svc_devloop_fired((j ->> 'dispatch_id')::uuid, true, 200, null, null);
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', t2));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL t2 claim: %', j; end if;
  run := j -> 'result' ->> 'run_id';
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 't2',
         'devloop', jsonb_build_object('branch', 'claude/devloop-' || left(t2::text, 8) || '-fix', 'base_sha', repeat('a', 40),
                                       'head_sha', repeat('e', 40), 'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)));
  j := public.svc_devloop_review_begin(t2, run::uuid);
  j := public.svc_devloop_review_finish((j ->> 'review_id')::uuid, 'stale', null, '브랜치 머리 변경', '{}', 'none', null, null, null,
                                        'STALE_SHA', null, null);
  if (j ->> 'task_status') <> 'on_hold'
     or (select status_before_hold::text from public.work_tasks where id = t2) <> 'review' then
    raise exception 'FAIL stale hold: %', j;
  end if;
  raise notice 'ok: stale SHA → on_hold (admin decides), no review recorded';
end $$;

-- 9) 발사 후 점유 없음 → 회수 → 재발사 한도 소진 시 보류
do $$
declare j jsonb; t3 uuid := current_setting('w2test.t3')::uuid; d uuid; i int;
begin
  for i in 1..2 loop
    select id into d from public.devloop_dispatches where task_id = t3 and status = 'pending';
    if d is null then
      select (x ->> 'dispatch_id')::uuid into d from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x
       where x ->> 'task_id' = t3::text;
    end if;
    if d is null then raise exception 'FAIL t3 dispatch %', i; end if;
    perform public.svc_devloop_fired(d, true, 200, null, null);
    update public.devloop_dispatches set fired_at = now() - interval '1 hour' where id = d;
    perform public.svc_devloop_poll('d1', true);
    if (select status from public.devloop_dispatches where id = d) <> 'expired' then raise exception 'FAIL expire %', i; end if;
    d := null;
  end loop;
  if (select status::text from public.work_tasks where id = t3) <> 'on_hold' then raise exception 'FAIL fire exhaustion hold'; end if;
  raise notice 'ok: unclaimed dispatches expire; fire limit per attempt → on_hold';
end $$;
reset role;

-- 10) 실제(live) 검수: 예산 원장 공유·운영 작업만·비상 정지 시 dispatch 거부·정산·과금 불확실 보류
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
select public.auto_set_agent_model('gpt-main', 'test-model-dl', '테스트 검수 모델', 1, 5);
select public.devloop_update('{"review_mode":"live"}', '실제 검수 시험');
reset role;
update public.system_settings set value = '{"daily_krw":1000,"per_task_krw":300,"per_call_max_krw":200,"usd_krw_rate":1500}'
 where key = 'budget.limits';
update public.system_settings set value = value || '{"total":5000,"by_platform":{"openai":5000,"anthropic":5000}}'
 where key = 'budget.monthly_krw';
set role service_role;
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); run text; l1 uuid := current_setting('w2test.l1')::uuid; rv uuid;
        br text := 'claude/devloop-' || left(current_setting('w2test.l1'), 8);
begin
  select x into j from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = l1::text;
  if j is null then raise exception 'FAIL live fire for production task'; end if;
  perform public.svc_devloop_fired((j ->> 'dispatch_id')::uuid, true, 200, null, null);
  run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', l1)) -> 'result' ->> 'run_id';
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 'live 1',
         'devloop', jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat('f', 40),
                                       'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)));
  -- 모의 모드였던 테스트 작업은 live 모드에서 검수 시작 불가
  j := public.svc_devloop_review_begin(l1, run::uuid);
  rv := (j ->> 'review_id')::uuid;
  if not (j ->> 'ok')::boolean or (j ->> 'mode') <> 'live' then raise exception 'FAIL live begin: %', j; end if;
  j := public.svc_devloop_review_reserve(rv, 999999);
  if (j ->> 'error') <> 'INPUT_TOO_LARGE' or (select status::text from public.work_tasks where id = l1) <> 'on_hold' then
    raise exception 'FAIL input cap → hold: %', j;
  end if;
  perform set_config('w2test.l1_run', run, false);
  raise notice 'ok: oversized review input → no call, on_hold';
end $$;
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
select public.collab_set_hold(current_setting('w2test.l1')::uuid, false, '재검수 허용');
reset role;
set role service_role;
do $$
declare j jsonb; run text := current_setting('w2test.l1_run'); l1 uuid := current_setting('w2test.l1')::uuid; rv uuid;
begin
  j := public.svc_devloop_poll('d1', true);
  if jsonb_array_length(j -> 'review') <> 1 then raise exception 'FAIL re-review after resume: %', j; end if;
  j := public.svc_devloop_review_begin(l1, run::uuid);
  rv := (j ->> 'review_id')::uuid;
  j := public.svc_devloop_review_reserve(rv, 20000);
  if not (j ->> 'ok')::boolean or (j ->> 'model') <> 'test-model-dl' then raise exception 'FAIL reserve: %', j; end if;
  perform set_config('w2test.l1_res', j ->> 'reservation_id', false);
  j := public.svc_devloop_review_dispatch(rv);
  if not (j ->> 'ok')::boolean then raise exception 'FAIL dispatch: %', j; end if;
  -- 호출됨(dispatched) 상태에서 결과 없음/none → 과금 불확실로 정산 → 판정 기록 안 함 → 보류
  j := public.svc_devloop_review_finish(rv, 'passed', 95, 'ok', '{}', 'none', null, null, null, 'BODY_TIMEOUT', null, null);
  if (j ->> 'status') <> 'error' or (j ->> 'task_status') <> 'on_hold' then raise exception 'FAIL uncertain: %', j; end if;
  if (select status from public.budget_reservations where id = current_setting('w2test.l1_res')::uuid) <> 'uncertain'
     or not exists (select 1 from public.api_usage where meta ->> 'reservation_id' = current_setting('w2test.l1_res') and is_estimated) then
    raise exception 'FAIL uncertain ledger';
  end if;
  raise notice 'ok: live review shares budget ledger; dispatched-without-result → billing uncertain → hold';
end $$;
reset role;

-- 10-b) 정상 live: 관리자 대사·보류 해제 → 같은 결과 재검수 → 정산(committed) + 통과
update public.budget_reservations set reconciled_at = now() where id = current_setting('w2test.l1_res')::uuid;  -- 관리자 대사 완료 가정
select pg_sleep(0.01);
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
select public.collab_set_hold(current_setting('w2test.l1')::uuid, false, '대사 완료 후 재검수');
reset role;
set role service_role;
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); run text; l1 uuid := current_setting('w2test.l1')::uuid; rv uuid; st text;
        br text := 'claude/devloop-' || left(current_setting('w2test.l1'), 8);
begin
  st := (select status::text from public.work_tasks where id = l1);
  if st = 'review' then
    -- 재시도가 검수 대기로 되돌린 경우: 같은 결과(run)의 검수 오류 1회 → 재검수 가능
    select id::text into run from public.task_runs where task_id = l1 and status = 'succeeded' order by finished_at desc limit 1;
  else
    select x into j from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = l1::text;
    perform public.svc_devloop_fired((j ->> 'dispatch_id')::uuid, true, 200, null, null);
    run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', l1)) -> 'result' ->> 'run_id';
    j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 'live 2',
           'devloop', jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat('9', 40),
                                         'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)));
  end if;
  j := public.svc_devloop_review_begin(l1, run::uuid);
  if not (j ->> 'ok')::boolean then raise exception 'FAIL live begin 2 (%): %', st, j; end if;
  rv := (j ->> 'review_id')::uuid;
  perform public.svc_devloop_review_reserve(rv, 20000);
  -- 비상 정지가 reserve 와 dispatch 사이에 켜지면 호출하지 않음
  update public.system_settings set value = value || '{"emergency_stop":true}' where key = 'automation.devloop';
  j := public.svc_devloop_review_dispatch(rv);
  if (j ->> 'error') <> 'DEVLOOP_EMERGENCY_STOP' then raise exception 'FAIL stop before dispatch: %', j; end if;
  if (select b.status from public.budget_reservations b join public.devloop_reviews r on r.reservation_id = b.id where r.id = rv) <> 'released' then
    raise exception 'FAIL released on stop';
  end if;
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', l1));
  if (j ->> 'ok')::boolean then raise exception 'FAIL claim during stop'; end if;
  update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.devloop';
  j := public.svc_devloop_review_begin(l1, run::uuid);
  if not (j ->> 'ok')::boolean then raise exception 'FAIL live begin 3: %', j; end if;
  rv := (j ->> 'review_id')::uuid;
  perform public.svc_devloop_review_reserve(rv, 20000);
  perform public.svc_devloop_review_dispatch(rv);
  j := public.svc_devloop_review_finish(rv, 'passed', 96, '좋음', '{"security":95}', 'committed', 18000, 900, 'req_1', null, 5000, repeat('a', 64));
  if (j ->> 'status') <> 'passed' or (j ->> 'task_status') <> 'awaiting_approval' or (j ->> 'actual_krw')::numeric <> 33.75 then
    raise exception 'FAIL live pass: %', j;
  end if;
  if (select b.acked_at is null or b.status <> 'committed' from public.budget_reservations b join public.devloop_reviews r on r.reservation_id = b.id
       where r.id = rv) then
    raise exception 'FAIL committed+acked';
  end if;
  raise notice 'ok: stop between reserve and dispatch blocks the call; committed settlement acked with verdict (33.75원)';
end $$;
reset role;

-- 11) 감사 기록
do $$ begin
  if (select count(*) from public.audit_logs where action like 'devloop.%') < 15 then raise exception 'FAIL devloop audit count'; end if;
  if (select count(*) from public.devloop_requests where not ok) < 5 then raise exception 'FAIL request log'; end if;
  raise notice 'ok: audit + bridge request log';
end $$;

-- 정리
delete from public.devloop_reviews;
delete from public.devloop_dispatches;
delete from public.devloop_requests;
delete from public.devloop_credentials;
delete from public.budget_reservations;
delete from public.api_usage;
delete from public.approvals where task_id in (select id from public.work_tasks where title like 'DL %');
delete from public.work_tasks where title like 'DL %';
update public.system_settings set value = value || '{"enabled":false,"emergency_stop":false,"review_mode":"mock"}' where key = 'automation.devloop';
update public.ai_agents set default_model_id = null, is_enabled = false;
delete from public.ai_models where model_code like 'test-model-%';
\echo ' ALL DEVLOOP TESTS PASSED'
