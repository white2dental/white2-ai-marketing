-- =====================================================================
-- WHITE E AI MARKETING CENTER — Phase 2-A 공동 협업 엔진 (GPT ↔ Claude)
-- Migration: 20261208000100_collab_engine.sql
--
-- 기존 마이그레이션(20261207000100~300)을 수정하지 않고 위에 추가로 적용한다.
--
-- 구성
--  1. 기존 테이블 확장 (work_tasks / task_messages / task_runs / quality_reviews / approvals)
--  2. 공동 작업 정책 설정 (collab.policy) — 실제로 엔진이 읽는 설정이므로 is_integrated = true
--  3. 에이전트 프로토콜 함수 agent_*  : GPT·Claude 가 Supabase 연동(MCP, postgres 권한) 또는
--     향후 서버 워커(service_role)로 호출. 브라우저(anon/authenticated)는 실행 불가.
--  4. 관리자 함수 collab_*            : 관리자 화면(authenticated) 전용, 역할 검사 + 감사 로그
--  5. 조회 함수 (security invoker, RLS 적용)
--  6. 최소 권한: work_tasks / task_messages 직접 쓰기 권한 회수 → 모든 쓰기는 함수 경유
--  7. 보안 검토 반영: get_my_admin_profile 을 security invoker 로 전환 (권한 상승 불필요)
--  8. 대시보드: 테스트 작업(is_test)을 운영 지표에서 제외
--
-- 중요: 작업이 "등록"된 것과 AI가 "실행"한 것은 구분된다.
--       실행 기록(task_runs)은 에이전트가 agent_claim_task() 를 호출했을 때만 생성된다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 테이블 확장
-- ---------------------------------------------------------------------
alter table public.work_tasks
  add column is_test            boolean  not null default false,
  add column progress_pct       smallint not null default 0 check (progress_pct between 0 and 100),
  add column requires_approval  boolean  not null default true,
  add column created_by_actor   public.actor_type not null default 'user',
  add column idempotency_key    text,
  add column lock_expires_at    timestamptz,
  add column hold_reason        text,
  add column status_before_hold public.task_status,
  add column result_summary     text;

comment on column public.work_tasks.is_test is '테스트 작업 여부. 운영 지표(대시보드)에서 제외된다.';
comment on column public.work_tasks.idempotency_key is '같은 요청의 중복 등록 방지 키 (요청자가 지정).';
comment on column public.work_tasks.lock_expires_at is '에이전트 작업 점유(임대) 만료 시각. 만료되면 다른 실행이 재점유할 수 있다.';

create unique index work_tasks_idempotency_key_uq on public.work_tasks (idempotency_key) where idempotency_key is not null;
create index work_tasks_is_test_idx on public.work_tasks (is_test, status);

alter table public.task_messages
  add column reply_to_id uuid references public.task_messages (id) on delete set null,
  add column run_id      uuid references public.task_runs (id) on delete set null,
  add column channel     text;

alter table public.task_messages drop constraint task_messages_message_type_check;
alter table public.task_messages add constraint task_messages_message_type_check
  check (message_type in ('instruction', 'result', 'feedback', 'question', 'answer', 'note', 'system'));
create index task_messages_reply_idx on public.task_messages (reply_to_id);

alter table public.task_runs
  add column channel        text,          -- 'supabase_mcp' | 'admin_ui' | 'worker' | 'github_actions' ...
  add column executor_ref   text,          -- 실행 주체 참조 (예: Claude Code 세션 URL, 커밋 해시)
  add column output_summary text;

-- 한 작업에 동시에 실행 중(running)인 기록은 1개만 허용 → 중복 실행 방지의 최종 안전장치
create unique index task_runs_one_running_per_task on public.task_runs (task_id) where status = 'running';

alter table public.quality_reviews
  add column task_id uuid references public.work_tasks (id) on delete cascade,
  alter column content_id drop not null,
  add constraint quality_reviews_target_chk check (content_id is not null or task_id is not null);
create index quality_reviews_task_idx on public.quality_reviews (task_id);

alter table public.approvals
  alter column content_id drop not null,
  add constraint approvals_target_chk check (content_id is not null or task_id is not null);
create index approvals_task_idx on public.approvals (task_id, status);

-- ---------------------------------------------------------------------
-- 2. 공동 작업 정책 설정
-- ---------------------------------------------------------------------
alter table public.system_settings drop constraint system_settings_category_check;
alter table public.system_settings add constraint system_settings_category_check
  check (category in ('content', 'platform', 'quality', 'budget', 'generation',
                      'monitoring', 'notification', 'automation', 'collaboration', 'general'));

insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
(
  'collab.policy', 'collaboration', '공동 작업실 운영 정책',
  '작업 점유(임대) 시간, 기본 최대 시도 횟수, 관리자 승인 기본값, 에이전트의 작업 등록 허용 여부.',
  '{"lease_minutes":60,"default_max_attempts":3,"default_requires_approval":true,"allow_agent_task_creation":true}'::jsonb,
  'admin', true, '공동 작업실 함수(agent_* / collab_*)가 이 값을 직접 읽어 적용합니다.'
);
insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason)
select key, 1, null, value, 'create', '초기 기본값 (Phase 2-A 마이그레이션)'
from public.system_settings where key = 'collab.policy';

-- ---------------------------------------------------------------------
-- 3. 내부 헬퍼 (private 스키마)
-- ---------------------------------------------------------------------
create or replace function private.collab_policy()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select value from public.system_settings where key = 'collab.policy'),
    '{"lease_minutes":60,"default_max_attempts":3,"default_requires_approval":true,"allow_agent_task_creation":true}'::jsonb
  );
$$;

-- 에이전트 코드 → 에이전트. p_require_enabled 이면 협업 참여(is_enabled)가 꺼진 에이전트는 거부
create or replace function private.collab_agent(p_code text, p_require_enabled boolean default true)
returns public.ai_agents
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.ai_agents;
begin
  select * into v from public.ai_agents where code = p_code;
  if not found then
    raise exception 'unknown agent: %', p_code using errcode = 'P0002';
  end if;
  if p_require_enabled and not v.is_enabled then
    raise exception 'agent % is not enabled for collaboration (관리자가 공동 작업실에서 참여를 켜야 합니다)', p_code
      using errcode = '42501';
  end if;
  return v;
end;
$$;

-- 행위자(사용자/에이전트/시스템)를 명시하는 감사 기록
create or replace function private.collab_audit(
  p_action text,
  p_entity_table text,
  p_entity_id text,
  p_details jsonb,
  p_agent_id uuid default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  insert into public.audit_logs (actor_type, actor_user_id, actor_agent_id, action, entity_table, entity_id, details)
  values (
    case when p_agent_id is not null then 'agent'::public.actor_type
         when v_uid is not null then 'user'::public.actor_type
         else 'system'::public.actor_type end,
    v_uid, p_agent_id, p_action, p_entity_table, p_entity_id,
    coalesce(p_details, '{}'::jsonb) || jsonb_build_object('db_session_user', session_user::text)
  );
end;
$$;

create or replace function private.collab_add_message(
  p_task_id uuid,
  p_actor public.actor_type,
  p_agent_id uuid,
  p_user_id uuid,
  p_to_agent_id uuid,
  p_type text,
  p_body text,
  p_reply_to uuid default null,
  p_run_id uuid default null,
  p_channel text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_body is null or length(trim(p_body)) = 0 then
    raise exception 'message body is required' using errcode = '22023';
  end if;
  if length(p_body) > 50000 then
    raise exception 'message too long (max 50000 chars)' using errcode = '22023';
  end if;
  if p_reply_to is not null and not exists (
    select 1 from public.task_messages where id = p_reply_to and task_id = p_task_id
  ) then
    raise exception 'reply_to message not found in this task' using errcode = 'P0002';
  end if;
  insert into public.task_messages (task_id, from_actor, from_agent_id, from_user_id, to_agent_id,
                                    message_type, body, reply_to_id, run_id, channel, created_at)
  values (p_task_id, p_actor, p_agent_id, p_user_id, p_to_agent_id, p_type, p_body, p_reply_to, p_run_id, p_channel,
          clock_timestamp())  -- 같은 트랜잭션 안의 여러 메시지도 순서 보장
  returning id into v_id;
  return v_id;
end;
$$;

-- 임대 만료된 실행 정리: running → timeout, 작업 잠금 해제 (재점유 가능 상태로)
create or replace function private.collab_expire_lease(p_task_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_task public.work_tasks;
begin
  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found or v_task.status <> 'in_progress' or v_task.lock_expires_at is null or v_task.lock_expires_at > now() then
    return false;
  end if;

  update public.task_runs
     set status = 'timeout', finished_at = now(),
         duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int,
         error_code = 'LEASE_EXPIRED', error_message = '작업 점유 시간이 만료되어 자동 종료됨'
   where task_id = p_task_id and status = 'running';

  update public.work_tasks
     set status = case when assigned_agent_id is null then 'queued'::public.task_status else 'assigned'::public.task_status end,
         locked_by_agent_id = null, locked_at = null, lock_expires_at = null,
         last_error = 'LEASE_EXPIRED'
   where id = p_task_id;

  perform private.collab_add_message(p_task_id, 'system', null, null, null, 'system',
    '실행 점유 시간이 만료되어 실행 기록을 시간 초과(timeout)로 종료했습니다.');
  perform private.collab_audit('collab.lease_expired', 'work_tasks', p_task_id::text, '{}'::jsonb);
  return true;
end;
$$;

-- 작업 상세 (조회 전용, security invoker → 호출자 권한/RLS 적용)
create or replace function private.collab_task_detail(p_task_id uuid)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'task', (
      select jsonb_build_object(
        'id', t.id, 'title', t.title, 'task_type', t.task_type, 'status', t.status,
        'priority', t.priority, 'progress_pct', t.progress_pct, 'is_test', t.is_test,
        'requires_approval', t.requires_approval,
        'assigned_agent', aa.code, 'assigned_agent_name', aa.name,
        'requested_by_agent', ra.code, 'created_by_actor', t.created_by_actor,
        'created_by_user', t.created_by,
        'locked_by_agent', la.code, 'locked_at', t.locked_at, 'lock_expires_at', t.lock_expires_at,
        'attempt_count', t.attempt_count, 'max_attempts', t.max_attempts,
        'input', t.input, 'output', t.output, 'result_summary', t.result_summary,
        'last_error', t.last_error, 'hold_reason', t.hold_reason,
        'parent_task_id', t.parent_task_id, 'content_id', t.content_id,
        'created_at', t.created_at, 'updated_at', t.updated_at,
        'started_at', t.started_at, 'completed_at', t.completed_at, 'due_at', t.due_at
      )
      from public.work_tasks t
      left join public.ai_agents aa on aa.id = t.assigned_agent_id
      left join public.ai_agents ra on ra.id = t.requested_by_agent_id
      left join public.ai_agents la on la.id = t.locked_by_agent_id
      where t.id = p_task_id
    ),
    'messages', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', m.id, 'message_type', m.message_type, 'from_actor', m.from_actor,
        'from_agent', fa.code, 'from_agent_name', fa.name, 'from_user_id', m.from_user_id,
        'to_agent', ta.code, 'body', m.body, 'reply_to_id', m.reply_to_id,
        'run_id', m.run_id, 'channel', m.channel, 'created_at', m.created_at,
        'answered', case when m.message_type = 'question'
                         then exists (select 1 from public.task_messages r where r.reply_to_id = m.id)
                    end
      ) order by m.created_at, m.id), '[]'::jsonb)
      from public.task_messages m
      left join public.ai_agents fa on fa.id = m.from_agent_id
      left join public.ai_agents ta on ta.id = m.to_agent_id
      where m.task_id = p_task_id
    ),
    'runs', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', r.id, 'attempt_no', r.attempt_no, 'status', r.status, 'agent', ag.code,
        'agent_name', ag.name, 'channel', r.channel, 'executor_ref', r.executor_ref,
        'started_at', r.started_at, 'finished_at', r.finished_at, 'duration_ms', r.duration_ms,
        'error_code', r.error_code, 'error_message', r.error_message, 'output_summary', r.output_summary,
        'cost_krw', (select coalesce(sum(u.cost_krw), 0) from public.api_usage u where u.task_run_id = r.id),
        'cost_usd', (select coalesce(sum(u.cost_usd), 0) from public.api_usage u where u.task_run_id = r.id)
      ) order by r.started_at desc), '[]'::jsonb)
      from public.task_runs r
      left join public.ai_agents ag on ag.id = r.agent_id
      where r.task_id = p_task_id
    ),
    'reviews', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', q.id, 'reviewer_type', q.reviewer_type, 'reviewer_agent', ra.code,
        'reviewer_user_id', q.reviewer_user_id, 'total_score', q.total_score, 'passed', q.passed,
        'criteria_scores', q.criteria_scores, 'comment', q.comment, 'reviewed_at', q.reviewed_at
      ) order by q.reviewed_at desc), '[]'::jsonb)
      from public.quality_reviews q
      left join public.ai_agents ra on ra.id = q.reviewer_agent_id
      where q.task_id = p_task_id
    ),
    'approvals', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', a.id, 'status', a.status, 'requested_by_actor', a.requested_by_actor,
        'requested_at', a.requested_at, 'decided_by', a.decided_by, 'decided_at', a.decided_at,
        'rating', a.rating, 'comment', a.comment
      ) order by a.requested_at desc), '[]'::jsonb)
      from public.approvals a
      where a.task_id = p_task_id
    ),
    'cost', (
      select jsonb_build_object(
        'cost_krw', coalesce(sum(u.cost_krw), 0),
        'cost_usd', coalesce(sum(u.cost_usd), 0),
        'records', count(u.id),
        'estimated', coalesce(bool_or(u.is_estimated), false)
      )
      from public.task_runs r
      join public.api_usage u on u.task_run_id = r.id
      where r.task_id = p_task_id
    )
  )
  where exists (select 1 from public.work_tasks where id = p_task_id);
