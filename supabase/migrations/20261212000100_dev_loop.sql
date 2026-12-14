-- =====================================================================
-- WHITE E AI MARKETING CENTER — 개발 협업 자동화 (dev loop): Claude Code 개발 → GPT 독립 검수 → 자동 재작업 → 관리자 승인
--
-- 운영 미적용 신규 파일. 기존 마이그레이션은 수정하지 않고 이 파일에서 추가만 한다(기존 함수 교체 없음).
-- 설계·근거·운영 절차: docs/DEV_AUTOMATION.md · 확인: supabase/snippets/check_dev_loop.sql · 롤백: supabase/rollback/20261212000100_dev_loop_rollback.sql
--
-- 흐름
--   Netlify 예약 함수(devloop-scheduler, 5분) ── svc_devloop_poll ──> 발사할 개발 작업 / 검수할 결과 결정(행 잠금·유일 키)
--     ├─ 개발: Claude Code 클라우드 예약 작업(API 트리거) /fire 에 작업 ID 만 전달 → 새 클라우드 세션이 저장소를 받아 개발
--     │        세션은 /api/devloop(이 파일의 svc_devloop_call)만 사용: 점유·진행·결과 제출·실패·메시지·사전 점검
--     │        인증은 dev loop 전용 토큰(w2d_). 클라우드 환경의 "네트워크 비밀"로 프록시가 붙이므로 모델은 값을 보지 못한다.
--     └─ 검수: 서명된 백그라운드 함수(devloop-review-run)가 같은 커밋 SHA 의 diff 를 GitHub 에서 직접 받아 GPT 로 검수
--              → svc_devloop_review_finish 가 기존 agent_submit_review(gpt-main) 로 기록
--              → 통과: 기존 관리자 승인 대기(awaiting_approval) / 불합격: 기존 규칙대로 재작업(assigned) → 다음 점검에서 다시 발사
--              → 시도 소진(max_attempts=3, 즉 재작업 최대 2회): 기존 규칙대로 on_hold(관리자 판단)
--
-- 경계(실패 시 닫힘)
--   - 대상은 task_type='development' 이고 input.devloop = true 로 명시한 작업만. 기존 수동 개발 작업·텍스트 워커 경계는 그대로
--     (텍스트 워커 허용 목록·svc_budget_reserve 는 변경하지 않는다. development 제외 정책 유지)
--   - 스위치 automation.devloop.enabled(기본 OFF, 켜기 owner) · 비상 정지 2개(dev loop 자체 + 기존 워커 비상 정지) 중 하나라도 켜지면
--     새 발사·새 점유·새 검수·검수 호출(dispatch) 거부. 이미 보낸 호출의 정산·결과 기록은 막지 않는다
--   - 점유는 발사(fired) 기록이 있는 작업만 가능 → 수동/외부 세션이 토큰으로 임의 작업을 가져갈 수 없음
--   - 결과 제출은 브랜치 claude/devloop-<작업ID 8자리>…, 40자리 SHA, 테스트 통과 증거가 있어야 하며 검수(review)로만 보낼 수 있음
--   - 결과·메시지·diff 에 비밀키·토큰·주민등록번호·휴대전화 형식이 있으면 거부(diff 는 GPT 로 보내지 않고 불합격 처리)
--   - 검수 비용은 기존 예산 원장(budget_reservations · api_usage)에 같이 기록 → 월·일·작업·호출 한도와 미정산/과금 불확실 차단 공유
--   - 검수 직전·기록 직전에 브랜치 머리 SHA 를 다시 확인(stale SHA → 보류), 같은 결과 실행(run)당 검수 기록은 유일
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 설정 (기본 OFF · 모의 검수, 변경 최소 역할 owner)
-- ---------------------------------------------------------------------
insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
(
  'automation.devloop', 'automation', '개발 협업 자동화',
  'Claude Code 자동 개발 → GPT 독립 검수 → 자동 재작업 → 관리자 승인 대기. 켜기·실제 검수(live) 전환은 owner 만, 끄기·비상 정지는 admin 도 가능합니다.',
  '{"enabled":false,"emergency_stop":false,"review_mode":"mock","executor_agent":"claude-main","reviewer_agent":"gpt-main",'
  '"repo":"white2dental/white2-ai-marketing","base_branch":"main","pass_score":90,"claim_timeout_minutes":20,'
  '"max_fires_per_attempt":2,"max_fires_per_hour":6,"review_max_input_tokens":60000,"review_max_output_tokens":1500,'
  '"max_diff_bytes":150000,"max_review_errors":2,"ci_required":false,"allow_self_reported_tests":false}'::jsonb,
  'owner', true,
  'Netlify 예약 함수(devloop-scheduler)·백그라운드 검수 함수·/api/devloop 가 운영 배포에 있고, Claude Code 예약 작업 API 트리거와 GitHub 읽기 토큰이 연결되어야 실제로 동작합니다.'
)
on conflict (key) do nothing;

create or replace function private.devloop_validate_settings()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v jsonb := new.value;
  k text;
  allowed constant text[] := array['enabled', 'emergency_stop', 'review_mode', 'executor_agent', 'reviewer_agent', 'repo',
    'base_branch', 'pass_score', 'claim_timeout_minutes', 'max_fires_per_attempt', 'max_fires_per_hour',
    'review_max_input_tokens', 'review_max_output_tokens', 'max_diff_bytes', 'max_review_errors', 'ci_required',
    'allow_self_reported_tests'];
begin
  if new.key <> 'automation.devloop' then
    return new;
  end if;
  if jsonb_typeof(v) is distinct from 'object' then
    raise exception 'invalid value: automation.devloop must be an object' using errcode = '22023';
  end if;
  for k in select jsonb_object_keys(v) loop
    if not (k = any (allowed)) then
      raise exception 'invalid value: unknown key automation.devloop.%', k using errcode = '22023';
    end if;
  end loop;
  if jsonb_typeof(v -> 'enabled') is distinct from 'boolean' or jsonb_typeof(v -> 'emergency_stop') is distinct from 'boolean'
     or jsonb_typeof(coalesce(v -> 'ci_required', 'false'::jsonb)) is distinct from 'boolean'
     or jsonb_typeof(coalesce(v -> 'allow_self_reported_tests', 'false'::jsonb)) is distinct from 'boolean'
     or coalesce(v ->> 'review_mode', '') not in ('mock', 'live')
     or coalesce(v ->> 'executor_agent', '') !~ '^[a-z0-9-]{2,40}$' or coalesce(v ->> 'reviewer_agent', '') !~ '^[a-z0-9-]{2,40}$'
     or v ->> 'executor_agent' = v ->> 'reviewer_agent'
     or coalesce(v ->> 'repo', '') !~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'
     or coalesce(v ->> 'base_branch', '') !~ '^[A-Za-z0-9._/-]{1,100}$' then
    raise exception 'invalid value: automation.devloop (enabled/emergency_stop boolean, review_mode mock|live, 서로 다른 실행·검수 에이전트, repo owner/name)'
      using errcode = '22023';
  end if;
  -- 실제 검수(운영 작업)는 같은 SHA 의 CI 필수, 또는 owner 가 자기보고 테스트를 명시적으로 허용한 경우만
  if v ->> 'review_mode' = 'live' and not coalesce((v ->> 'ci_required')::boolean, false)
     and not coalesce((v ->> 'allow_self_reported_tests')::boolean, false) then
    raise exception 'invalid value: 실제 검수(live)는 ci_required=true 또는 allow_self_reported_tests=true(명시 승인)가 필요합니다'
      using errcode = '22023';
  end if;
  if jsonb_typeof(v -> 'pass_score') is distinct from 'number' or (v ->> 'pass_score')::numeric not between 60 and 100
     or jsonb_typeof(v -> 'claim_timeout_minutes') is distinct from 'number' or (v ->> 'claim_timeout_minutes')::numeric not between 5 and 120
     or jsonb_typeof(v -> 'max_fires_per_attempt') is distinct from 'number' or (v ->> 'max_fires_per_attempt')::numeric not between 1 and 3
     or jsonb_typeof(v -> 'max_fires_per_hour') is distinct from 'number' or (v ->> 'max_fires_per_hour')::numeric not between 1 and 20
     or jsonb_typeof(v -> 'review_max_input_tokens') is distinct from 'number' or (v ->> 'review_max_input_tokens')::numeric not between 1000 and 200000
     or jsonb_typeof(v -> 'review_max_output_tokens') is distinct from 'number' or (v ->> 'review_max_output_tokens')::numeric not between 200 and 8000
     or jsonb_typeof(v -> 'max_diff_bytes') is distinct from 'number' or (v ->> 'max_diff_bytes')::numeric not between 1000 and 600000
     or jsonb_typeof(v -> 'max_review_errors') is distinct from 'number' or (v ->> 'max_review_errors')::numeric not between 1 and 3 then
    raise exception 'invalid value: automation.devloop numeric limits out of range' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger system_settings_devloop_validate
  before insert or update of value on public.system_settings
  for each row execute function private.devloop_validate_settings();

-- ---------------------------------------------------------------------
-- 2. 테이블 (RLS ON, 브라우저 직접 접근 없음 — 조회는 devloop_get_status)
-- ---------------------------------------------------------------------
-- dev loop 전용 토큰: 실행 에이전트(claude-main) 신원만, svc_devloop_call 의 제한된 동작만. 기존 w2a_ 게이트웨이 토큰과 분리
create table public.devloop_credentials (
  id            uuid primary key default gen_random_uuid(),
  agent_id      uuid not null references public.ai_agents (id) on delete cascade,
  label         text not null check (length(trim(label)) between 1 and 100),
  token_prefix  text not null,
  token_hash    text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  revoked_by    uuid references auth.users (id) on delete set null,
  revoke_reason text,
  last_used_at  timestamptz,
  use_count     bigint not null default 0
);

