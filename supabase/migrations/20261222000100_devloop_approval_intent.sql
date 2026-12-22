-- 개발 "승인 의사" 기록(기본 OFF). approvals·work_tasks 를 쓰지 않고 audit_logs 에만 남기며, 읽어서 실행하는 코드가 없다.
-- 인증 = owner 가 발급하는 기간 한정 토큰(service_role 만으로는 거부). docs/devloop/APPROVAL_INTENT.md
create table private.devintent_grants (
  id uuid primary key default gen_random_uuid(), token_hash text not null unique, created_by uuid not null,
  created_at timestamptz not null default now(), expires_at timestamptz not null, revoked_at timestamptz, revoked_by uuid, last_used_at timestamptz,
  check (expires_at > created_at and expires_at <= created_at + interval '7 days'));
create unique index devintent_one_open on private.devintent_grants ((true)) where revoked_at is null;

-- 잠금: GitHub 를 직접 재확인하는 서버가 검수·병합되기 전에는 발급·기록 모두 불가. 설정이 아니라 새 마이그레이션으로만 연다
create function private.devintent_ready() returns boolean language sql stable set search_path = '' as $$ select false $$;

-- p_proof: null = 사전 확인, denied 키가 있으면 값과 무관하게 거부 감사, 그 밖 = 서버가 GitHub 에서 직접 얻은 값과 대조 후 기록
create function public.svc_devintent(p_token text, p_task uuid, p_head text, p_proof jsonb default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare g private.devintent_grants; t public.work_tasks; r public.devloop_reviews; b public.budget_reservations;
  v_cfg jsonb := private.devloop_cfg(); v_want jsonb; v_err text;
begin
  if private.devintent_ready() is not true then return jsonb_build_object('ok', false, 'error', 'VERIFIER_NOT_READY'); end if;
  select * into g from private.devintent_grants where token_hash = private.auto_token_hash(p_token) for update; -- 철회와 직렬화
  if not found then return jsonb_build_object('ok', false, 'error', 'INVALID_TOKEN'); end if;
  select * into t from public.work_tasks where id = p_task for share;
  select * into r from public.devloop_reviews where task_id = p_task order by created_at desc, review_seq desc limit 1;
  select * into b from public.budget_reservations where id = r.reservation_id;
  v_want := jsonb_build_object('repo', r.repo, 'pr', substring(r.pr_url from '/pull/([0-9]+)$')::int, 'branch', r.branch,
    'head_sha', r.head_sha, 'base_sha', r.review_base_sha, 'diff_sha256', r.diff_sha256, 'ci_run_id', r.evidence -> 'ci' -> 'run_id');
  v_err := case
    when g.revoked_at is not null or g.expires_at <= clock_timestamp() then 'INVALID_TOKEN'
    when p_proof is null and g.last_used_at > clock_timestamp() - interval '5 seconds' then 'RATE_LIMITED'
    when private.devloop_block_reason() is not null then private.devloop_block_reason()
    when t.id is null or t.is_test or private.devloop_eligible(t) is not true then 'TASK_NOT_ELIGIBLE'
    when t.status <> 'awaiting_approval' or not exists (select from public.approvals where task_id = t.id and status = 'pending')
      then 'NOT_AWAITING_APPROVAL'
    when (r.status = 'passed' and r.mode = 'live' and r.passed and r.score >= 90) is not true then 'REVIEW_NOT_PASSED'
    when (r.head_sha = p_head and t.output -> 'devloop' ->> 'head_sha' = p_head and t.output -> 'devloop' ->> 'run_id' = r.run_id::text
      and r.repo = v_cfg ->> 'repo') is not true then 'SHA_MISMATCH'
    when (t.updated_at <= r.finished_at and r.snapshot_at is not null) is not true or exists (select from public.task_messages m where m.task_id = t.id and m.created_at > r.snapshot_at
      and m.message_type in ('instruction', 'feedback') and (m.from_agent_id is distinct from b.agent_id or m.message_type = 'instruction'))
      then 'CHANGED_AFTER_REVIEW'
    when (b.status = 'committed' and b.agent_id <> (select agent_id from public.task_runs where id = r.run_id)) is not true
      then 'REVIEW_NOT_INDEPENDENT'
    when (r.evidence ->> 'tests' = 'ci_passed' and r.evidence -> 'ci' -> 'pr' = v_want -> 'pr') is not true then 'CI_NOT_PROVEN'
    when (r.diff_bytes between 1 and (v_cfg ->> 'max_diff_bytes')::int) is not true or jsonb_strip_nulls(v_want) <> v_want
      then 'DIFF_INCOMPLETE'
    when exists (select from public.audit_logs where action = 'devintent.record' and entity_id = r.id::text) then 'ALREADY_RECORDED'
    when p_proof ? 'denied' then 'LIVE_' || case when jsonb_typeof(p_proof -> 'denied') = 'string' then left(p_proof ->> 'denied', 60) else 'INVALID' end
    when p_proof is not null and p_proof is distinct from v_want then 'PROOF_MISMATCH' end;
  if p_proof is null and v_err is distinct from 'RATE_LIMITED' then
    update private.devintent_grants set last_used_at = clock_timestamp() where id = g.id;
  end if;
  if v_err is distinct from 'RATE_LIMITED' and (v_err is not null or p_proof is not null) then
    perform private.collab_audit(case when v_err is null then 'devintent.record' else 'devintent.denied' end, 'devloop_reviews', r.id::text,
      jsonb_build_object('grant_id', g.id, 'task_id', p_task, 'reason', v_err, 'score', r.score, 'proof', v_want));
  end if;
  -- 서버가 스스로 구해야 할 값(base·diff 해시·CI 실행)은 알려주지 않는다 → 응답을 되돌려 보내면 PROOF_MISMATCH
  return jsonb_build_object('ok', v_err is null, 'error', v_err,
    'target', case when v_err is null then v_want - '{base_sha,diff_sha256,ci_run_id}'::text[] end,
    'max_diff_bytes', v_cfg -> 'max_diff_bytes');
end $$;

create function private.devintent_activate(p_days integer, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('owner'); g private.devintent_grants;
  v_token text := 'w2d_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if private.devintent_ready() is not true then raise exception 'VERIFIER_NOT_READY' using errcode = '55000'; end if;
  if (p_days between 1 and 7 and length(trim(p_reason)) between 1 and 300) is not true then
    raise exception 'days 1~7 and reason required' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtext('w2.devintent'));
  update private.devintent_grants set revoked_at = now(), revoked_by = v_uid where revoked_at is null;
  insert into private.devintent_grants (token_hash, created_by, expires_at)
    values (private.auto_token_hash(v_token), v_uid, now() + make_interval(days => p_days)) returning * into g;
  perform private.collab_audit('devintent.activate', 'devintent_grants', g.id::text, jsonb_build_object('expires_at', g.expires_at, 'reason', p_reason));
  return jsonb_build_object('token', v_token, 'expires_at', g.expires_at);
end $$;
create function private.devintent_revoke(p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('admin'); v_id uuid;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason required' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtext('w2.devintent')); -- 활성화와 직렬화: 교체 중 철회가 새 토큰을 놓치지 않게
  update private.devintent_grants set revoked_at = now(), revoked_by = v_uid where revoked_at is null returning id into v_id;
  if v_id is not null then
    perform private.collab_audit('devintent.revoke', 'devintent_grants', v_id::text, jsonb_build_object('reason', left(p_reason, 300))); end if;
  return jsonb_build_object('revoked', v_id is not null);
end $$;
create function public.devintent_activate(p_days integer, p_reason text) returns jsonb language sql security invoker set search_path = '' as $$ select private.devintent_activate(p_days, p_reason) $$;
create function public.devintent_revoke(p_reason text) returns jsonb language sql security invoker set search_path = '' as $$ select private.devintent_revoke(p_reason) $$;
alter table private.devintent_grants enable row level security;
revoke all on table private.devintent_grants from public, anon, authenticated, service_role;
revoke all on function public.svc_devintent, public.devintent_activate, public.devintent_revoke,
  private.devintent_ready, private.devintent_activate, private.devintent_revoke from public, anon, authenticated, service_role;
grant execute on function public.svc_devintent to service_role;
grant execute on function public.devintent_activate, public.devintent_revoke,
  private.devintent_activate, private.devintent_revoke to authenticated;
