-- GPT 내부 개발 승인 위임(기본 OFF): 기존 /api/agent 토큰으로 devloop 작업의 "내부 완료"만 승인. docs/DEV_AUTOMATION.md 10절
-- owner 가 켠 7일·20건 안에서만, admin 이 즉시 철회. scope='dev_internal' 은 사람의 운영 승인이 아니다
create table public.dev_approval_grants (
  id uuid primary key default gen_random_uuid(), agent_id uuid not null references public.ai_agents (id),
  created_by uuid not null references auth.users (id), created_at timestamptz not null default now(),
  expires_at timestamptz not null check (expires_at <= created_at + interval '7 days'), revoked_at timestamptz);
create unique index dev_approval_grants_one_open on public.dev_approval_grants ((true)) where revoked_at is null;
alter table public.dev_approval_grants enable row level security;
revoke all on table public.dev_approval_grants from public, anon, authenticated, service_role;
alter table public.approvals
  add column scope text not null default 'human',
  add column decided_by_agent_id uuid references public.ai_agents (id),
  add column dev_grant_id uuid references public.dev_approval_grants (id),
  add column dev_review_id uuid unique,
  add constraint approvals_scope_chk check (case scope
    when 'human' then num_nonnulls(decided_by_agent_id, dev_grant_id, dev_review_id) = 0
    when 'dev_internal' then status = 'approved' and num_nonnulls(content_id, version_id, decided_by, rating) = 0
      and num_nonnulls(task_id, decided_by_agent_id, dev_grant_id, dev_review_id, decided_at) = 5
    else false end);

