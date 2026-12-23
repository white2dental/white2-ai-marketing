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
  if private.devloop_sensitive('01012345678') <> 'PHONE' or private.devloop_sensitive('010 1234 5678') <> 'PHONE'
     or private.devloop_sensitive('9001011234567') <> 'RRN' then raise exception 'FAIL unhyphenated patterns'; end if;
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
  j := public.svc_devloop_call(tok, 'preflight', jsonb_build_object('task_id', current_setting('w2test.n1'), 'dispatch_id', gen_random_uuid()));
  if (j ->> 'error') <> '42501' or j ? 'result' then raise exception 'FAIL unknown dispatch: %', j; end if;
  j := public.svc_devloop_call(tok, 'preflight', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if (j ->> 'message') <> 'DISPATCH_ID_REQUIRED' or j ? 'result' then raise exception 'FAIL preflight without dispatch: %', j; end if;
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1')));
  if (j ->> 'message') <> 'DISPATCH_ID_REQUIRED' then raise exception 'FAIL claim without dispatch_id: %', j; end if;
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', current_setting('w2test.d1')));
  if (j ->> 'ok')::boolean or (j ->> 'message') not like 'NO_FIRED_DISPATCH%' then raise exception 'FAIL claim before fired: %', j; end if;
  j := public.svc_devloop_call(tok, 'preflight', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', current_setting('w2test.d1')));
  if (j ->> 'ok')::boolean or j ? 'result' then raise exception 'FAIL preflight before fired: %', j; end if;
  raise notice 'ok: bridge rejects bad/revoked tokens, other actions, unknown/missing dispatch, unfired reads and claims (no task content)';
end $$;

do $$ declare j jsonb; tok text := current_setting('w2test.dl_token'); begin
  j := public.svc_devloop_fired(current_setting('w2test.d1')::uuid, true, 200, 'https://claude.ai/code/session_x', null);
  j := public.svc_devloop_fired(current_setting('w2test.d1')::uuid, true, 200, null, null);
  if not (j ->> 'idempotent')::boolean then raise exception 'FAIL fired idempotent'; end if;
  -- 발사 후 preflight: 최소 필드만(사용자 ID·출력·실행 오류·승인 없음)
  j := public.svc_devloop_call(tok, 'preflight', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', current_setting('w2test.d1')));
  if not (j ->> 'ok')::boolean or (j -> 'result' -> 'task' -> 'devloop' ->> 'branch_prefix') <> 'claude/devloop-' || left(current_setting('w2test.t1'), 8)
     or (j -> 'result' -> 'system') is null
     or (select array_agg(k order by k) from jsonb_object_keys(j -> 'result' -> 'task') k)
          <> array['attempt_next', 'devloop', 'max_attempts', 'reviews', 'snapshot', 'status', 'task_id', 'title']
     or j::text ~ '00000000-0000-0000-0000-00000000000[0-9]' then
    raise exception 'FAIL minimal preflight payload: %', j;
  end if;
  raise notice 'ok: preflight after fire returns minimal payload only';
  j := public.svc_devloop_poll('d1', true);
  if jsonb_array_length(j -> 'fire') <> 1 or (j -> 'fire' -> 0 ->> 'task_id') = current_setting('w2test.t1') then
    raise exception 'FAIL duplicate fire for T1 or no next task: %', j;
  end if;
  perform set_config('w2test.d2', j -> 'fire' -> 0 ->> 'dispatch_id', false);
  perform set_config('w2test.d2_task', j -> 'fire' -> 0 ->> 'task_id', false);
  -- 다른 작업의 발사 ID 로는 점유 불가
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', current_setting('w2test.d2')));
  if (j ->> 'ok')::boolean then raise exception 'FAIL claim with other task dispatch'; end if;
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', current_setting('w2test.d1'), 'session', 's1'));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL claim: %', j; end if;
  perform set_config('w2test.run1', j -> 'result' ->> 'run_id', false);
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', current_setting('w2test.d1')));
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
        ok_dev jsonb; dd text := current_setting('w2test.d1');
        pr text := 'https://github.com/white2dental/white2-ai-marketing/pull/12';
begin
  ok_dev := jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat('b', 40), 'pr_url', pr,
                               'tests', jsonb_build_object('check', 'pass', 'build', 'pass', 'db', 'pass'));
  -- dispatch_id 없이(또는 다른 발사로) 결과 제출 불가
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'summary', 's', 'devloop', ok_dev));
  if (j ->> 'message') <> 'DISPATCH_ID_REQUIRED' then raise exception 'FAIL submit without dispatch: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 's', 'devloop', ok_dev - 'pr_url'));
  if (j ->> 'message') <> 'PR_URL_INVALID' then raise exception 'FAIL pr required: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 's',
         'devloop', ok_dev || '{"branch":"main"}'));
  if (j ->> 'message') <> 'BRANCH_NOT_ALLOWED' then raise exception 'FAIL branch: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 's',
         'devloop', ok_dev || '{"tests":{"check":"fail","build":"pass","db":"pass"}}'));
  if (j ->> 'message') <> 'TESTS_NOT_PASSED' then raise exception 'FAIL tests: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 'key sk-' || 'proj-' || repeat('c', 24),
         'devloop', ok_dev));
  if (j ->> 'message') <> 'SENSITIVE_CONTENT:OPENAI_KEY' then raise exception 'FAIL secret: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 's',
         'devloop', ok_dev || '{"pr_url":"https://github.com/evil/repo/pull/1"}'));
  if (j ->> 'message') <> 'PR_URL_INVALID' then raise exception 'FAIL pr url: %', j; end if;
  j := public.svc_devloop_call(tok, 'progress', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'progress', 50, 'note', '구현 중'));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL progress: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', '기능 추가 완료',
         'output', '{"artifacts":[]}'::jsonb, 'devloop', ok_dev || jsonb_build_object('attempt_no', 99)));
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
  begin perform public.svc_devloop_review_finish(current_setting('w2test.rv1')::uuid, 'failed', 70, 'x', '{}', 'none',
                                        null, null, null, null, 1200, repeat('c', 64));
    raise exception 'FAIL verdict without server base';
  exception when invalid_parameter_value then raise notice 'ok: verdict requires server merge-base'; end;
  j := public.svc_devloop_review_finish(current_setting('w2test.rv1')::uuid, 'failed', 70, '테스트 누락', '{"tests":60}', 'none',
                                        null, null, null, null, 1200, repeat('c', 64), repeat('a', 40), '{"tests":"self_reported"}');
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
declare j jsonb; j2 jsonb; dd text; tok text := current_setting('w2test.dl_token'); i int; run text; rv text; score numeric;
        br text := 'claude/devloop-' || left(current_setting('w2test.t1'), 8);