$$;

-- 활성 실행 확인: 실행(run)이 이 에이전트의 것이고 아직 running 이며, 작업 잠금도 이 에이전트가 보유
create or replace function private.collab_active_run(p_agent_id uuid, p_run_id uuid)
returns public.task_runs
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.task_runs;
  v_task public.work_tasks;
begin
  select * into v_run from public.task_runs where id = p_run_id for update;
  if not found then
    raise exception 'run not found: %', p_run_id using errcode = 'P0002';
  end if;
  if v_run.agent_id is distinct from p_agent_id then
    raise exception 'run % belongs to another agent', p_run_id using errcode = '42501';
  end if;
  if v_run.status <> 'running' then
    raise exception 'run % is not running (status: %). 실행이 종료되었거나 시간 초과로 회수되었습니다.', p_run_id, v_run.status
      using errcode = '55000';
  end if;
  select * into v_task from public.work_tasks where id = v_run.task_id for update;
  if v_task.locked_by_agent_id is distinct from p_agent_id then
    raise exception 'task lock is not held by this agent' using errcode = '55P03';
  end if;
  return v_run;
end;
$$;

-- =====================================================================
-- 4. 에이전트 프로토콜 함수 (GPT · Claude 공통)
--    실행 권한: 테이블 소유자(postgres, Supabase 연동 SQL 실행) / service_role(서버 워커)
--    브라우저(anon, authenticated)는 실행할 수 없다.
--    모든 함수의 첫 인자 p_agent 는 ai_agents.code ('gpt-main', 'claude-main' ...)
-- =====================================================================

