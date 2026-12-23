-- =====================================================================
-- 내부 개발 승인 위임: GPT(검수 에이전트)가 devloop 작업의 "내부 개발 완료"만 직접 승인 (기본 OFF)
--
--  - 인증은 기존 /api/agent 와 owner 발급 토큰(agent_credentials)을 그대로 쓴다. 새 토큰·계정·역할 없음
--  - owner 가 기간(최대 7일)·횟수(최대 20건)를 정해 켜야 하며, admin 이상이 즉시 철회. 위임 행이 없으면 항상 거부
--  - 승인은 approvals.scope = 'dev_internal' 로 기록(실제 에이전트 신원, decided_by 는 비움). 사람의 운영 승인(scope='human')이 아니다
--  - 하는 일은 작업 상태·승인·메시지·감사 기록뿐. 병합·배포·DB 적용·설정·권한·비용·게시를 부르는 경로가 없고,
--    콘텐츠 발행 판정(approvals.version_id)에는 쓰일 수 없도록 제약으로 막는다
--  - 수정 요청·반려·보류 해제·재시도는 포함하지 않는다(사람 전용 그대로). 기존 함수 교체 없음
-- 롤백: supabase/rollback/20261223000100_dev_internal_approval_rollback.sql
-- =====================================================================
create table public.dev_approval_grants (
  id            uuid primary key default gen_random_uuid(),
  agent_id      uuid not null references public.ai_agents (id),
  max_approvals integer not null check (max_approvals between 1 and 20),
  reason        text not null check (length(trim(reason)) between 1 and 300),
  created_by    uuid not null references auth.users (id),
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  revoked_by    uuid references auth.users (id),
  revoke_reason text,
  check (expires_at > created_at and expires_at <= created_at + interval '7 days')
);
create unique index dev_approval_grants_one_open on public.dev_approval_grants ((true)) where revoked_at is null;
alter table public.dev_approval_grants enable row level security;
revoke all on table public.dev_approval_grants from public, anon, authenticated, service_role;

alter table public.approvals
  add column scope text not null default 'human' check (scope in ('human', 'dev_internal')),
  add column decided_by_agent_id uuid references public.ai_agents (id),
  add column dev_grant_id uuid references public.dev_approval_grants (id),
  add column dev_review_id uuid,  -- devloop_reviews.id (검수 기록 정리와 무관하게 근거 ID 보존)
  add constraint approvals_scope_chk check (
    case scope
      when 'human' then num_nonnulls(decided_by_agent_id, dev_grant_id, dev_review_id) = 0
      else status = 'approved' and task_id is not null and num_nonnulls(content_id, version_id, decided_by, rating) = 0
           and num_nonnulls(decided_by_agent_id, dev_grant_id, dev_review_id, decided_at) = 4
    end);
create unique index approvals_dev_review_uidx on public.approvals (dev_review_id) where dev_review_id is not null;

-- 저장된 최신 검수·CI·작업 상태가 모두 일치하는가 → 거부 코드 또는 null (작업 행은 호출자가 잠근 상태)
create function private.dev_approval_error(t public.work_tasks, r public.devloop_reviews, p_agent uuid, p_head text)
returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_cfg jsonb := private.devloop_cfg();
  v_dev jsonb := t.output -> 'devloop';
  v_run public.task_runs;
  v_quality public.quality_reviews;