begin
  -- 앞서 발사된 다른 작업(d2)은 정리: 실패 기록 → 한도 미만이므로 다음 점검에서 재발사 가능
  perform public.svc_devloop_fired(current_setting('w2test.d2')::uuid, false, 500, null, 'test');
  for i in 2..3 loop
    j := public.svc_devloop_poll('d1', true);
    select x into j from jsonb_array_elements(j -> 'fire') x where x ->> 'task_id' = current_setting('w2test.t1');
    if j is null or (j ->> 'attempt_no')::int <> i then raise exception 'FAIL refire attempt %: %', i, j; end if;
    perform public.svc_devloop_fired((j ->> 'dispatch_id')::uuid, true, 200, null, null);
    -- 늦게 도착한 이전 세션(시도 1 발사 ID)은 새 시도를 점유할 수 없음
    if i = 2 then
      j2 := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', current_setting('w2test.d1')));
      if (j2 ->> 'ok')::boolean or (j2 ->> 'message') not like 'NO_FIRED_DISPATCH%' then raise exception 'FAIL late old session: %', j2; end if;
    end if;
    dd := j ->> 'dispatch_id';
    j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', current_setting('w2test.t1'), 'dispatch_id', dd));
    run := j -> 'result' ->> 'run_id';
    j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', '보완 ' || i,
           'devloop', jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat(i::text, 40),
                                         'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/12',
                                         'tests', '{"check":"pass","build":"pass","db":"not_needed"}'::jsonb)));
    if not (j ->> 'ok')::boolean then raise exception 'FAIL resubmit %: %', i, j; end if;
    j := public.svc_devloop_review_begin(current_setting('w2test.t1')::uuid, run::uuid);
    if not (j ->> 'ok')::boolean then raise exception 'FAIL begin %: %', i, j; end if;
    rv := j ->> 'review_id';
    score := case i when 2 then 85 else 95 end;
    j := public.svc_devloop_review_finish(rv::uuid, 'passed', score, '검수 ' || i, '{}', 'none', null, null, null, null, 100, repeat('d', 64),
                                          repeat('a', 40), '{"tests":"self_reported"}');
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
declare j jsonb; dd text; tok text := current_setting('w2test.dl_token'); run text; t2 uuid := current_setting('w2test.t2')::uuid;
begin
  -- poll 이 이미 만든 T2 발사가 있으면 사용
  select x into j from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = t2::text;
  if j is null then
    select jsonb_build_object('dispatch_id', id) into j from public.devloop_dispatches where task_id = t2 and status = 'pending';
  end if;
  perform public.svc_devloop_fired((j ->> 'dispatch_id')::uuid, true, 200, null, null);
  dd := j ->> 'dispatch_id';
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', t2, 'dispatch_id', dd));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL t2 claim: %', j; end if;
  run := j -> 'result' ->> 'run_id';
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 't2',
         'devloop', jsonb_build_object('branch', 'claude/devloop-' || left(t2::text, 8) || '-fix', 'base_sha', repeat('a', 40),
                                       'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/13',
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
do $$ begin
  begin perform public.devloop_update('{"review_mode":"live"}', 't'); raise exception 'FAIL live without CI policy';
  exception when invalid_parameter_value then raise notice 'ok: live review requires ci_required or explicit self-reported approval'; end;
end $$;
select public.devloop_update('{"review_mode":"live","allow_self_reported_tests":true}', '실제 검수 시험(자기보고 테스트 명시 허용)');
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
  run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', l1, 'dispatch_id', j ->> 'dispatch_id')) -> 'result' ->> 'run_id';
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', j ->> 'dispatch_id', 'summary', 'live 1',
         'devloop', jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat('f', 40),
                                       'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/14',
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
    run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', l1, 'dispatch_id', j ->> 'dispatch_id')) -> 'result' ->> 'run_id';
    j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', j ->> 'dispatch_id', 'summary', 'live 2',
           'devloop', jsonb_build_object('branch', br, 'base_sha', repeat('a', 40), 'head_sha', repeat('9', 40),
                                         'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/14',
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
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', l1, 'dispatch_id', gen_random_uuid()));
  if (j ->> 'ok')::boolean or (j ->> 'message') <> 'DEVLOOP_EMERGENCY_STOP' then raise exception 'FAIL claim during stop: %', j; end if;
  update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.devloop';
  j := public.svc_devloop_review_begin(l1, run::uuid);
  if not (j ->> 'ok')::boolean then raise exception 'FAIL live begin 3: %', j; end if;
  rv := (j ->> 'review_id')::uuid;
  perform public.svc_devloop_review_reserve(rv, 20000);
  perform public.svc_devloop_review_dispatch(rv);
  j := public.svc_devloop_review_finish(rv, 'passed', 96, '좋음', '{"security":95}', 'committed', 18000, 900, 'req_1', null, 5000, repeat('a', 64),
                                        repeat('a', 40), '{"tests":"ci_passed","ci":{"head_sha":"ffffffffffffffffffffffffffffffffffffffff"}}');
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
\ir dev_internal_approval_test.sql

-- 12) 2차 검수 반영: 비운영·정지 무쓰기, 다른 채널 실행 거부, 작업 입력 민감 정보 경계, 새 지시 → superseded, CI 대기 → deferred
update public.system_settings set value = value || '{"review_mode":"mock","emergency_stop":false}' where key = 'automation.devloop';
-- 테스트는 실제 간격(분 단위)을 압축하므로 분당 호출 제한 창만 과거로 민다(기록은 유지)
update public.devloop_requests set created_at = created_at - interval '2 minutes';
do $$
declare c uuid := (select id from public.ai_agents where code = 'claude-main');
        g uuid := (select id from public.ai_agents where code = 'gpt-main');
begin
  insert into public.work_tasks (title, task_type, status, assigned_agent_id, requested_by_agent_id, is_test, input, requires_approval, created_at)
  values ('DL S1', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"환자 연락처 01012345678 정리"}', true, now() - interval '30 sec'),
         ('DL R1', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"스냅샷 시험"}', true, now() - interval '20 sec'),
         ('DL O1', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"다른 채널 시험"}', true, now() - interval '10 sec');
end $$;
set role service_role;
do $$
declare fp1 text; fp2 text; j jsonb; s1 uuid := (select id from public.work_tasks where title = 'DL S1');
begin
  -- 점유 시한이 지난 fired 발사를 하나 만들어 두고(정상 점검이면 회수 대상) 비운영·정지 점검에서 아무것도 바뀌지 않는지 확인
  insert into public.devloop_dispatches (task_id, attempt_no, fire_no, status, fired_at)
  values ((select id from public.work_tasks where title = 'DL O1'), 1, 1, 'fired', now() - interval '2 hours');
  fp1 := md5(concat((select string_agg(to_jsonb(d)::text, ',' order by id) from public.devloop_dispatches d),
                    (select string_agg(to_jsonb(r)::text, ',' order by id) from public.devloop_reviews r),
                    (select string_agg(id::text || status::text || coalesce(hold_reason, ''), ',' order by id) from public.work_tasks),
                    (select count(*) from public.audit_logs)::text, (select count(*) from public.task_messages)::text));
  j := public.svc_devloop_poll('d1', false);
  update public.system_settings set value = value || '{"emergency_stop":true}' where key = 'automation.devloop';
  j := public.svc_devloop_poll('d1', true);
  if (j ->> 'reason') <> 'DEVLOOP_EMERGENCY_STOP' then raise exception 'FAIL stop reason %', j; end if;
  update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.devloop';
  fp2 := md5(concat((select string_agg(to_jsonb(d)::text, ',' order by id) from public.devloop_dispatches d),
                    (select string_agg(to_jsonb(r)::text, ',' order by id) from public.devloop_reviews r),
                    (select string_agg(id::text || status::text || coalesce(hold_reason, ''), ',' order by id) from public.work_tasks),
                    (select count(*) from public.audit_logs)::text, (select count(*) from public.task_messages)::text));
  if fp1 <> fp2 then raise exception 'FAIL non-production/stop poll wrote to DB'; end if;
  raise notice 'ok: non-production and emergency-stop polls make no writes (fingerprint equal)';

  -- 정상 점검: 오래된 fired 회수 + 민감 정보 입력 작업은 발사하지 않고 보류
  j := public.svc_devloop_poll('d1', true);
  if (select status::text from public.work_tasks where id = s1) <> 'on_hold'
     or (select hold_reason from public.work_tasks where id = s1) not like '%PHONE%'
     or exists (select 1 from public.devloop_dispatches where task_id = s1) then
    raise exception 'FAIL sensitive task input hold: %', j;
  end if;
  raise notice 'ok: task input with PHONE-like data is held, never dispatched';
end $$;

do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); o1 uuid := (select id from public.work_tasks where title = 'DL O1');
        r1 uuid := (select id from public.work_tasks where title = 'DL R1'); run text; dd text; rv uuid; i int;