create table public.devloop_requests (
  id            bigint generated always as identity primary key,
  created_at    timestamptz not null default now(),
  credential_id uuid references public.devloop_credentials (id) on delete set null,
  action        text not null,
  task_id       uuid,
  ok            boolean not null,
  error_code    text
);
create index devloop_requests_cred_idx on public.devloop_requests (credential_id, created_at desc);

-- 개발 실행 발사 기록: 작업·시도·발사 순번 유일(멱등), 작업당 진행 중 발사 1개
create table public.devloop_dispatches (
  id           uuid primary key default gen_random_uuid(),
  task_id      uuid not null references public.work_tasks (id) on delete cascade,
  attempt_no   integer not null check (attempt_no >= 1),
  fire_no      integer not null check (fire_no between 1 and 3),
  status       text not null default 'pending'
               check (status in ('pending', 'fired', 'claimed', 'done', 'expired', 'failed', 'cancelled')),
  created_at   timestamptz not null default now(),
  fired_at     timestamptz,
  claimed_at   timestamptz,
  finished_at  timestamptz,
  run_id       uuid references public.task_runs (id) on delete set null,
  http_status  integer,
  session_url  text,
  error        text,
  unique (task_id, attempt_no, fire_no)
);
create unique index devloop_dispatches_one_active on public.devloop_dispatches (task_id) where status in ('pending', 'fired', 'claimed');
create index devloop_dispatches_created_idx on public.devloop_dispatches (created_at desc);

-- 검수 기록: 결과 실행(run)·순번 유일, 검수 대상 SHA 고정
create table public.devloop_reviews (
  id             uuid primary key default gen_random_uuid(),
  task_id        uuid not null references public.work_tasks (id) on delete cascade,
  run_id         uuid not null references public.task_runs (id) on delete cascade,
  review_seq     integer not null default 1 check (review_seq between 1 and 20),
  attempt_no     integer not null,
  mode           text not null check (mode in ('mock', 'live')),
  repo           text not null,
  branch         text not null,
  base_sha       text not null check (base_sha ~ '^[0-9a-f]{40}$'),
  head_sha       text not null check (head_sha ~ '^[0-9a-f]{40}$'),
  pr_url         text,
  status         text not null default 'started'
                 check (status in ('started', 'reserved', 'dispatched', 'passed', 'failed', 'stale', 'blocked', 'error', 'cancelled',
                                   'superseded', 'deferred')),
  reservation_id uuid references public.budget_reservations (id) on delete set null,
  diff_bytes     integer,
  diff_sha256    text,
  review_base_sha text check (review_base_sha is null or review_base_sha ~ '^[0-9a-f]{40}$'),  -- 서버가 확인한 merge-base(검수 diff 시작점)
  evidence       jsonb not null default '{}'::jsonb,   -- PR·merge-base·CI(또는 자기보고) 확인 결과
  snapshot_hash  text,                                -- 검수 입력(지시·최근 지시·이전 검수 의견) 스냅샷
  snapshot_at    timestamptz,
  score          numeric(5,2),
  passed         boolean,
  comment        text,
  error_code     text,
  created_at     timestamptz not null default now(),
  finished_at    timestamptz,
  unique (run_id, review_seq)
);
create unique index devloop_reviews_one_active on public.devloop_reviews (task_id) where status in ('started', 'reserved', 'dispatched');
create index devloop_reviews_task_idx on public.devloop_reviews (task_id, created_at desc);

alter table public.devloop_credentials enable row level security;
alter table public.devloop_requests enable row level security;
alter table public.devloop_dispatches enable row level security;
alter table public.devloop_reviews enable row level security;
revoke all on table public.devloop_credentials, public.devloop_requests, public.devloop_dispatches, public.devloop_reviews
  from anon, authenticated;
grant all on table public.devloop_credentials, public.devloop_requests, public.devloop_dispatches, public.devloop_reviews
  to service_role;
grant usage on sequence public.devloop_requests_id_seq to service_role;

-- ---------------------------------------------------------------------
-- 3. 헬퍼 (private, 외부 실행 불가)
-- ---------------------------------------------------------------------
create or replace function private.devloop_cfg()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select value from public.system_settings where key = 'automation.devloop'), '{}'::jsonb);
$$;

-- 새 발사·점유·검수를 막는 사유 (null = 진행 가능)
create or replace function private.devloop_block_reason()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when not coalesce((private.devloop_cfg() ->> 'enabled')::boolean, false) then 'DEVLOOP_DISABLED'
    when coalesce((private.devloop_cfg() ->> 'emergency_stop')::boolean, true) then 'DEVLOOP_EMERGENCY_STOP'
    when coalesce((private.auto_setting('automation.worker') ->> 'emergency_stop')::boolean, true) then 'WORKER_EMERGENCY_STOP'
  end;
$$;

