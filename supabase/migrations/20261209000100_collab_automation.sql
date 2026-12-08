-- =====================================================================
-- Phase 2-B: 자동 협업 엔진 (에이전트 인증 · 서버 워커 · 예산 예약)
--
-- 적용 전제: 20261208000100_collab_engine.sql (운영 기록 버전 20261207083127) 적용 완료.
-- 이 파일은 "신규" 마이그레이션이며 기존 SQL 을 다시 실행하지 않는다.
-- 운영 DB 적용은 GPT 검수 + 관리자 승인 후에만 진행한다.
--
-- 이 마이그레이션이 하는 일
--   1. Security Advisor 0029 대응: 관리자용 SECURITY DEFINER 함수 10개를 비노출 private 스키마로
--      옮기고, public 에는 같은 이름·인자의 SECURITY INVOKER 래퍼만 남긴다(내부 역할 검사는 그대로).
--   2. 에이전트별 독립 인증 토큰(agent_credentials, 해시만 저장) + 서버 전용 게이트웨이
--      svc_agent_call: 토큰 → 서버가 에이전트 신원을 결정(자기 신고 불가), 허용 동작만, 호출 제한, 요청 기록.
--   3. 신원 강제 옵션(automation.agent_api.require_verified_identity): 켜면 agent_* 함수는
--      게이트웨이에서 검증된 에이전트 이름으로만 실행된다.
--   4. 워커 제어: automation.worker 설정(기본 꺼짐·모의), 비상 정지, 워커 실행(tick) 임대·펜싱.
--   5. 예산: budget.limits 설정(0 = 미설정 → 실제 호출 차단), 원자적 예산 예약/정산/불확실 처리.
--
-- 실행 권한 요약
--   svc_*  : service_role 만 (Netlify 서버 함수). 브라우저·anon 불가.
--   auto_* : authenticated 래퍼(SECURITY INVOKER) → private 함수 내부에서 역할 재검사.
--   테이블  : 브라우저 직접 쓰기 없음. 조회도 함수(auto_get_status)로만.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Security Advisor 0029: 관리자 함수 → private + public invoker 래퍼
-- ---------------------------------------------------------------------
alter function public.collab_create_task(text, text, text, text, integer, boolean, boolean, integer) set schema private;
alter function public.collab_update_task(uuid, integer, text, boolean, text) set schema private;
alter function public.collab_post_message(uuid, text, text, text, uuid) set schema private;
alter function public.collab_decide_approval(uuid, text, text, integer) set schema private;
alter function public.collab_set_hold(uuid, boolean, text) set schema private;
alter function public.collab_retry_task(uuid, text) set schema private;
alter function public.collab_cancel_task(uuid, text) set schema private;
alter function public.collab_set_agent_enabled(text, boolean) set schema private;
alter function public.update_setting(text, jsonb, integer, text) set schema private;
alter function public.restore_setting(text, integer, integer, text) set schema private;

create function public.collab_create_task(
  p_title text, p_task_type text, p_instruction text, p_assign_to text default null, p_priority integer default 3,
  p_is_test boolean default false, p_requires_approval boolean default true, p_max_attempts integer default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_create_task(p_title, p_task_type, p_instruction, p_assign_to, p_priority, p_is_test,
                                    p_requires_approval, p_max_attempts);
$$;
create function public.collab_update_task(
  p_task_id uuid, p_priority integer default null, p_assign_to text default null, p_unassign boolean default false,
  p_reason text default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_update_task(p_task_id, p_priority, p_assign_to, p_unassign, p_reason);
$$;
create function public.collab_post_message(
  p_task_id uuid, p_type text, p_body text, p_to_agent text default null, p_reply_to uuid default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_post_message(p_task_id, p_type, p_body, p_to_agent, p_reply_to);
$$;
create function public.collab_decide_approval(
  p_task_id uuid, p_decision text, p_comment text default null, p_rating integer default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_decide_approval(p_task_id, p_decision, p_comment, p_rating);
$$;
create function public.collab_set_hold(p_task_id uuid, p_hold boolean, p_reason text default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_set_hold(p_task_id, p_hold, p_reason);
$$;
create function public.collab_retry_task(p_task_id uuid, p_reason text default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_retry_task(p_task_id, p_reason);
$$;
create function public.collab_cancel_task(p_task_id uuid, p_reason text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_cancel_task(p_task_id, p_reason);
$$;
create function public.collab_set_agent_enabled(p_agent text, p_enabled boolean)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.collab_set_agent_enabled(p_agent, p_enabled);
$$;
create function public.update_setting(p_key text, p_value jsonb, p_expected_version integer, p_reason text default null)
returns public.system_settings language sql security invoker set search_path = '' as $$
  select private.update_setting(p_key, p_value, p_expected_version, p_reason);
$$;
create function public.restore_setting(p_key text, p_version integer, p_expected_version integer, p_reason text default null)
returns public.system_settings language sql security invoker set search_path = '' as $$
  select private.restore_setting(p_key, p_version, p_expected_version, p_reason);
$$;

-- ---------------------------------------------------------------------
-- 2. 신규 설정 (모두 기본 "꺼짐/미설정", owner 만 변경)
-- ---------------------------------------------------------------------
insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
(
  'automation.worker', 'automation', '자동 협업 워커',
  '서버 워커의 실행 모드(모의/실제), 자동 실행 스위치, 비상 정지, 1회 처리량, 자동 검수 여부. 모의 모드는 테스트 작업(is_test)만 처리합니다.',
  '{"enabled":false,"mode":"mock","emergency_stop":false,"max_tasks_per_tick":1,"max_reviews_per_tick":1,"auto_review":true,"tick_interval_minutes":15,"call_timeout_seconds":25,"max_output_tokens":2000,"max_review_calls":2}'::jsonb,
  'owner', true, 'Phase 2-B 워커 함수(svc_worker_*)가 직접 읽어 적용합니다. 예약 실행은 관리자 승인 전까지 배포하지 않습니다.'
),
(
  'automation.agent_api', 'automation', '에이전트 API 인증 정책',
  '에이전트 토큰 게이트웨이 호출 제한과 검증된 신원 강제 여부. 강제를 켜면 Supabase 연동(MCP) 수동 세션의 agent_* 직접 호출이 차단됩니다.',
  '{"require_verified_identity":false,"rate_limit_per_minute":60,"max_token_days":90}'::jsonb,
  'owner', true, 'svc_agent_call 과 agent_* 함수가 직접 읽어 적용합니다.'
),
(
  'budget.limits', 'budget', '실제 AI 호출 예산 한도',
  '일·작업·호출 1회 한도(원)와 환율. 0 은 "미설정"이며 미설정 항목이 하나라도 있으면 실제 유료 호출을 차단합니다(fail closed). 월 한도는 budget.monthly_krw 를 사용합니다.',
  '{"daily_krw":0,"per_task_krw":0,"per_call_max_krw":0,"usd_krw_rate":0}'::jsonb,
  'owner', true, 'svc_budget_reserve 가 예약 전에 직접 읽어 검사합니다.'
);
insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason)
select key, 1, null, value, 'create', '초기 기본값 (Phase 2-B 마이그레이션)'
from public.system_settings where key in ('automation.worker', 'automation.agent_api', 'budget.limits');

create or replace function private.auto_setting(p_key text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select value from public.system_settings where key = p_key), '{}'::jsonb);
$$;

-- 설정 값 검증: 기존 9개 규칙 + 신규 3개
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
    if p_value ? 'min_severity' and (p_value ->> 'min_severity') not in ('low', 'medium', 'high', 'critical') then
      raise exception 'invalid value: min_severity must be low|medium|high|critical' using errcode = '22023';
    end if;
    if p_value ? 'digest' and (p_value ->> 'digest') not in ('none', 'daily', 'weekly') then
      raise exception 'invalid value: digest must be none|daily|weekly' using errcode = '22023';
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
  -- Phase 2-B ---------------------------------------------------------
  when 'automation.worker' then
    foreach k in array array['enabled', 'emergency_stop', 'auto_review'] loop
      if jsonb_typeof(p_value -> k) is distinct from 'boolean' then
        raise exception 'invalid value: % must be boolean', k using errcode = '22023';
      end if;
    end loop;
    if (p_value ->> 'mode') is null or (p_value ->> 'mode') not in ('mock', 'live') then
      raise exception 'invalid value: mode must be mock | live' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'max_tasks_per_tick') is distinct from 'number'
       or (p_value ->> 'max_tasks_per_tick')::numeric not between 0 and 5 then
      raise exception 'invalid value: max_tasks_per_tick must be 0~5' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'max_reviews_per_tick') is distinct from 'number'
       or (p_value ->> 'max_reviews_per_tick')::numeric not between 0 and 5 then
      raise exception 'invalid value: max_reviews_per_tick must be 0~5' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'tick_interval_minutes') is distinct from 'number'
       or (p_value ->> 'tick_interval_minutes')::numeric not between 5 and 1440 then
      raise exception 'invalid value: tick_interval_minutes must be 5~1440' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'call_timeout_seconds') is distinct from 'number'
       or (p_value ->> 'call_timeout_seconds')::numeric not between 5 and 40 then
      -- 동기 서버 함수 실행 제한 안에서 호출 1회 + 기록이 끝나야 하므로 40초 이하 (docs/AUTOMATION.md)
      raise exception 'invalid value: call_timeout_seconds must be 5~40' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'max_review_calls') is distinct from 'number'
       or (p_value ->> 'max_review_calls')::numeric not between 1 and 5 then
      raise exception 'invalid value: max_review_calls must be 1~5' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'max_output_tokens') is distinct from 'number'
       or (p_value ->> 'max_output_tokens')::numeric not between 100 and 32000 then
      raise exception 'invalid value: max_output_tokens must be 100~32000' using errcode = '22023';
    end if;
  when 'automation.agent_api' then
    if jsonb_typeof(p_value -> 'require_verified_identity') is distinct from 'boolean' then
      raise exception 'invalid value: require_verified_identity must be boolean' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'rate_limit_per_minute') is distinct from 'number'
       or (p_value ->> 'rate_limit_per_minute')::numeric not between 1 and 600 then
      raise exception 'invalid value: rate_limit_per_minute must be 1~600' using errcode = '22023';
    end if;
    if jsonb_typeof(p_value -> 'max_token_days') is distinct from 'number'
       or (p_value ->> 'max_token_days')::numeric not between 1 and 365 then
      raise exception 'invalid value: max_token_days must be 1~365' using errcode = '22023';
    end if;
  when 'budget.limits' then
    foreach k in array array['daily_krw', 'per_task_krw', 'per_call_max_krw', 'usd_krw_rate'] loop
      if jsonb_typeof(p_value -> k) is distinct from 'number' then
        raise exception 'invalid value: % must be a number (0 = 미설정)', k using errcode = '22023';
      end if;
    end loop;
    if (p_value ->> 'usd_krw_rate')::numeric > 100000 then
      raise exception 'invalid value: usd_krw_rate is out of range' using errcode = '22023';
    end if;
  else
    null;
  end case;