begin
  -- 다른 채널로 점유한 실행은 브리지로 제출 불가
  run := public.agent_claim_task('claude-main', o1, 'supabase_mcp', 'manual') ->> 'run_id';
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', gen_random_uuid(), 'summary', 'x',
         'devloop', jsonb_build_object('branch', 'claude/devloop-' || left(o1::text, 8), 'base_sha', repeat('a', 40), 'head_sha', repeat('b', 40),
                                       'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/20',
                                       'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)));
  if (j ->> 'ok')::boolean or (j ->> 'message') not in ('NO_FIRED_DISPATCH', 'RUN_NOT_BOUND_TO_DISPATCH')
     or (select status::text from public.work_tasks where id = o1) <> 'in_progress' then
    raise exception 'FAIL other channel run: %', j;
  end if;
  raise notice 'ok: run claimed through another channel cannot submit via devloop bridge';

  -- R1: 발사·점유·제출
  select (x ->> 'dispatch_id') into dd from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = r1::text;
  if dd is null then select id::text into dd from public.devloop_dispatches where task_id = r1 and status = 'pending'; end if;
  if dd is null then raise exception 'FAIL r1 fire'; end if;
  perform public.svc_devloop_fired(dd::uuid, true, 200, null, null);
  run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', r1, 'dispatch_id', dd)) -> 'result' ->> 'run_id';
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 'r1',
         'devloop', jsonb_build_object('branch', 'claude/devloop-' || left(r1::text, 8), 'base_sha', repeat('a', 40), 'head_sha', repeat('c', 40),
                                       'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/21',
                                       'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL r1 submit: %', j; end if;

  -- 검수 중 새 지시 → superseded(오류로 세지 않음) → 다시 검수, 새 스냅샷에 지시 포함
  j := public.svc_devloop_review_begin(r1, run::uuid);
  rv := (j ->> 'review_id')::uuid;
  perform pg_sleep(0.01);
  perform set_config('w2.verified_agent', 'gpt-main', true);
  perform public.agent_post_message('gpt-main', r1, 'instruction', '추가 지시: 로그 문구를 한국어로', null, null);
  perform set_config('w2.verified_agent', '', true);
  j := public.svc_devloop_review_finish(rv, 'passed', 95, 'ok', '{}', 'none', null, null, null, null, 10, repeat('e', 64), repeat('a', 40), '{}');
  if (j ->> 'status') <> 'superseded' or (j ->> 'task_status') <> 'review' then raise exception 'FAIL superseded: %', j; end if;
  if jsonb_array_length(public.svc_devloop_poll('d1', true) -> 'review') <> 1 then raise exception 'FAIL re-offer after superseded'; end if;
  j := public.svc_devloop_review_begin(r1, run::uuid);
  if (j -> 'recent_instructions' -> 0 ->> 'body') <> '추가 지시: 로그 문구를 한국어로' then raise exception 'FAIL snapshot latest first: %', j; end if;
  rv := (j ->> 'review_id')::uuid;
  -- CI 대기 → deferred: 5분 안에는 다시 고르지 않음, 오류 횟수에 포함 안 됨
  j := public.svc_devloop_review_finish(rv, 'deferred', null, null, '{}', 'none', null, null, null, 'CI_PENDING', 10, repeat('e', 64), repeat('a', 40), '{"tests":"ci_pending"}');
  if (j ->> 'status') <> 'deferred' or (j ->> 'task_status') <> 'review' then raise exception 'FAIL deferred: %', j; end if;
  if jsonb_array_length(public.svc_devloop_poll('d1', true) -> 'review') <> 0 then raise exception 'FAIL deferred cool-down'; end if;
  update public.devloop_reviews set finished_at = now() - interval '6 minutes' where id = rv;
  if jsonb_array_length(public.svc_devloop_poll('d1', true) -> 'review') <> 1 then raise exception 'FAIL deferred retry'; end if;
  if (select count(*) from public.devloop_reviews where run_id = run::uuid and status = 'error') <> 0 then raise exception 'FAIL deferred/superseded counted as errors'; end if;
  -- 60분 넘게 CI 대기 → 보류
  update public.devloop_reviews set created_at = now() - interval '2 hours' where run_id = run::uuid;
  perform public.svc_devloop_poll('d1', true);
  if (select hold_reason from public.work_tasks where id = r1) not like '%CI_TIMEOUT%' then raise exception 'FAIL ci timeout hold'; end if;
  raise notice 'ok: new instruction during review → superseded + re-review with latest snapshot; CI pending → deferred, cool-down, timeout hold';
end $$;
reset role;

-- 13) 3차 반영: 실행기 전송 전 민감 정보 차단(발사 후 추가분 포함)·전 동작 fence·정지 시 내용 미노출·스냅샷 해시 재계산·지시 길이
update public.devloop_requests set created_at = created_at - interval '2 minutes';
do $$
declare c uuid := (select id from public.ai_agents where code = 'claude-main');
        g uuid := (select id from public.ai_agents where code = 'gpt-main');
begin
  insert into public.work_tasks (title, task_type, status, assigned_agent_id, requested_by_agent_id, is_test, input, requires_approval, created_at)
  values ('DL P1', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"payload 시험"}', true, now() - interval '9 sec'),
         ('DL P2', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"스냅샷 해시 시험"}', true, now() - interval '8 sec'),
         ('DL P3', 'development', 'assigned', c, g, true, jsonb_build_object('devloop', true, 'instruction', repeat('가', 12001)), true, now() - interval '7 sec');
end $$;
set role service_role;
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); p1 uuid := (select id from public.work_tasks where title = 'DL P1');
        dd text; att int;