begin
  select * into v_run from public.task_runs where task_id = t.id order by attempt_no desc, started_at desc limit 1;
  select * into v_quality from public.quality_reviews where task_id = t.id order by reviewed_at desc limit 1;
  return case
    when t.id is null or t.is_test or private.devloop_eligible(t) is not true then 'TASK_NOT_ELIGIBLE'
    when t.status <> 'awaiting_approval' or t.locked_by_agent_id is not null
      or not exists (select 1 from public.approvals where task_id = t.id and status = 'pending') then 'NOT_AWAITING_APPROVAL'
    when exists (select 1 from public.devloop_dispatches where task_id = t.id and status in ('pending', 'fired', 'claimed'))
      or exists (select 1 from public.task_runs where task_id = t.id and status = 'running') then 'RUN_IN_PROGRESS'
    -- 최신 검수가 실제(live)·통과·현재 기준 점수 이상
    when (r.status = 'passed' and r.passed and r.mode = 'live' and r.score >= (v_cfg ->> 'pass_score')::numeric) is not true
      then 'REVIEW_NOT_PASSED'
    -- 요청 SHA = 제출 SHA = 검수 SHA, 최신 실행 = 제출 실행 = 검수 실행, 저장소·브랜치·PR 일치
    when (p_head = r.head_sha and v_dev ->> 'head_sha' = r.head_sha and v_dev ->> 'run_id' = r.run_id::text
          and v_run.id = r.run_id and v_run.status = 'succeeded' and r.repo = v_cfg ->> 'repo'
          and v_dev ->> 'branch' = r.branch and v_dev ->> 'pr_url' = r.pr_url) is not true then 'EVIDENCE_MISMATCH'
    -- 검수 종료 때 서버가 저장한 같은 커밋의 CI 성공·검수 범위 증거를 재사용(외부 재조회 없음)
    when (r.evidence ->> 'tests' = 'ci_passed' and r.evidence -> 'ci' ->> 'head_sha' = r.head_sha
          and r.review_base_sha is not null and r.diff_sha256 is not null) is not true then 'CI_NOT_PROVEN'
    -- 독립 검수: 정산된 실제 호출, 검수 에이전트 ≠ 구현 에이전트, 품질 기록도 같은 검수를 가리킴
    when (v_run.agent_id <> p_agent and v_quality.passed and v_quality.reviewer_agent_id = p_agent
          and v_quality.criteria_scores -> 'devloop' ->> 'review_id' = r.id::text
          and exists (select 1 from public.budget_reservations b where b.id = r.reservation_id and b.task_id = t.id
                        and b.status = 'committed' and b.agent_id = p_agent)) is not true then 'REVIEW_NOT_INDEPENDENT'
    when private.auto_task_unresolved(t.id) is not null then private.auto_task_unresolved(t.id)
    -- 판정 뒤 작업 수정, 검수가 보지 못한 지시·피드백, 검수 시작 뒤 사람이 남긴 메시지 → 사람이 판단
    when (t.updated_at <= r.finished_at) is not true or exists (
      select 1 from public.task_messages m where m.task_id = t.id
         and ((m.message_type in ('instruction', 'feedback') and m.created_at > r.snapshot_at)
              or (m.from_actor = 'user' and m.created_at > r.created_at))
         -- 예외는 검수 함수가 판정과 함께 남긴 통과 메시지 1건뿐(기록 시각은 clock_timestamp 라 finished_at 이후)
         and m.id is distinct from (select v.id from public.task_messages v where v.task_id = t.id and v.from_agent_id = p_agent
               and v.message_type = 'feedback' and v.created_at >= r.finished_at and v.body like '[검수 통과 · %'
               and position('커밋 ' || left(r.head_sha, 12) in v.body) > 0 order by v.created_at limit 1))
      then 'CHANGED_AFTER_REVIEW'
  end;
end;
$$;