end;
$$;
revoke all on function private.validate_setting(text, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. 에이전트 인증 토큰 (평문은 발급 시 1회만 반환, DB 에는 SHA-256 해시만)
-- ---------------------------------------------------------------------
create table public.agent_credentials (
  id            uuid primary key default gen_random_uuid(),
  agent_id      uuid not null references public.ai_agents (id) on delete cascade,
  label         text not null check (length(trim(label)) between 1 and 100),
  token_prefix  text not null,                         -- 식별용 앞 12자 (예: w2a_1a2b3c4d)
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
create index agent_credentials_agent_idx on public.agent_credentials (agent_id) where revoked_at is null;

-- 게이트웨이 요청 기록 (호출 제한 계산 + 감사). 토큰 원문은 저장하지 않는다.
create table public.agent_api_requests (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  credential_id  uuid references public.agent_credentials (id) on delete set null,
  agent_id       uuid references public.ai_agents (id) on delete set null,
  action         text not null,
  via            text,                                 -- null(외부 에이전트) | worker_mock | worker_live
  tick_id        uuid,
  ok             boolean not null,
  error_code     text,
  error_message  text,
  duration_ms    integer
);
create index agent_api_requests_agent_idx on public.agent_api_requests (agent_id, created_at desc);
create index agent_api_requests_created_idx on public.agent_api_requests (created_at desc);

-- ---------------------------------------------------------------------
-- 4. 워커 실행(tick) 기록 — 동시에 1개만 running (임대 + 펜싱 토큰 = tick id)
-- ---------------------------------------------------------------------
create table public.worker_ticks (
  id               uuid primary key default gen_random_uuid(),
  trigger          text not null check (trigger in ('manual', 'scheduled', 'test')),
  mode             text not null check (mode in ('mock', 'live')),
  requested_by     uuid references auth.users (id) on delete set null,
  status           text not null default 'running' check (status in ('running', 'completed', 'failed', 'aborted', 'expired')),
  started_at       timestamptz not null default now(),
  lease_expires_at timestamptz not null,
  finished_at      timestamptz,
  summary          jsonb not null default '{}'::jsonb,
  error            text
);
create unique index worker_ticks_one_running on public.worker_ticks ((true)) where status = 'running';
create index worker_ticks_started_idx on public.worker_ticks (started_at desc);

-- ---------------------------------------------------------------------
-- 5. 예산 예약 (실제 유료 호출 전 원자적 예약 → 호출 후 정산)
-- ---------------------------------------------------------------------
create table public.budget_reservations (
  id                   uuid primary key default gen_random_uuid(),
  request_key          text not null unique,           -- 서버가 만드는 영속 키: 용도:작업:결과버전:순번 (tick 과 무관)
  result_ref           text not null,                  -- 결과 버전: 실행 = attempt:N, 검수 = run:<검수 대상 결과의 실행 id>
  call_seq             integer not null default 1,     -- 같은 결과 버전에 대한 호출 순번 (검수 재시도 한도)
  tick_id              uuid references public.worker_ticks (id) on delete set null,
  task_id              uuid references public.work_tasks (id) on delete set null,
  run_id               uuid references public.task_runs (id) on delete set null,
  agent_id             uuid references public.ai_agents (id) on delete set null,
  platform_id          uuid not null references public.ai_platforms (id) on delete restrict,
  model_id             uuid not null references public.ai_models (id) on delete restrict,
  purpose              text not null check (purpose in ('execute', 'review')),
  max_input_tokens     integer not null check (max_input_tokens > 0),
  max_output_tokens    integer not null check (max_output_tokens > 0),
  estimated_usd        numeric(12,6) not null,
  estimated_krw        numeric(14,2) not null,
  pricing_snapshot     jsonb not null,                 -- 예약 시점 모델 가격 (정산은 이 값 사용 → 가격 변경 경쟁 방지)
  usd_krw_rate         numeric(12,4) not null,         -- 예약 시점 환율
  -- reserved → dispatched(호출 직전 원자적 기록, 1회만) → committed | released | uncertain
  -- reserved 상태에서 만료되면 호출이 없었으므로 released, dispatched 상태에서 만료되면 uncertain
  status               text not null default 'reserved'
                         check (status in ('reserved', 'dispatched', 'committed', 'released', 'uncertain')),
  actual_input_tokens  integer,
  actual_output_tokens integer,
  actual_usd           numeric(12,6),
  actual_krw           numeric(14,2),
  provider_request_id  text,
  usage_id             uuid references public.api_usage (id) on delete set null,
  error_code           text,
  reserved_at          timestamptz not null default now(),
  expires_at           timestamptz not null,
  dispatched_at        timestamptz,
  settled_at           timestamptz,
  acked_at             timestamptz,                    -- 호출 결과가 작업에 기록된 시각(결과 제출·실패 기록과 같은 트랜잭션)
  ack_action           text,
  reconciled_by        uuid references auth.users (id) on delete set null,
  reconciled_at        timestamptz,
  note                 text
);
create index budget_reservations_status_idx on public.budget_reservations (status, reserved_at desc);
create index budget_reservations_task_idx on public.budget_reservations (task_id, purpose, result_ref);
-- 작업당 진행 중(예약·호출 중) 호출은 1개만 → 같은 작업에 대한 동시 호출·중복 예약 차단
create unique index budget_reservations_one_active on public.budget_reservations (task_id)
  where status in ('reserved', 'dispatched');

-- 신규 테이블: RLS 켜고 브라우저 직접 접근 권한 없음 (조회는 auto_get_status 로만)
alter table public.agent_credentials enable row level security;
alter table public.agent_api_requests enable row level security;
alter table public.worker_ticks enable row level security;
alter table public.budget_reservations enable row level security;
revoke all on public.agent_credentials, public.agent_api_requests, public.worker_ticks, public.budget_reservations
  from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. 검증된 신원 강제 (private.collab_agent 확장)
--    automation.agent_api.require_verified_identity = true 이면 agent_* 함수는
--    svc_agent_call 이 같은 트랜잭션에서 설정한 w2.verified_agent 와 이름이 일치할 때만 실행된다.
--    (DB 소유자 세션은 원리상 이 값을 직접 설정할 수 있으므로, 소유자 권한 MCP 는 운영 런타임에 쓰지 않는다.)
-- ---------------------------------------------------------------------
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
  if p_require_enabled
     and coalesce((private.auto_setting('automation.agent_api') ->> 'require_verified_identity')::boolean, false)
     and coalesce(current_setting('w2.verified_agent', true), '') is distinct from p_code then
    raise exception 'verified agent identity required (에이전트 토큰 게이트웨이로만 호출할 수 있습니다)'
      using errcode = '42501';
  end if;
  return v;
end;
$$;

-- ---------------------------------------------------------------------
-- 7. 내부 헬퍼
-- ---------------------------------------------------------------------
create or replace function private.auto_token_hash(p_token text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
$$;

-- 실행 중(펜싱) tick 확인 + 비상 정지 확인. 통과하면 tick 행 반환
create or replace function private.auto_running_tick(p_tick_id uuid, p_mode text default null)
returns public.worker_ticks
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.worker_ticks;
begin
  select * into v from public.worker_ticks where id = p_tick_id;
  if not found then
    raise exception 'worker tick not found' using errcode = 'P0002';
  end if;
  if v.status <> 'running' or v.lease_expires_at <= now() then
    raise exception 'worker tick is not running (status %, lease %)', v.status, v.lease_expires_at using errcode = '55000';
  end if;
  if p_mode is not null and v.mode <> p_mode then
    raise exception 'worker tick mode mismatch (% <> %)', v.mode, p_mode using errcode = '55000';
  end if;
  if coalesce((private.auto_setting('automation.worker') ->> 'emergency_stop')::boolean, false) then
    raise exception 'emergency stop is active (비상 정지)' using errcode = '55000';
  end if;
  return v;
end;
$$;

-- 서울 기준 기간 시작
create or replace function private.auto_period_start(p_kind text)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select (date_trunc(p_kind, now() at time zone 'Asia/Seoul')) at time zone 'Asia/Seoul';
$$;

-- 지출 합계 = 기록된 사용량(api_usage) + 아직 정산되지 않은 예약(reserved·dispatched)
--   작업별(p_task): 예약 기준(실행 전 예약은 run 이 없을 수 있음) + 예약과 무관한 수동 기록 사용량
create or replace function private.auto_spend_krw(p_since timestamptz, p_platform uuid default null, p_task uuid default null)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select case when p_task is null then
      coalesce((
        select sum(u.cost_krw) from public.api_usage u
        where u.occurred_at >= p_since and (p_platform is null or u.platform_id = p_platform)
      ), 0)
      + coalesce((
        select sum(b.estimated_krw) from public.budget_reservations b
        where b.status in ('reserved', 'dispatched') and b.reserved_at >= p_since and (p_platform is null or b.platform_id = p_platform)
      ), 0)
    else
      coalesce((
        select sum(case when b.status in ('reserved', 'dispatched') then b.estimated_krw when b.status = 'released' then 0
                                 else coalesce(b.actual_krw, b.estimated_krw) end)
        from public.budget_reservations b
        where b.task_id = p_task and b.reserved_at >= p_since and (p_platform is null or b.platform_id = p_platform)
      ), 0)
      + coalesce((
        select sum(u.cost_krw) from public.api_usage u join public.task_runs r on r.id = u.task_run_id
        where r.task_id = p_task and u.occurred_at >= p_since and not (u.meta ? 'reservation_id')
          and (p_platform is null or u.platform_id = p_platform)
      ), 0)
    end;
$$;

-- 만료된 예약 정리
--   reserved   + 만료: 호출 직전 기록(dispatched)이 없었으므로 공급사 호출이 없었음 → released (비용 0)
--   dispatched + 만료: 호출 후 정산 전에 워커가 멈춤 → 과금 여부 불확실 → 추정액으로 uncertain 기록, 관리자 대사 전 재호출 금지
create or replace function private.auto_expire_reservations()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.budget_reservations;
  v_usage uuid;
  n integer := 0;
begin
  for r in select * from public.budget_reservations
            where status in ('reserved', 'dispatched') and expires_at <= now() for update skip locked loop
    if r.status = 'reserved' then
      update public.budget_reservations
         set status = 'released', settled_at = now(), error_code = 'EXPIRED_NOT_DISPATCHED'
       where id = r.id;
      perform private.collab_audit('budget.reservation_expired', 'budget_reservations', r.id::text,
        jsonb_build_object('dispatched', false, 'estimated_krw', r.estimated_krw));
    else
      insert into public.api_usage (platform_id, model_id, agent_id, task_run_id, request_count, unit, cost_usd, cost_krw,
                                    is_estimated, meta)
      values (r.platform_id, r.model_id, r.agent_id, r.run_id, 1, 'tokens', r.estimated_usd, r.estimated_krw, true,
              jsonb_build_object('reservation_id', r.id, 'billing_uncertain', true, 'reason', 'DISPATCHED_NOT_SETTLED'))
      returning id into v_usage;
      update public.budget_reservations
         set status = 'uncertain', settled_at = now(), usage_id = v_usage, error_code = 'DISPATCHED_NOT_SETTLED',
             actual_usd = r.estimated_usd, actual_krw = r.estimated_krw
       where id = r.id;
      perform private.collab_audit('budget.reservation_expired', 'budget_reservations', r.id::text,
        jsonb_build_object('dispatched', true, 'estimated_krw', r.estimated_krw));
    end if;
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- 작업의 미해결 호출 확인 → 있으면 같은 작업의 자동 호출을 모두 막는다(관리자 대사 전)
--   CALL_IN_FLIGHT      : 호출 중(dispatched)
--   BILLING_UNCERTAIN   : 과금 불확실, 미대사
--   RESULT_NOT_RECORDED : 과금됐으나 결과가 작업에 기록되지 않음(결과 제출 실패·워커 중단), 미대사
create or replace function private.auto_task_unresolved(p_task uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when exists (select 1 from public.budget_reservations where task_id = p_task and status = 'dispatched')
      then 'CALL_IN_FLIGHT'
    when exists (select 1 from public.budget_reservations
                  where task_id = p_task and status = 'uncertain' and reconciled_at is null)
      then 'BILLING_UNCERTAIN'
    when exists (select 1 from public.budget_reservations
                  where task_id = p_task and status = 'committed' and acked_at is null and reconciled_at is null)
      then 'RESULT_NOT_RECORDED'
  end;
$$;

-- 텍스트 공급사 워커(한 번의 텍스트 응답)가 수행·검수할 수 있는 작업 유형.
--   코드 실행·저장소 변경·외부 도구·이미지/영상·발행이 필요한 작업(develop, development, image, video, publish 등)과
--   목록에 없는 유형은 자동 워커 대상이 아니다 → 기존 2-A 수동 흐름(Claude Code 세션 등) 또는 전용 실행기로 처리.
--   목록 변경은 새 마이그레이션으로만 (워커 코드 netlify/lib/worker/engine.ts WORKER_TASK_TYPES 와 같게 유지)
create or replace function private.auto_worker_task_type_ok(p_task_type text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_task_type = any (array['plan', 'write', 'draft', 'draft_review', 'review', 'summary', 'copywriting',
                                           'collab_smoke_test', 'test_task']), false);
$$;

-- 한도 검사 (예약 시 + 호출 직전 재검사). p_add_krw 는 아직 합계에 포함되지 않은 금액
create or replace function private.auto_limit_violation(p_est_krw numeric, p_add_krw numeric, p_platform uuid,
                                                        p_platform_code text, p_task uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_limits jsonb := private.auto_setting('budget.limits');
  v_monthly jsonb := private.auto_setting('budget.monthly_krw');
  v_rate numeric := coalesce((v_limits ->> 'usd_krw_rate')::numeric, 0);
  v_daily numeric := coalesce((v_limits ->> 'daily_krw')::numeric, 0);
  v_per_task numeric := coalesce((v_limits ->> 'per_task_krw')::numeric, 0);
  v_per_call numeric := coalesce((v_limits ->> 'per_call_max_krw')::numeric, 0);
  v_month_total numeric := coalesce((v_monthly ->> 'total')::numeric, 0);
  v_platform_limit numeric := coalesce((v_monthly -> 'by_platform' ->> p_platform_code)::numeric, 0);
begin
  if v_rate <= 0 or v_daily <= 0 or v_per_task <= 0 or v_per_call <= 0 or v_month_total <= 0 or v_platform_limit <= 0 then
    return 'BUDGET_NOT_CONFIGURED';
  end if;
  if p_est_krw > v_per_call then
    return 'PER_CALL_LIMIT';
  elsif private.auto_spend_krw(private.auto_period_start('month')) + p_add_krw > v_month_total then
    return 'MONTHLY_LIMIT';
  elsif private.auto_spend_krw(private.auto_period_start('month'), p_platform) + p_add_krw > v_platform_limit then
    return 'PLATFORM_MONTHLY_LIMIT';
  elsif private.auto_spend_krw(private.auto_period_start('day')) + p_add_krw > v_daily then
    return 'DAILY_LIMIT';
  elsif private.auto_spend_krw('-infinity'::timestamptz, null, p_task) + p_add_krw > v_per_task then
    return 'TASK_LIMIT';
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- 8. 서버 전용(service_role) 함수: svc_*
-- ---------------------------------------------------------------------

-- 8-1. 에이전트 게이트웨이: 토큰 검증 → 서버가 신원 결정 → 허용 동작만 실행
--   인증 실패·호출 제한·동작 오류도 예외 대신 {"ok":false,...} 로 돌려주어 요청 기록이 남게 한다.
create or replace function public.svc_agent_call(p_token text, p_action text, p_args jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_started timestamptz := clock_timestamp();
  v_cred public.agent_credentials;
  v_agent public.ai_agents;
  v_api jsonb := private.auto_setting('automation.agent_api');
  v_limit integer := coalesce((v_api ->> 'rate_limit_per_minute')::int, 60);
  v_recent integer;
  a jsonb := coalesce(p_args, '{}'::jsonb);
  v_via text := nullif(a ->> 'via', '');
  v_tick public.worker_ticks;
  v_tick_id uuid;
  v_channel text;
  v_task public.work_tasks;
  v_result jsonb;
  v_err_code text;
  v_err_msg text;
  v_allowed constant text[] := array['heartbeat', 'inbox', 'get_task', 'claim_task', 'update_progress', 'submit_result',
                                     'fail_run', 'post_message', 'submit_review', 'create_task'];
begin
  -- (1) 토큰 형식 · 해시 조회
  if p_token is null or p_token !~ '^w2a_[0-9a-f]{64}$' then
    insert into public.agent_api_requests (action, ok, error_code, duration_ms)
    values (left(coalesce(p_action, '?'), 50), false, 'INVALID_TOKEN',
            (extract(epoch from clock_timestamp() - v_started) * 1000)::int);
    return jsonb_build_object('ok', false, 'error', 'INVALID_TOKEN', 'message', '토큰 형식이 올바르지 않습니다.');
  end if;
  select * into v_cred from public.agent_credentials where token_hash = private.auto_token_hash(p_token);
  if not found or v_cred.revoked_at is not null or v_cred.expires_at <= now() then
    insert into public.agent_api_requests (credential_id, agent_id, action, ok, error_code, duration_ms)
    values (v_cred.id, v_cred.agent_id, left(coalesce(p_action, '?'), 50), false,
            case when v_cred.id is null then 'INVALID_TOKEN' when v_cred.revoked_at is not null then 'TOKEN_REVOKED' else 'TOKEN_EXPIRED' end,
            (extract(epoch from clock_timestamp() - v_started) * 1000)::int);
    return jsonb_build_object('ok', false,
      'error', case when v_cred.id is null then 'INVALID_TOKEN' when v_cred.revoked_at is not null then 'TOKEN_REVOKED' else 'TOKEN_EXPIRED' end,
      'message', '유효하지 않은 에이전트 토큰입니다.');
  end if;
  select * into v_agent from public.ai_agents where id = v_cred.agent_id;

  -- (2) 호출 제한 (에이전트 단위, 최근 60초). 동시 요청도 정확히 세도록 에이전트별 잠금
  perform pg_advisory_xact_lock(hashtext('w2.agent_rate'), hashtext(v_agent.id::text));
  select count(*) into v_recent from public.agent_api_requests
   where agent_id = v_agent.id and created_at > now() - interval '60 seconds';
  if v_recent >= v_limit then
    insert into public.agent_api_requests (credential_id, agent_id, action, ok, error_code, duration_ms)
    values (v_cred.id, v_agent.id, left(coalesce(p_action, '?'), 50), false, 'RATE_LIMITED',
            (extract(epoch from clock_timestamp() - v_started) * 1000)::int);
    return jsonb_build_object('ok', false, 'error', 'RATE_LIMITED',
      'message', format('호출 제한 초과 (분당 %s회)', v_limit), 'retry_after_seconds', 60);
  end if;

  update public.agent_credentials set last_used_at = now(), use_count = use_count + 1 where id = v_cred.id;

  -- (3) 허용 동작 · 워커 경유 여부 검사 후 실행 (하위 트랜잭션: 실패해도 요청 기록은 남김)
  begin
    if p_action is null or not (p_action = any (v_allowed)) then
      raise exception 'action not allowed: %', p_action using errcode = '42501';
    end if;
    if jsonb_typeof(a) <> 'object' then
      raise exception 'args must be a JSON object' using errcode = '22023';
    end if;
    if v_via is not null then
      if v_via not in ('worker_mock', 'worker_live') then
        raise exception 'invalid via: %', v_via using errcode = '22023';
      end if;
      v_tick_id := (a ->> 'tick_id')::uuid;
      v_tick := private.auto_running_tick(v_tick_id, case v_via when 'worker_mock' then 'mock' else 'live' end);
    end if;

    -- 모의/실제 경계: 모의 워커는 테스트 작업만, 실제 워커는 운영 작업만
    if v_via is not null and p_action in ('claim_task', 'submit_review') then
      select * into v_task from public.work_tasks where id = (a ->> 'task_id')::uuid;
      if found and v_via = 'worker_mock' and not v_task.is_test then
        raise exception 'mock worker may only process test tasks (is_test)' using errcode = '42501';
      end if;
      if found and v_via = 'worker_live' and v_task.is_test then
        raise exception 'live worker does not process test tasks' using errcode = '42501';
      end if;
    end if;

    v_channel := coalesce(v_via, 'agent_api');
    perform set_config('w2.verified_agent', v_agent.code, true);

    v_result := case p_action
      when 'heartbeat' then public.agent_heartbeat(v_agent.code, a ->> 'status')
      when 'inbox' then public.agent_inbox(v_agent.code, coalesce((a ->> 'include_test')::boolean, true),
                                           coalesce((a ->> 'limit')::int, 30))
      when 'get_task' then public.agent_get_task(v_agent.code, (a ->> 'task_id')::uuid)
      when 'claim_task' then public.agent_claim_task(v_agent.code, (a ->> 'task_id')::uuid, v_channel,
                                                     left(coalesce(a ->> 'executor_ref', v_channel), 500))
      when 'update_progress' then public.agent_update_progress(v_agent.code, (a ->> 'run_id')::uuid,
                                                               (a ->> 'progress')::int, a ->> 'note')
      when 'submit_result' then public.agent_submit_result(v_agent.code, (a ->> 'run_id')::uuid, a ->> 'summary',
                                                           coalesce(a -> 'output', '{}'::jsonb), coalesce(a ->> 'next', 'review'))
      when 'fail_run' then public.agent_fail_run(v_agent.code, (a ->> 'run_id')::uuid, a ->> 'error_code',
                                                 a ->> 'error_message', coalesce((a ->> 'retryable')::boolean, true))
      when 'post_message' then public.agent_post_message(v_agent.code, (a ->> 'task_id')::uuid, a ->> 'type', a ->> 'body',
                                                         a ->> 'to_agent', (a ->> 'reply_to')::uuid)
      when 'submit_review' then public.agent_submit_review(v_agent.code, (a ->> 'task_id')::uuid, (a ->> 'score')::numeric,
                                                           (a ->> 'passed')::boolean, a ->> 'comment',
                                                           coalesce(a -> 'criteria', '{}'::jsonb))
      when 'create_task' then public.agent_create_task(v_agent.code, a ->> 'title', a ->> 'task_type', a ->> 'instruction',
                                                       a ->> 'assign_to', coalesce((a ->> 'priority')::int, 3),
                                                       coalesce((a ->> 'is_test')::boolean, false),
                                                       (a ->> 'requires_approval')::boolean, a ->> 'idempotency_key',
                                                       coalesce(a -> 'input', '{}'::jsonb), (a ->> 'parent_task_id')::uuid)
    end;

    -- 실제 워커: 결과·검수는 비용 예약과 연결해야 하며, 연결(ack)은 결과 기록과 같은 트랜잭션에서 처리
    --   ack 되지 않은 과금 호출은 RESULT_NOT_RECORDED 로 남아 관리자 대사 전 같은 작업 재호출을 막는다
    if v_via = 'worker_live' and p_action in ('submit_result', 'submit_review') and nullif(a ->> 'reservation_id', '') is null then
      raise exception 'live worker results must reference a budget reservation' using errcode = '22023';
    end if;
    if nullif(a ->> 'reservation_id', '') is not null then
      if v_via is distinct from 'worker_live' or p_action not in ('submit_result', 'fail_run', 'submit_review', 'post_message') then
        raise exception 'reservation_id is only accepted from the live worker' using errcode = '22023';
      end if;
      update public.budget_reservations b
         set acked_at = now(), ack_action = p_action
       where b.id = (a ->> 'reservation_id')::uuid
         and b.agent_id = v_agent.id
         and b.acked_at is null
         and b.status in ('committed', 'released', 'uncertain')
         and (case when p_action in ('submit_result', 'fail_run')
                   then b.run_id = (a ->> 'run_id')::uuid
                   else b.task_id = (a ->> 'task_id')::uuid end);
      if not found then
        raise exception 'reservation cannot be acknowledged for this action' using errcode = '55000';
      end if;
    end if;
    perform set_config('w2.verified_agent', '', true);
  exception when others then
    get stacked diagnostics v_err_code = returned_sqlstate, v_err_msg = message_text;
    perform set_config('w2.verified_agent', '', true);
    insert into public.agent_api_requests (credential_id, agent_id, action, via, tick_id, ok, error_code, error_message, duration_ms)
    values (v_cred.id, v_agent.id, left(coalesce(p_action, '?'), 50), v_via, v_tick_id, false, v_err_code, left(v_err_msg, 1000),
            (extract(epoch from clock_timestamp() - v_started) * 1000)::int);
    return jsonb_build_object('ok', false, 'error', v_err_code, 'message', v_err_msg, 'agent', v_agent.code);
  end;

  insert into public.agent_api_requests (credential_id, agent_id, action, via, tick_id, ok, duration_ms)
  values (v_cred.id, v_agent.id, p_action, v_via, v_tick_id, true,
          (extract(epoch from clock_timestamp() - v_started) * 1000)::int);
  return jsonb_build_object('ok', true, 'agent', v_agent.code, 'result', v_result);
end;
$$;

-- 8-2. 워커 tick 시작: 비상 정지/스위치/모드 검사 + 동시 실행 1개 보장
create or replace function public.svc_worker_begin_tick(
  p_trigger text,
  p_requested_by uuid default null,
  p_lease_seconds integer default 120
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.auto_setting('automation.worker');
  v_mode text := coalesce(v_cfg ->> 'mode', 'mock');
  v_tick public.worker_ticks;
  v_expired integer;
begin
  if p_trigger not in ('manual', 'scheduled', 'test') then
    raise exception 'invalid trigger' using errcode = '22023';
  end if;
  if p_trigger = 'manual' and (p_requested_by is null or not exists (
       select 1 from public.admin_users au join public.roles r on r.code = au.role
        where au.user_id = p_requested_by and au.is_active and r.rank >= 30)) then
    raise exception 'manual tick requires an active admin' using errcode = '42501';
  end if;

  -- 오래된 running tick 정리(임대 만료 → expired)
  update public.worker_ticks set status = 'expired', finished_at = now(), error = 'LEASE_EXPIRED'
   where status = 'running' and lease_expires_at <= now();
  v_expired := private.auto_expire_reservations();

  if coalesce((v_cfg ->> 'emergency_stop')::boolean, false) then
    return jsonb_build_object('started', false, 'reason', 'EMERGENCY_STOP', 'message', '비상 정지 상태입니다.');
  end if;
  if p_trigger = 'scheduled' and not coalesce((v_cfg ->> 'enabled')::boolean, false) then
    return jsonb_build_object('started', false, 'reason', 'DISABLED', 'message', '자동 실행 스위치가 꺼져 있습니다.');
  end if;
  if v_mode = 'live' and not coalesce((v_cfg ->> 'enabled')::boolean, false) then
    return jsonb_build_object('started', false, 'reason', 'LIVE_DISABLED',
                              'message', '실제 호출 모드는 자동 실행 스위치가 켜져 있어야 합니다.');
  end if;

  begin
    insert into public.worker_ticks (trigger, mode, requested_by, lease_expires_at)
    values (p_trigger, v_mode, p_requested_by,
            now() + make_interval(secs => greatest(30, least(900, coalesce(p_lease_seconds, 120)))))
    returning * into v_tick;
  exception when unique_violation then
    return jsonb_build_object('started', false, 'reason', 'ALREADY_RUNNING', 'message', '다른 워커 실행이 진행 중입니다.');
  end;

  perform private.collab_audit('worker.tick_begin', 'worker_ticks', v_tick.id::text,
    jsonb_build_object('trigger', p_trigger, 'mode', v_mode, 'requested_by', p_requested_by, 'expired_reservations', v_expired));
  return jsonb_build_object('started', true, 'tick_id', v_tick.id, 'mode', v_mode, 'config', v_cfg,
                            'lease_expires_at', v_tick.lease_expires_at);
end;
$$;

-- 8-3. tick 임대 연장 + 비상 정지 확인 (각 단계 전에 호출)
create or replace function public.svc_worker_heartbeat(p_tick_id uuid, p_lease_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.worker_ticks := private.auto_running_tick(p_tick_id);
begin
  update public.worker_ticks
     set lease_expires_at = now() + make_interval(secs => greatest(30, least(900, coalesce(p_lease_seconds, 120))))
   where id = v.id
  returning * into v;
  return jsonb_build_object('tick_id', v.id, 'lease_expires_at', v.lease_expires_at);
end;
$$;

-- 8-4. tick 종료
create or replace function public.svc_worker_end_tick(p_tick_id uuid, p_status text, p_summary jsonb default '{}'::jsonb,
                                                      p_error text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.worker_ticks;
begin
  if p_status not in ('completed', 'failed', 'aborted') then
    raise exception 'invalid status' using errcode = '22023';
  end if;
  update public.worker_ticks
     set status = p_status, finished_at = now(), summary = coalesce(p_summary, '{}'::jsonb), error = left(p_error, 4000)
   where id = p_tick_id and status = 'running'
  returning * into v;
  if not found then
    return jsonb_build_object('ended', false, 'reason', 'NOT_RUNNING');
  end if;
  perform private.collab_audit('worker.tick_end', 'worker_ticks', v.id::text,
    jsonb_build_object('status', p_status, 'summary', p_summary, 'error', p_error));
  return jsonb_build_object('ended', true, 'tick_id', v.id, 'status', v.status);
end;
$$;

-- 8-5. 실제 호출용 모델 결정: 에이전트 기본 모델(관리자가 등록한 ai_models) 만. 임의 모델 생성 없음
create or replace function public.svc_worker_model(p_agent text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_agent public.ai_agents;
  v_model public.ai_models;
  v_platform public.ai_platforms;
begin
  select * into v_agent from public.ai_agents where code = p_agent;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'UNKNOWN_AGENT');
  end if;
  select * into v_platform from public.ai_platforms where id = v_agent.platform_id;
  if v_agent.default_model_id is null then
    return jsonb_build_object('ok', false, 'error', 'MODEL_NOT_CONFIGURED', 'platform', v_platform.code,
                              'message', '에이전트 기본 모델이 설정되지 않았습니다 (연결 미설정).');
  end if;
  select * into v_model from public.ai_models where id = v_agent.default_model_id;
  if not v_model.is_enabled then
    return jsonb_build_object('ok', false, 'error', 'MODEL_DISABLED', 'platform', v_platform.code, 'model', v_model.model_code);
  end if;
  if v_model.platform_id is distinct from v_agent.platform_id then
    return jsonb_build_object('ok', false, 'error', 'MODEL_PLATFORM_MISMATCH');
  end if;
  if (v_model.pricing ->> 'input_usd') is null or (v_model.pricing ->> 'output_usd') is null then
    return jsonb_build_object('ok', false, 'error', 'PRICING_NOT_CONFIGURED', 'platform', v_platform.code,
                              'model', v_model.model_code);
  end if;
  return jsonb_build_object('ok', true, 'platform', v_platform.code, 'model', v_model.model_code,
                            'credential_env_var', v_platform.credential_env_var, 'pricing', v_model.pricing);
end;
$$;

-- 8-6. 예산 예약 (원자적, 동시 실행 안전). 한도·모델·모드 미설정이면 거부(fail closed)
--   키는 서버가 작업 상태에서 만든다(호출자·tick 과 무관): 용도:작업:결과버전:순번
--     실행 결과버전 = attempt:(현재 시도 + 1)   — 시도당 실제 호출 1회
--     검수 결과버전 = run:(검수 대상 결과를 만든 실행 id) — 결과 1개당 검수 호출 max_review_calls 회까지
--   같은 작업에 미해결 호출(호출 중·과금 불확실·결과 미기록)이 있으면 관리자 대사 전까지 거부
--   예약은 호출 허가가 아니다: 실제 호출 직전에 svc_budget_dispatch 로 1회만 전환해야 한다
create or replace function public.svc_budget_reserve(
  p_tick_id uuid,
  p_agent text,
  p_task_id uuid,
  p_purpose text,
  p_max_input_tokens integer,
  p_max_output_tokens integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.auto_setting('automation.worker');
  v_limits jsonb := private.auto_setting('budget.limits');
  v_task public.work_tasks;
  v_active public.budget_reservations;
  v_agent public.ai_agents;
  v_model public.ai_models;
  v_platform public.ai_platforms;
  v_rate numeric;
  v_est_usd numeric;
  v_est_krw numeric;
  v_ref text;
  v_used integer;
  v_seq integer;
  v_max_calls integer;
  v_id uuid;
  v_deny text;
begin
  if p_purpose not in ('execute', 'review') then
    raise exception 'purpose must be execute | review' using errcode = '22023';
  end if;
  if coalesce(p_max_input_tokens, 0) <= 0 or coalesce(p_max_output_tokens, 0) <= 0 then
    raise exception 'max tokens must be > 0' using errcode = '22023';
  end if;

  -- 모든 예약은 하나의 잠금으로 직렬화 → 동시 작업이 같은 한도를 함께 통과하지 못함
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  perform private.auto_running_tick(p_tick_id, 'live');
  perform private.auto_expire_reservations();

  select * into v_agent from public.ai_agents where code = p_agent;
  if not found then
    raise exception 'unknown agent: %', p_agent using errcode = 'P0002';
  end if;
  select * into v_task from public.work_tasks where id = p_task_id;
  if not found then
    raise exception 'task not found' using errcode = 'P0002';
  end if;
  if v_task.is_test then
    v_deny := 'TEST_TASK';
  elsif not private.auto_worker_task_type_ok(v_task.task_type) then
    -- 코드·외부 도구 실행이 필요한 작업(development 등)은 텍스트 공급사 워커가 수행·검수하지 않는다(수동/전용 실행기)
    v_deny := 'TASK_TYPE_NOT_SUPPORTED';
  end if;

  -- 결과 버전 (서버가 결정)
  if v_deny is null and p_purpose = 'execute' then
    if not (v_task.status in ('queued', 'assigned')
            or (v_task.status = 'in_progress' and v_task.lock_expires_at <= now())) then
      v_deny := 'TASK_NOT_EXECUTABLE';
    elsif v_task.assigned_agent_id is distinct from v_agent.id then
      v_deny := 'NOT_ASSIGNED';
    elsif v_task.attempt_count >= v_task.max_attempts then
      v_deny := 'ATTEMPTS_EXHAUSTED';
    else
      v_ref := 'attempt:' || (v_task.attempt_count + 1);
      v_max_calls := 1;
    end if;
  elsif v_deny is null then
    if v_task.status <> 'review' then
      v_deny := 'TASK_NOT_IN_REVIEW';
    else
      select 'run:' || r.id into v_ref from public.task_runs r
       where r.task_id = v_task.id and r.status = 'succeeded' order by r.finished_at desc nulls last limit 1;
      if v_ref is null then
        v_deny := 'NO_RESULT';
      elsif exists (select 1 from public.task_runs r where r.id = substr(v_ref, 5)::uuid and r.agent_id = v_agent.id) then
        v_deny := 'SELF_REVIEW';
      end if;
      v_max_calls := greatest(1, least(5, coalesce((v_cfg ->> 'max_review_calls')::int, 2)));
    end if;
  end if;

  -- 미해결 호출이 있으면 같은 작업 자동 호출 금지 (관리자 대사 필요)
  if v_deny is null then
    v_deny := private.auto_task_unresolved(v_task.id);
  end if;

  -- 진행 중 예약(아직 호출 전): 같은 용도·결과버전·에이전트이고, 모델이 그대로이며 입력·출력 상한이 이번 요청을 덮으면 재사용.
  --   상한이 부족하거나 모델이 바뀌었으면 기존 예약을 해제(호출 없음)하고 새로 예약한다. 다른 용도·에이전트면 거부
  if v_deny is null then
    select * into v_active from public.budget_reservations where task_id = v_task.id and status = 'reserved' for update;
    if found then
      if v_active.purpose = p_purpose and v_active.result_ref = v_ref and v_active.agent_id = v_agent.id then
        if v_active.model_id is not distinct from v_agent.default_model_id
           and v_active.max_input_tokens >= p_max_input_tokens
           and v_active.max_output_tokens = p_max_output_tokens
           and v_active.expires_at > now() then
          select * into v_model from public.ai_models where id = v_active.model_id;
          select * into v_platform from public.ai_platforms where id = v_active.platform_id;
          return jsonb_build_object('ok', true, 'reservation_id', v_active.id, 'status', v_active.status, 'reused', true,
                                    'request_key', v_active.request_key, 'estimated_krw', v_active.estimated_krw,
                                    'model', v_model.model_code, 'platform', v_platform.code,
                                    'max_input_tokens', v_active.max_input_tokens,
                                    'max_output_tokens', v_active.max_output_tokens,
                                    'result_ref', v_active.result_ref, 'call_seq', v_active.call_seq);
        end if;
        update public.budget_reservations
           set status = 'released', settled_at = now(), error_code = 'RESERVATION_SUPERSEDED'
         where id = v_active.id;
        perform private.collab_audit('budget.reservation_superseded', 'budget_reservations', v_active.id::text,
          jsonb_build_object('reserved_input', v_active.max_input_tokens, 'requested_input', p_max_input_tokens,
                             'reserved_output', v_active.max_output_tokens, 'requested_output', p_max_output_tokens,
                             'model_changed', v_active.model_id is distinct from v_agent.default_model_id), v_agent.id);
      else
        v_deny := 'CALL_IN_PROGRESS';
      end if;
    end if;
  end if;

  -- 결과버전별 호출 횟수 (released = 호출되지 않았거나 과금 없음이 확인된 것만 제외)
  if v_deny is null then
    select count(*) filter (where status <> 'released'), count(*) into v_used, v_seq
      from public.budget_reservations where task_id = v_task.id and purpose = p_purpose and result_ref = v_ref;
    if v_used >= v_max_calls then
      v_deny := case p_purpose when 'execute' then 'ALREADY_CALLED' else 'REVIEW_CALL_LIMIT' end;
    end if;
  end if;

  if v_deny is null then
    select * into v_platform from public.ai_platforms where id = v_agent.platform_id;
    select * into v_model from public.ai_models where id = v_agent.default_model_id;
    if v_model.id is null or not v_model.is_enabled or v_model.platform_id is distinct from v_platform.id
       or (v_model.pricing ->> 'input_usd') is null or (v_model.pricing ->> 'output_usd') is null then
      v_deny := 'MODEL_NOT_CONFIGURED';
    end if;
  end if;

  if v_deny is null then
    v_rate := coalesce((v_limits ->> 'usd_krw_rate')::numeric, 0);
    v_est_usd := round((p_max_input_tokens * (v_model.pricing ->> 'input_usd')::numeric
                       + p_max_output_tokens * (v_model.pricing ->> 'output_usd')::numeric) / 1000000.0, 6);
    v_est_krw := ceil(v_est_usd * v_rate);
    v_deny := private.auto_limit_violation(v_est_krw, v_est_krw, v_platform.id, v_platform.code, v_task.id);
  end if;

  if v_deny is not null then
    perform private.collab_audit('budget.reserve_denied', 'work_tasks', p_task_id::text,
      jsonb_build_object('reason', v_deny, 'agent', p_agent, 'purpose', p_purpose, 'result_ref', v_ref,
                         'estimated_krw', v_est_krw, 'tick_id', p_tick_id));
    return jsonb_build_object('ok', false, 'error', v_deny, 'estimated_krw', v_est_krw, 'result_ref', v_ref);
  end if;

  insert into public.budget_reservations (request_key, result_ref, call_seq, tick_id, task_id, agent_id, platform_id, model_id,
                                          purpose, max_input_tokens, max_output_tokens, estimated_usd, estimated_krw,
                                          pricing_snapshot, usd_krw_rate, expires_at)
  values (format('%s:%s:%s:%s', p_purpose, v_task.id, v_ref, v_seq + 1), v_ref, v_seq + 1, p_tick_id, v_task.id,
          v_agent.id, v_platform.id, v_model.id, p_purpose, p_max_input_tokens, p_max_output_tokens, v_est_usd, v_est_krw,
          jsonb_build_object('input_usd', (v_model.pricing ->> 'input_usd')::numeric,
                             'output_usd', (v_model.pricing ->> 'output_usd')::numeric),
          v_rate, now() + interval '5 minutes')
  returning id into v_id;

  perform private.collab_audit('budget.reserve', 'budget_reservations', v_id::text,
    jsonb_build_object('task_id', p_task_id, 'agent', p_agent, 'purpose', p_purpose, 'result_ref', v_ref,
                       'model', v_model.model_code, 'estimated_krw', v_est_krw), v_agent.id);
  return jsonb_build_object('ok', true, 'reservation_id', v_id, 'status', 'reserved', 'estimated_krw', v_est_krw,
                            'estimated_usd', v_est_usd, 'model', v_model.model_code, 'platform', v_platform.code,
                            'max_input_tokens', p_max_input_tokens, 'max_output_tokens', p_max_output_tokens,
                            'result_ref', v_ref, 'call_seq', v_seq + 1);
end;
$$;

-- 8-7. 호출 직전 원자적 기록(dispatch). 예약 1건당 1회만 성공한다.
--   직전 재확인: tick 펜싱·비상 정지, 실제 모드·스위치, 모델·가격·환율 변경 여부, 한도(설정이 낮아졌는지), 실행 run 일치
--   실제 송신 값 확인: 워커가 보낼 입력 추정 토큰(p_input_tokens)이 예약 입력 상한 이하이고,
--   출력 상한(p_max_output_tokens)이 예약값과 같아야 한다. 없거나 다르면 호출 없이 해제
--   재확인 실패 → 예약 해제(released, 호출 없음). 성공 → dispatched, 만료 = 호출 제한 시간 + 60초
--   응답의 model·platform·상한이 공급사 호출에 쓸 권위 있는 값이다(워커는 이 값과 다르면 호출하지 않는다)
create or replace function public.svc_budget_dispatch(
  p_reservation_id uuid,
  p_tick_id uuid,
  p_run_id uuid default null,
  p_call_timeout_seconds integer default 25,
  p_input_tokens integer default null,
  p_max_output_tokens integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.auto_setting('automation.worker');
  v_limits jsonb := private.auto_setting('budget.limits');
  r public.budget_reservations;
  v_agent public.ai_agents;
  v_model public.ai_models;
  v_platform public.ai_platforms;
  v_run public.task_runs;
  v_deny text;
begin
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  perform private.auto_running_tick(p_tick_id, 'live');   -- 비상 정지·펜싱: 예외 → 롤백(예약은 만료 후 released)

  select * into r from public.budget_reservations where id = p_reservation_id for update;
  if not found then
    raise exception 'reservation not found' using errcode = 'P0002';
  end if;
  if r.status <> 'reserved' then
    return jsonb_build_object('ok', false, 'error', 'NOT_RESERVED', 'status', r.status);
  end if;
  if r.expires_at <= now() then
    v_deny := 'RESERVATION_EXPIRED';
  elsif v_cfg ->> 'mode' is distinct from 'live' or not coalesce((v_cfg ->> 'enabled')::boolean, false) then
    v_deny := 'MODE_CHANGED';
  elsif p_input_tokens is null or p_max_output_tokens is null or p_input_tokens <= 0 then
    v_deny := 'TOKEN_LIMITS_REQUIRED';
  elsif p_input_tokens > r.max_input_tokens then
    v_deny := 'INPUT_EXCEEDS_RESERVATION';
  elsif p_max_output_tokens is distinct from r.max_output_tokens then
    v_deny := 'OUTPUT_LIMIT_MISMATCH';
  end if;

  if v_deny is null then
    select * into v_agent from public.ai_agents where id = r.agent_id;
    select * into v_model from public.ai_models where id = r.model_id;
    select * into v_platform from public.ai_platforms where id = r.platform_id;
    if v_agent.default_model_id is distinct from r.model_id or not v_model.is_enabled or not v_agent.is_enabled then
      v_deny := 'MODEL_CHANGED';
    elsif (v_model.pricing ->> 'input_usd')::numeric is distinct from (r.pricing_snapshot ->> 'input_usd')::numeric
       or (v_model.pricing ->> 'output_usd')::numeric is distinct from (r.pricing_snapshot ->> 'output_usd')::numeric
       or coalesce((v_limits ->> 'usd_krw_rate')::numeric, 0) is distinct from r.usd_krw_rate then
      v_deny := 'PRICING_CHANGED';
    else
      v_deny := private.auto_limit_violation(r.estimated_krw, 0, r.platform_id, v_platform.code, r.task_id);
    end if;
  end if;

  if v_deny is null and r.purpose = 'execute' then
    select * into v_run from public.task_runs where id = p_run_id;
    if not found or v_run.task_id is distinct from r.task_id or v_run.agent_id is distinct from r.agent_id
       or v_run.status <> 'running' or 'attempt:' || v_run.attempt_no is distinct from r.result_ref then
      v_deny := 'RUN_MISMATCH';
    end if;
  elsif v_deny is null and p_run_id is not null then
    v_deny := 'RUN_MISMATCH';
  end if;
  if v_deny is null and private.auto_task_unresolved(r.task_id) is not null then
    v_deny := private.auto_task_unresolved(r.task_id);
  end if;

  if v_deny is not null then
    update public.budget_reservations set status = 'released', settled_at = now(), error_code = v_deny,
           run_id = coalesce(run_id, p_run_id)
     where id = r.id;
    perform private.collab_audit('budget.dispatch_denied', 'budget_reservations', r.id::text,
      jsonb_build_object('reason', v_deny, 'tick_id', p_tick_id), r.agent_id);
    return jsonb_build_object('ok', false, 'error', v_deny, 'status', 'released');
  end if;

  update public.budget_reservations
     set status = 'dispatched', dispatched_at = now(), tick_id = p_tick_id, run_id = coalesce(p_run_id, run_id),
         expires_at = now() + make_interval(secs => greatest(5, least(40, coalesce(p_call_timeout_seconds, 25))) + 60)
   where id = r.id
  returning * into r;
  perform private.collab_audit('budget.dispatch', 'budget_reservations', r.id::text,
    jsonb_build_object('tick_id', p_tick_id, 'run_id', r.run_id, 'purpose', r.purpose, 'result_ref', r.result_ref), r.agent_id);
  return jsonb_build_object('ok', true, 'reservation_id', r.id, 'status', r.status, 'expires_at', r.expires_at,
                            'model', v_model.model_code, 'platform', v_platform.code,
                            'max_input_tokens', r.max_input_tokens, 'max_output_tokens', r.max_output_tokens);
end;
$$;

-- 8-8. 예산 정산 (예약 시점 가격·환율 사용)
--   committed : 공급사 응답의 실제 토큰으로 비용 계산 → api_usage(is_estimated=false). dispatched 에서만
--   released  : 호출하지 않았음(reserved) 또는 과금 없음이 확실한 경우
--   uncertain : 시간 초과·응답 손상·HTTP 오류 등 과금 여부 불명 → 추정액으로 기록(보수적), 관리자 대사 전 재호출 금지
--   실제 비용이 추정(예약)보다 크면 over_estimate 로 기록·감사 (이후 한도 계산은 실제 비용 사용)
create or replace function public.svc_budget_settle(
  p_reservation_id uuid,
  p_tick_id uuid,
  p_outcome text,
  p_input_tokens integer default null,
  p_output_tokens integer default null,
  p_provider_request_id text default null,
  p_error_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.budget_reservations;
  v_model public.ai_models;
  v_usd numeric;
  v_krw numeric;
  v_usage uuid;
  v_over boolean := false;
begin
  if p_outcome not in ('committed', 'released', 'uncertain') then
    raise exception 'outcome must be committed | released | uncertain' using errcode = '22023';
  end if;
  select * into r from public.budget_reservations where id = p_reservation_id for update;
  if not found then
    raise exception 'reservation not found' using errcode = 'P0002';
  end if;
  if r.status in ('committed', 'released', 'uncertain') then
    -- 멱등: 이미 정산됨 (만료 처리로 uncertain 이 된 경우 포함)
    return jsonb_build_object('ok', true, 'reservation_id', r.id, 'status', r.status, 'idempotent', true,
                              'actual_krw', r.actual_krw);
  end if;
  if r.status = 'reserved' and p_outcome <> 'released' then
    raise exception 'reservation was not dispatched; only released is allowed' using errcode = '55000';
  end if;
  if r.status = 'dispatched' and r.tick_id is distinct from p_tick_id then
    raise exception 'reservation was dispatched by another tick' using errcode = '55000';
  end if;
  select * into v_model from public.ai_models where id = r.model_id;

  if p_outcome = 'committed' then
    if p_input_tokens is null or p_output_tokens is null or p_input_tokens < 0 or p_output_tokens < 0 then
      raise exception 'committed requires actual token counts' using errcode = '22023';
    end if;
    v_usd := round((p_input_tokens * (r.pricing_snapshot ->> 'input_usd')::numeric
                   + p_output_tokens * (r.pricing_snapshot ->> 'output_usd')::numeric) / 1000000.0, 6);
    v_krw := round(v_usd * r.usd_krw_rate, 2);
    v_over := v_krw > r.estimated_krw;
  elsif p_outcome = 'uncertain' then
    v_usd := r.estimated_usd;
    v_krw := r.estimated_krw;
  end if;

  if p_outcome in ('committed', 'uncertain') then
    insert into public.api_usage (platform_id, model_id, agent_id, task_run_id, request_count, input_units, output_units,
                                  unit, cost_usd, cost_krw, is_estimated, meta)
    values (r.platform_id, r.model_id, r.agent_id, r.run_id, 1, coalesce(p_input_tokens, 0), coalesce(p_output_tokens, 0),
            'tokens', v_usd, v_krw, p_outcome = 'uncertain',
            jsonb_build_object('reservation_id', r.id, 'model_code', v_model.model_code, 'channel', 'worker_live',
                               'purpose', r.purpose, 'provider_request_id', p_provider_request_id,
                               'billing_uncertain', p_outcome = 'uncertain', 'error_code', p_error_code,
                               'estimated_krw', r.estimated_krw, 'over_estimate', v_over))
    returning id into v_usage;
  end if;

  update public.budget_reservations
     set status = p_outcome, settled_at = now(), usage_id = v_usage,
         actual_input_tokens = p_input_tokens, actual_output_tokens = p_output_tokens,
         actual_usd = v_usd, actual_krw = v_krw,
         provider_request_id = left(p_provider_request_id, 200), error_code = left(p_error_code, 100)
   where id = r.id;

  perform private.collab_audit(case when v_over then 'budget.over_estimate' else 'budget.settle' end,
    'budget_reservations', r.id::text,
    jsonb_build_object('outcome', p_outcome, 'estimated_krw', r.estimated_krw, 'actual_krw', v_krw,
                       'error_code', p_error_code), r.agent_id);
  return jsonb_build_object('ok', true, 'reservation_id', r.id, 'status', p_outcome, 'actual_krw', v_krw,
                            'estimated_krw', r.estimated_krw, 'over_estimate', v_over, 'usage_id', v_usage);
end;
$$;

-- ---------------------------------------------------------------------
-- 9. 관리자 함수 (private SECURITY DEFINER + public SECURITY INVOKER 래퍼)
-- ---------------------------------------------------------------------

-- 9-1. 에이전트 토큰 발급 (owner). 평문은 이 응답에서 1회만 반환
create or replace function private.auto_issue_agent_token(p_agent text, p_label text, p_expires_days integer default 90)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('owner');
  v_agent public.ai_agents := private.collab_agent(p_agent, false);
  v_max integer := coalesce((private.auto_setting('automation.agent_api') ->> 'max_token_days')::int, 90);
  v_token text;
  v_id uuid;
  v_exp timestamptz;
begin
  if p_label is null or length(trim(p_label)) not between 1 and 100 then
    raise exception 'label is required (1~100 chars)' using errcode = '22023';
  end if;
  if p_expires_days is null or p_expires_days < 1 or p_expires_days > v_max then
    raise exception 'expires_days must be 1~%', v_max using errcode = '22023';
  end if;
  if (select count(*) from public.agent_credentials
       where agent_id = v_agent.id and revoked_at is null and expires_at > now()) >= 2 then
    raise exception '활성 토큰은 에이전트당 2개까지입니다 (교체 시 새 토큰 발급 → 이전 토큰 폐기)' using errcode = '55000';
  end if;
  v_token := 'w2a_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_exp := now() + make_interval(days => p_expires_days);
  insert into public.agent_credentials (agent_id, label, token_prefix, token_hash, created_by, expires_at)
  values (v_agent.id, trim(p_label), left(v_token, 12), private.auto_token_hash(v_token), v_uid, v_exp)
  returning id into v_id;
  perform private.collab_audit('agent_token.issue', 'agent_credentials', v_id::text,
    jsonb_build_object('agent', v_agent.code, 'label', p_label, 'expires_at', v_exp, 'prefix', left(v_token, 12)));
  return jsonb_build_object('id', v_id, 'agent', v_agent.code, 'token', v_token, 'token_prefix', left(v_token, 12),
                            'expires_at', v_exp,
                            'notice', '이 토큰은 지금 한 번만 표시됩니다. 서버 환경변수(비밀 값)에만 저장하십시오.');
end;
$$;

-- 9-2. 토큰 폐기 (admin 이상: 사고 대응은 빠르게)
create or replace function private.auto_revoke_agent_token(p_token_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('admin');
  v public.agent_credentials;
begin
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'reason is required' using errcode = '22023';
  end if;
  update public.agent_credentials
     set revoked_at = now(), revoked_by = v_uid, revoke_reason = left(trim(p_reason), 500)
   where id = p_token_id and revoked_at is null
  returning * into v;
  if not found then
    raise exception 'active token not found' using errcode = 'P0002';
  end if;
  perform private.collab_audit('agent_token.revoke', 'agent_credentials', v.id::text,
    jsonb_build_object('reason', p_reason, 'prefix', v.token_prefix));
  return jsonb_build_object('id', v.id, 'revoked_at', v.revoked_at);
end;
$$;

-- 9-3. 비상 정지: admin 은 켤 수 있고, 해제는 owner 만
create or replace function private.auto_set_emergency_stop(p_stop boolean, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require(case when p_stop then 'admin'::public.admin_role else 'owner'::public.admin_role end);
  v_row public.system_settings;
  v_old jsonb;
  v_aborted integer;
begin
  if p_stop is null or p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'stop flag and reason are required' using errcode = '22023';
  end if;
  select * into v_row from public.system_settings where key = 'automation.worker' for update;
  v_old := v_row.value;
  if coalesce((v_old ->> 'emergency_stop')::boolean, false) = p_stop then
    return jsonb_build_object('emergency_stop', p_stop, 'changed', false);
  end if;
  update public.system_settings
     set value = v_old || jsonb_build_object('emergency_stop', p_stop),
         version = version + 1, updated_by = v_uid, updated_at = now()
   where key = 'automation.worker'
  returning * into v_row;
  insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason, changed_by)
  values ('automation.worker', v_row.version, v_old, v_row.value, 'update',
          case when p_stop then '[비상 정지] ' else '[비상 정지 해제] ' end || trim(p_reason), v_uid);
  -- 실행 중인 tick 은 즉시 중단 처리(펜싱): 이후 워커의 모든 호출이 거부된다
  update public.worker_ticks set status = 'aborted', finished_at = now(), error = 'EMERGENCY_STOP'
   where status = 'running' and p_stop;
  get diagnostics v_aborted = row_count;
  perform private.collab_audit(case when p_stop then 'worker.emergency_stop' else 'worker.emergency_resume' end,
    'system_settings', 'automation.worker', jsonb_build_object('reason', p_reason, 'aborted_ticks', v_aborted));
  return jsonb_build_object('emergency_stop', p_stop, 'changed', true, 'aborted_ticks', v_aborted, 'version', v_row.version);
end;
$$;

-- 9-4. 예약 대사(공급사 청구 화면과 비교해 실제 금액 확정, owner)
create or replace function private.auto_reconcile_reservation(p_reservation_id uuid, p_actual_krw numeric, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('owner');
  r public.budget_reservations;
begin
  if p_actual_krw is null or p_actual_krw < 0 or p_note is null or length(trim(p_note)) = 0 then
    raise exception 'actual_krw (>=0) and note are required' using errcode = '22023';
  end if;
  select * into r from public.budget_reservations where id = p_reservation_id for update;
  if not found then
    raise exception 'reservation not found' using errcode = 'P0002';
  end if;
  if r.status not in ('uncertain', 'committed') or r.usage_id is null then
    raise exception 'only settled reservations with usage can be reconciled (status %)', r.status using errcode = '55000';
  end if;
  update public.api_usage
     set cost_krw = p_actual_krw, is_estimated = false,
         meta = meta || jsonb_build_object('reconciled_by', v_uid, 'reconciled_at', now(), 'reconcile_note', p_note,
                                           'before_krw', cost_krw)
   where id = r.usage_id;
  update public.budget_reservations
     set actual_krw = p_actual_krw, reconciled_by = v_uid, reconciled_at = now(), note = left(p_note, 1000),
         status = case when status = 'uncertain' then 'committed' else status end
   where id = r.id;
  perform private.collab_audit('budget.reconcile', 'budget_reservations', r.id::text,
    jsonb_build_object('before_krw', coalesce(r.actual_krw, r.estimated_krw), 'actual_krw', p_actual_krw, 'note', p_note));
  return jsonb_build_object('reservation_id', r.id, 'actual_krw', p_actual_krw);
end;
$$;

-- 9-5. 실제 호출용 모델 등록·지정 (owner). 모델 ID 는 관리자가 공급사 공식 문서에서 확인해 입력
create or replace function private.auto_set_agent_model(
  p_agent text,
  p_model_code text,
  p_display_name text,
  p_input_usd_per_1m numeric,
  p_output_usd_per_1m numeric,
  p_enabled boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('owner');
  v_agent public.ai_agents := private.collab_agent(p_agent, false);
  v_model_id uuid;
begin
  if p_model_code is null or p_model_code !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{1,99}$' then
    raise exception 'model_code must be the provider model ID (영문·숫자·.-_:/ 2~100자)' using errcode = '22023';
  end if;
  if p_input_usd_per_1m is null or p_output_usd_per_1m is null or p_input_usd_per_1m < 0 or p_output_usd_per_1m < 0
     or p_input_usd_per_1m > 1000 or p_output_usd_per_1m > 1000 then
    raise exception 'prices per 1M tokens must be 0~1000 USD' using errcode = '22023';
  end if;
  if v_agent.platform_id is null then
    raise exception 'agent has no platform' using errcode = '55000';
  end if;
  insert into public.ai_models (platform_id, model_code, display_name, modality, pricing, is_enabled, notes)
  values (v_agent.platform_id, p_model_code, coalesce(nullif(trim(p_display_name), ''), p_model_code), 'text',
          jsonb_build_object('unit', '1M_tokens', 'input_usd', p_input_usd_per_1m, 'output_usd', p_output_usd_per_1m),
          coalesce(p_enabled, true), '관리자 등록 (Phase 2-B 워커용)')
  on conflict (platform_id, model_code) do update
     set display_name = excluded.display_name, pricing = excluded.pricing, is_enabled = excluded.is_enabled
  returning id into v_model_id;
  update public.ai_agents set default_model_id = v_model_id where id = v_agent.id;
  perform private.collab_audit('agent.model_set', 'ai_agents', v_agent.id::text,
    jsonb_build_object('model_code', p_model_code, 'input_usd_per_1m', p_input_usd_per_1m,
                       'output_usd_per_1m', p_output_usd_per_1m, 'enabled', p_enabled, 'by', v_uid));
  return jsonb_build_object('agent', v_agent.code, 'model_id', v_model_id, 'model_code', p_model_code);
end;
$$;

-- 9-6. 자동화 현황 (viewer 이상 조회, 토큰 목록은 admin 이상)
create or replace function private.auto_get_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('viewer');
  v_is_admin boolean := private.has_min_role('admin');
  v_cfg jsonb := private.auto_setting('automation.worker');
  v_last public.worker_ticks;
  v_month timestamptz := private.auto_period_start('month');
  v_day timestamptz := private.auto_period_start('day');
begin
  select * into v_last from public.worker_ticks order by started_at desc limit 1;
  return jsonb_build_object(
    'worker', v_cfg,
    'agent_api', private.auto_setting('automation.agent_api'),
    'budget_limits', private.auto_setting('budget.limits'),
    'budget_monthly', private.auto_setting('budget.monthly_krw'),
    'scheduled_deployed', false,
    'last_tick', case when v_last.id is null then null else to_jsonb(v_last) end,
    'next_tick_at', case
        when coalesce((v_cfg ->> 'enabled')::boolean, false) and not coalesce((v_cfg ->> 'emergency_stop')::boolean, false)
             and v_last.id is not null
        then v_last.started_at + make_interval(mins => coalesce((v_cfg ->> 'tick_interval_minutes')::int, 15))
        end,
    'recent_ticks', (
      select coalesce(jsonb_agg(to_jsonb(t) order by t.started_at desc), '[]'::jsonb)
      from (select * from public.worker_ticks order by started_at desc limit 10) t
    ),
    'spend', jsonb_build_object(
      'month_krw', private.auto_spend_krw(v_month),
      'day_krw', private.auto_spend_krw(v_day),
      'by_platform', (
        select coalesce(jsonb_object_agg(p.code, private.auto_spend_krw(v_month, p.id)), '{}'::jsonb)
        from public.ai_platforms p
      ),
      'estimated_month_krw', (select coalesce(sum(cost_krw), 0) from public.api_usage
                               where occurred_at >= v_month and is_estimated)
    ),
    'reservations', (
      select jsonb_build_object(
        'reserved', count(*) filter (where status = 'reserved'),
        'dispatched', count(*) filter (where status = 'dispatched'),
        'committed', count(*) filter (where status = 'committed'),
        'released', count(*) filter (where status = 'released'),
        'uncertain', count(*) filter (where status = 'uncertain' and reconciled_at is null),
        -- 관리자 대사가 필요해 같은 작업의 자동 호출을 막고 있는 건
        'unresolved', count(*) filter (where reconciled_at is null and (status = 'uncertain'
                                        or (status = 'committed' and acked_at is null))),
        'recent', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', b.id, 'status', b.status, 'purpose', b.purpose, 'task_id', b.task_id, 'agent', a.code,
            'model', m.model_code, 'estimated_krw', b.estimated_krw, 'actual_krw', b.actual_krw,
            'result_ref', b.result_ref, 'call_seq', b.call_seq, 'acked_at', b.acked_at,
            'needs_reconcile', b.reconciled_at is null and (b.status = 'uncertain'
                                 or (b.status = 'committed' and b.acked_at is null)),
            'error_code', b.error_code, 'reserved_at', b.reserved_at, 'reconciled_at', b.reconciled_at)
            order by b.reserved_at desc)
          from (select * from public.budget_reservations order by reserved_at desc limit 20) b
          left join public.ai_agents a on a.id = b.agent_id
          left join public.ai_models m on m.id = b.model_id
        ), '[]'::jsonb)
      )
      from public.budget_reservations
    ),
    'agents', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'code', a.code, 'name', a.name, 'is_enabled', a.is_enabled, 'status', a.status,
        'last_heartbeat_at', a.last_heartbeat_at, 'platform', p.code, 'credential_env_var', p.credential_env_var,
        'model', m.model_code, 'model_enabled', m.is_enabled, 'model_pricing', m.pricing,
        'active_tokens', (select count(*) from public.agent_credentials c
                           where c.agent_id = a.id and c.revoked_at is null and c.expires_at > now()),
        'requests_24h', (select count(*) from public.agent_api_requests q
                          where q.agent_id = a.id and q.created_at > now() - interval '24 hours'),
        'failed_24h', (select count(*) from public.agent_api_requests q
                        where q.agent_id = a.id and q.created_at > now() - interval '24 hours' and not q.ok)
      ) order by a.code), '[]'::jsonb)
      from public.ai_agents a
      left join public.ai_platforms p on p.id = a.platform_id
      left join public.ai_models m on m.id = a.default_model_id
    ),
    'tokens', case when v_is_admin then (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', c.id, 'agent', a.code, 'label', c.label, 'token_prefix', c.token_prefix, 'created_at', c.created_at,
        'expires_at', c.expires_at, 'revoked_at', c.revoked_at, 'revoke_reason', c.revoke_reason,
        'last_used_at', c.last_used_at, 'use_count', c.use_count) order by c.created_at desc), '[]'::jsonb)
      from public.agent_credentials c join public.ai_agents a on a.id = c.agent_id
    ) else null end,
    'recent_failures', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'created_at', q.created_at, 'agent', a.code, 'action', q.action, 'via', q.via,
        'error_code', q.error_code, 'error_message', q.error_message) order by q.created_at desc), '[]'::jsonb)
      from (select * from public.agent_api_requests where not ok order by created_at desc limit 10) q
      left join public.ai_agents a on a.id = q.agent_id
    ),
    'generated_at', now(),
    'viewer_is_admin', v_is_admin
  );