begin
  select (x ->> 'dispatch_id') into dd from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = p1::text;
  if dd is null then select id::text into dd from public.devloop_dispatches where task_id = p1 and status = 'pending'; end if;
  perform public.svc_devloop_fired(dd::uuid, true, 200, null, null);
  -- 정지 중: 내용 없이 사유만
  update public.system_settings set value = value || '{"emergency_stop":true}' where key = 'automation.devloop';
  j := public.svc_devloop_call(tok, 'preflight', jsonb_build_object('task_id', p1, 'dispatch_id', dd));
  if j ? 'result' or (j ->> 'message') <> 'DEVLOOP_EMERGENCY_STOP' then raise exception 'FAIL stopped preflight leaks: %', j; end if;
  update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.devloop';
  -- 점유 전에는 message 불가(run 결합 필요)
  j := public.svc_devloop_call(tok, 'message', jsonb_build_object('task_id', p1, 'dispatch_id', dd, 'body', 'hi'));
  if (j ->> 'ok')::boolean or (j ->> 'message') <> 'RUN_NOT_BOUND_TO_DISPATCH' then raise exception 'FAIL message without run: %', j; end if;
  -- 발사 뒤 GPT 피드백에 민감 형식 추가 → preflight·claim 이 전송 전 차단, 값 미노출, 보류, 시도 미소모
  perform set_config('w2.verified_agent', 'gpt-main', true);
  perform public.agent_post_message('gpt-main', p1, 'feedback', '참고 연락처 010-9876-5432', null, null);
  perform set_config('w2.verified_agent', '', true);
  att := (select attempt_count from public.work_tasks where id = p1);
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', p1, 'dispatch_id', dd));
  if (j ->> 'ok')::boolean or (j ->> 'message') <> 'SENSITIVE_PAYLOAD_BLOCKED' or j::text like '%9876%' then raise exception 'FAIL sensitive claim: %', j; end if;
  if (select status::text from public.work_tasks where id = p1) <> 'on_hold'
     or (select attempt_count from public.work_tasks where id = p1) <> att
     or (select status from public.devloop_dispatches where id = dd::uuid) <> 'cancelled'
     or exists (select 1 from public.task_runs where task_id = p1)
     or exists (select 1 from public.devloop_requests where error_code like '%9876%')
     or (select hold_reason from public.work_tasks where id = p1) like '%9876%' then
    raise exception 'FAIL sensitive block side effects';
  end if;
  raise notice 'ok: stop hides task content; message needs bound run; sensitive data added after fire is blocked before sending (hold, no claim/attempt, value never echoed)';