-- 4-1. 접속 신호 (에이전트가 세션을 시작했음을 기록)
create or replace function public.agent_heartbeat(p_agent text, p_status text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_busy boolean;
begin
  if p_status is not null and p_status not in ('idle', 'busy', 'paused') then
    raise exception 'invalid status: %', p_status using errcode = '22023';
  end if;
  v_busy := exists (select 1 from public.work_tasks where locked_by_agent_id = v_agent.id and status = 'in_progress');
  update public.ai_agents
     set last_heartbeat_at = now(),
         status = coalesce(p_status, case when v_busy then 'busy' else 'idle' end)
   where id = v_agent.id
  returning * into v_agent;
  return jsonb_build_object('agent', v_agent.code, 'status', v_agent.status, 'last_heartbeat_at', v_agent.last_heartbeat_at);
end;
$$;

-- 4-2. 작업 등록 (예: GPT 가 Claude 에게 작업 요청)
create or replace function public.agent_create_task(
  p_agent text,
  p_title text,
  p_task_type text,
  p_instruction text,
  p_assign_to text default null,
  p_priority integer default 3,
  p_is_test boolean default false,
  p_requires_approval boolean default null,
  p_idempotency_key text default null,
  p_input jsonb default '{}'::jsonb,
  p_parent_task_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_policy jsonb := private.collab_policy();
  v_assignee public.ai_agents;
  v_task public.work_tasks;
begin
  if not coalesce((v_policy ->> 'allow_agent_task_creation')::boolean, false) then
    raise exception 'agent task creation is disabled by collab.policy' using errcode = '42501';
  end if;
  if p_title is null or length(trim(p_title)) = 0 or length(p_title) > 300 then
    raise exception 'title is required (max 300 chars)' using errcode = '22023';
  end if;
  if p_task_type is null or p_task_type !~ '^[a-z][a-z0-9_]{1,40}$' then
    raise exception 'task_type must be lowercase snake_case (e.g. plan, write, review, develop, research, test)' using errcode = '22023';
  end if;
  if p_priority is null or p_priority not between 1 and 5 then
    raise exception 'priority must be 1 (highest) ~ 5' using errcode = '22023';
  end if;
  if p_input is null or jsonb_typeof(p_input) <> 'object' then
    raise exception 'input must be a JSON object' using errcode = '22023';
  end if;

  -- 중복 등록 방지: 같은 idempotency_key 는 기존 작업을 돌려준다
  if p_idempotency_key is not null then
    select * into v_task from public.work_tasks where idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object('task_id', v_task.id, 'created', false, 'status', v_task.status,
                                'note', '같은 idempotency_key 로 이미 등록된 작업입니다.');
    end if;
  end if;

  if p_assign_to is not null then
    v_assignee := private.collab_agent(p_assign_to, false);
  end if;

  begin
    insert into public.work_tasks (title, task_type, status, priority, assigned_agent_id, requested_by_agent_id,
                                   created_by_actor, input, is_test, requires_approval, max_attempts,
                                   idempotency_key, parent_task_id)
    values (trim(p_title), p_task_type,
            case when v_assignee.id is null then 'queued'::public.task_status else 'assigned'::public.task_status end,
            p_priority, v_assignee.id, v_agent.id, 'agent',
            p_input || jsonb_build_object('instruction', p_instruction),
            coalesce(p_is_test, false),
            coalesce(p_requires_approval, (v_policy ->> 'default_requires_approval')::boolean, true),
            coalesce((v_policy ->> 'default_max_attempts')::smallint, 3),
            p_idempotency_key, p_parent_task_id)
    returning * into v_task;
  exception when unique_violation then
    select * into v_task from public.work_tasks where idempotency_key = p_idempotency_key;
    return jsonb_build_object('task_id', v_task.id, 'created', false, 'status', v_task.status,
                              'note', '같은 idempotency_key 로 이미 등록된 작업입니다.');
  end;

  perform private.collab_add_message(v_task.id, 'agent', v_agent.id, null, v_assignee.id, 'instruction',
                                     coalesce(nullif(trim(p_instruction), ''), trim(p_title)), null, null, 'agent_api');
  update public.ai_agents set last_heartbeat_at = now() where id = v_agent.id;
  perform private.collab_audit('collab.task_create', 'work_tasks', v_task.id::text,
    jsonb_build_object('title', v_task.title, 'assigned_to', p_assign_to, 'is_test', v_task.is_test), v_agent.id);

  return jsonb_build_object('task_id', v_task.id, 'created', true, 'status', v_task.status);
end;
$$;

-- 4-3. 내 작업함 (읽기 전용)
create or replace function public.agent_inbox(p_agent text, p_include_test boolean default true, p_limit integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
begin
  return jsonb_build_object(
    'agent', v_agent.code,
    'is_enabled', v_agent.is_enabled,
    'note', '실행하려면 agent_claim_task(agent, task_id) 로 먼저 점유하십시오. 점유 전에는 실행 기록이 생기지 않습니다.',
    -- 내가 실행할 작업: 나에게 배정 + 미배정 대기 + 내가 점유 중인 작업
    'to_execute', (
      select coalesce(jsonb_agg(x order by x.priority, x.created_at), '[]'::jsonb) from (
        select t.id, t.title, t.task_type, t.status, t.priority, t.progress_pct, t.is_test,
               t.attempt_count, t.max_attempts, t.lock_expires_at, t.created_at,
               (t.locked_by_agent_id = v_agent.id) as locked_by_me
        from public.work_tasks t
        where (p_include_test or not t.is_test)
          and (
            (t.status in ('queued') and t.assigned_agent_id is null)
            or (t.status = 'assigned' and t.assigned_agent_id = v_agent.id)
            or (t.status = 'in_progress' and t.locked_by_agent_id = v_agent.id)
          )
        order by t.priority, t.created_at
        limit v_limit
      ) x
    ),
    -- 다른 AI 의 결과 검수 대기 (자기 결과는 자기가 검수할 수 없음)
    'to_review', (
      select coalesce(jsonb_agg(x order by x.updated_at), '[]'::jsonb) from (
        select t.id, t.title, t.task_type, t.priority, t.result_summary, t.updated_at, a.code as executed_by
        from public.work_tasks t
        left join public.ai_agents a on a.id = t.assigned_agent_id
        where t.status = 'review'
          and (p_include_test or not t.is_test)
          and t.assigned_agent_id is distinct from v_agent.id
        order by t.updated_at
        limit v_limit
      ) x
    ),
    -- 나에게 온 미답변 질문
    'open_questions', (
      select coalesce(jsonb_agg(x order by x.created_at), '[]'::jsonb) from (
        select m.id as message_id, m.task_id, t.title as task_title, m.body, m.created_at,
               coalesce(fa.code, m.from_actor::text) as from_who
        from public.task_messages m
        join public.work_tasks t on t.id = m.task_id
        left join public.ai_agents fa on fa.id = m.from_agent_id
        where m.message_type = 'question'
          and m.to_agent_id = v_agent.id
          and (p_include_test or not t.is_test)
          and not exists (select 1 from public.task_messages r where r.reply_to_id = m.id)
        order by m.created_at
        limit v_limit
      ) x
    ),
    -- 내가 요청한 작업의 최근 상태 (결과 확인용)
    'my_requests', (
      select coalesce(jsonb_agg(x order by x.updated_at desc), '[]'::jsonb) from (
        select t.id, t.title, t.status, t.progress_pct, t.result_summary, t.updated_at, a.code as assigned_agent
        from public.work_tasks t
        left join public.ai_agents a on a.id = t.assigned_agent_id
        where t.requested_by_agent_id = v_agent.id
          and (p_include_test or not t.is_test)
        order by t.updated_at desc
        limit v_limit
      ) x
    )
  );
end;
$$;

-- 4-4. 작업 상세 (읽기 전용)
create or replace function public.agent_get_task(p_agent text, p_task_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_detail jsonb;
begin
  v_detail := private.collab_task_detail(p_task_id);
  if v_detail is null then
    raise exception 'task not found: %', p_task_id using errcode = 'P0002';
  end if;
  return v_detail || jsonb_build_object('viewer', v_agent.code);
end;
$$;

-- 4-5. 작업 점유 (실행 시작) — 중복 실행 방지의 핵심
create or replace function public.agent_claim_task(
  p_agent text,
  p_task_id uuid,
  p_channel text default 'supabase_mcp',
  p_executor_ref text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_policy jsonb := private.collab_policy();
  v_task public.work_tasks;
  v_run_id uuid;
  v_lease interval;
begin
  perform private.collab_expire_lease(p_task_id);

  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found then
    raise exception 'task not found: %', p_task_id using errcode = 'P0002';
  end if;

  if v_task.status = 'in_progress' then
    raise exception 'task is already being executed by another run (중복 실행 차단, 점유 만료: %)', v_task.lock_expires_at
      using errcode = '55P03';
  end if;
  if v_task.status not in ('queued', 'assigned') then
    raise exception 'task cannot be claimed in status %', v_task.status using errcode = '55000';
  end if;
  if v_task.assigned_agent_id is not null and v_task.assigned_agent_id <> v_agent.id then
    raise exception 'task is assigned to another agent' using errcode = '42501';
  end if;
  if v_task.attempt_count >= v_task.max_attempts then
    raise exception 'max attempts reached (%/%). 관리자의 재시도 승인이 필요합니다.', v_task.attempt_count, v_task.max_attempts
      using errcode = '55000';
  end if;

  v_lease := make_interval(mins => greatest(5, least(1440, coalesce((v_policy ->> 'lease_minutes')::int, 60))));

  update public.work_tasks
     set status = 'in_progress',
         assigned_agent_id = coalesce(assigned_agent_id, v_agent.id),
         locked_by_agent_id = v_agent.id,
         locked_at = now(),
         lock_expires_at = now() + v_lease,
         attempt_count = attempt_count + 1,
         started_at = coalesce(started_at, now()),
         last_error = null
   where id = p_task_id
  returning * into v_task;

  begin
    insert into public.task_runs (task_id, agent_id, attempt_no, status, channel, executor_ref)
    values (p_task_id, v_agent.id, v_task.attempt_count, 'running', left(p_channel, 50), left(p_executor_ref, 500))
    returning id into v_run_id;
  exception when unique_violation then
    raise exception 'another run is already running for this task (중복 실행 차단)' using errcode = '55P03';
  end;

  perform private.collab_add_message(p_task_id, 'system', null, null, null, 'system',
    format('%s 이(가) 실행을 시작했습니다 (시도 %s/%s, 채널: %s).', v_agent.name, v_task.attempt_count,
           v_task.max_attempts, coalesce(p_channel, '-')), null, v_run_id, p_channel);
  update public.ai_agents set status = 'busy', last_heartbeat_at = now() where id = v_agent.id;
  perform private.collab_audit('collab.task_claim', 'work_tasks', p_task_id::text,
    jsonb_build_object('run_id', v_run_id, 'attempt', v_task.attempt_count, 'channel', p_channel, 'executor_ref', p_executor_ref),
    v_agent.id);

  return jsonb_build_object('run_id', v_run_id, 'task_id', p_task_id, 'attempt_no', v_task.attempt_count,
                            'max_attempts', v_task.max_attempts, 'lock_expires_at', v_task.lock_expires_at,
                            'task', private.collab_task_detail(p_task_id));
end;
$$;

-- 4-6. 진행률 보고 (점유 시간 연장 포함)
create or replace function public.agent_update_progress(p_agent text, p_run_id uuid, p_progress integer, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_run public.task_runs := private.collab_active_run(v_agent.id, p_run_id);
  v_lease interval := make_interval(mins => greatest(5, least(1440, coalesce((private.collab_policy() ->> 'lease_minutes')::int, 60))));
  v_task public.work_tasks;
begin
  if p_progress is null or p_progress not between 0 and 99 then
    raise exception 'progress must be 0~99 while running (완료는 agent_submit_result 로 보고)' using errcode = '22023';
  end if;
  update public.work_tasks
     set progress_pct = p_progress, lock_expires_at = now() + v_lease
   where id = v_run.task_id
  returning * into v_task;
  if p_note is not null and length(trim(p_note)) > 0 then
    perform private.collab_add_message(v_run.task_id, 'agent', v_agent.id, null, null, 'note', p_note, null, p_run_id, v_run.channel);
  end if;
  update public.ai_agents set last_heartbeat_at = now() where id = v_agent.id;
  return jsonb_build_object('task_id', v_task.id, 'progress_pct', v_task.progress_pct, 'lock_expires_at', v_task.lock_expires_at);
end;
$$;

-- 4-7. 결과 제출
--   p_next: 'review'(다른 AI 검수 요청, 기본) | 'awaiting_approval'(관리자 승인 요청) | 'done'(승인 불필요 작업만)
create or replace function public.agent_submit_result(
  p_agent text,
  p_run_id uuid,
  p_summary text,
  p_output jsonb default '{}'::jsonb,
  p_next text default 'review'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_run public.task_runs := private.collab_active_run(v_agent.id, p_run_id);
  v_task public.work_tasks;
  v_msg uuid;
begin
  if p_summary is null or length(trim(p_summary)) = 0 then
    raise exception 'summary is required' using errcode = '22023';
  end if;
  if p_output is null or jsonb_typeof(p_output) <> 'object' then
    raise exception 'output must be a JSON object (예: {"artifacts":[{"type":"commit","ref":"..."}]})' using errcode = '22023';
  end if;
  if p_next not in ('review', 'awaiting_approval', 'done') then
    raise exception 'p_next must be review | awaiting_approval | done' using errcode = '22023';
  end if;
  select * into v_task from public.work_tasks where id = v_run.task_id;
  if p_next = 'done' and v_task.requires_approval then
    raise exception 'this task requires admin approval: use p_next = awaiting_approval (or review)' using errcode = '22023';
  end if;

  update public.task_runs
     set status = 'succeeded', finished_at = now(),
         duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int,
         output_summary = left(p_summary, 2000)
   where id = p_run_id;

  update public.work_tasks
     set status = p_next::public.task_status,
         output = p_output,
         result_summary = left(p_summary, 4000),
         progress_pct = 100,
         locked_by_agent_id = null, locked_at = null, lock_expires_at = null,
         completed_at = case when p_next = 'done' then now() else completed_at end
   where id = v_task.id
  returning * into v_task;

  v_msg := private.collab_add_message(v_task.id, 'agent', v_agent.id, null, v_task.requested_by_agent_id, 'result',
                                      p_summary, null, p_run_id, v_run.channel);

  if p_next = 'awaiting_approval' and not exists (
    select 1 from public.approvals where task_id = v_task.id and status = 'pending'
  ) then
    insert into public.approvals (task_id, status, requested_by_actor) values (v_task.id, 'pending', 'agent');
  end if;

  update public.ai_agents
     set status = case when exists (select 1 from public.work_tasks where locked_by_agent_id = v_agent.id and status = 'in_progress')
                       then 'busy' else 'idle' end,
         last_heartbeat_at = now()
   where id = v_agent.id;

  perform private.collab_audit('collab.result_submit', 'work_tasks', v_task.id::text,
    jsonb_build_object('run_id', p_run_id, 'next_status', p_next), v_agent.id);

  return jsonb_build_object('task_id', v_task.id, 'status', v_task.status, 'message_id', v_msg);
end;
$$;

-- 4-8. 실행 실패 보고 (재시도 가능 여부 포함)
create or replace function public.agent_fail_run(
  p_agent text,
  p_run_id uuid,
  p_error_code text,
  p_error_message text,
  p_retryable boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_run public.task_runs := private.collab_active_run(v_agent.id, p_run_id);
  v_task public.work_tasks;
  v_next public.task_status;
begin
  select * into v_task from public.work_tasks where id = v_run.task_id;
  v_next := case when coalesce(p_retryable, false) and v_task.attempt_count < v_task.max_attempts
                 then 'assigned'::public.task_status else 'failed'::public.task_status end;

  update public.task_runs
     set status = 'failed', finished_at = now(),
         duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int,
         error_code = left(coalesce(p_error_code, 'ERROR'), 100),
         error_message = left(coalesce(p_error_message, ''), 4000)
   where id = p_run_id;

  update public.work_tasks
     set status = v_next,
         locked_by_agent_id = null, locked_at = null, lock_expires_at = null,
         last_error = left(coalesce(p_error_code, 'ERROR') || ': ' || coalesce(p_error_message, ''), 4000)
   where id = v_task.id
  returning * into v_task;

  perform private.collab_add_message(v_task.id, 'system', null, null, null, 'system',
    format('%s 실행 실패 [%s] %s — %s', v_agent.name, coalesce(p_error_code, 'ERROR'), coalesce(p_error_message, ''),
           case when v_next = 'assigned' then format('재시도 가능 (%s/%s)', v_task.attempt_count, v_task.max_attempts)
                else '최종 실패: 관리자 확인 필요' end),
    null, p_run_id, v_run.channel);
  update public.ai_agents set status = 'idle', last_heartbeat_at = now() where id = v_agent.id;
  perform private.collab_audit('collab.run_fail', 'task_runs', p_run_id::text,
    jsonb_build_object('task_id', v_task.id, 'error_code', p_error_code, 'retryable', p_retryable, 'next_status', v_next),
    v_agent.id);

  return jsonb_build_object('task_id', v_task.id, 'status', v_task.status,
                            'attempts_left', greatest(v_task.max_attempts - v_task.attempt_count, 0));
end;
$$;

-- 4-9. 메시지 (추가 지시 / 질문 / 답변 / 의견 / 메모)
create or replace function public.agent_post_message(
  p_agent text,
  p_task_id uuid,
  p_type text,
  p_body text,
  p_to_agent text default null,
  p_reply_to uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_to public.ai_agents;
  v_id uuid;
begin
  if p_type not in ('instruction', 'feedback', 'question', 'answer', 'note') then
    raise exception 'type must be instruction | feedback | question | answer | note' using errcode = '22023';
  end if;
  if not exists (select 1 from public.work_tasks where id = p_task_id) then
    raise exception 'task not found: %', p_task_id using errcode = 'P0002';
  end if;
  if p_type = 'answer' and (p_reply_to is null or not exists (
      select 1 from public.task_messages where id = p_reply_to and message_type = 'question')) then
    raise exception 'answer requires p_reply_to = question message id' using errcode = '22023';
  end if;
  if p_to_agent is not null then
    v_to := private.collab_agent(p_to_agent, false);
  end if;
  v_id := private.collab_add_message(p_task_id, 'agent', v_agent.id, null, v_to.id, p_type, p_body, p_reply_to, null, 'agent_api');
  update public.ai_agents set last_heartbeat_at = now() where id = v_agent.id;
  perform private.collab_audit('collab.message', 'task_messages', v_id::text,
    jsonb_build_object('task_id', p_task_id, 'type', p_type, 'to', p_to_agent), v_agent.id);
  return jsonb_build_object('message_id', v_id);
end;
$$;

-- 4-10. 다른 AI 결과 검수 (자기 결과 검수 금지)
create or replace function public.agent_submit_review(
  p_agent text,
  p_task_id uuid,
  p_score numeric,
  p_passed boolean,
  p_comment text,
  p_criteria jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_task public.work_tasks;
  v_review_id uuid;
  v_next public.task_status;
  v_platform uuid;
begin
  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found then
    raise exception 'task not found: %', p_task_id using errcode = 'P0002';
  end if;
  if v_task.status <> 'review' then
    raise exception 'task is not waiting for review (status: %)', v_task.status using errcode = '55000';
  end if;
  if v_task.assigned_agent_id = v_agent.id then
    raise exception 'self review is not allowed (결과를 만든 에이전트는 검수할 수 없습니다)' using errcode = '42501';
  end if;
  if p_score is null or p_score < 0 or p_score > 100 then
    raise exception 'score must be 0~100' using errcode = '22023';
  end if;
  if p_passed is null or p_comment is null or length(trim(p_comment)) = 0 then
    raise exception 'passed and comment are required' using errcode = '22023';
  end if;
  if p_criteria is null or jsonb_typeof(p_criteria) <> 'object' then
    raise exception 'criteria must be a JSON object' using errcode = '22023';
  end if;

  select platform_id into v_platform from public.ai_agents where id = v_task.assigned_agent_id;
  insert into public.quality_reviews (task_id, reviewer_type, reviewer_agent_id, platform_id, total_score, passed,
                                      criteria_scores, comment)
  values (p_task_id, 'agent', v_agent.id, v_platform, p_score, p_passed, p_criteria, p_comment)
  returning id into v_review_id;

  if p_passed then
    v_next := case when v_task.requires_approval then 'awaiting_approval'::public.task_status else 'done'::public.task_status end;
  elsif v_task.attempt_count < v_task.max_attempts then
    v_next := 'assigned';  -- 재작업: 원래 담당 AI 에게 되돌림
  else
    v_next := 'on_hold';   -- 시도 횟수 소진: 관리자 판단 필요 (AI 간 무한 반복 방지)
  end if;

  update public.work_tasks
     set status = v_next,
         progress_pct = case when v_next = 'assigned' then 0 else progress_pct end,
         completed_at = case when v_next = 'done' then now() else completed_at end,
         hold_reason = case when v_next = 'on_hold' then '검수 불합격 + 시도 횟수 소진: 관리자 판단 필요' else hold_reason end,
         status_before_hold = case when v_next = 'on_hold' then 'assigned'::public.task_status else status_before_hold end
   where id = p_task_id
  returning * into v_task;

  if v_next = 'awaiting_approval' and not exists (select 1 from public.approvals where task_id = p_task_id and status = 'pending') then
    insert into public.approvals (task_id, status, requested_by_actor) values (p_task_id, 'pending', 'agent');
  end if;

  perform private.collab_add_message(p_task_id, 'agent', v_agent.id, null, v_task.assigned_agent_id, 'feedback',
    format('[검수 %s · %s점] %s', case when p_passed then '통과' else '불합격' end, p_score, p_comment),
    null, null, 'agent_api');
  update public.ai_agents set last_heartbeat_at = now() where id = v_agent.id;
  perform private.collab_audit('collab.review_submit', 'quality_reviews', v_review_id::text,
    jsonb_build_object('task_id', p_task_id, 'score', p_score, 'passed', p_passed, 'next_status', v_next), v_agent.id);

  return jsonb_build_object('review_id', v_review_id, 'task_id', p_task_id, 'status', v_task.status);
end;
$$;

-- 4-11. 실행 비용 기록 (실제 유료 API 호출 시 기록. Phase 2-A 에서는 수동/0원 기록만)
create or replace function public.agent_record_usage(
  p_agent text,
  p_run_id uuid,
  p_platform_code text,
  p_model_code text default null,
  p_input_units numeric default 0,
  p_output_units numeric default 0,
  p_unit text default 'tokens',
  p_cost_usd numeric default 0,
  p_cost_krw numeric default 0,
  p_is_estimated boolean default true,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents := private.collab_agent(p_agent, true);
  v_run public.task_runs;
  v_platform uuid;
  v_model uuid;
  v_id uuid;
begin
  select * into v_run from public.task_runs where id = p_run_id;
  if not found then
    raise exception 'run not found: %', p_run_id using errcode = 'P0002';
  end if;
  if v_run.agent_id is distinct from v_agent.id then
    raise exception 'run belongs to another agent' using errcode = '42501';
  end if;
  select id into v_platform from public.ai_platforms where code = p_platform_code;
  if v_platform is null then
    raise exception 'unknown platform: %', p_platform_code using errcode = 'P0002';
  end if;
  if p_model_code is not null then
    select id into v_model from public.ai_models where platform_id = v_platform and model_code = p_model_code;
  end if;
  if coalesce(p_input_units, 0) < 0 or coalesce(p_output_units, 0) < 0 or coalesce(p_cost_usd, 0) < 0 or coalesce(p_cost_krw, 0) < 0 then
    raise exception 'usage and cost must be >= 0' using errcode = '22023';
  end if;

  insert into public.api_usage (platform_id, model_id, agent_id, task_run_id, request_count, input_units, output_units,
                                unit, cost_usd, cost_krw, is_estimated, meta)
  values (v_platform, v_model, v_agent.id, p_run_id, 1, coalesce(p_input_units, 0), coalesce(p_output_units, 0),
          coalesce(p_unit, 'tokens'), coalesce(p_cost_usd, 0), coalesce(p_cost_krw, 0), coalesce(p_is_estimated, true),
          jsonb_build_object('model_code', p_model_code, 'note', p_note, 'channel', v_run.channel))
  returning id into v_id;

  perform private.collab_audit('collab.usage_record', 'api_usage', v_id::text,
    jsonb_build_object('run_id', p_run_id, 'platform', p_platform_code, 'cost_krw', p_cost_krw, 'cost_usd', p_cost_usd), v_agent.id);
  return jsonb_build_object('usage_id', v_id);
end;
$$;

-- =====================================================================
-- 5. 관리자 화면 함수 (authenticated 전용, 함수 내부에서 역할 검사 + 감사 로그)
-- =====================================================================
create or replace function private.collab_require(p_role public.admin_role)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if not private.has_min_role(p_role) then
    raise exception 'insufficient role (required: %)', p_role using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

-- 5-1. 작업 등록 (editor 이상)
create or replace function public.collab_create_task(
  p_title text,
  p_task_type text,
  p_instruction text,
  p_assign_to text default null,
  p_priority integer default 3,
  p_is_test boolean default false,
  p_requires_approval boolean default true,
  p_max_attempts integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  v_policy jsonb := private.collab_policy();
  v_assignee public.ai_agents;
  v_task public.work_tasks;
begin
  if p_title is null or length(trim(p_title)) = 0 or length(p_title) > 300 then
    raise exception 'title is required (max 300 chars)' using errcode = '22023';
  end if;
  if p_task_type is null or p_task_type !~ '^[a-z][a-z0-9_]{1,40}$' then
    raise exception 'task_type must be lowercase snake_case' using errcode = '22023';
  end if;
  if p_instruction is null or length(trim(p_instruction)) = 0 then
    raise exception 'instruction is required' using errcode = '22023';
  end if;
  if p_priority is null or p_priority not between 1 and 5 then
    raise exception 'priority must be 1~5' using errcode = '22023';
  end if;
  if p_max_attempts is not null and p_max_attempts not between 1 and 10 then
    raise exception 'max_attempts must be 1~10' using errcode = '22023';
  end if;
  if p_assign_to is not null then
    v_assignee := private.collab_agent(p_assign_to, false);
  end if;

  insert into public.work_tasks (title, task_type, status, priority, assigned_agent_id, created_by, created_by_actor,
                                 input, is_test, requires_approval, max_attempts)
  values (trim(p_title), p_task_type,
          case when v_assignee.id is null then 'queued'::public.task_status else 'assigned'::public.task_status end,
          p_priority, v_assignee.id, v_uid, 'user',
          jsonb_build_object('instruction', p_instruction),
          coalesce(p_is_test, false), coalesce(p_requires_approval, true),
          coalesce(p_max_attempts, (v_policy ->> 'default_max_attempts')::int, 3))
  returning * into v_task;

  perform private.collab_add_message(v_task.id, 'user', null, v_uid, v_assignee.id, 'instruction', p_instruction,
                                     null, null, 'admin_ui');
  perform private.collab_audit('collab.task_create', 'work_tasks', v_task.id::text,
    jsonb_build_object('title', v_task.title, 'assigned_to', p_assign_to, 'is_test', v_task.is_test));
  return jsonb_build_object('task_id', v_task.id, 'status', v_task.status);
end;
$$;

-- 5-2. 담당 AI / 우선순위 변경 (editor 이상, 실행 중에는 담당 변경 불가)
create or replace function public.collab_update_task(
  p_task_id uuid,
  p_priority integer default null,
  p_assign_to text default null,
  p_unassign boolean default false,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  v_task public.work_tasks;
  v_assignee public.ai_agents;
  v_changes text[] := '{}';
begin
  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  if v_task.status in ('done', 'cancelled') then
    raise exception 'finished task cannot be changed' using errcode = '55000';
  end if;
  if p_priority is not null then
    if p_priority not between 1 and 5 then
      raise exception 'priority must be 1~5' using errcode = '22023';
    end if;
    if p_priority <> v_task.priority then
      v_changes := v_changes || format('우선순위 %s→%s', v_task.priority, p_priority);
      v_task.priority := p_priority;
    end if;
  end if;
  if p_assign_to is not null or p_unassign then
    if v_task.status = 'in_progress' then
      raise exception 'cannot reassign while running (실행 중에는 담당을 바꿀 수 없습니다)' using errcode = '55000';
    end if;
    if p_unassign then
      v_task.assigned_agent_id := null;
      v_changes := v_changes || '담당 해제'::text;
    else
      v_assignee := private.collab_agent(p_assign_to, false);
      v_task.assigned_agent_id := v_assignee.id;
      v_changes := v_changes || format('담당 → %s', v_assignee.name);
    end if;
    if v_task.status in ('queued', 'assigned') then
      v_task.status := case when v_task.assigned_agent_id is null then 'queued'::public.task_status
                            else 'assigned'::public.task_status end;
    end if;
  end if;
  if cardinality(v_changes) = 0 then
    return jsonb_build_object('task_id', p_task_id, 'changed', false);
  end if;

  update public.work_tasks
     set priority = v_task.priority, assigned_agent_id = v_task.assigned_agent_id, status = v_task.status
   where id = p_task_id;
  perform private.collab_add_message(p_task_id, 'user', null, v_uid, null, 'system',
    '관리자 변경: ' || array_to_string(v_changes, ', ') || coalesce(' — ' || nullif(trim(p_reason), ''), ''),
    null, null, 'admin_ui');
  perform private.collab_audit('collab.task_update', 'work_tasks', p_task_id::text,
    jsonb_build_object('changes', v_changes, 'reason', p_reason));
  return jsonb_build_object('task_id', p_task_id, 'changed', true, 'status', v_task.status);
end;
$$;

-- 5-3. 관리자 메시지 (추가 지시 / 의견 / 답변 / 메모) — editor 이상
create or replace function public.collab_post_message(
  p_task_id uuid,
  p_type text,
  p_body text,
  p_to_agent text default null,
  p_reply_to uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('editor');
  v_to public.ai_agents;
  v_id uuid;
begin
  if p_type not in ('instruction', 'feedback', 'answer', 'note') then
    raise exception 'type must be instruction | feedback | answer | note' using errcode = '22023';
  end if;
  if not exists (select 1 from public.work_tasks where id = p_task_id) then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  if p_type = 'answer' and (p_reply_to is null or not exists (
      select 1 from public.task_messages where id = p_reply_to and message_type = 'question')) then
    raise exception 'answer requires a question message id' using errcode = '22023';
  end if;
  if p_to_agent is not null then
    v_to := private.collab_agent(p_to_agent, false);
  end if;
  v_id := private.collab_add_message(p_task_id, 'user', null, v_uid, v_to.id, p_type, p_body, p_reply_to, null, 'admin_ui');
  perform private.collab_audit('collab.message', 'task_messages', v_id::text,
    jsonb_build_object('task_id', p_task_id, 'type', p_type, 'to', p_to_agent));
  return jsonb_build_object('message_id', v_id);
end;
$$;

-- 5-4. 관리자 승인 결정 (admin 이상)
--   approved → done / changes_requested → 담당 AI 재작업 / rejected → cancelled
create or replace function public.collab_decide_approval(
  p_task_id uuid,
  p_decision text,
  p_comment text default null,
  p_rating integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  v_task public.work_tasks;
  v_next public.task_status;
  v_updated integer;
begin
  if p_decision not in ('approved', 'changes_requested', 'rejected') then
    raise exception 'decision must be approved | changes_requested | rejected' using errcode = '22023';
  end if;
  if p_rating is not null and p_rating not between 1 and 5 then
    raise exception 'rating must be 1~5' using errcode = '22023';
  end if;
  if p_decision <> 'approved' and (p_comment is null or length(trim(p_comment)) = 0) then
    raise exception 'comment is required for changes_requested / rejected' using errcode = '22023';
  end if;
  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  if v_task.status <> 'awaiting_approval' then
    raise exception 'task is not awaiting approval (status: %)', v_task.status using errcode = '55000';
  end if;

  update public.approvals
     set status = p_decision::public.approval_status, decided_by = v_uid, decided_at = now(),
         rating = p_rating, comment = p_comment
   where task_id = p_task_id and status = 'pending';
  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    insert into public.approvals (task_id, status, requested_by_actor, decided_by, decided_at, rating, comment)
    values (p_task_id, p_decision::public.approval_status, 'user', v_uid, now(), p_rating, p_comment);
  end if;

  v_next := case p_decision
              when 'approved' then 'done'::public.task_status
              when 'rejected' then 'cancelled'::public.task_status
              else case when v_task.assigned_agent_id is null then 'queued'::public.task_status
                        else 'assigned'::public.task_status end
            end;

  update public.work_tasks
     set status = v_next,
         completed_at = case when v_next = 'done' then now() else completed_at end,
         progress_pct = case when v_next = 'done' then 100 when p_decision = 'changes_requested' then 0 else progress_pct end,
         -- 관리자가 재작업을 명시적으로 요청한 경우 시도 횟수 1회 추가 허용
         max_attempts = case when p_decision = 'changes_requested' and attempt_count >= max_attempts
                             then attempt_count + 1 else max_attempts end
   where id = p_task_id;

  perform private.collab_add_message(p_task_id, 'user', null, v_uid, v_task.assigned_agent_id,
    case when p_decision = 'approved' then 'system' else 'feedback' end,
    format('관리자 %s%s%s',
           case p_decision when 'approved' then '승인' when 'rejected' then '반려(취소)' else '수정 요청' end,
           case when p_rating is not null then format(' · 평가 %s/5', p_rating) else '' end,
           coalesce(' — ' || nullif(trim(p_comment), ''), '')),
    null, null, 'admin_ui');
  perform private.collab_audit('collab.approval_decide', 'work_tasks', p_task_id::text,
    jsonb_build_object('decision', p_decision, 'rating', p_rating, 'next_status', v_next));
  return jsonb_build_object('task_id', p_task_id, 'status', v_next);
end;
$$;

-- 5-5. 보류 / 재개 (admin 이상). 실행 중 보류 시 실행 기록은 cancelled 로 종료
create or replace function public.collab_set_hold(p_task_id uuid, p_hold boolean, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  v_task public.work_tasks;
  v_next public.task_status;
begin
  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;

  if p_hold then
    if v_task.status in ('done', 'cancelled', 'on_hold') then
      raise exception 'task cannot be held in status %', v_task.status using errcode = '55000';
    end if;
    if p_reason is null or length(trim(p_reason)) = 0 then
      raise exception 'hold reason is required' using errcode = '22023';
    end if;
    update public.task_runs
       set status = 'cancelled', finished_at = now(),
           duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int,
           error_code = 'HELD_BY_ADMIN', error_message = '관리자가 보류하여 실행을 중단함'
     where task_id = p_task_id and status = 'running';
    update public.work_tasks
       set status_before_hold = case when status = 'in_progress' then
                                  case when assigned_agent_id is null then 'queued'::public.task_status else 'assigned'::public.task_status end
                                else status end,
           status = 'on_hold', hold_reason = p_reason,
           locked_by_agent_id = null, locked_at = null, lock_expires_at = null
     where id = p_task_id;
    v_next := 'on_hold';
  else
    if v_task.status <> 'on_hold' then
      raise exception 'task is not on hold' using errcode = '55000';
    end if;
    v_next := coalesce(v_task.status_before_hold,
                       case when v_task.assigned_agent_id is null then 'queued'::public.task_status else 'assigned'::public.task_status end);
    if v_next in ('in_progress') then
      v_next := case when v_task.assigned_agent_id is null then 'queued'::public.task_status else 'assigned'::public.task_status end;
    end if;
    -- 시도 횟수 소진으로 보류된 작업을 관리자가 재개하면 1회 추가 허용
    update public.work_tasks
       set status = v_next, hold_reason = null, status_before_hold = null,
           max_attempts = case when v_next in ('queued', 'assigned') and attempt_count >= max_attempts
                               then attempt_count + 1 else max_attempts end
     where id = p_task_id;
  end if;

  perform private.collab_add_message(p_task_id, 'user', null, v_uid, null, 'system',
    case when p_hold then '관리자 보류: ' || p_reason else '관리자 보류 해제' || coalesce(' — ' || nullif(trim(p_reason), ''), '') end,
    null, null, 'admin_ui');
  perform private.collab_audit(case when p_hold then 'collab.hold' else 'collab.resume' end, 'work_tasks', p_task_id::text,
    jsonb_build_object('reason', p_reason, 'next_status', v_next));
  return jsonb_build_object('task_id', p_task_id, 'status', v_next);
end;
$$;

-- 5-6. 실패/취소 작업 재시도 (admin 이상)
create or replace function public.collab_retry_task(p_task_id uuid, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  v_task public.work_tasks;
  v_next public.task_status;
begin
  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  if v_task.status not in ('failed', 'cancelled') then
    raise exception 'only failed or cancelled tasks can be retried (status: %)', v_task.status using errcode = '55000';
  end if;
  v_next := case when v_task.assigned_agent_id is null then 'queued'::public.task_status else 'assigned'::public.task_status end;
  update public.work_tasks
     set status = v_next, last_error = null, completed_at = null, progress_pct = 0,
         max_attempts = case when attempt_count >= max_attempts then attempt_count + 1 else max_attempts end
   where id = p_task_id;
  perform private.collab_add_message(p_task_id, 'user', null, v_uid, v_task.assigned_agent_id, 'system',
    '관리자 재시도 승인' || coalesce(' — ' || nullif(trim(p_reason), ''), ''), null, null, 'admin_ui');
  perform private.collab_audit('collab.retry', 'work_tasks', p_task_id::text, jsonb_build_object('reason', p_reason));
  return jsonb_build_object('task_id', p_task_id, 'status', v_next);
end;
$$;

-- 5-7. 작업 취소 (admin 이상)
create or replace function public.collab_cancel_task(p_task_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  v_task public.work_tasks;
begin
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'reason is required' using errcode = '22023';
  end if;
  select * into v_task from public.work_tasks where id = p_task_id for update;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  if v_task.status in ('done', 'cancelled') then
    raise exception 'task already finished' using errcode = '55000';
  end if;
  update public.task_runs
     set status = 'cancelled', finished_at = now(),
         duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int,
         error_code = 'CANCELLED_BY_ADMIN', error_message = p_reason
   where task_id = p_task_id and status = 'running';
  update public.approvals set status = 'rejected', decided_by = v_uid, decided_at = now(), comment = '작업 취소: ' || p_reason
   where task_id = p_task_id and status = 'pending';
  update public.work_tasks
     set status = 'cancelled', locked_by_agent_id = null, locked_at = null, lock_expires_at = null
   where id = p_task_id;
  perform private.collab_add_message(p_task_id, 'user', null, v_uid, null, 'system', '관리자 취소: ' || p_reason,
                                     null, null, 'admin_ui');
  perform private.collab_audit('collab.cancel', 'work_tasks', p_task_id::text, jsonb_build_object('reason', p_reason));
  return jsonb_build_object('task_id', p_task_id, 'status', 'cancelled');
end;
$$;

-- 5-8. 에이전트 협업 참여 허용 ON/OFF (admin 이상)
--   참여 허용은 "실행 권한"일 뿐이며, 실제 실행 여부는 heartbeat / 실행 기록으로만 판단한다.
create or replace function public.collab_set_agent_enabled(p_agent text, p_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  v_agent public.ai_agents := private.collab_agent(p_agent, false);
begin
  if p_enabled is null then
    raise exception 'p_enabled is required' using errcode = '22023';
  end if;
  update public.ai_agents
     set is_enabled = p_enabled,
         status = case when p_enabled then status else 'offline' end
   where id = v_agent.id;
  perform private.collab_audit('collab.agent_enable', 'ai_agents', v_agent.id::text,
    jsonb_build_object('agent', p_agent, 'enabled', p_enabled));
  return jsonb_build_object('agent', p_agent, 'is_enabled', p_enabled, 'by', v_uid);
end;
$$;

-- =====================================================================
-- 6. 조회 함수 (security invoker → RLS 적용, 승인된 관리자만)
-- =====================================================================
create or replace function public.collab_list_tasks(
  p_include_test boolean default true,
  p_status text[] default null,
  p_agent text default null,
  p_search text default null,
  p_limit integer default 200
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if not (select private.is_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(x order by x.sort_rank, x.priority, x.created_at desc), '[]'::jsonb)
    from (
      select t.id, t.title, t.task_type, t.status, t.priority, t.progress_pct, t.is_test, t.requires_approval,
             aa.code as assigned_agent, aa.name as assigned_agent_name,
             ra.code as requested_by_agent, t.created_by_actor,
             t.created_at, t.updated_at, t.started_at, t.completed_at,
             t.attempt_count, t.max_attempts, t.lock_expires_at, t.last_error,
             (select count(*) from public.task_runs r where r.task_id = t.id) as run_count,
             (select jsonb_build_object('status', r.status, 'started_at', r.started_at, 'finished_at', r.finished_at,
                                        'agent', ag.code, 'channel', r.channel)
                from public.task_runs r left join public.ai_agents ag on ag.id = r.agent_id
               where r.task_id = t.id order by r.started_at desc limit 1) as latest_run,
             (select count(*) from public.task_messages m where m.task_id = t.id) as message_count,
             (select count(*) from public.task_messages m
               where m.task_id = t.id and m.message_type = 'question'
                 and not exists (select 1 from public.task_messages r where r.reply_to_id = m.id)) as open_questions,
             (select coalesce(sum(u.cost_krw), 0) from public.api_usage u
                join public.task_runs r on r.id = u.task_run_id where r.task_id = t.id) as cost_krw,
             case t.status when 'awaiting_approval' then 0 when 'in_progress' then 1 when 'review' then 2
                           when 'assigned' then 3 when 'queued' then 4 when 'on_hold' then 5 when 'failed' then 6
                           else 7 end as sort_rank
      from public.work_tasks t
      left join public.ai_agents aa on aa.id = t.assigned_agent_id
      left join public.ai_agents ra on ra.id = t.requested_by_agent_id
      where (p_include_test or not t.is_test)
        and (p_status is null or t.status::text = any (p_status))
        and (p_agent is null or aa.code = p_agent)
        and (p_search is null or t.title ilike '%' || p_search || '%')
      order by sort_rank, t.priority, t.created_at desc
      limit least(greatest(coalesce(p_limit, 200), 1), 500)
    ) x
  );
end;
$$;

create or replace function public.collab_summary(p_include_test boolean default false)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if not (select private.is_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'by_status', (
      select jsonb_object_agg(s.status, coalesce(c.n, 0))
      from unnest(enum_range(null::public.task_status)) as s(status)
      left join (
        select status, count(*) as n from public.work_tasks
        where p_include_test or not is_test group by status
      ) c on c.status = s.status
    ),
    'agents', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'code', a.code, 'name', a.name, 'platform', p.name, 'is_enabled', a.is_enabled, 'status', a.status,
        'last_heartbeat_at', a.last_heartbeat_at,
        'assigned_open', (select count(*) from public.work_tasks w where w.assigned_agent_id = a.id
                            and w.status in ('assigned', 'in_progress', 'review', 'awaiting_approval', 'on_hold')
                            and (p_include_test or not w.is_test)),
        'running', (select count(*) from public.work_tasks w where w.locked_by_agent_id = a.id and w.status = 'in_progress'
                      and (p_include_test or not w.is_test)),
        'done', (select count(*) from public.work_tasks w where w.assigned_agent_id = a.id and w.status = 'done'
                   and (p_include_test or not w.is_test)),
        'failed', (select count(*) from public.work_tasks w where w.assigned_agent_id = a.id and w.status = 'failed'
                     and (p_include_test or not w.is_test)),
        'runs_total', (select count(*) from public.task_runs r join public.work_tasks w on w.id = r.task_id
                        where r.agent_id = a.id and (p_include_test or not w.is_test))
      ) order by a.name), '[]'::jsonb)
      from public.ai_agents a left join public.ai_platforms p on p.id = a.platform_id
    ),
    'pending_approvals', (
      select count(*) from public.work_tasks where status = 'awaiting_approval' and (p_include_test or not is_test)
    ),
    'open_questions', (
      select count(*) from public.task_messages m join public.work_tasks t on t.id = m.task_id
      where m.message_type = 'question' and (p_include_test or not t.is_test)
        and not exists (select 1 from public.task_messages r where r.reply_to_id = m.id)
    ),
    'cost_krw', (
      select coalesce(sum(u.cost_krw), 0) from public.api_usage u
      join public.task_runs r on r.id = u.task_run_id join public.work_tasks t on t.id = r.task_id
      where p_include_test or not t.is_test
    ),
    'runs_7d', (
      select jsonb_build_object(
        'total', count(*),
        'succeeded', count(*) filter (where r.status = 'succeeded'),
        'failed', count(*) filter (where r.status = 'failed'),
        'timeout', count(*) filter (where r.status = 'timeout'),
        'cancelled', count(*) filter (where r.status = 'cancelled'),
        'running', count(*) filter (where r.status = 'running'))
      from public.task_runs r join public.work_tasks t on t.id = r.task_id
      where r.started_at >= now() - interval '7 days' and (p_include_test or not t.is_test)
    ),
    'recent_runs', (
      select coalesce(jsonb_agg(x order by x.started_at desc), '[]'::jsonb) from (
        select r.id, r.task_id, t.title as task_title, t.is_test, r.status, r.attempt_no, ag.code as agent,
               ag.name as agent_name, r.channel, r.started_at, r.finished_at, r.duration_ms, r.error_code, r.error_message
        from public.task_runs r
        join public.work_tasks t on t.id = r.task_id
        left join public.ai_agents ag on ag.id = r.agent_id
        where p_include_test or not t.is_test
        order by r.started_at desc
        limit 12
      ) x
    )
  );
end;
$$;

create or replace function public.collab_get_task(p_task_id uuid)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v jsonb;
begin
  if not (select private.is_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  v := private.collab_task_detail(p_task_id);
  if v is null then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  return v;
end;
$$;

-- =====================================================================
-- 7. 함수 실행 권한 (최소 권한)
--   * agent_*  : service_role 만 (브라우저 anon/authenticated 호출 불가).
--                Supabase 커넥터(MCP)는 postgres(소유자) 권한으로 실행되므로 별도 GRANT 없이 호출 가능.
--   * collab_* : authenticated (함수 내부에서 승인된 관리자·역할 재검사)
-- =====================================================================
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname, n.nspname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'public' and (p.proname like 'agent\_%' or p.proname like 'collab\_%'))
       or (n.nspname = 'private' and p.proname like 'collab\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.nspname = 'public' and f.proname like 'agent\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    elsif f.nspname = 'public' and f.proname like 'collab\_%' then
      execute format('grant execute on function %s to authenticated', f.sig);
    elsif f.nspname = 'private' and f.proname = 'collab_task_detail' then
      -- invoker 함수: 호출자의 RLS 가 적용됨 (collab_get_task 에서 사용)
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
  end loop;
end;
$$;

-- =====================================================================
-- 8. 협업 데이터 직접 쓰기 차단 (모든 등록·수정은 감사 로그가 남는 함수로만)
--    조회(select) 정책은 그대로 유지
-- =====================================================================
drop policy if exists work_tasks_insert on public.work_tasks;
drop policy if exists work_tasks_update on public.work_tasks;
drop policy if exists task_messages_insert on public.task_messages;
drop policy if exists task_messages_update on public.task_messages;
drop policy if exists approvals_insert on public.approvals;
drop policy if exists approvals_update on public.approvals;
revoke insert, update, delete on public.work_tasks, public.task_messages, public.approvals from authenticated;

-- =====================================================================
-- 9. 보안 점검 반영 (Security Advisor)
-- =====================================================================
-- 9-1. roles: 역할 정의(코드·이름·rank)는 민감정보가 아니므로 로그인 사용자 모두 조회 허용
--      → get_my_admin_profile 을 invoker 로 바꿔도 비활성 계정이 자기 상태를 확인할 수 있게 함
drop policy if exists roles_select on public.roles;
create policy roles_select on public.roles for select to authenticated using (true);

-- 9-2. get_my_admin_profile: definer → invoker (본인 행 조회는 RLS admin_users_select 로 충분)
create or replace function public.get_my_admin_profile()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'user_id', a.user_id,
    'email', a.email,
    'display_name', a.display_name,
    'role', a.role,
    'role_name_ko', r.name_ko,
    'role_rank', r.rank,
    'is_active', a.is_active
  )
  from public.admin_users a
  join public.roles r on r.code = a.role
  where a.user_id = (select auth.uid());
$$;
revoke all on function public.get_my_admin_profile() from public, anon;
grant execute on function public.get_my_admin_profile() to authenticated;

-- 9-3. update_setting: definer 유지 (system_settings 는 브라우저 쓰기 권한이 없고, 함수 내부에서
--      auth.uid() + 설정별 min_role 재검사 + 낙관적 잠금 + 이력/감사 기록).
--      추가: 설정별 값 검증(범위·허용값)으로 잘못된 값 저장을 차단
create or replace function private.validate_setting(p_key text, p_value jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  k text;
  v jsonb;
  n numeric;
  sum_w numeric := 0;
begin
  if jsonb_typeof(p_value) <> 'object' then
    return;
  end if;

  -- 공통: 숫자 필드는 0 이상
  for k, v in select * from jsonb_each(p_value) loop
    if jsonb_typeof(v) = 'number' and (v #>> '{}')::numeric < 0 then
      raise exception 'invalid value: % must be >= 0', k using errcode = '22023';
    end if;
  end loop;

  case p_key
  when 'content.monthly_targets' then
    for k, v in select * from jsonb_each(p_value) loop
      if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric > 10000 or (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) then
        raise exception 'invalid value: % must be an integer 0~10000', k using errcode = '22023';
      end if;
    end loop;
  when 'quality.criteria' then
    n := (p_value ->> 'pass_score')::numeric;
    if n is null or n > 100 then
      raise exception 'invalid value: pass_score must be 0~100' using errcode = '22023';
    end if;
    if p_value ? 'require_admin_approval' and jsonb_typeof(p_value -> 'require_admin_approval') <> 'boolean' then
      raise exception 'invalid value: require_admin_approval must be boolean' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'weights') = 'object' then
      for k, v in select * from jsonb_each(p_value -> 'weights') loop
        if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric < 0 or (v #>> '{}')::numeric > 100 then
          raise exception 'invalid value: weight % must be 0~100', k using errcode = '22023';
        end if;
        sum_w := sum_w + (v #>> '{}')::numeric;
      end loop;
      if sum_w <> 100 then
        raise exception 'invalid value: weights must sum to 100 (now %)', sum_w using errcode = '22023';
      end if;
    end if;
  when 'budget.monthly_krw' then
    if jsonb_typeof(p_value -> 'total') is distinct from 'number' then
      raise exception 'invalid value: total must be a number' using errcode = '22023';
    end if;
    if (p_value ->> 'alert_threshold_pct') is not null
       and ((p_value ->> 'alert_threshold_pct')::numeric < 1 or (p_value ->> 'alert_threshold_pct')::numeric > 100) then
      raise exception 'invalid value: alert_threshold_pct must be 1~100' using errcode = '22023';
    end if;
    if p_value ? 'hard_stop_on_exceed' and jsonb_typeof(p_value -> 'hard_stop_on_exceed') <> 'boolean' then
      raise exception 'invalid value: hard_stop_on_exceed must be boolean' using errcode = '22023';
    end if;
    if p_value ? 'by_platform' then
      if jsonb_typeof(p_value -> 'by_platform') <> 'object' then
        raise exception 'invalid value: by_platform must be an object' using errcode = '22023';
      end if;
      for k, v in select * from jsonb_each(p_value -> 'by_platform') loop
        if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric < 0 then
          raise exception 'invalid value: by_platform.% must be a number >= 0', k using errcode = '22023';
        end if;
      end loop;
    end if;
  when 'generation.limits' then
    for k, v in select * from jsonb_each(p_value) loop
      if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric > 86400 then
        raise exception 'invalid value: % must be a number 0~86400', k using errcode = '22023';
      end if;
    end loop;
  when 'monitoring.targets' then
    if p_value ? 'default_frequency'
       and (p_value ->> 'default_frequency') not in ('daily', 'weekly', 'monthly', 'manual') then
      raise exception 'invalid value: default_frequency must be daily|weekly|monthly|manual' using errcode = '22023';
    end if;
    if p_value ? 'source_types' then
      if jsonb_typeof(p_value -> 'source_types') <> 'array' then
        raise exception 'invalid value: source_types must be an array' using errcode = '22023';
      end if;
      if exists (select 1 from jsonb_array_elements_text(p_value -> 'source_types') e
                 where e not in ('competitor_dental', 'ad_agency', 'other_industry', 'ai_technology', 'platform_trend', 'media', 'other')) then
        raise exception 'invalid value: unknown source_type' using errcode = '22023';
      end if;
    end if;
    if p_value ? 'keywords' then
      if jsonb_typeof(p_value -> 'keywords') <> 'array' then
        raise exception 'invalid value: keywords must be an array' using errcode = '22023';
      end if;
      if jsonb_array_length(p_value -> 'keywords') > 100
         or exists (select 1 from jsonb_array_elements(p_value -> 'keywords') e
                    where jsonb_typeof(e) <> 'string' or length(e #>> '{}') not between 1 and 100) then
        raise exception 'invalid value: keywords must be 1~100 chars, max 100 items' using errcode = '22023';
      end if;
    end if;
  when 'notification.policy' then
    if p_value ? 'min_severity'
       and (p_value ->> 'min_severity') not in ('info', 'low', 'medium', 'high', 'critical') then
      raise exception 'invalid value: min_severity' using errcode = '22023';
    end if;
    if p_value ? 'digest' and (p_value ->> 'digest') not in ('realtime', 'daily', 'weekly') then
      raise exception 'invalid value: digest must be realtime|daily|weekly' using errcode = '22023';
    end if;
    if p_value ? 'channels' then
      if jsonb_typeof(p_value -> 'channels') <> 'array' then
        raise exception 'invalid value: channels must be an array' using errcode = '22023';
      end if;
      if exists (select 1 from jsonb_array_elements_text(p_value -> 'channels') e
                 where e not in ('dashboard', 'email', 'slack', 'kakao')) then
        raise exception 'invalid value: unknown channel' using errcode = '22023';
      end if;
    end if;
  when 'automation.switches' then
    for k, v in select * from jsonb_each(p_value) loop
      if jsonb_typeof(v) <> 'boolean' then
        raise exception 'invalid value: % must be boolean', k using errcode = '22023';
      end if;
    end loop;
  when 'collab.policy' then
    if (p_value ->> 'lease_minutes') is null or (p_value ->> 'lease_minutes')::numeric not between 5 and 1440 then
      raise exception 'invalid value: lease_minutes must be 5~1440' using errcode = '22023';
    end if;
    if (p_value ->> 'default_max_attempts') is null or (p_value ->> 'default_max_attempts')::numeric not between 1 and 10 then
      raise exception 'invalid value: default_max_attempts must be 1~10' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'default_requires_approval') is distinct from 'boolean'
       or jsonb_typeof(p_value -> 'allow_agent_task_creation') is distinct from 'boolean' then
      raise exception 'invalid value: default_requires_approval / allow_agent_task_creation must be boolean' using errcode = '22023';
    end if;
  else
    null;
  end case;
end;
$$;
revoke all on function private.validate_setting(text, jsonb) from public, anon, authenticated;

create or replace function public.update_setting(
  p_key text,
  p_value jsonb,
  p_expected_version integer,
  p_reason text default null
)
returns public.system_settings
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.system_settings;
  v_old jsonb;
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_row from public.system_settings where key = p_key for update;
  if not found then
    raise exception 'setting not found: %', p_key using errcode = 'P0002';
  end if;

  if not (select private.has_min_role(v_row.min_role)) then
    raise exception 'insufficient role for setting %', p_key using errcode = '42501';
  end if;

  if p_value is null then
    raise exception 'value is required' using errcode = '22004';
  end if;

  if jsonb_typeof(p_value) <> jsonb_typeof(v_row.value) then
    raise exception 'value type mismatch (expected %)', jsonb_typeof(v_row.value) using errcode = '22023';
  end if;

  -- 낙관적 잠금: 다른 관리자가 먼저 변경했으면 거부
  if p_expected_version is distinct from v_row.version then
    raise exception 'version conflict (current %, expected %)', v_row.version, p_expected_version
      using errcode = '40001';
  end if;

  -- Phase 2-A: 설정별 값 검증
  perform private.validate_setting(p_key, p_value);

  if p_value = v_row.value then
    return v_row;
  end if;

  v_old := v_row.value;

  update public.system_settings
     set value = p_value,
         version = v_row.version + 1,
         updated_by = v_uid,
         updated_at = now()
   where key = p_key
  returning * into v_row;

  insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason, changed_by)
  values (p_key, v_row.version, v_old, p_value, 'update', nullif(trim(p_reason), ''), v_uid);

  perform private.write_audit('setting.update', 'system_settings', p_key,
    jsonb_build_object('version', v_row.version, 'reason', p_reason));

  return v_row;
end;
$$;
revoke all on function public.update_setting(text, jsonb, integer, text) from public, anon;
grant execute on function public.update_setting(text, jsonb, integer, text) to authenticated;

-- =====================================================================
-- 10. 종합 대시보드: 테스트 작업(is_test) 제외
-- =====================================================================
create or replace function public.get_dashboard_overview(
  p_from timestamptz,
  p_to timestamptz,
  p_bucket text default 'day'
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_tz constant text := 'Asia/Seoul';
  v_step interval;
  v_result jsonb;
begin
  if not (select private.is_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  if p_bucket not in ('day', 'week', 'month') then
    raise exception 'invalid bucket: %', p_bucket using errcode = '22023';
  end if;

  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid period' using errcode = '22023';
  end if;

  if p_to - p_from > interval '400 days' then
    raise exception 'period too long (max 400 days)' using errcode = '22023';
  end if;

  v_step := ('1 ' || p_bucket)::interval;

  with
  buckets as (
    select gs as bucket_start
    from generate_series(
      date_trunc(p_bucket, p_from at time zone v_tz),
      date_trunc(p_bucket, (p_to - interval '1 microsecond') at time zone v_tz),
      v_step
    ) gs
  ),
  c as (
    select * from public.contents
    where created_at >= p_from and created_at < p_to
  ),
  qr as (
    select * from public.quality_reviews
    where reviewed_at >= p_from and reviewed_at < p_to
      and (task_id is null or task_id not in (select id from public.work_tasks where is_test))
  ),
  au as (
    select * from public.api_usage
    where occurred_at >= p_from and occurred_at < p_to
      and (task_run_id is null or task_run_id not in (
            select r.id from public.task_runs r join public.work_tasks t on t.id = r.task_id where t.is_test))
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to, 'bucket', p_bucket, 'timezone', v_tz),

    'content_totals', (
      select jsonb_build_object(
        'total',          count(*),
        'draft',          count(*) filter (where status = 'draft'),
        'in_production',  count(*) filter (where status = 'in_production'),
        'in_review',      count(*) filter (where status = 'in_review'),
        'completed',      count(*) filter (where status = 'completed'),
        'on_hold',        count(*) filter (where status = 'on_hold'),
        'failed',         count(*) filter (where status = 'failed'),
        'archived',       count(*) filter (where status = 'archived')
      ) from c
    ),

    'content_trend', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'bucket', to_char(b.bucket_start, 'YYYY-MM-DD'),
        'created', coalesce(x.created, 0),
        'completed', coalesce(x.completed, 0)
      ) order by b.bucket_start), '[]'::jsonb)
      from buckets b
      left join (
        select date_trunc(p_bucket, created_at at time zone v_tz) as bucket_start,
               count(*) as created,
               count(*) filter (where status = 'completed') as completed
        from c group by 1
      ) x using (bucket_start)
    ),

    'content_by_type', (
      select coalesce(jsonb_agg(jsonb_build_object('content_type', content_type, 'count', n) order by n desc), '[]'::jsonb)
      from (select content_type, count(*) as n from c group by content_type) t
    ),

    'usage_by_platform', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'platform_code', p.code,
        'platform_name', p.name,
        'integration_status', p.integration_status,
        'requests', coalesce(u.requests, 0),
        'cost_krw', coalesce(u.cost_krw, 0),
        'cost_usd', coalesce(u.cost_usd, 0)
      ) order by coalesce(u.cost_krw, 0) desc, p.name), '[]'::jsonb)
      from public.ai_platforms p
      left join (
        select platform_id,
               sum(request_count) as requests,
               sum(cost_krw) as cost_krw,
               sum(cost_usd) as cost_usd
        from au group by platform_id
      ) u on u.platform_id = p.id
    ),

    'cost_total_krw', (select coalesce(sum(cost_krw), 0) from au),

    'quality_trend', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'bucket', to_char(b.bucket_start, 'YYYY-MM-DD'),
        'avg_score', x.avg_score,
        'reviews', coalesce(x.reviews, 0)
      ) order by b.bucket_start), '[]'::jsonb)
      from buckets b
      left join (
        select date_trunc(p_bucket, reviewed_at at time zone v_tz) as bucket_start,
               round(avg(total_score), 1) as avg_score,
               count(*) as reviews
        from qr group by 1
      ) x using (bucket_start)
    ),

    'quality_by_platform', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'platform_name', coalesce(p.name, '미지정'),
        'reviews', t.reviews,
        'passed', t.passed,
        'pass_rate', case when t.decided > 0 then round(100.0 * t.passed / t.decided, 1) end
      ) order by t.reviews desc), '[]'::jsonb)
      from (
        select platform_id,
               count(*) as reviews,
               count(*) filter (where passed) as passed,
               count(*) filter (where passed is not null) as decided
        from qr group by platform_id
      ) t
      left join public.ai_platforms p on p.id = t.platform_id
    ),

    'quality_summary', (
      select jsonb_build_object(
        'reviews', count(*),
        'avg_score', round(avg(total_score), 1),
        'pass_rate', case when count(*) filter (where passed is not null) > 0
                          then round(100.0 * count(*) filter (where passed) / count(*) filter (where passed is not null), 1) end
      ) from qr
    ),

    -- 현재 시점 기준 (기간 무관)
    'pending_approvals', (select count(*) from public.approvals
                           where status = 'pending'
                             and (task_id is null or task_id not in (select id from public.work_tasks where is_test))),

    'task_status', (
      select jsonb_build_object(
        'queued',            count(*) filter (where status in ('queued', 'assigned')),
        'in_progress',       count(*) filter (where status in ('in_progress', 'review')),
        'awaiting_approval', count(*) filter (where status = 'awaiting_approval'),
        'on_hold',           count(*) filter (where status = 'on_hold'),
        'failed_in_period',  count(*) filter (where status = 'failed' and updated_at >= p_from and updated_at < p_to),
        'done_in_period',    count(*) filter (where status = 'done' and completed_at >= p_from and completed_at < p_to)
      ) from public.work_tasks
      where not is_test
    ),

    'agents', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'code', a.code,
        'name', a.name,
        'platform_name', p.name,
        'status', a.status,
        'is_enabled', a.is_enabled,
        'active_tasks', (select count(*) from public.work_tasks w
                          where w.assigned_agent_id = a.id
                            and w.status in ('assigned', 'in_progress', 'review')
                            and not w.is_test),
        'last_heartbeat_at', a.last_heartbeat_at
      ) order by a.name), '[]'::jsonb)
      from public.ai_agents a
      left join public.ai_platforms p on p.id = a.platform_id
    ),

    'recent_runs', (
      select coalesce(jsonb_agg(r order by r.started_at desc), '[]'::jsonb)
      from (
        select tr.id, tr.status, tr.started_at, tr.finished_at, tr.duration_ms,
               tr.error_code, tr.error_message,
               wt.title as task_title, ag.name as agent_name
        from public.task_runs tr
        left join public.work_tasks wt on wt.id = tr.task_id
        left join public.ai_agents ag on ag.id = tr.agent_id
        where tr.started_at >= p_from and tr.started_at < p_to
          and not coalesce(wt.is_test, false)
        order by tr.started_at desc
        limit 15
      ) r
    ),

    'run_summary', (
      select jsonb_build_object(
        'total', count(*),
        'succeeded', count(*) filter (where status = 'succeeded'),
        'failed', count(*) filter (where status in ('failed', 'timeout'))
      ) from public.task_runs tr
      where tr.started_at >= p_from and tr.started_at < p_to
        and not exists (select 1 from public.work_tasks wt where wt.id = tr.task_id and wt.is_test)
    ),

    'market', (
      select jsonb_build_object(
        'new_in_period', (select count(*) from public.market_findings
                           where discovered_at >= p_from and discovered_at < p_to),
        'unreviewed', (select count(*) from public.market_findings where status = 'new'),
        'sources_active', (select count(*) from public.market_sources where monitoring_enabled),
        'recent', (
          select coalesce(jsonb_agg(f order by f.discovered_at desc), '[]'::jsonb)
          from (
            select mf.id, mf.title, mf.category, mf.importance, mf.status,
                   mf.applicability_score, mf.estimated_cost_krw, mf.discovered_at,
                   ms.name as source_name
            from public.market_findings mf
            left join public.market_sources ms on ms.id = mf.source_id
            where mf.discovered_at >= p_from and mf.discovered_at < p_to
            order by mf.discovered_at desc
            limit 8
          ) f
        )
      )
    ),

    'notifications', (
      select jsonb_build_object(
        'unread', (select count(*) from public.notifications where read_at is null),
        'recent', (
          select coalesce(jsonb_agg(n order by n.created_at desc), '[]'::jsonb)
          from (
            select id, severity, category, title, link_path, read_at, created_at
            from public.notifications
            order by created_at desc
            limit 10
          ) n
        )
      )
    )
  )
  into v_result;

  return v_result;
end;
$$;

revoke all on function public.get_dashboard_overview(timestamptz, timestamptz, text) from public, anon;
grant execute on function public.get_dashboard_overview(timestamptz, timestamptz, text) to authenticated;
