-- GPT 내부 개발 승인 위임(기본 OFF, docs/DEV_AUTOMATION.md 10절): "내부 완료" 표시만 남긴다.
-- 사람 승인(approvals)·작업(work_tasks)은 읽기만 한다: pending·awaiting_approval 그대로
create table public.dev_approval_grants (
  id uuid primary key default gen_random_uuid(), agent_id uuid not null references public.ai_agents (id), created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at <= created_at + interval '7 days'), revoked_at timestamptz);
create unique index dev_approval_grants_one_open on public.dev_approval_grants ((true)) where revoked_at is null;
create table public.dev_internal_approvals (
  review_id uuid primary key, task_id uuid not null references public.work_tasks (id) on delete cascade, head_sha text not null,
  agent_id uuid not null references public.ai_agents (id), grant_id uuid not null references public.dev_approval_grants (id),
  created_at timestamptz not null default clock_timestamp());
alter table public.dev_approval_grants enable row level security;
alter table public.dev_internal_approvals enable row level security;
revoke all on table public.dev_approval_grants, public.dev_internal_approvals from public, anon, authenticated, service_role;

create function public.svc_agent_dev_approve(p_token text, p_args jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.agent_credentials; ag public.ai_agents; g public.dev_approval_grants; t public.work_tasks; r public.devloop_reviews;
  u public.task_runs; b public.budget_reservations; cfg jsonb; dev jsonb; v_err text; v_pass uuid;
  v_args boolean := (p_args - array['task_id', 'head_sha'] = '{}' and p_args ->> 'task_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') is true;
begin
  -- 무효·폐기·만료 토큰은 어떤 공유 잠금도 요청하지 않고 거부(svc_agent_call 과 같음)
  select * into c from public.agent_credentials where token_hash = private.auto_token_hash(p_token);
  v_err := case when c.id is null then 'INVALID_TOKEN' when c.revoked_at is not null then 'TOKEN_REVOKED'
    when c.expires_at <= clock_timestamp() then 'TOKEN_EXPIRED' end;
  if v_err is null then
    -- 동시성: 작업 행을 먼저, 토큰·위임·정지 설정을 그다음 잠근 뒤 (토큰 포함) 한 번에 다시 판정한다.
    --   먼저 커밋된 정지·철회는 거부, 작업 행 대기 중에는 정지를 막지 않는다
    perform pg_advisory_xact_lock(hashtext('w2.agent_rate'), hashtext(c.agent_id::text));  -- 호출 제한은 svc_agent_call 과 공유
    if v_args then
      select * into t from public.work_tasks where id = (p_args ->> 'task_id')::uuid for update;
    end if;
    select * into c from public.agent_credentials where id = c.id for update;
    select * into ag from public.ai_agents where id = c.agent_id for share;
    select * into g from public.dev_approval_grants where revoked_at is null for update;
    perform from public.system_settings where key in ('automation.devloop', 'automation.worker') order by key for share;
    cfg := private.devloop_cfg();
    dev := t.output -> 'devloop';
    select * into r from public.devloop_reviews where task_id = t.id order by created_at desc, review_seq desc limit 1;
    select * into u from public.task_runs where task_id = t.id order by attempt_no desc, started_at desc limit 1;
    select * into b from public.budget_reservations where id = r.reservation_id;
    select m.id into v_pass from public.quality_reviews q join public.task_messages m on m.task_id = q.task_id and m.from_agent_id = q.reviewer_agent_id
     where q.task_id = t.id and q.passed and q.criteria_scores -> 'devloop' ->> 'review_id' = r.id::text and m.message_type = 'feedback'
       and m.created_at >= r.created_at and m.body = format('[검수 통과 · %s점] %s', q.total_score, q.comment)
     order by m.created_at, m.id limit 1;
    v_err := case when c.id is null then 'INVALID_TOKEN' when c.revoked_at is not null then 'TOKEN_REVOKED'
      when c.expires_at <= clock_timestamp() then 'TOKEN_EXPIRED'
      when (select count(*) from public.agent_api_requests where agent_id = ag.id and created_at > now() - interval '60 seconds')
        >= coalesce((private.auto_setting('automation.agent_api') ->> 'rate_limit_per_minute')::int, 60) then 'RATE_LIMITED'
      when g.id is null or g.expires_at <= clock_timestamp() then 'DELEGATION_OFF'
      when (g.agent_id = ag.id and ag.code = cfg ->> 'reviewer_agent' and ag.is_enabled) is not true then 'AGENT_NOT_DELEGATED'
      when private.devloop_block_reason() is not null then private.devloop_block_reason()
      when not v_args then 'INVALID_ARGS'
      when t.id is null or t.is_test or private.devloop_eligible(t) is not true then 'TASK_NOT_ELIGIBLE'
      when t.status <> 'awaiting_approval' or (select count(*) from public.approvals where task_id = t.id and status = 'pending') <> 1 then 'NOT_AWAITING_APPROVAL'
      when exists (select 1 from public.dev_internal_approvals where review_id = r.id) then 'ALREADY_APPROVED'
      when (r.status = 'passed' and r.passed and r.mode = 'live' and r.score >= (cfg ->> 'pass_score')::numeric) is not true then 'REVIEW_NOT_PASSED'
      when (r.head_sha = p_args ->> 'head_sha' and dev ->> 'head_sha' = r.head_sha and dev ->> 'pr_url' = r.pr_url and r.repo = cfg ->> 'repo'
        and dev ->> 'run_id' = r.run_id::text and u.id = r.run_id and u.status = 'succeeded') is not true then 'EVIDENCE_MISMATCH'
      when (r.evidence ->> 'tests' = 'ci_passed' and r.evidence -> 'ci' ->> 'head_sha' = r.head_sha) is not true then 'CI_NOT_PROVEN'
      when (b.status = 'committed' and b.task_id = t.id and b.agent_id = ag.id and u.agent_id <> ag.id) is not true then 'REVIEW_NOT_INDEPENDENT'
      when private.auto_task_unresolved(t.id) is not null then private.auto_task_unresolved(t.id)
      -- 검수 시작 뒤 작업 수정·새 지시·피드백·사람 메시지. 이 검수(review_id)의 통과 메시지 행 1개(v_pass)만 제외, 못 찾으면 예외 없음
      when (t.updated_at <= r.finished_at) is not true or exists (select 1 from public.task_messages where task_id = t.id
          and (message_type in ('instruction', 'feedback') or from_actor = 'user') and created_at >= r.created_at and id is distinct from v_pass)
        then 'CHANGED_AFTER_REVIEW' end;
    if v_err is null then
      insert into public.dev_internal_approvals (review_id, task_id, head_sha, agent_id, grant_id) values (r.id, t.id, r.head_sha, ag.id, g.id);
      perform private.collab_add_message(t.id, 'agent', ag.id, null, null, 'system',
        '[GPT 내부 개발 승인 · 운영 승인 아님] 커밋 ' || left(r.head_sha, 12), null, null, 'agent_api');
      perform private.collab_audit('devloop.internal_approve', 'work_tasks', t.id::text,
        jsonb_build_object('credential_id', c.id, 'review_id', r.id, 'head_sha', r.head_sha), ag.id);
    end if;
    update public.agent_credentials set last_used_at = now(), use_count = use_count + 1 where id = c.id;
  end if;
  insert into public.agent_api_requests (credential_id, agent_id, action, ok, error_code) values (c.id, c.agent_id, 'approve_dev_task', v_err is null, v_err);
  return jsonb_build_object('ok', v_err is null, 'error', v_err);
end $$;

-- p_days 1~7 켜기(owner, 기존 위임 교체) · 0 철회(admin) · null 조회(admin)
create function private.dev_approval_set(p_days integer) returns timestamptz language plpgsql security definer set search_path = '' as $$
begin
  perform private.collab_require(case when p_days <> 0 then 'owner'::public.admin_role else 'admin'::public.admin_role end);
  if p_days not between 0 and 7 then raise exception 'days 0~7' using errcode = '22023'; end if;
  if p_days is not null then
    -- 교체·철회 직렬화: 기다린 쪽은 다음 문장의 새 스냅샷으로 먼저 커밋된 새 위임까지 본다
    perform pg_advisory_xact_lock(hashtext('w2.dev_approval'));
    update public.dev_approval_grants set revoked_at = now() where revoked_at is null;
    insert into public.dev_approval_grants (agent_id, expires_at) select id, now() + make_interval(hours => p_days * 24)
      from public.ai_agents where p_days > 0 and code = private.devloop_cfg() ->> 'reviewer_agent';
    perform private.collab_audit('dev_approval.set', 'dev_approval_grants', null, jsonb_build_object('days', p_days));
  end if;
  return (select expires_at from public.dev_approval_grants where revoked_at is null and expires_at > now());
end $$;
create function public.dev_approval_set(p_days integer) returns timestamptz
language sql security invoker set search_path = '' as $$ select private.dev_approval_set(p_days); $$;
revoke all on function public.svc_agent_dev_approve, private.dev_approval_set, public.dev_approval_set from public, anon, authenticated, service_role;
grant execute on function public.svc_agent_dev_approve to service_role;
grant execute on function private.dev_approval_set, public.dev_approval_set to authenticated;