end $$;

do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); p2 uuid := (select id from public.work_tasks where title = 'DL P2');
        p3 uuid := (select id from public.work_tasks where title = 'DL P3'); dd text; run text; rv uuid;
begin
  -- P3: 작업 지시 12,000자 초과 — 발사·제출까지는 가능하나 검수 시작 시 보류
  update public.devloop_requests set created_at = created_at - interval '2 minutes';
  for dd in select id::text from public.devloop_dispatches where task_id in (p2, p3) and status = 'pending' loop
    perform public.svc_devloop_fired(dd::uuid, true, 200, null, null);
  end loop;
  select (x ->> 'dispatch_id') into dd from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = p2::text;
  if dd is not null then perform public.svc_devloop_fired(dd::uuid, true, 200, null, null); end if;
  select id::text into dd from public.devloop_dispatches where task_id = p2 and status = 'fired';
  run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', p2, 'dispatch_id', dd)) -> 'result' ->> 'run_id';
  j := public.svc_devloop_call(tok, 'message', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'type', 'note', 'body', '진행 메모'));
  if not (j ->> 'ok')::boolean or j -> 'result' <> '{"posted":true}'::jsonb then raise exception 'FAIL message with run: %', j; end if;
  j := public.svc_devloop_call(tok, 'get_task', jsonb_build_object('run_id', run, 'dispatch_id', dd));
  if not (j ->> 'ok')::boolean or (j -> 'result' -> 'task' ->> 'task_id') <> p2::text then raise exception 'FAIL get_task after claim: %', j; end if;
  j := public.svc_devloop_call(tok, 'submit', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'summary', 'p2',
         'devloop', jsonb_build_object('branch', 'claude/devloop-' || left(p2::text, 8), 'base_sha', repeat('a', 40), 'head_sha', repeat('d', 40),
                                       'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/30',
                                       'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb)));
  if j -> 'result' <> '{"task_status":"review"}'::jsonb then raise exception 'FAIL minimal submit result: %', j; end if;
  j := public.svc_devloop_review_begin(p2, run::uuid);
  rv := (j ->> 'review_id')::uuid;
  -- 메시지가 아니라 작업 지시(input) 자체를 수정 → 해시가 달라져 superseded
  update public.work_tasks set input = input || '{"instruction":"스냅샷 해시 시험 — 수정됨"}' where id = p2;
  j := public.svc_devloop_review_finish(rv, 'passed', 95, 'ok', '{}', 'none', null, null, null, null, 10, repeat('e', 64), repeat('a', 40), '{}');
  if (j ->> 'status') <> 'superseded' then raise exception 'FAIL input edit superseded: %', j; end if;
  raise notice 'ok: claimed run can message/get_task; minimal results; instruction edit (no new message) → superseded by hash recompute';
end $$;
reset role;
do $$
declare p3 uuid := (select id from public.work_tasks where title = 'DL P3'); sn jsonb;
begin
  sn := private.devloop_instruction_snapshot(p3);
  if not (sn ->> 'instruction_truncated')::boolean or length(sn ->> 'instruction') <> 12000 then raise exception 'FAIL truncation flag'; end if;
  -- 검수 시작 경로: 결과 제출 상태로 만든 뒤 begin → 보류
  update public.work_tasks set status = 'review',
         output = jsonb_build_object('devloop', jsonb_build_object('branch', 'claude/devloop-' || left(p3::text, 8), 'base_sha', repeat('a', 40),
                                     'head_sha', repeat('f', 40), 'pr_url', 'https://github.com/white2dental/white2-ai-marketing/pull/31',
                                     'tests', '{"check":"pass","build":"pass","db":"pass"}'::jsonb, 'run_id', null))
   where id = p3;
  insert into public.task_runs (task_id, agent_id, attempt_no, status, channel, finished_at)
  values (p3, (select id from public.ai_agents where code = 'claude-main'), 1, 'succeeded', 'devloop', now());
  update public.work_tasks set output = jsonb_set(output, '{devloop,run_id}', to_jsonb((select id::text from public.task_runs where task_id = p3)))
   where id = p3;
  perform set_config('role', 'service_role', true);
  if (public.svc_devloop_review_begin(p3, (select id from public.task_runs where task_id = p3)) ->> 'error') <> 'INSTRUCTION_TOO_LONG' then
    raise exception 'FAIL long instruction begin';
  end if;
  perform set_config('role', 'postgres', true);
  if (select status::text from public.work_tasks where id = p3) <> 'on_hold' then raise exception 'FAIL long instruction hold'; end if;
  raise notice 'ok: instruction > 12,000 chars flagged and held before review';
end $$;

-- 14) 4차 반영: 작업·임대·소유권 fence, 점유 후 민감 차단 시 실행·발사·작업 일관 종료, 보류·만료 뒤 이전 세션 차단, 재개 후 새 발사
update public.devloop_requests set created_at = created_at - interval '2 minutes';
do $$
declare c uuid := (select id from public.ai_agents where code = 'claude-main');
        g uuid := (select id from public.ai_agents where code = 'gpt-main');
begin
  insert into public.work_tasks (title, task_type, status, assigned_agent_id, requested_by_agent_id, is_test, input, requires_approval, created_at)
  values ('DL Q1', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"점유 후 민감 차단 시험"}', true, now() - interval '5 sec'),
         ('DL Q2', 'development', 'assigned', c, g, true, '{"devloop":true,"instruction":"임대 만료 시험"}', true, now() - interval '4 sec');
end $$;
set role service_role;
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); q1 uuid := (select id from public.work_tasks where title = 'DL Q1');
        dd text; run text; mid uuid;