end;
$$;

create function public.auto_get_status()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select private.auto_get_status();
$$;
create function public.auto_issue_agent_token(p_agent text, p_label text, p_expires_days integer default 90)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.auto_issue_agent_token(p_agent, p_label, p_expires_days);
$$;
create function public.auto_revoke_agent_token(p_token_id uuid, p_reason text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.auto_revoke_agent_token(p_token_id, p_reason);
$$;
create function public.auto_set_emergency_stop(p_stop boolean, p_reason text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.auto_set_emergency_stop(p_stop, p_reason);
$$;
create function public.auto_reconcile_reservation(p_reservation_id uuid, p_actual_krw numeric, p_note text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.auto_reconcile_reservation(p_reservation_id, p_actual_krw, p_note);
$$;
create function public.auto_set_agent_model(p_agent text, p_model_code text, p_display_name text,
                                            p_input_usd_per_1m numeric, p_output_usd_per_1m numeric,
                                            p_enabled boolean default true)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.auto_set_agent_model(p_agent, p_model_code, p_display_name, p_input_usd_per_1m, p_output_usd_per_1m, p_enabled);
$$;

-- ---------------------------------------------------------------------
-- 10. 함수 실행 권한 (최소 권한)
-- ---------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname, n.nspname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'public' and (p.proname like 'svc\_%' or p.proname like 'auto\_%'))
       or (n.nspname = 'private' and (p.proname like 'auto\_%'))
       or (p.proname in ('collab_create_task', 'collab_update_task', 'collab_post_message', 'collab_decide_approval',
                         'collab_set_hold', 'collab_retry_task', 'collab_cancel_task', 'collab_set_agent_enabled',
                         'update_setting', 'restore_setting') and n.nspname in ('public', 'private'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f.sig);
    if f.nspname = 'public' and f.proname like 'svc\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    elsif f.nspname = 'public' then
      -- invoker 래퍼: 로그인 사용자만
      execute format('grant execute on function %s to authenticated', f.sig);
    elsif f.nspname = 'private' and f.proname in (
        'collab_create_task', 'collab_update_task', 'collab_post_message', 'collab_decide_approval', 'collab_set_hold',
        'collab_retry_task', 'collab_cancel_task', 'collab_set_agent_enabled', 'update_setting', 'restore_setting',
        'auto_get_status', 'auto_issue_agent_token', 'auto_revoke_agent_token', 'auto_set_emergency_stop',
        'auto_reconcile_reservation', 'auto_set_agent_model') then
      -- 래퍼가 호출하는 definer 본체: 로그인 사용자 실행 가능(비노출 스키마), 내부에서 역할 재검사
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
    -- 그 외 private.auto_* 헬퍼: 소유자 외 실행 불가
  end loop;
end;
$$;