-- /api/agent action=approve_dev_task → service_role 만. p_args = {task_id, head_sha, comment?} 외의 키는 거부
create function public.svc_agent_dev_approve(p_token text, p_args jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  a jsonb := coalesce(p_args, '{}'::jsonb);
  c public.agent_credentials;
  v_agent public.ai_agents;
  g public.dev_approval_grants;
  t public.work_tasks;
  r public.devloop_reviews;
  v_err text;
  v_msg text;
  v_replay boolean := false;
  v_note text;
begin
  -- (1) 기존 토큰·호출 제한·요청 기록을 svc_agent_call 과 공유
  if coalesce(p_token, '') ~ '^w2a_[0-9a-f]{64}$' then
    select * into c from public.agent_credentials where token_hash = private.auto_token_hash(p_token);
  end if;
  if c.id is not null then
    perform pg_advisory_xact_lock(hashtext('w2.agent_rate'), hashtext(c.agent_id::text));
    select * into c from public.agent_credentials where id = c.id for update;  -- 철회와 직렬화
  end if;
  v_err := case when c.id is null then 'INVALID_TOKEN' when c.revoked_at is not null then 'TOKEN_REVOKED'
                when c.expires_at <= clock_timestamp() then 'TOKEN_EXPIRED' end;
  if v_err is null and (select count(*) from public.agent_api_requests
                         where agent_id = c.agent_id and created_at > now() - interval '60 seconds')
       >= coalesce((private.auto_setting('automation.agent_api') ->> 'rate_limit_per_minute')::int, 60) then
    v_err := 'RATE_LIMITED';
  end if;
  if v_err is not null then
    insert into public.agent_api_requests (credential_id, agent_id, action, ok, error_code)
    values (c.id, c.agent_id, 'approve_dev_task', false, v_err);
    return jsonb_build_object('ok', false, 'error', v_err);
  end if;
  update public.agent_credentials set last_used_at = now(), use_count = use_count + 1 where id = c.id;
  select * into v_agent from public.ai_agents where id = c.agent_id;

  begin
    -- (2) 위임·정지·입력. 위임 행 잠금으로 철회·건수 초과와 직렬화
    select * into g from public.dev_approval_grants where revoked_at is null for update;
    v_err := case
      when g.id is null or g.expires_at <= clock_timestamp() then 'DELEGATION_OFF'
      when g.agent_id <> v_agent.id or v_agent.code is distinct from private.devloop_cfg() ->> 'reviewer_agent'
        or not v_agent.is_enabled then 'AGENT_NOT_DELEGATED'
      when private.devloop_block_reason() is not null then private.devloop_block_reason()
      when jsonb_typeof(a) <> 'object' or (a - array['task_id', 'head_sha', 'comment']) <> '{}'::jsonb
        or coalesce(a ->> 'task_id', '') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        or coalesce(a ->> 'head_sha', '') !~ '^[0-9a-f]{40}$' or length(coalesce(a ->> 'comment', '')) > 2000 then 'INVALID_ARGS'
      when private.devloop_sensitive(a ->> 'comment') is not null then 'SENSITIVE_CONTENT'
    end;
    if v_err is null then
      select * into t from public.work_tasks where id = (a ->> 'task_id')::uuid for update;
      select * into r from public.devloop_reviews where task_id = t.id order by created_at desc, review_seq desc limit 1;
      -- 응답 유실 뒤 같은 요청: 새 기록 없이 같은 결과
      v_replay := t.status = 'done' and r.head_sha = a ->> 'head_sha'
                  and exists (select 1 from public.approvals where dev_review_id = r.id and task_id = t.id);
      if v_replay is not true then
        v_err := case when (select count(*) from public.approvals where dev_grant_id = g.id) >= g.max_approvals then 'DELEGATION_LIMIT'
                      else private.dev_approval_error(t, r, v_agent.id, a ->> 'head_sha') end;
      end if;
    end if;

    -- (3) 내부 승인 기록 (사람 신원·평점은 비움)
    if v_err is null and v_replay is not true then
      v_note := '[GPT 내부 개발 승인 · 운영 승인 아님] ' || coalesce(nullif(trim(a ->> 'comment'), ''), '검수 통과 결과 확인');
      update public.approvals
         set status = 'approved', scope = 'dev_internal', decided_by_agent_id = v_agent.id, decided_at = now(),
             dev_grant_id = g.id, dev_review_id = r.id, comment = v_note
       where id = (select id from public.approvals where task_id = t.id and status = 'pending' order by requested_at desc limit 1);
      update public.work_tasks set status = 'done', completed_at = now(), progress_pct = 100 where id = t.id;
      perform private.collab_add_message(t.id, 'agent', v_agent.id, null, null, 'system',
        format('%s (커밋 %s, 검수 %s점). 병합·배포·운영 DB 적용은 관리자 승인이 따로 필요합니다.', v_note, left(r.head_sha, 12), r.score),
        null, null, 'agent_api');
      perform private.collab_audit('devloop.internal_approve', 'work_tasks', t.id::text,
        jsonb_build_object('scope', 'dev_internal', 'grant_id', g.id, 'credential_id', c.id, 'review_id', r.id,
                           'head_sha', r.head_sha, 'score', r.score), v_agent.id);
    end if;
  exception when others then
    get stacked diagnostics v_err = returned_sqlstate, v_msg = message_text;
  end;

  insert into public.agent_api_requests (credential_id, agent_id, action, ok, error_code, error_message)
  values (c.id, v_agent.id, 'approve_dev_task', v_err is null, v_err, left(v_msg, 1000));
  if v_err is not null then
    return jsonb_build_object('ok', false, 'error', v_err, 'agent', v_agent.code);
  end if;
  return jsonb_build_object('ok', true, 'agent', v_agent.code, 'result', jsonb_build_object('task_id', t.id, 'status', 'done',
    'approval_scope', 'dev_internal', 'operational_approval', false, 'head_sha', r.head_sha, 'idempotent', v_replay is true));
end;
$$;

-- 켜기(owner)·철회(admin)·조회(admin)
create function private.dev_approval_activate(p_days integer, p_max_approvals integer, p_reason text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('owner');
  v_agent public.ai_agents := private.collab_agent(private.devloop_cfg() ->> 'reviewer_agent', false);
  g public.dev_approval_grants;
begin
  if (p_days between 1 and 7 and p_max_approvals between 1 and 20 and length(trim(p_reason)) between 1 and 300) is not true then
    raise exception 'days 1~7, max_approvals 1~20, reason(1~300자) 필요' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('w2.dev_approval_grant'));
  update public.dev_approval_grants set revoked_at = now(), revoked_by = v_uid, revoke_reason = '새 위임으로 교체' where revoked_at is null;
  insert into public.dev_approval_grants (agent_id, max_approvals, reason, created_by, expires_at)
  values (v_agent.id, p_max_approvals, trim(p_reason), v_uid, now() + make_interval(hours => p_days * 24)) returning * into g;
  perform private.collab_audit('dev_approval.activate', 'dev_approval_grants', g.id::text,
    jsonb_build_object('agent', v_agent.code, 'expires_at', g.expires_at, 'max_approvals', g.max_approvals, 'reason', g.reason));
  return jsonb_build_object('id', g.id, 'agent', v_agent.code, 'expires_at', g.expires_at, 'max_approvals', g.max_approvals);
end;
$$;

create function private.dev_approval_revoke(p_reason text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('admin');
  v_id uuid;
begin
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'reason is required' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('w2.dev_approval_grant'));
  update public.dev_approval_grants set revoked_at = now(), revoked_by = v_uid, revoke_reason = left(trim(p_reason), 300)
   where revoked_at is null returning id into v_id;
  if v_id is not null then
    perform private.collab_audit('dev_approval.revoke', 'dev_approval_grants', v_id::text, jsonb_build_object('reason', left(trim(p_reason), 300)));
  end if;
  return jsonb_build_object('revoked', v_id is not null);
end;
$$;

create function private.dev_approval_status()
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('admin');
begin
  return jsonb_build_object(
    'grant', (select jsonb_build_object('agent', ag.code, 'expires_at', g.expires_at, 'max_approvals', g.max_approvals,
                       'used', (select count(*) from public.approvals x where x.dev_grant_id = g.id))
                from public.dev_approval_grants g join public.ai_agents ag on ag.id = g.agent_id
               where g.revoked_at is null and g.expires_at > now()),
    'recent', coalesce((select jsonb_agg(x order by x.decided_at desc) from (
                select ap.task_id, w.title, ap.decided_at, ag.code as agent
                  from public.approvals ap join public.work_tasks w on w.id = ap.task_id join public.ai_agents ag on ag.id = ap.decided_by_agent_id
                 where ap.scope = 'dev_internal' order by ap.decided_at desc limit 10) x), '[]'::jsonb));
end;
$$;

create function public.dev_approval_activate(p_days integer, p_max_approvals integer, p_reason text) returns jsonb
language sql security invoker set search_path = '' as $$ select private.dev_approval_activate(p_days, p_max_approvals, p_reason); $$;
create function public.dev_approval_revoke(p_reason text) returns jsonb
language sql security invoker set search_path = '' as $$ select private.dev_approval_revoke(p_reason); $$;
create function public.dev_approval_status() returns jsonb
language sql stable security invoker set search_path = '' as $$ select private.dev_approval_status(); $$;

revoke all on function private.dev_approval_error(public.work_tasks, public.devloop_reviews, uuid, text), public.svc_agent_dev_approve(text, jsonb),
  private.dev_approval_activate(integer, integer, text), private.dev_approval_revoke(text), private.dev_approval_status(),
  public.dev_approval_activate(integer, integer, text), public.dev_approval_revoke(text), public.dev_approval_status()
  from public, anon, authenticated, service_role;
grant execute on function public.svc_agent_dev_approve(text, jsonb) to service_role;
grant execute on function private.dev_approval_activate(integer, integer, text), private.dev_approval_revoke(text), private.dev_approval_status(),
  public.dev_approval_activate(integer, integer, text), public.dev_approval_revoke(text), public.dev_approval_status() to authenticated;