begin
  select (x ->> 'dispatch_id') into dd from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = q1::text;
  if dd is null then select id::text into dd from public.devloop_dispatches where task_id = q1 and status = 'pending'; end if;
  perform public.svc_devloop_fired(dd::uuid, true, 200, null, null);
  run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', q1, 'dispatch_id', dd)) -> 'result' ->> 'run_id';
  if run is null then raise exception 'FAIL q1 claim'; end if;
  -- 점유 후 민감 지시 삽입 → get_task 전송 전 차단 → run·발사·작업 일관 종료
  perform set_config('w2.verified_agent', 'gpt-main', true);
  perform public.agent_post_message('gpt-main', q1, 'instruction', '환자 주민번호 900101-1234567 확인', null, null);
  perform set_config('w2.verified_agent', '', true);
  j := public.svc_devloop_call(tok, 'get_task', jsonb_build_object('run_id', run, 'dispatch_id', dd));
  if (j ->> 'message') <> 'SENSITIVE_PAYLOAD_BLOCKED' or j::text like '%1234567%' then raise exception 'FAIL post-claim sensitive: %', j; end if;
  if (select status::text from public.work_tasks where id = q1) <> 'on_hold'
     or (select status_before_hold::text from public.work_tasks where id = q1) <> 'assigned'
     or (select locked_by_agent_id from public.work_tasks where id = q1) is not null
     or (select status::text from public.task_runs where id = run::uuid) <> 'cancelled'
     or (select status from public.devloop_dispatches where id = dd::uuid) <> 'cancelled' then
    raise exception 'FAIL consistent termination after post-claim block';
  end if;
  -- 관리자가 내용 정리(민감 메시지 제거) — 이전 세션은 여전히 조회·메시지·제출 불가
  delete from public.task_messages where task_id = q1 and body like '%900101%';
  j := public.svc_devloop_call(tok, 'get_task', jsonb_build_object('run_id', run, 'dispatch_id', dd));
  if (j ->> 'ok')::boolean or j ? 'result' then raise exception 'FAIL old session read after hold: %', j; end if;
  j := public.svc_devloop_call(tok, 'message', jsonb_build_object('run_id', run, 'dispatch_id', dd, 'body', 'x'));
  if (j ->> 'ok')::boolean then raise exception 'FAIL old session message after hold: %', j; end if;
  perform set_config('w2test.q1', q1::text, false);
  perform set_config('w2test.q1_run', run, false);
  perform set_config('w2test.q1_dd', dd, false);
  raise notice 'ok: post-claim sensitive block cancels run+dispatch and holds task (resume → assigned); old session rejected after cleanup';