create function public.svc_agent_dev_approve(p_token text, p_args jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.agent_credentials; ag public.ai_agents; g public.dev_approval_grants; t public.work_tasks; r public.devloop_reviews;
  u public.task_runs; b public.budget_reservations;
  cfg jsonb := private.devloop_cfg(); dev jsonb; v_err text;
  v_note constant text := '[GPT 내부 개발 승인 · 운영 승인 아님]';
begin
  -- 토큰·호출 제한·요청 기록은 svc_agent_call 과 공유. 행 잠금으로 폐기·철회와 직렬화
  select * into c from public.agent_credentials where token_hash = private.auto_token_hash(p_token);
  perform pg_advisory_xact_lock(hashtext('w2.agent_rate'), hashtext(c.agent_id::text));
  select * into c from public.agent_credentials where id = c.id for update;
  select * into ag from public.ai_agents where id = c.agent_id;
  select * into g from public.dev_approval_grants where revoked_at is null for update;
  v_err := case when c.id is null then 'INVALID_TOKEN' when c.revoked_at is not null then 'TOKEN_REVOKED'
    when c.expires_at <= clock_timestamp() then 'TOKEN_EXPIRED'
    when (select count(*) from public.agent_api_requests where agent_id = ag.id and created_at > now() - interval '60 seconds')
      >= coalesce((private.auto_setting('automation.agent_api') ->> 'rate_limit_per_minute')::int, 60) then 'RATE_LIMITED'
    when g.id is null or g.expires_at <= clock_timestamp() then 'DELEGATION_OFF'
    when (g.agent_id = ag.id and ag.code = cfg ->> 'reviewer_agent' and ag.is_enabled) is not true then 'AGENT_NOT_DELEGATED'
    when private.devloop_block_reason() is not null then private.devloop_block_reason()
    when (p_args - array['task_id', 'head_sha'] = '{}' and p_args ->> 'head_sha' ~ '^[0-9a-f]{40}$'
      and p_args ->> 'task_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') is not true then 'INVALID_ARGS'
    when (select count(*) from public.approvals where dev_grant_id = g.id) >= 20 then 'DELEGATION_LIMIT' end;
  if v_err is null then
    select * into t from public.work_tasks where id = (p_args ->> 'task_id')::uuid for update;
    select * into r from public.devloop_reviews where task_id = t.id order by created_at desc, review_seq desc limit 1;
    select * into u from public.task_runs where task_id = t.id order by attempt_no desc, started_at desc limit 1;
    select * into b from public.budget_reservations where id = r.reservation_id;
    dev := t.output -> 'devloop';
    v_err := case
      when t.id is null or t.is_test or private.devloop_eligible(t) is not true then 'TASK_NOT_ELIGIBLE'
      when t.status <> 'awaiting_approval' or not exists (select 1 from public.approvals where task_id = t.id and status = 'pending')
        or exists (select 1 from public.devloop_dispatches where task_id = t.id and status in ('pending', 'fired', 'claimed')) then 'NOT_AWAITING_APPROVAL'
      when (r.status = 'passed' and r.passed and r.mode = 'live' and r.score >= (cfg ->> 'pass_score')::numeric) is not true then 'REVIEW_NOT_PASSED'
      when (r.head_sha = p_args ->> 'head_sha' and dev ->> 'head_sha' = r.head_sha and dev ->> 'pr_url' = r.pr_url and r.repo = cfg ->> 'repo'
        and dev ->> 'run_id' = r.run_id::text and u.id = r.run_id and u.status = 'succeeded') is not true then 'EVIDENCE_MISMATCH'
      when (r.evidence ->> 'tests' = 'ci_passed' and r.evidence -> 'ci' ->> 'head_sha' = r.head_sha) is not true then 'CI_NOT_PROVEN'
      when (b.status = 'committed' and b.task_id = t.id and b.agent_id = ag.id and u.agent_id <> ag.id) is not true then 'REVIEW_NOT_INDEPENDENT'
      when private.auto_task_unresolved(t.id) is not null then private.auto_task_unresolved(t.id)
      -- 판정 뒤 작업 수정·검수가 못 본 지시·사람 메시지(그 판정의 통과 메시지 1건만 예외)
      when (t.updated_at <= r.finished_at) is not true or exists (select 1 from public.task_messages m where m.task_id = t.id
        and ((m.message_type in ('instruction', 'feedback') and m.created_at > r.snapshot_at) or (m.from_actor = 'user' and m.created_at > r.created_at))
        and m.id is distinct from (select v.id from public.task_messages v where v.task_id = t.id and v.from_agent_id = ag.id
          and v.created_at >= r.finished_at and v.body like '[검수 통과 · %커밋 ' || left(r.head_sha, 12) || '%' order by v.created_at limit 1))
        then 'CHANGED_AFTER_REVIEW' end;
  end if;
  if v_err is null then
    update public.approvals set status = 'approved', scope = 'dev_internal', decided_by_agent_id = ag.id, decided_at = now(),
        dev_grant_id = g.id, dev_review_id = r.id, comment = v_note
     where id = (select id from public.approvals where task_id = t.id and status = 'pending' order by requested_at desc limit 1);
    update public.work_tasks set status = 'done', completed_at = now(), progress_pct = 100 where id = t.id;
    perform private.collab_add_message(t.id, 'agent', ag.id, null, null, 'system', v_note || ' 커밋 ' || left(r.head_sha, 12), null, null, 'agent_api');
    perform private.collab_audit('devloop.internal_approve', 'work_tasks', t.id::text,
      jsonb_build_object('grant_id', g.id, 'credential_id', c.id, 'review_id', r.id, 'head_sha', r.head_sha), ag.id);
  end if;
  update public.agent_credentials set last_used_at = now(), use_count = use_count + 1 where id = c.id;
  insert into public.agent_api_requests (credential_id, agent_id, action, ok, error_code)
  values (c.id, ag.id, 'approve_dev_task', v_err is null, v_err);
  return jsonb_build_object('ok', v_err is null, 'error', v_err, 'approval_scope', 'dev_internal');
end $$;

-- p_days 1~7 켜기(owner, 기존 위임 교체) · 0 철회(admin) · null 조회(admin)
create function private.dev_approval_set(p_days integer, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require(case when p_days <> 0 then 'owner'::public.admin_role else 'admin'::public.admin_role end);
begin
  if p_days is not null then
    if (p_days between 0 and 7 and length(trim(p_reason)) between 1 and 300) is not true then
      raise exception 'days 0~7, reason 필요' using errcode = '22023'; end if;
    perform pg_advisory_xact_lock(hashtext('w2.dev_approval_grant'));
    update public.dev_approval_grants set revoked_at = now() where revoked_at is null;
    insert into public.dev_approval_grants (agent_id, created_by, expires_at) select id, v_uid, now() + make_interval(hours => p_days * 24)
      from public.ai_agents where p_days > 0 and code = private.devloop_cfg() ->> 'reviewer_agent';
    perform private.collab_audit('dev_approval.set', 'dev_approval_grants', null, jsonb_build_object('days', p_days, 'reason', p_reason));
  end if;
  return (select jsonb_build_object('expires_at', max(g.expires_at), 'used', count(a.id)) from public.dev_approval_grants g
    left join public.approvals a on a.dev_grant_id = g.id where g.revoked_at is null and g.expires_at > now());
end $$;
create function public.dev_approval_set(p_days integer, p_reason text) returns jsonb
language sql security invoker set search_path = '' as $$ select private.dev_approval_set(p_days, p_reason); $$;
revoke all on function public.svc_agent_dev_approve, private.dev_approval_set, public.dev_approval_set from public, anon, authenticated, service_role;
grant execute on function public.svc_agent_dev_approve to service_role;
grant execute on function private.dev_approval_set, public.dev_approval_set to authenticated;