-- 비밀키·토큰·개인정보(주민등록번호·휴대전화) 형식 탐지. netlify/lib/devloop/sensitive.ts 와 같아야 한다(테스트로 확인)
create or replace function private.devloop_sensitive(p_text text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_text is null then null
    when p_text ~ 'sk-ant-[A-Za-z0-9_-]{20,}' then 'ANTHROPIC_KEY'
    when p_text ~ 'sk-(proj-)?[A-Za-z0-9_-]{20,}' then 'OPENAI_KEY'
    when p_text ~ 'sb_secret_[A-Za-z0-9_-]{10,}' then 'SUPABASE_SECRET'
    when p_text ~ 'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' then 'JWT'
    when p_text ~ 'w2[ad]_[0-9a-f]{64}' then 'AGENT_TOKEN'
    when p_text ~ '(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}' or p_text ~ 'github_pat_[A-Za-z0-9_]{30,}' then 'GITHUB_TOKEN'
    when p_text ~ '-----BEGIN [A-Z ]*PRIVATE KEY-----' then 'PRIVATE_KEY'
    when p_text ~ 'postgres(ql)?://[^:[:space:]]+:[^@[:space:]]{6,}@' then 'DB_URL_PASSWORD'
    when p_text ~ '(^|[^0-9])[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])[- ]?[1-4][0-9]{6}([^0-9]|$)' then 'RRN'
    when p_text ~ '(^|[^0-9])01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}([^0-9]|$)' then 'PHONE'
  end;
$$;

-- dev loop 대상 작업인가 (개발 유형 + 명시적 opt-in + 실행 에이전트 배정)
create or replace function private.devloop_eligible(t public.work_tasks)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select t.task_type = 'development'
     and coalesce(t.input ->> 'devloop', '') = 'true'
     and t.assigned_agent_id = (select id from public.ai_agents where code = private.devloop_cfg() ->> 'executor_agent');
$$;

create or replace function private.devloop_hold(p_task_id uuid, p_reason text, p_before public.task_status)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- 보류는 일관되게 종료: 진행 중 실행 취소(관리자 보류 collab_set_hold 와 같은 방식) + 진행 중 발사 취소 + 점유 해제.
  --   in_progress 였으면 재개 시 assigned 로 돌아가 새 발사가 가능하다(이전 세션의 run·dispatch 는 다시 쓰일 수 없음)
  update public.task_runs
     set status = 'cancelled', finished_at = now(),
         duration_ms = (extract(epoch from (now() - started_at)) * 1000)::int,
         error_code = 'DEVLOOP_HOLD', error_message = '개발 자동화가 보류하여 실행을 중단함'
   where task_id = p_task_id and status = 'running';
  update public.devloop_dispatches set status = 'cancelled', finished_at = now(), error = coalesce(error, 'TASK_HELD')
   where task_id = p_task_id and status in ('pending', 'fired', 'claimed');
  update public.work_tasks
     set status = 'on_hold', hold_reason = left(p_reason, 500),
         status_before_hold = case when status = 'in_progress' or p_before = 'in_progress' then 'assigned'::public.task_status else p_before end,
         locked_by_agent_id = null, locked_at = null, lock_expires_at = null
   where id = p_task_id and status not in ('done', 'cancelled', 'failed', 'on_hold');
  perform private.collab_add_message(p_task_id, 'system', null, null, null, 'system',
    '[개발 자동화 보류] ' || p_reason || ' — 관리자 판단 필요(재시도 또는 취소).', null, null, 'devloop');
  perform private.collab_audit('devloop.hold', 'work_tasks', p_task_id::text, jsonb_build_object('reason', p_reason));
end;
$$;

-- 결과 출력의 devloop 증거 검증 → 오류 코드 또는 null
create or replace function private.devloop_output_error(p_task public.work_tasks, p_dev jsonb)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_repo text := private.devloop_cfg() ->> 'repo';
begin
  if p_dev is null or jsonb_typeof(p_dev) <> 'object' then
    return 'DEVLOOP_OUTPUT_REQUIRED';
  elsif coalesce(p_dev ->> 'branch', '') !~ ('^claude/devloop-' || left(p_task.id::text, 8) || '(-[a-z0-9-]{1,40})?$') then
    return 'BRANCH_NOT_ALLOWED';
  elsif coalesce(p_dev ->> 'head_sha', '') !~ '^[0-9a-f]{40}$' or coalesce(p_dev ->> 'base_sha', '') !~ '^[0-9a-f]{40}$'
        or p_dev ->> 'head_sha' = p_dev ->> 'base_sha' then
    return 'SHA_INVALID';
  elsif coalesce(p_dev ->> 'pr_url', '') !~ ('^https://github\.com/' || replace(v_repo, '.', '\.') || '/pull/[0-9]{1,7}$') then
    return 'PR_URL_INVALID';  -- PR 필수: 서버가 PR 의 head/base/저장소를 독립 확인한다
  elsif jsonb_typeof(p_dev -> 'tests') is distinct from 'object'
        or coalesce(p_dev -> 'tests' ->> 'check', '') <> 'pass' or coalesce(p_dev -> 'tests' ->> 'build', '') <> 'pass'
        or coalesce(p_dev -> 'tests' ->> 'db', '') not in ('pass', 'not_needed') then
    return 'TESTS_NOT_PASSED';
  end if;
  return null;
end;
$$;

-- 같은 결과(run)의 검수 오류 횟수. 관리자가 보류를 해제(collab.resume)하면 그 이후 오류만 센다(관리자 판단으로 재검수 허용)
create or replace function private.devloop_review_errors(p_run_id uuid, p_task_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::int from public.devloop_reviews r
   where r.run_id = p_run_id and r.status = 'error'
     and r.created_at > coalesce((select max(l.occurred_at) from public.audit_logs l
                                   where l.action = 'collab.resume' and l.entity_table = 'work_tasks'
                                     and l.entity_id = p_task_id::text), '-infinity'::timestamptz);
$$;

-- ---------------------------------------------------------------------
-- 4. 개발 실행기 브리지: /api/devloop → svc_devloop_call (service_role 만)
--    토큰(w2d_) → 서버가 실행 에이전트 신원 결정. 허용 동작: preflight, get_task, claim, progress, submit, fail, message
-- ---------------------------------------------------------------------
-- 검수 입력 스냅샷: 작업 지시 + 최근 지시·피드백(실행기·시스템 제외, 최신 8개). 검수 종료 시 이후 새 지시가 있으면 판정하지 않는다
create or replace function private.devloop_instruction_snapshot(p_task_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  -- 작업 지시(12000자) + 최근 지시·피드백(실행기·시스템 제외, 최신 8개, 각 3000자). 잘림·생략은 플래그로 명시
  with ex as (select id from public.ai_agents where code = private.devloop_cfg() ->> 'executor_agent'),
  msgs as (
    select m.id, m.created_at, coalesce(a.code, m.from_actor::text) as from_, m.message_type, m.body
      from public.task_messages m left join public.ai_agents a on a.id = m.from_agent_id
     where m.task_id = p_task_id and m.message_type in ('instruction', 'feedback')
       and m.from_agent_id is distinct from (select id from ex)
  ),
  top as (select * from msgs order by created_at desc, id desc limit 8),
  ins as (select coalesce(input ->> 'instruction', '') as v from public.work_tasks where id = p_task_id)
  select jsonb_build_object(
    'instruction', left((select v from ins), 12000),
    'instruction_truncated', length((select v from ins)) > 12000,
    'instruction_md5', md5((select v from ins)),
    'messages', coalesce((select jsonb_agg(jsonb_build_object('at', created_at, 'from', from_, 'type', message_type,
                                                              'body', left(body, 3000), 'truncated', length(body) > 3000,
                                                              'body_md5', md5(body))
                                           order by created_at desc, id desc) from top), '[]'::jsonb),
    'omitted_older_messages', greatest((select count(*) from msgs) - 8, 0),
    'at', (select max(created_at) from msgs));
$$;

-- 실행기(Claude 클라우드 세션)로 나가는 유일한 작업 내용: 개발에 필요한 최소 필드만(사용자 ID·실행 오류·승인·출력·전체 메시지 없음)
create or replace function private.devloop_executor_payload(p_task public.work_tasks)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'task_id', p_task.id, 'title', p_task.title, 'status', p_task.status,
    'attempt_next', p_task.attempt_count + 1, 'max_attempts', p_task.max_attempts,
    'snapshot', private.devloop_instruction_snapshot(p_task.id),
    'reviews', coalesce((select jsonb_agg(jsonb_build_object('at', r.created_at, 'attempt', r.attempt_no, 'head_sha', r.head_sha,
                                                             'status', r.status, 'score', r.score, 'comment', left(r.comment, 3000))
                                          order by r.created_at desc)
                          from (select * from public.devloop_reviews x where x.task_id = p_task.id
                                 and x.status in ('passed', 'failed', 'stale', 'blocked')
                                 order by x.created_at desc limit 5) r), '[]'::jsonb),
    'devloop', jsonb_build_object('repo', private.devloop_cfg() ->> 'repo', 'base_branch', private.devloop_cfg() ->> 'base_branch',
                                  'branch_prefix', 'claude/devloop-' || left(p_task.id::text, 8)));
$$;

create or replace function public.svc_devloop_call(p_token text, p_action text, p_args jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a jsonb := coalesce(p_args, '{}'::jsonb);
  v_cfg jsonb := private.devloop_cfg();
  v_cred public.devloop_credentials;
  v_agent public.ai_agents;
  v_task public.work_tasks;
  v_disp public.devloop_dispatches;
  v_run public.task_runs;
  v_task_id uuid;
  v_result jsonb;
  v_err text;
  v_block text;
  v_dev jsonb;
  v_text text;
  v_recent integer;
  v_claim jsonb;
  v_msg text;
  -- 예외로 하위 트랜잭션이 되돌려진 뒤에 남겨야 할 조치(발사 만료·민감 정보 보류)
  v_after text;
  v_after_disp uuid;
  v_after_reason text;
  v_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if p_token is null or p_token !~ '^w2d_[0-9a-f]{64}$' then
    insert into public.devloop_requests (action, ok, error_code) values (left(coalesce(p_action, '?'), 30), false, 'INVALID_TOKEN');
    return jsonb_build_object('ok', false, 'error', 'INVALID_TOKEN');
  end if;
  select * into v_cred from public.devloop_credentials where token_hash = private.auto_token_hash(p_token);
  if not found or v_cred.revoked_at is not null or v_cred.expires_at <= now() then
    insert into public.devloop_requests (credential_id, action, ok, error_code)
    values (v_cred.id, left(coalesce(p_action, '?'), 30), false, 'INVALID_TOKEN');
    return jsonb_build_object('ok', false, 'error', 'INVALID_TOKEN');
  end if;
  select * into v_agent from public.ai_agents where id = v_cred.agent_id;
  if v_agent.code is distinct from v_cfg ->> 'executor_agent' then
    insert into public.devloop_requests (credential_id, action, ok, error_code) values (v_cred.id, left(p_action, 30), false, 'AGENT_MISMATCH');
    return jsonb_build_object('ok', false, 'error', 'AGENT_MISMATCH');
  end if;

  perform pg_advisory_xact_lock(hashtext('w2.devloop_rate'), hashtext(v_cred.id::text));
  select count(*) into v_recent from public.devloop_requests where credential_id = v_cred.id and created_at > now() - interval '60 seconds';
  if v_recent >= 30 then
    insert into public.devloop_requests (credential_id, action, ok, error_code) values (v_cred.id, left(p_action, 30), false, 'RATE_LIMITED');
    return jsonb_build_object('ok', false, 'error', 'RATE_LIMITED', 'retry_after_seconds', 60);
  end if;
  update public.devloop_credentials set last_used_at = now(), use_count = use_count + 1 where id = v_cred.id;

  v_task_id := case when coalesce(a ->> 'task_id', '') ~ v_uuid then (a ->> 'task_id')::uuid end;

  begin
    if p_action is null or p_action not in ('preflight', 'get_task', 'claim', 'progress', 'submit', 'fail', 'message') then
      raise exception 'ACTION_NOT_ALLOWED' using errcode = '42501';
    end if;
    -- 모든 동작: 정지·꺼짐이면 작업 내용 없이 사유만
    v_block := private.devloop_block_reason();
    if v_block is not null then
      raise exception '%', v_block using errcode = '55000';
    end if;
    if coalesce(a ->> 'dispatch_id', '') !~ v_uuid then
      raise exception 'DISPATCH_ID_REQUIRED' using errcode = '22023';
    end if;
    perform set_config('w2.verified_agent', v_agent.code, true);

    -- fence (모든 동작에 적용)
    --   점유 전(preflight·get_task·claim): 이 작업·현재 시도·점유 시한 이내의 fired 발사와 dispatch_id 정확 일치
    --   점유 후(preflight·get_task·progress·submit·fail·message): run_id 가 devloop 채널·running 이고 그 run 과 결합된 claimed 발사와 일치
    select * into v_disp from public.devloop_dispatches where id = (a ->> 'dispatch_id')::uuid for update;
    if not found then
      raise exception 'NO_FIRED_DISPATCH' using errcode = '42501';
    end if;
    if v_disp.status = 'claimed' and p_action <> 'claim' then
      select * into v_run from public.task_runs where id = case when coalesce(a ->> 'run_id', '') ~ v_uuid then (a ->> 'run_id')::uuid end;
      if not found or v_run.id <> v_disp.run_id or v_run.agent_id <> v_agent.id or v_run.channel is distinct from 'devloop'
         or v_run.status <> 'running' or v_run.task_id <> v_disp.task_id then
        raise exception 'RUN_NOT_BOUND_TO_DISPATCH' using errcode = '42501';
      end if;
      -- 작업 상태·임대·소유권 fence: 진행 중 + 이 에이전트가 잠금 보유 + 임대 유효 + 현재 시도 = 이 실행 + 모드 일치
      --   (보류·취소·임대 만료 뒤에는 poll 이 정리하기 전이라도 이전 세션의 조회·메시지·제출이 모두 거부됨)
      select * into v_task from public.work_tasks where id = v_disp.task_id for update;
      if not found or v_task.status <> 'in_progress' or v_task.locked_by_agent_id is distinct from v_agent.id
         or v_task.lock_expires_at is null or v_task.lock_expires_at <= now()
         or v_run.attempt_no <> v_task.attempt_count or v_disp.attempt_no <> v_task.attempt_count
         or v_task.is_test is distinct from ((v_cfg ->> 'review_mode') = 'mock') then
        raise exception 'RUN_LEASE_INVALID' using errcode = '42501';
      end if;
    elsif v_disp.status = 'fired' and p_action in ('preflight', 'get_task', 'claim') then
      if v_disp.fired_at < now() - make_interval(mins => coalesce((v_cfg ->> 'claim_timeout_minutes')::int, 20)) then
        v_after := 'expire'; v_after_disp := v_disp.id; v_after_reason := 'CLAIM_TOO_LATE';
        raise exception 'STALE_DISPATCH' using errcode = '55000';
      end if;
      -- 점유 전 fence: 작업이 배정 상태·잠금 없음·모드 일치
      select * into v_task from public.work_tasks where id = v_disp.task_id for update;
      if not found or v_task.status <> 'assigned' or v_task.locked_by_agent_id is not null
         or v_task.is_test is distinct from ((v_cfg ->> 'review_mode') = 'mock') then
        raise exception 'TASK_NOT_CLAIMABLE' using errcode = '42501';
      end if;
    elsif p_action in ('progress', 'submit', 'fail', 'message') then
      raise exception 'RUN_NOT_BOUND_TO_DISPATCH' using errcode = '42501';
    else
      raise exception 'NO_FIRED_DISPATCH' using errcode = '42501';
    end if;
    if v_task_id is not null and v_task_id <> v_disp.task_id then
      raise exception 'TASK_DISPATCH_MISMATCH' using errcode = '42501';
    end if;
    v_task_id := v_disp.task_id;
    if not private.devloop_eligible(v_task) then
      raise exception 'NOT_DEVLOOP_TASK' using errcode = '42501';
    end if;
    if v_disp.status = 'fired' and v_disp.attempt_no <> v_task.attempt_count + 1 then
      v_after := 'expire'; v_after_disp := v_disp.id; v_after_reason := 'ATTEMPT_MISMATCH';
      raise exception 'STALE_DISPATCH' using errcode = '55000';
    end if;

    if p_action in ('preflight', 'get_task', 'claim') then
      -- 실행기로 나갈 내용은 최소 필드 payload 뿐. 직렬화한 전체 응답을 전송 직전에 검사(값은 어디에도 다시 쓰지 않음)
      v_result := jsonb_build_object('task', private.devloop_executor_payload(v_task));
      if p_action = 'preflight' then
        v_result := v_result || jsonb_build_object('system', jsonb_build_object(
          'devloop_block_reason', null,
          'schedule_enabled', coalesce((private.auto_setting('automation.schedule') ->> 'enabled')::boolean, false),
          'review_mode', v_cfg ->> 'review_mode', 'ci_required', coalesce((v_cfg ->> 'ci_required')::boolean, false)));
      end if;
      if p_action = 'claim' then
        v_result := v_result || jsonb_build_object('dispatch_id', v_disp.id, 'attempt_no', v_task.attempt_count + 1,
                                                   'branch', 'claude/devloop-' || left(v_task_id::text, 8),
                                                   'repo', v_cfg ->> 'repo', 'base_branch', v_cfg ->> 'base_branch');
      end if;
      v_err := private.devloop_sensitive(v_result::text);
      if v_err is not null then
        v_after := 'sensitive'; v_after_disp := v_disp.id; v_after_reason := v_err;
        raise exception 'SENSITIVE_PAYLOAD_BLOCKED' using errcode = '42501';
      end if;
      if p_action = 'claim' then
        -- 검사 통과 뒤에만 점유(실패하면 위에서 되돌려져 시도·점유 소모 없음)
        v_claim := public.agent_claim_task(v_agent.code, v_task_id, 'devloop',
                                           left('routine:' || v_disp.id::text || ':' || coalesce(a ->> 'session', '-'), 500));
        update public.devloop_dispatches set status = 'claimed', claimed_at = now(), run_id = (v_claim ->> 'run_id')::uuid
         where id = v_disp.id;
        v_result := v_result || jsonb_build_object('run_id', v_claim ->> 'run_id', 'lock_expires_at', v_claim ->> 'lock_expires_at');
      end if;

    elsif p_action = 'progress' then
      v_text := a ->> 'note';
      v_err := private.devloop_sensitive(v_text);
      if v_err is not null then
        raise exception 'SENSITIVE_CONTENT:%', v_err using errcode = '22023';
      end if;
      v_claim := public.agent_update_progress(v_agent.code, v_run.id, (a ->> 'progress')::int, v_text);
      v_result := jsonb_build_object('progress', v_claim -> 'progress_pct', 'lock_expires_at', v_claim -> 'lock_expires_at');

    elsif p_action = 'submit' then
      v_dev := a -> 'devloop';
      v_err := private.devloop_output_error(v_task, v_dev);
      if v_err is null then
        v_err := private.devloop_sensitive(coalesce(a ->> 'summary', '') || ' ' || coalesce((a -> 'output')::text, '') || ' ' || v_dev::text);
        if v_err is not null then
          v_err := 'SENSITIVE_CONTENT:' || v_err;
        end if;
      end if;
      if v_err is not null then
        raise exception '%', v_err using errcode = '22023';
      end if;
      perform public.agent_submit_result(v_agent.code, v_run.id, a ->> 'summary',
        coalesce(a -> 'output', '{}'::jsonb) || jsonb_build_object('devloop',
          (v_dev - 'attempt_no' - 'run_id') || jsonb_build_object('attempt_no', v_run.attempt_no, 'run_id', v_run.id)),
        'review');
      update public.devloop_dispatches set status = 'done', finished_at = now() where id = v_disp.id;
      perform private.collab_audit('devloop.submit', 'work_tasks', v_task_id::text,
        jsonb_build_object('run_id', v_run.id, 'head_sha', v_dev ->> 'head_sha', 'branch', v_dev ->> 'branch'), v_agent.id);
      v_result := jsonb_build_object('task_status', 'review');

    elsif p_action = 'fail' then
      v_err := private.devloop_sensitive(coalesce(a ->> 'error_message', '') || ' ' || coalesce(a ->> 'error_code', ''));
      if v_err is not null then
        raise exception 'SENSITIVE_CONTENT:%', v_err using errcode = '22023';
      end if;
      perform public.agent_fail_run(v_agent.code, v_run.id, left(coalesce(a ->> 'error_code', 'DEV_FAILED'), 100),
                                    coalesce(a ->> 'error_message', '-'), coalesce((a ->> 'retryable')::boolean, true));
      update public.devloop_dispatches set status = 'done', finished_at = now(), error = left(a ->> 'error_code', 100)
       where id = v_disp.id;
      v_result := jsonb_build_object('task_status', (select status from public.work_tasks where id = v_task_id));

    elsif p_action = 'message' then
      v_err := private.devloop_sensitive(a ->> 'body');
      if v_err is not null then
        raise exception 'SENSITIVE_CONTENT:%', v_err using errcode = '22023';
      end if;
      if coalesce(a ->> 'type', 'note') not in ('note', 'question') then
        raise exception 'message type must be note | question' using errcode = '22023';
      end if;
      perform public.agent_post_message(v_agent.code, v_task_id, coalesce(a ->> 'type', 'note'), a ->> 'body', a ->> 'to_agent', null);
      v_result := jsonb_build_object('posted', true);
    end if;

    perform set_config('w2.verified_agent', '', true);
    insert into public.devloop_requests (credential_id, action, task_id, ok) values (v_cred.id, p_action, v_task_id, true);
    return jsonb_build_object('ok', true, 'result', v_result);
  exception when others then
    -- 하위 트랜잭션은 이미 되돌려짐(점유·시도 소모 없음). 남길 조치만 수행
    perform set_config('w2.verified_agent', '', true);
    v_msg := left(sqlerrm, 300);
    if private.devloop_sensitive(v_msg) is not null then
      v_msg := 'SENSITIVE_REDACTED';
    end if;
    if v_after = 'expire' then
      update public.devloop_dispatches set status = 'expired', finished_at = now(), error = v_after_reason
       where id = v_after_disp and status = 'fired';
    elsif v_after = 'sensitive' then
      -- 점유 전(fired)·점유 후(claimed) 모두: 발사·실행 취소 + 작업 보류(devloop_hold 가 run·dispatch·잠금을 함께 정리)
      update public.devloop_dispatches set status = 'cancelled', finished_at = now(), error = 'SENSITIVE_PAYLOAD'
       where id = v_after_disp and status in ('fired', 'claimed');
      perform private.devloop_hold((select task_id from public.devloop_dispatches where id = v_after_disp),
        '실행기로 보낼 내용(지시·최근 지시·검수 의견 등)에 민감 정보 형식(' || v_after_reason || ') — 보내지 않음. 해당 메시지·입력을 정리한 뒤 재개',
        (select status from public.work_tasks where id = (select task_id from public.devloop_dispatches where id = v_after_disp)));
    end if;
    insert into public.devloop_requests (credential_id, action, task_id, ok, error_code)
    values (v_cred.id, left(coalesce(p_action, '?'), 30), v_task_id, false, v_msg);
    return jsonb_build_object('ok', false, 'error', sqlstate, 'message', v_msg);
  end;
end;
$$;

-- ---------------------------------------------------------------------
-- 5. 예약 점검: 발사·검수 결정 (service_role 만)
-- ---------------------------------------------------------------------
create or replace function public.svc_devloop_poll(p_deploy_id text, p_published boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.devloop_cfg();
  v_block text;
  d public.devloop_dispatches;
  t public.work_tasks;
  v_fire jsonb := '[]'::jsonb;
  v_review jsonb := '[]'::jsonb;
  v_reaped integer := 0;
  v_fire_no integer;
  v_sens text;
  v_run uuid;
  r public.devloop_reviews;
begin
  -- 비운영·꺼짐·비상 정지: 어떤 쓰기도 하지 않고 반환(회수·임대 만료·보류 포함).
  --   정지 동안 남은 fired 발사는 점유 시한 검사로 점유 불가, 미종료 검수는 재개 후 회수된다
  if p_published is not true then
    return jsonb_build_object('ok', true, 'reason', 'NOT_PRODUCTION', 'reaped', 0, 'fire', v_fire, 'review', v_review);
  end if;
  v_block := private.devloop_block_reason();
  if v_block is not null then
    return jsonb_build_object('ok', true, 'reason', v_block, 'reaped', 0, 'fire', v_fire, 'review', v_review);
  end if;
  perform pg_advisory_xact_lock(hashtext('w2.devloop_poll'));

  -- (1) 회수: 점유 시한 초과 발사 → expired. 발사 소진이면 보류
  for d in select * from public.devloop_dispatches
            where (status = 'fired' and fired_at < now() - make_interval(mins => coalesce((v_cfg ->> 'claim_timeout_minutes')::int, 20)))
               or (status = 'pending' and created_at < now() - interval '10 minutes')
            for update skip locked loop
    update public.devloop_dispatches set status = 'expired', finished_at = now(),
           error = case d.status when 'fired' then 'NOT_CLAIMED_IN_TIME' else 'NOT_FIRED' end
     where id = d.id;
    v_reaped := v_reaped + 1;
    if d.fire_no >= coalesce((v_cfg ->> 'max_fires_per_attempt')::int, 2) then
      perform private.devloop_hold(d.task_id, format('개발 실행기가 %s회 발사에도 작업을 점유하지 않음(시도 %s)', d.fire_no, d.attempt_no),
                                   'assigned');
    end if;
  end loop;
  -- 점유 임대 만료(세션 중단) → 기존 규칙대로 timeout 처리 후 재배정
  for t in select w.* from public.work_tasks w where w.status = 'in_progress' and w.lock_expires_at <= now() loop
    if private.devloop_eligible(t) then
      perform private.collab_expire_lease(t.id);
    end if;
  end loop;
  -- 점유된 발사인데 그 실행이 끝났거나 작업이 더 이상 그 실행으로 진행 중이 아니면 종료 표시(새 발사를 막지 않도록)
  update public.devloop_dispatches dd set status = 'done', finished_at = now()
   where dd.status = 'claimed'
     and (not exists (select 1 from public.task_runs tr where tr.id = dd.run_id and tr.status = 'running')
          or not exists (select 1 from public.work_tasks w where w.id = dd.task_id and w.status = 'in_progress'
                           and w.lock_expires_at > now()));
  -- 시작 후 30분 넘게 끝나지 않은 검수 → 실패 시 닫힘(호출했다면 예산 만료 규칙이 과금 불확실로 남김)
  for r in select * from public.devloop_reviews where status in ('started', 'reserved', 'dispatched')
             and created_at < now() - interval '30 minutes' for update skip locked loop
    update public.devloop_reviews set status = 'error', error_code = 'REVIEW_LOST', finished_at = now() where id = r.id;
    perform private.devloop_hold(r.task_id, '검수 실행이 30분 안에 끝나지 않음(REVIEW_LOST). 과금 여부 확인 필요', 'review');
  end loop;

  -- (2) 검수 1건: 결과 제출된 devloop 작업 중 검수 기록이 없거나 오류 재시도 가능한 것
  for t in select w.* from public.work_tasks w
            where w.status = 'review' and w.task_type = 'development' and coalesce(w.input ->> 'devloop', '') = 'true'
            order by w.priority, w.updated_at limit 10 loop
    continue when not private.devloop_eligible(t);
    continue when t.is_test is distinct from ((v_cfg ->> 'review_mode') = 'mock');  -- 모의 검수는 테스트 작업만, 실제 검수는 운영 작업만
    select r2.id into v_run from public.task_runs r2
     where r2.task_id = t.id and r2.status = 'succeeded' order by r2.attempt_no desc, r2.finished_at desc nulls last limit 1;
    continue when v_run is null or (t.output -> 'devloop' ->> 'run_id') is distinct from v_run::text;
    continue when exists (select 1 from public.devloop_reviews x where x.task_id = t.id and x.status in ('started', 'reserved', 'dispatched'));
    continue when exists (select 1 from public.devloop_reviews x where x.run_id = v_run and x.status not in ('error', 'superseded', 'deferred'));
    -- CI 대기(deferred): 5분 간격 재시도, 첫 검수 시도 후 60분 넘으면 보류
    if exists (select 1 from public.devloop_reviews x where x.run_id = v_run and x.status = 'deferred'
                 and x.finished_at > now() - interval '5 minutes') then
      continue;
    end if;
    if exists (select 1 from public.devloop_reviews x where x.run_id = v_run and x.status = 'deferred')
       and (select min(created_at) from public.devloop_reviews x where x.run_id = v_run) < now() - interval '60 minutes' then
      perform private.devloop_hold(t.id, 'CI 결과가 60분 안에 확인되지 않음(CI_TIMEOUT)', 'review');
      continue;
    end if;
    if (select count(*) from public.devloop_reviews x where x.run_id = v_run) >= 20 then
      perform private.devloop_hold(t.id, '검수 재시도 한도(20회) 도달', 'review');
      continue;
    end if;
    if private.devloop_review_errors(v_run, t.id) >= coalesce((v_cfg ->> 'max_review_errors')::int, 2) then
      perform private.devloop_hold(t.id, '검수 오류 한도 도달', 'review');
      continue;
    end if;
    v_review := v_review || jsonb_build_array(jsonb_build_object('task_id', t.id, 'run_id', v_run));
    exit;
  end loop;

  -- (3) 발사 1건: 배정 상태 devloop 작업, 진행 중 발사 없음, 시간당 발사 한도
  if (select count(*) from public.devloop_dispatches where created_at > now() - interval '1 hour')
       < coalesce((v_cfg ->> 'max_fires_per_hour')::int, 6) then
    for t in select w.* from public.work_tasks w
              where w.status = 'assigned' and w.task_type = 'development' and coalesce(w.input ->> 'devloop', '') = 'true'
              order by w.priority, w.created_at
              for update skip locked limit 10 loop
      continue when not private.devloop_eligible(t);
      continue when t.is_test is distinct from ((v_cfg ->> 'review_mode') = 'mock');
      continue when t.attempt_count >= t.max_attempts;
      continue when exists (select 1 from public.devloop_dispatches x where x.task_id = t.id and x.status in ('pending', 'fired', 'claimed'));
      -- 작업 입력 경계: 제목·지시에 비밀·개인정보 형식이 있으면 실행기로 보내지 않고 보류(환자 데이터는 작업 입력에 허용하지 않음)
      -- 실행기로 보낼 최소 payload(지시·최근 지시·검수 의견) + 작업 입력 전체를 발사 전에 검사(발사 뒤 추가분은 preflight·claim 이 다시 검사)
      v_sens := private.devloop_sensitive(private.devloop_executor_payload(t)::text || ' ' || coalesce(t.input::text, ''));
      if v_sens is not null then
        perform private.devloop_hold(t.id, '실행기로 보낼 작업 내용에 민감 정보 형식(' || v_sens || ') — 보내지 않음. 해당 입력·메시지를 정리한 뒤 재개',
                                     'assigned');
        continue;
      end if;
      select coalesce(max(fire_no), 0) + 1 into v_fire_no from public.devloop_dispatches
       where task_id = t.id and attempt_no = t.attempt_count + 1;
      if v_fire_no > coalesce((v_cfg ->> 'max_fires_per_attempt')::int, 2) then
        perform private.devloop_hold(t.id, format('시도 %s 발사 한도 소진', t.attempt_count + 1), 'assigned');
        continue;
      end if;
      insert into public.devloop_dispatches (task_id, attempt_no, fire_no) values (t.id, t.attempt_count + 1, v_fire_no)
      returning * into d;
      perform private.collab_audit('devloop.dispatch', 'work_tasks', t.id::text,
        jsonb_build_object('dispatch_id', d.id, 'attempt_no', d.attempt_no, 'fire_no', d.fire_no, 'deploy_id', p_deploy_id));
      v_fire := v_fire || jsonb_build_array(jsonb_build_object('dispatch_id', d.id, 'task_id', t.id, 'attempt_no', d.attempt_no,
                                                              'fire_no', d.fire_no));
      exit;
    end loop;
  end if;

  return jsonb_build_object('ok', true, 'reason', null, 'reaped', v_reaped, 'fire', v_fire, 'review', v_review,
                            'review_mode', v_cfg ->> 'review_mode');
end;
$$;

create or replace function public.svc_devloop_fired(p_dispatch_id uuid, p_ok boolean, p_http_status integer,
                                                   p_session_url text, p_error text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.devloop_dispatches;
begin
  select * into d from public.devloop_dispatches where id = p_dispatch_id for update;
  if not found then
    raise exception 'dispatch not found' using errcode = 'P0002';
  end if;
  if d.status <> 'pending' then
    return jsonb_build_object('ok', true, 'status', d.status, 'idempotent', true);
  end if;
  update public.devloop_dispatches
     set status = case when p_ok then 'fired' else 'failed' end,
         fired_at = case when p_ok then now() end, finished_at = case when p_ok then null else now() end,
         http_status = p_http_status,
         session_url = case when coalesce(p_session_url, '') ~ '^https://claude\.ai/' then left(p_session_url, 500) end,
         error = left(p_error, 300)
   where id = d.id;
  perform private.collab_audit(case when p_ok then 'devloop.fired' else 'devloop.fire_failed' end, 'work_tasks', d.task_id::text,
    jsonb_build_object('dispatch_id', d.id, 'http_status', p_http_status, 'error', left(p_error, 200)));
  if p_ok then
    perform private.collab_add_message(d.task_id, 'system', null, null, null, 'system',
      format('[개발 자동화] Claude Code 실행기를 호출했습니다 (시도 %s, 발사 %s).', d.attempt_no, d.fire_no), null, null, 'devloop');
  elsif d.fire_no >= coalesce((private.devloop_cfg() ->> 'max_fires_per_attempt')::int, 2) then
    perform private.devloop_hold(d.task_id, format('실행기 호출 실패 %s회 (HTTP %s)', d.fire_no, coalesce(p_http_status::text, '-')), 'assigned');
  end if;
  return jsonb_build_object('ok', true, 'status', case when p_ok then 'fired' else 'failed' end);
end;
$$;



-- ---------------------------------------------------------------------
-- 6. 검수 (service_role 만): begin → (live) reserve → dispatch → finish
-- ---------------------------------------------------------------------
create or replace function public.svc_devloop_review_begin(p_task_id uuid, p_run_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.devloop_cfg();
  t public.work_tasks;
  v_dev jsonb;
  v_latest uuid;
  v_seq integer;
  v_err text;
  v_id uuid;
  v_block text := private.devloop_block_reason();
  v_snap jsonb;
begin
  if v_block is not null then
    return jsonb_build_object('ok', false, 'error', v_block);
  end if;
  select * into t from public.work_tasks where id = p_task_id for update;
  if not found or not private.devloop_eligible(t) then
    return jsonb_build_object('ok', false, 'error', 'NOT_DEVLOOP_TASK');
  end if;
  if t.status <> 'review' then
    return jsonb_build_object('ok', false, 'error', 'TASK_NOT_IN_REVIEW');
  end if;
  if t.is_test is distinct from ((v_cfg ->> 'review_mode') = 'mock') then
    return jsonb_build_object('ok', false, 'error', 'MODE_TASK_MISMATCH');  -- 모의 검수로 운영 작업을 통과시키지 않음
  end if;
  select id into v_latest from public.task_runs where task_id = t.id and status = 'succeeded' order by attempt_no desc, finished_at desc nulls last limit 1;
  v_dev := t.output -> 'devloop';
  if v_latest is distinct from p_run_id or (v_dev ->> 'run_id') is distinct from p_run_id::text then
    return jsonb_build_object('ok', false, 'error', 'STALE_RUN');
  end if;
  v_err := coalesce(private.devloop_output_error(t, v_dev), private.auto_task_unresolved(t.id));
  if v_err is not null then
    perform private.devloop_hold(t.id, '검수 시작 불가: ' || v_err, 'review');
    return jsonb_build_object('ok', false, 'error', v_err);
  end if;
  if exists (select 1 from public.devloop_reviews where task_id = t.id and status in ('started', 'reserved', 'dispatched')) then
    return jsonb_build_object('ok', false, 'error', 'REVIEW_IN_PROGRESS');
  end if;
  if exists (select 1 from public.devloop_reviews where run_id = p_run_id and status not in ('error', 'superseded', 'deferred')) then
    return jsonb_build_object('ok', false, 'error', 'ALREADY_REVIEWED');
  end if;
  v_snap := private.devloop_instruction_snapshot(t.id);
  if (v_snap ->> 'instruction_truncated')::boolean then
    perform private.devloop_hold(t.id, '작업 지시가 12,000자를 넘어 검수 입력에 다 담을 수 없음 — 지시를 줄이거나 나눈 뒤 재개', 'review');
    return jsonb_build_object('ok', false, 'error', 'INSTRUCTION_TOO_LONG');
  end if;
  select coalesce(max(review_seq), 0) + 1 into v_seq from public.devloop_reviews where run_id = p_run_id;
  if private.devloop_review_errors(p_run_id, t.id) >= coalesce((v_cfg ->> 'max_review_errors')::int, 2) or v_seq > 20 then
    return jsonb_build_object('ok', false, 'error', 'REVIEW_ERROR_LIMIT');
  end if;
  insert into public.devloop_reviews (task_id, run_id, review_seq, attempt_no, mode, repo, branch, base_sha, head_sha, pr_url,
                                      snapshot_hash, snapshot_at)
  values (t.id, p_run_id, v_seq, coalesce((v_dev ->> 'attempt_no')::int, t.attempt_count), v_cfg ->> 'review_mode',
          v_cfg ->> 'repo', v_dev ->> 'branch', v_dev ->> 'base_sha', v_dev ->> 'head_sha', v_dev ->> 'pr_url',
          md5(v_snap::text), coalesce((v_snap ->> 'at')::timestamptz, t.created_at))
  returning id into v_id;
  perform private.collab_audit('devloop.review_begin', 'work_tasks', t.id::text,
    jsonb_build_object('review_id', v_id, 'head_sha', v_dev ->> 'head_sha', 'mode', v_cfg ->> 'review_mode'));
  return jsonb_build_object('ok', true, 'review_id', v_id, 'mode', v_cfg ->> 'review_mode', 'repo', v_cfg ->> 'repo',
    'branch', v_dev ->> 'branch', 'base_sha', v_dev ->> 'base_sha', 'head_sha', v_dev ->> 'head_sha', 'pr_url', v_dev ->> 'pr_url',
    'is_test', t.is_test, 'attempt_no', coalesce((v_dev ->> 'attempt_no')::int, t.attempt_count), 'max_attempts', t.max_attempts,
    'title', t.title, 'instruction', v_snap ->> 'instruction', 'recent_instructions', v_snap -> 'messages',
    'omitted_older_messages', (v_snap ->> 'omitted_older_messages')::int,
    'snapshot_hash', md5(v_snap::text), 'base_branch', v_cfg ->> 'base_branch', 'ci_required', coalesce((v_cfg ->> 'ci_required')::boolean, false),
    'summary', left(coalesce(t.result_summary, ''), 4000), 'tests_reported', v_dev -> 'tests', 'mock_review', t.input ->> 'mock_review',
    'pass_score', (v_cfg ->> 'pass_score')::numeric, 'max_diff_bytes', (v_cfg ->> 'max_diff_bytes')::int,
    'max_input_tokens', (v_cfg ->> 'review_max_input_tokens')::int, 'max_output_tokens', (v_cfg ->> 'review_max_output_tokens')::int);
end;
$$;

-- 실제 검수 호출 예산 예약: 기존 예산 원장·한도(auto_limit_violation)를 공유. 텍스트 워커의 svc_budget_reserve 는 쓰지 않는다
create or replace function public.svc_devloop_review_reserve(p_review_id uuid, p_input_tokens integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.devloop_cfg();
  v_limits jsonb := private.auto_setting('budget.limits');
  r public.devloop_reviews;
  v_agent public.ai_agents;
  v_model public.ai_models;
  v_platform public.ai_platforms;
  v_out integer := (v_cfg ->> 'review_max_output_tokens')::int;
  v_rate numeric;
  v_usd numeric;
  v_krw numeric;
  v_deny text;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  perform private.auto_expire_reservations();
  select * into r from public.devloop_reviews where id = p_review_id for update;
  if not found or r.status <> 'started' or r.mode <> 'live' then
    return jsonb_build_object('ok', false, 'error', 'REVIEW_NOT_RESERVABLE');
  end if;
  v_deny := private.devloop_block_reason();
  if v_deny is null and (p_input_tokens is null or p_input_tokens <= 0 or p_input_tokens > (v_cfg ->> 'review_max_input_tokens')::int) then
    v_deny := 'INPUT_TOO_LARGE';
  end if;
  if v_deny is null and (select is_test from public.work_tasks where id = r.task_id) then
    v_deny := 'TEST_TASK';  -- 테스트 작업은 실제 호출 금지(모의 검수만)
  end if;
  if v_deny is null then
    v_deny := private.auto_task_unresolved(r.task_id);
  end if;
  if v_deny is null and exists (select 1 from public.budget_reservations where task_id = r.task_id and status in ('reserved', 'dispatched')) then
    v_deny := 'CALL_IN_PROGRESS';
  end if;
  if v_deny is null then
    select * into v_agent from public.ai_agents where code = v_cfg ->> 'reviewer_agent';
    select * into v_platform from public.ai_platforms where id = v_agent.platform_id;
    select * into v_model from public.ai_models where id = v_agent.default_model_id;
    if v_model.id is null or not v_model.is_enabled or v_model.platform_id is distinct from v_platform.id
       or (v_model.pricing ->> 'input_usd') is null or (v_model.pricing ->> 'output_usd') is null then
      v_deny := 'MODEL_NOT_CONFIGURED';
    end if;
  end if;
  if v_deny is null then
    v_rate := coalesce((v_limits ->> 'usd_krw_rate')::numeric, 0);
    v_usd := round((p_input_tokens * (v_model.pricing ->> 'input_usd')::numeric
                   + v_out * (v_model.pricing ->> 'output_usd')::numeric) / 1000000.0, 6);
    v_krw := ceil(v_usd * v_rate);
    v_deny := private.auto_limit_violation(v_krw, v_krw, v_platform.id, v_platform.code, r.task_id);
  end if;
  if v_deny is not null then
    update public.devloop_reviews set status = 'error', error_code = v_deny, finished_at = now() where id = r.id;
    perform private.collab_audit('devloop.review_reserve_denied', 'work_tasks', r.task_id::text,
      jsonb_build_object('review_id', r.id, 'reason', v_deny, 'estimated_krw', v_krw));
    if v_deny not in ('DEVLOOP_DISABLED', 'DEVLOOP_EMERGENCY_STOP', 'WORKER_EMERGENCY_STOP') then
      perform private.devloop_hold(r.task_id, '검수 예산 예약 거부: ' || v_deny, 'review');
    end if;
    return jsonb_build_object('ok', false, 'error', v_deny, 'estimated_krw', v_krw);
  end if;
  insert into public.budget_reservations (request_key, result_ref, call_seq, task_id, run_id, agent_id, platform_id, model_id,
                                          purpose, max_input_tokens, max_output_tokens, estimated_usd, estimated_krw,
                                          pricing_snapshot, usd_krw_rate, expires_at, note)
  values (format('devloop-review:%s:%s:%s', r.task_id, r.head_sha, r.review_seq), 'sha:' || r.head_sha, r.review_seq, r.task_id,
          null, v_agent.id, v_platform.id, v_model.id, 'review', p_input_tokens, v_out, v_usd, v_krw,
          jsonb_build_object('input_usd', (v_model.pricing ->> 'input_usd')::numeric, 'output_usd', (v_model.pricing ->> 'output_usd')::numeric),
          v_rate, now() + interval '5 minutes', 'devloop review ' || r.id)
  returning id into v_id;
  update public.devloop_reviews set status = 'reserved', reservation_id = v_id where id = r.id;
  perform private.collab_audit('budget.reserve', 'budget_reservations', v_id::text,
    jsonb_build_object('task_id', r.task_id, 'purpose', 'devloop_review', 'model', v_model.model_code, 'estimated_krw', v_krw), v_agent.id);
  return jsonb_build_object('ok', true, 'reservation_id', v_id, 'model', v_model.model_code, 'platform', v_platform.code,
                            'estimated_krw', v_krw, 'max_output_tokens', v_out);
end;
$$;

-- 호출 직전 1회: reserved → dispatched. 이 사이 스위치 OFF·비상 정지면 거부(호출하지 않음 → 예약 해제)
create or replace function public.svc_devloop_review_dispatch(p_review_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.devloop_reviews;
  b public.budget_reservations;
  v_block text;
begin
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  select * into r from public.devloop_reviews where id = p_review_id for update;
  if not found or r.status <> 'reserved' then
    return jsonb_build_object('ok', false, 'error', 'NOT_RESERVED');
  end if;
  select * into b from public.budget_reservations where id = r.reservation_id for update;
  v_block := private.devloop_block_reason();
  if v_block is null and (b.status <> 'reserved' or b.expires_at <= now()) then
    v_block := 'RESERVATION_EXPIRED';
  end if;
  if v_block is not null then
    update public.budget_reservations set status = 'released', settled_at = now(), error_code = v_block, acked_at = now(),
           ack_action = 'devloop_not_dispatched'
     where id = b.id and status = 'reserved';
    update public.devloop_reviews set status = 'error', error_code = v_block, finished_at = now() where id = r.id;
    return jsonb_build_object('ok', false, 'error', v_block);
  end if;
  update public.budget_reservations set status = 'dispatched', dispatched_at = now(), expires_at = now() + interval '10 minutes'
   where id = b.id;
  update public.devloop_reviews set status = 'dispatched' where id = r.id;
  return jsonb_build_object('ok', true, 'reservation_id', b.id);
end;
$$;

-- 검수 종료: 정산(있으면) + 판정 기록(같은 트랜잭션) — passed|failed 는 기존 agent_submit_review(gpt-main) 로 상태 전이
create or replace function public.svc_devloop_review_finish(
  p_review_id uuid,
  p_outcome text,                     -- passed | failed | stale | blocked | error | superseded | deferred
  p_score numeric,
  p_comment text,
  p_criteria jsonb,
  p_billing text,                     -- none | committed | released | uncertain
  p_input_tokens integer,
  p_output_tokens integer,
  p_provider_request_id text,
  p_error_code text,
  p_diff_bytes integer,
  p_diff_sha256 text,
  p_review_base_sha text default null,  -- 서버(검수 실행기)가 GitHub 에서 확인한 merge-base
  p_evidence jsonb default '{}'::jsonb   -- PR·merge-base·CI(또는 자기보고) 확인 결과
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.devloop_cfg();
  r public.devloop_reviews;
  b public.budget_reservations;
  t public.work_tasks;
  v_model public.ai_models;
  v_usd numeric;
  v_krw numeric;
  v_usage uuid;
  v_passed boolean;
  v_score numeric;
  v_final text;
  v_sub jsonb;
  v_reviewer text := v_cfg ->> 'reviewer_agent';
begin
  if p_outcome not in ('passed', 'failed', 'stale', 'blocked', 'error', 'superseded', 'deferred') then
    raise exception 'outcome must be passed | failed | stale | blocked | error | superseded | deferred' using errcode = '22023';
  end if;
  if p_review_base_sha is not null and p_review_base_sha !~ '^[0-9a-f]{40}$' then
    raise exception 'review_base_sha must be 40 hex' using errcode = '22023';
  end if;
  if p_billing not in ('none', 'committed', 'released', 'uncertain') then
    raise exception 'billing must be none | committed | released | uncertain' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  select * into r from public.devloop_reviews where id = p_review_id for update;
  if not found then
    raise exception 'review not found' using errcode = 'P0002';
  end if;
  if r.status not in ('started', 'reserved', 'dispatched') then
    return jsonb_build_object('ok', true, 'status', r.status, 'idempotent', true);
  end if;

  -- (1) 정산: 예약이 있으면 반드시 정리. dispatched 인데 결과를 모르면(none) 과금 불확실.
  --     released 는 공급사 응답으로 미과금이 확정된 경우만(기존 엔진 분류 'not_billed' 와 같은 기준)
  if r.reservation_id is not null then
    select * into b from public.budget_reservations where id = r.reservation_id for update;
    if b.status = 'dispatched' and p_billing = 'none' then
      p_billing := 'uncertain';
    end if;
    if b.status = 'reserved' then
      p_billing := 'released';
    end if;
    if b.status in ('reserved', 'dispatched') then
      select * into v_model from public.ai_models where id = b.model_id;
      if p_billing = 'committed' then
        if p_input_tokens is null or p_output_tokens is null or p_input_tokens < 0 or p_output_tokens < 0 then
          p_billing := 'uncertain';
        else
          v_usd := round((p_input_tokens * (b.pricing_snapshot ->> 'input_usd')::numeric
                         + p_output_tokens * (b.pricing_snapshot ->> 'output_usd')::numeric) / 1000000.0, 6);
          v_krw := round(v_usd * b.usd_krw_rate, 2);
        end if;
      end if;
      if p_billing = 'uncertain' then
        v_usd := b.estimated_usd;
        v_krw := b.estimated_krw;
      end if;
      if p_billing in ('committed', 'uncertain') then
        insert into public.api_usage (platform_id, model_id, agent_id, task_run_id, request_count, input_units, output_units, unit,
                                      cost_usd, cost_krw, is_estimated, meta)
        values (b.platform_id, b.model_id, b.agent_id, null, 1, coalesce(p_input_tokens, 0), coalesce(p_output_tokens, 0), 'tokens',
                v_usd, v_krw, p_billing = 'uncertain',
                jsonb_build_object('reservation_id', b.id, 'model_code', v_model.model_code, 'channel', 'devloop_review',
                                   'purpose', 'review', 'task_id', r.task_id, 'head_sha', r.head_sha,
                                   'provider_request_id', left(p_provider_request_id, 200), 'billing_uncertain', p_billing = 'uncertain',
                                   'error_code', left(p_error_code, 100)))
        returning id into v_usage;
      end if;
      update public.budget_reservations
         set status = case p_billing when 'none' then 'released' else p_billing end, settled_at = now(), usage_id = v_usage,
             actual_input_tokens = p_input_tokens, actual_output_tokens = p_output_tokens, actual_usd = v_usd, actual_krw = v_krw,
             provider_request_id = left(p_provider_request_id, 200), error_code = left(p_error_code, 100),
             acked_at = case when p_billing = 'uncertain' then null else now() end,
             ack_action = case when p_billing = 'uncertain' then null else 'devloop_review:' || p_outcome end
       where id = b.id;
    end if;
  elsif p_billing in ('committed', 'uncertain') then
    raise exception 'billing % without reservation', p_billing using errcode = '22023';
  end if;

  select * into t from public.work_tasks where id = r.task_id for update;
  v_final := p_outcome;

  if p_outcome in ('superseded', 'deferred') and p_billing = 'uncertain' then
    v_final := 'error';
    p_error_code := coalesce(p_error_code, 'BILLING_UNCERTAIN');
  end if;
  -- (2) 판정 기록: 작업이 여전히 같은 결과로 검수 대기일 때만(fence)
  if p_outcome in ('passed', 'failed') then
    if p_billing = 'uncertain' then
      v_final := 'error';
      p_error_code := coalesce(p_error_code, 'BILLING_UNCERTAIN');
    elsif t.status <> 'review' or (t.output -> 'devloop' ->> 'head_sha') is distinct from r.head_sha
          or (t.output -> 'devloop' ->> 'run_id') is distinct from r.run_id::text then
      v_final := 'cancelled';
      p_error_code := 'TASK_CHANGED';
    elsif md5(private.devloop_instruction_snapshot(t.id)::text) is distinct from r.snapshot_hash then
      -- 검수 입력 스냅샷이 바뀜(새 지시·피드백, 작업 지시 수정, 메시지 수정, 같은 시각 추가 모두) → 판정하지 않고 최신 스냅샷으로 재검수
      v_final := 'superseded';
      p_error_code := 'INSTRUCTION_CHANGED';
    elsif p_review_base_sha is null then
      raise exception 'review_base_sha is required for a verdict (서버 확인 merge-base)' using errcode = '22023';
    else
      if p_score is null or p_score < 0 or p_score > 100 or p_comment is null or length(trim(p_comment)) = 0 then
        raise exception 'score 0~100 and comment are required' using errcode = '22023';
      end if;
      v_score := round(p_score, 2);
      -- 서버가 최종 판정: 기준 점수 미만은 통과 불가, 비밀/개인정보 차단은 항상 불합격
      v_passed := p_outcome = 'passed' and v_score >= coalesce((v_cfg ->> 'pass_score')::numeric, 90);
      v_final := case when v_passed then 'passed' else 'failed' end;
      perform set_config('w2.verified_agent', v_reviewer, true);
      v_sub := public.agent_submit_review(v_reviewer, t.id, v_score, v_passed,
        format('[%s · 커밋 %s · 범위 %s...%s · 테스트 %s] %s',
               case r.mode when 'mock' then '모의 검수 — 실제 AI 검수 아님' else '개발 자동화 GPT 검수' end,
               left(r.head_sha, 12), left(p_review_base_sha, 12), left(r.head_sha, 12),
               coalesce(p_evidence ->> 'tests', 'self_reported'), left(p_comment, 8000)),
        coalesce(p_criteria, '{}'::jsonb) || jsonb_build_object('devloop', jsonb_build_object(
          'review_id', r.id, 'head_sha', r.head_sha, 'submitted_base_sha', r.base_sha, 'review_base_sha', p_review_base_sha,
          'branch', r.branch, 'mode', r.mode, 'snapshot_hash', r.snapshot_hash, 'evidence', coalesce(p_evidence, '{}'::jsonb),
          'diff_sha256', p_diff_sha256, 'diff_bytes', p_diff_bytes, 'pass_score', (v_cfg ->> 'pass_score')::numeric)));
      perform set_config('w2.verified_agent', '', true);
    end if;
  end if;

  update public.devloop_reviews
     set status = v_final, score = v_score, passed = v_passed, comment = left(p_comment, 8000),
         error_code = left(p_error_code, 100), diff_bytes = p_diff_bytes, diff_sha256 = left(p_diff_sha256, 64), finished_at = now(),
         review_base_sha = p_review_base_sha, evidence = coalesce(p_evidence, '{}'::jsonb)
   where id = r.id;

  if v_final = 'stale' then
    perform private.devloop_hold(t.id, format('검수 대상 커밋이 바뀜(stale SHA): 제출 %s ≠ 현재 브랜치 머리', left(r.head_sha, 12)), 'review');
  elsif v_final = 'blocked' then
    perform private.devloop_hold(t.id, '검수 차단: ' || coalesce(p_error_code, '-'), 'review');
  elsif v_final = 'error' and (p_billing = 'uncertain'
        or private.devloop_review_errors(r.run_id, r.task_id) >= coalesce((v_cfg ->> 'max_review_errors')::int, 2)) then
    perform private.devloop_hold(t.id, '검수 오류: ' || coalesce(p_error_code, '-') ||
                                 case when p_billing = 'uncertain' then ' (과금 불확실 — 대사 필요)' else '' end, 'review');
  end if;
  perform private.collab_audit('devloop.review_finish', 'work_tasks', r.task_id::text,
    jsonb_build_object('review_id', r.id, 'outcome', v_final, 'score', v_score, 'billing', p_billing, 'actual_krw', v_krw,
                       'error_code', p_error_code, 'head_sha', r.head_sha));
  return jsonb_build_object('ok', true, 'status', v_final, 'task_status', (select status from public.work_tasks where id = r.task_id),
                            'actual_krw', v_krw);
end;
$$;

-- ---------------------------------------------------------------------
-- 7. 관리자 화면용 (public invoker 래퍼 + private definer 본체)
-- ---------------------------------------------------------------------
create or replace function private.devloop_get_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
begin
  return jsonb_build_object(
    'settings', private.devloop_cfg(),
    'block_reason', private.devloop_block_reason(),
    'tokens', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'label', c.label, 'prefix', c.token_prefix,
                                'created_at', c.created_at, 'expires_at', c.expires_at, 'revoked_at', c.revoked_at,
                                'last_used_at', c.last_used_at, 'use_count', c.use_count) order by c.created_at desc)
                         from public.devloop_credentials c), '[]'::jsonb),
    'dispatches', coalesce((select jsonb_agg(x order by x.created_at desc) from (
                     select d.id, d.task_id, w.title, d.attempt_no, d.fire_no, d.status, d.created_at, d.fired_at, d.claimed_at,
                            d.finished_at, d.http_status, d.session_url, d.error
                       from public.devloop_dispatches d join public.work_tasks w on w.id = d.task_id
                      order by d.created_at desc limit 20) x), '[]'::jsonb),
    'reviews', coalesce((select jsonb_agg(x order by x.created_at desc) from (
                  select r.id, r.task_id, w.title, r.attempt_no, r.mode, r.branch, r.head_sha, r.pr_url, r.status, r.score,
                         r.error_code, r.created_at, r.finished_at, b.actual_krw
                    from public.devloop_reviews r join public.work_tasks w on w.id = r.task_id
                    left join public.budget_reservations b on b.id = r.reservation_id
                   order by r.created_at desc limit 20) x), '[]'::jsonb),
    'open_tasks', (select count(*) from public.work_tasks t where private.devloop_eligible(t)
                     and t.status not in ('done', 'cancelled', 'failed')),
    'requests_24h', (select count(*) from public.devloop_requests where created_at > now() - interval '24 hours'),
    'failed_requests_24h', (select count(*) from public.devloop_requests where created_at > now() - interval '24 hours' and not ok));
end;
$$;

-- 설정 변경: 켜기·live 전환·한도 변경은 owner. 끄기·비상 정지 켜기는 admin 도 가능(정지는 빠르게)
create or replace function private.devloop_update(p_patch jsonb, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.system_settings;
  v_old jsonb;
  v_new jsonb;
  v_uid uuid;
  v_safe boolean;
begin
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' or p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'patch object and reason are required' using errcode = '22023';
  end if;
  -- 안전 방향(끄기·정지 켜기)만 담은 변경이면 admin, 그 외 owner
  v_safe := not exists (select 1 from jsonb_each(p_patch) e
                         where not ((e.key = 'enabled' and e.value = 'false'::jsonb)
                                    or (e.key = 'emergency_stop' and e.value = 'true'::jsonb)));
  v_uid := private.collab_require(case when v_safe then 'admin'::public.admin_role else 'owner'::public.admin_role end);
  select * into v_row from public.system_settings where key = 'automation.devloop' for update;
  if not found then
    raise exception 'setting not found: automation.devloop' using errcode = 'P0002';
  end if;
  v_old := v_row.value;
  v_new := v_old || p_patch;
  if v_new = v_old then
    return jsonb_build_object('changed', false, 'value', v_old);
  end if;
  update public.system_settings set value = v_new, version = version + 1, updated_by = v_uid, updated_at = now()
   where key = 'automation.devloop' returning * into v_row;
  insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason, changed_by)
  values ('automation.devloop', v_row.version, v_old, v_row.value, 'update', '[개발 자동화] ' || trim(p_reason), v_uid);
  perform private.collab_audit('devloop.settings', 'system_settings', 'automation.devloop',
    jsonb_build_object('patch', p_patch, 'reason', p_reason));
  return jsonb_build_object('changed', true, 'version', v_row.version, 'value', v_row.value);
end;
$$;

create or replace function private.devloop_issue_token(p_label text, p_expires_days integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('owner');
  v_agent public.ai_agents := private.collab_agent(private.devloop_cfg() ->> 'executor_agent', false);
  v_token text;
  v_id uuid;
  v_exp timestamptz;
begin
  if p_label is null or length(trim(p_label)) not between 1 and 100 then
    raise exception 'label is required (1~100 chars)' using errcode = '22023';
  end if;
  if p_expires_days is null or p_expires_days < 1 or p_expires_days > 90 then
    raise exception 'expires_days must be 1~90' using errcode = '22023';
  end if;
  if (select count(*) from public.devloop_credentials where revoked_at is null and expires_at > now()) >= 2 then
    raise exception '활성 개발 자동화 토큰은 2개까지입니다 (교체: 새 토큰 발급 → 이전 토큰 폐기)' using errcode = '55000';
  end if;
  v_token := 'w2d_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_exp := now() + make_interval(days => p_expires_days);
  insert into public.devloop_credentials (agent_id, label, token_prefix, token_hash, created_by, expires_at)
  values (v_agent.id, trim(p_label), left(v_token, 12), private.auto_token_hash(v_token), v_uid, v_exp)
  returning id into v_id;
  perform private.collab_audit('devloop_token.issue', 'devloop_credentials', v_id::text,
    jsonb_build_object('agent', v_agent.code, 'label', p_label, 'expires_at', v_exp, 'prefix', left(v_token, 12)));
  return jsonb_build_object('id', v_id, 'token', v_token, 'token_prefix', left(v_token, 12), 'expires_at', v_exp,
    'notice', '이 토큰은 지금 한 번만 표시됩니다. Claude Code 클라우드 환경의 "네트워크 비밀"(호스트: 운영 사이트 도메인)에만 저장하십시오.');
end;
$$;

create or replace function private.devloop_revoke_token(p_token_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
begin
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'reason is required' using errcode = '22023';
  end if;
  update public.devloop_credentials set revoked_at = now(), revoked_by = v_uid, revoke_reason = left(trim(p_reason), 300)
   where id = p_token_id and revoked_at is null;
  if not found then
    raise exception 'active token not found' using errcode = 'P0002';
  end if;
  perform private.collab_audit('devloop_token.revoke', 'devloop_credentials', p_token_id::text, jsonb_build_object('reason', p_reason));
  return jsonb_build_object('revoked', true, 'id', p_token_id);
end;
$$;

create function public.devloop_get_status() returns jsonb language sql security invoker set search_path = ''
as $$ select private.devloop_get_status(); $$;
create function public.devloop_update(p_patch jsonb, p_reason text) returns jsonb language sql security invoker set search_path = ''
as $$ select private.devloop_update(p_patch, p_reason); $$;
create function public.devloop_issue_token(p_label text, p_expires_days integer default 30) returns jsonb language sql security invoker
set search_path = '' as $$ select private.devloop_issue_token(p_label, p_expires_days); $$;
create function public.devloop_revoke_token(p_token_id uuid, p_reason text) returns jsonb language sql security invoker
set search_path = '' as $$ select private.devloop_revoke_token(p_token_id, p_reason); $$;

-- ---------------------------------------------------------------------
-- 8. 함수 실행 권한 (최소 권한)
-- ---------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname, n.nspname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'public' and (p.proname like 'svc\_devloop\_%' or p.proname like 'devloop\_%'))
       or (n.nspname = 'private' and p.proname like 'devloop\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f.sig);
    if f.nspname = 'public' and f.proname like 'svc\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    elsif f.proname in ('devloop_get_status', 'devloop_update', 'devloop_issue_token', 'devloop_revoke_token') then
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
  end loop;
end;
$$;