end $$;
reset role;
-- 관리자 재개
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000006', false);
select public.collab_set_hold(current_setting('w2test.q1')::uuid, false, '민감 메시지 정리 후 재개');
reset role;
set role service_role;
do $$
declare j jsonb; tok text := current_setting('w2test.dl_token'); q1 uuid := current_setting('w2test.q1')::uuid;
        q2 uuid := (select id from public.work_tasks where title = 'DL Q2'); dd text; dd2 text; run text;
begin
  if (select status::text from public.work_tasks where id = q1) <> 'assigned' then raise exception 'FAIL resume to assigned'; end if;
  -- 이전 세션은 재개 후에도 불가
  j := public.svc_devloop_call(tok, 'get_task', jsonb_build_object('run_id', current_setting('w2test.q1_run'), 'dispatch_id', current_setting('w2test.q1_dd')));
  if (j ->> 'ok')::boolean then raise exception 'FAIL old session after resume: %', j; end if;
  -- 새 발사·점유 가능(이전 claimed 발사가 새 실행을 막지 않음)
  for j in select x from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x loop
    if j ->> 'task_id' = q1::text then dd := j ->> 'dispatch_id'; end if;
  end loop;
  if dd is null then select id::text into dd from public.devloop_dispatches where task_id = q1 and status = 'pending'; end if;
  if dd is null then
    select (x ->> 'dispatch_id') into dd from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = q1::text;
  end if;
  if dd is null or dd = current_setting('w2test.q1_dd') then raise exception 'FAIL new dispatch after resume'; end if;
  perform public.svc_devloop_fired(dd::uuid, true, 200, null, null);
  j := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', q1, 'dispatch_id', dd));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL claim after resume: %', j; end if;
  raise notice 'ok: admin resume → assigned → new dispatch and claim succeed; old run/dispatch stay rejected';

  -- Q2: 임대 만료 후 poll 전 — 이전 세션 조회·메시지·제출 거부
  update public.devloop_requests set created_at = created_at - interval '2 minutes';
  select id::text into dd2 from public.devloop_dispatches where task_id = q2 and status in ('pending', 'fired');
  if dd2 is null then
    select (x ->> 'dispatch_id') into dd2 from jsonb_array_elements(public.svc_devloop_poll('d1', true) -> 'fire') x where x ->> 'task_id' = q2::text;
  end if;
  perform public.svc_devloop_fired(dd2::uuid, true, 200, null, null);
  run := public.svc_devloop_call(tok, 'claim', jsonb_build_object('task_id', q2, 'dispatch_id', dd2)) -> 'result' ->> 'run_id';
  if run is null then raise exception 'FAIL q2 claim'; end if;
  j := public.svc_devloop_call(tok, 'get_task', jsonb_build_object('run_id', run, 'dispatch_id', dd2));
  if not (j ->> 'ok')::boolean then raise exception 'FAIL q2 get_task before expiry: %', j; end if;
  update public.work_tasks set lock_expires_at = now() - interval '1 second' where id = q2;
  j := public.svc_devloop_call(tok, 'get_task', jsonb_build_object('run_id', run, 'dispatch_id', dd2));
  if (j ->> 'message') <> 'RUN_LEASE_INVALID' or j ? 'result' then raise exception 'FAIL expired lease read: %', j; end if;
  j := public.svc_devloop_call(tok, 'message', jsonb_build_object('run_id', run, 'dispatch_id', dd2, 'body', 'late'));
  if (j ->> 'message') <> 'RUN_LEASE_INVALID' then raise exception 'FAIL expired lease message: %', j; end if;
  j := public.svc_devloop_call(tok, 'progress', jsonb_build_object('run_id', run, 'dispatch_id', dd2, 'progress', 10, 'note', 'x'));
  if (j ->> 'message') <> 'RUN_LEASE_INVALID' then raise exception 'FAIL expired lease progress: %', j; end if;
  -- 모드 전환(모의→실제) 시 테스트 작업 실행도 거부
  update public.work_tasks set lock_expires_at = now() + interval '30 minutes' where id = q2;
  update public.system_settings set value = value || '{"review_mode":"live","allow_self_reported_tests":true}' where key = 'automation.devloop';
  j := public.svc_devloop_call(tok, 'get_task', jsonb_build_object('run_id', run, 'dispatch_id', dd2));
  if (j ->> 'message') <> 'RUN_LEASE_INVALID' then raise exception 'FAIL mode mismatch: %', j; end if;
  update public.system_settings set value = value || '{"review_mode":"mock","allow_self_reported_tests":false}' where key = 'automation.devloop';
  -- 다음 poll: 만료 임대 정리 → run timeout, claimed 발사 종료
  update public.work_tasks set lock_expires_at = now() - interval '1 second' where id = q2;
  perform public.svc_devloop_poll('d1', true);
  if (select status::text from public.task_runs where id = run::uuid) <> 'timeout'
     or (select status from public.devloop_dispatches where id = dd2::uuid) <> 'done' then
    raise exception 'FAIL poll cleanup after expiry';
  end if;
  raise notice 'ok: expired lease (before poll) and mode switch reject read/message/progress; poll then times out run and closes dispatch';
end $$;
reset role;

do $$
declare q2 uuid := (select id from public.work_tasks where title = 'DL Q2'); h1 text; h2 text; mid uuid;
begin
  perform set_config('w2.verified_agent', 'gpt-main', true);
  perform public.agent_post_message('gpt-main', q2, 'instruction', repeat('가', 3500), null, null);
  perform set_config('w2.verified_agent', '', true);
  h1 := md5(private.devloop_instruction_snapshot(q2)::text);
  select id into mid from public.task_messages where task_id = q2 and length(body) = 3500;
  update public.task_messages set body = repeat('가', 3400) || repeat('나', 100) where id = mid;  -- 3000자 이후만 수정
  h2 := md5(private.devloop_instruction_snapshot(q2)::text);
  if h1 = h2 then raise exception 'FAIL edit beyond 3000 chars must change snapshot hash'; end if;
  raise notice 'ok: snapshot hash covers full text (edit beyond truncation changes hash)';
end $$;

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
