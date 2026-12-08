-- =====================================================================
-- WHITE E AI MARKETING CENTER — Phase 2-C: 정기 자동 실행 (예약 트리거 → 인증된 백그라운드 워커)
--
-- 운영 미적용 신규 파일. 기존 마이그레이션(Phase 1~2-B)은 수정하지 않고 이 파일에서 추가·교체만 한다.
-- 적용 후 확인: supabase/snippets/check_collab_scheduler.sql (읽기 전용) · 롤백: docs/AUTOMATION.md 11절
--
-- 구조 (docs/AUTOMATION.md 11절)
--   Netlify 예약 함수(5분마다, 30초 제한) ── svc_sched_poll ──> "지금 실행할 차례인가?" 판정 + 슬롯 기록 + 1회용 nonce
--        └─ 차례면 HMAC 서명 요청 ──> 백그라운드 함수(15분 제한) ── svc_sched_start(nonce 1회 소모) ──> runTick('scheduled')
--                                                               └─ svc_sched_finish (결과·tick 연결)
--   - 주기의 기준은 서버: automation.worker.tick_interval_minutes(5의 배수). 슬롯 = UTC epoch 를 주기로 나눈 구간.
--     슬롯당 실행 기록 1건(유니크) → 예약 함수가 몇 번 불려도 같은 슬롯은 1회만 실행. 5분 점검과 주기가 항상 맞도록 5의 배수만 허용.
--   - 정기 실행 스위치 automation.schedule.enabled 는 기본 OFF, 켜기는 owner 만. 끄기는 admin 도 가능(비상 정지와 같은 원칙).
--   - 기존 실제 호출 스위치(automation.worker.enabled)·비상 정지·모의/실제 경계·예산 예약·dispatch·ack·대사·작업 유형 제한은 그대로 적용
--     (백그라운드 워커는 기존 runTick 을 trigger='scheduled' 로 실행할 뿐이며 svc_worker_begin_tick 이 다시 검사한다).
--   - 배포 여부는 고정값이 아니라 예약 함수가 남긴 최근 신호(scheduler_beats)로만 판단한다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 설정: 정기 자동 실행 스위치 (기본 OFF, 변경 최소 역할 owner)
-- ---------------------------------------------------------------------
insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
(
  'automation.schedule', 'automation', '정기 자동 실행',
  '서버 예약 실행(5분마다 점검, 실행 주기는 자동 협업 워커의 정기 실행 간격) 켜기/끄기. 켜도 실제 호출 스위치·비상 정지·예산 한도가 모두 적용됩니다. 켜기는 owner 만 가능합니다.',
  '{"enabled":false}'::jsonb, 'owner', true,
  'Netlify 예약 함수(collab-scheduler)가 운영 배포에서 동작할 때만 실행됩니다. 배포 확인은 자동 실행 관리 화면의 최근 신호로 표시됩니다.'
)
on conflict (key) do nothing;

-- 값 검증(설정 화면·복원·직접 수정 모두): automation.schedule 은 {"enabled": boolean} 만,
-- automation.worker.tick_interval_minutes 는 5의 배수(예약 함수 점검 주기 5분과 실제 주기를 일치시키기 위해)
create or replace function private.sched_validate_settings()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.key = 'automation.schedule' then
    if jsonb_typeof(new.value) is distinct from 'object'
       or jsonb_typeof(new.value -> 'enabled') is distinct from 'boolean'
       or (select count(*) from jsonb_object_keys(new.value)) <> 1 then
      raise exception 'invalid value: automation.schedule must be {"enabled": true|false}' using errcode = '22023';
    end if;
  elsif new.key = 'automation.worker' and jsonb_typeof(new.value -> 'tick_interval_minutes') = 'number' then
    if (new.value ->> 'tick_interval_minutes')::numeric % 5 <> 0 then
      raise exception 'invalid value: tick_interval_minutes must be a multiple of 5 (정기 실행 점검 주기 5분과 일치)'
        using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.sched_validate_settings() from public, anon, authenticated, service_role;
create trigger system_settings_sched_validate
  before insert or update of value on public.system_settings
  for each row execute function private.sched_validate_settings();

-- ---------------------------------------------------------------------
-- 2. 예약 함수 신호(배포 근거) · 정기 실행 기록
-- ---------------------------------------------------------------------
create table public.scheduler_beats (
  id                smallint primary key default 1 check (id = 1),
  last_seen_at      timestamptz not null,
  deploy_id         text,
  deploy_context    text,
  deploy_published  boolean,
  last_decision     text not null,            -- dispatched | skipped
  last_reason       text,                     -- 건너뛴 이유(차단 사유) 또는 null
  last_run_id       uuid,
  beats_total       bigint not null default 0
);

create table public.schedule_runs (
  id               uuid primary key default gen_random_uuid(),
  slot_at          timestamptz not null unique,        -- 주기 슬롯 시작(UTC epoch 정렬). 슬롯당 1건 = 멱등 키
  interval_minutes integer not null check (interval_minutes >= 5 and interval_minutes % 5 = 0),
  mode             text not null check (mode in ('mock', 'live')),
  status           text not null default 'dispatched'
                   check (status in ('dispatched', 'running', 'completed', 'failed', 'skipped', 'lost')),
  nonce_hash       text,                               -- 1회용 실행 nonce 의 SHA-256 (시작 시 소모 → null)
  deploy_id        text,
  dispatched_at    timestamptz not null default now(),
  started_at       timestamptz,
  finished_at      timestamptz,
  start_attempts   integer not null default 0,         -- 백그라운드 시작 요청 횟수(플랫폼 재시도·재전송 포함)
  tick_id          uuid references public.worker_ticks (id) on delete set null,
  reason           text,
  summary          jsonb not null default '{}'::jsonb
);
-- 동시에 진행 중인 정기 실행은 1개
create unique index schedule_runs_one_active on public.schedule_runs ((true)) where status in ('dispatched', 'running');
create index schedule_runs_dispatched_idx on public.schedule_runs (dispatched_at desc);

alter table public.scheduler_beats enable row level security;
alter table public.schedule_runs enable row level security;
revoke all on table public.scheduler_beats, public.schedule_runs from anon, authenticated;
grant all on table public.scheduler_beats, public.schedule_runs to service_role;

-- 시작되지 않은 트리거 10분, 실행 중 30분(백그라운드 15분 제한 + 여유)이 지나면 회수(lost). 실행은 이미 끝났거나 중단된 것
create or replace function private.sched_reap()
returns integer
language plpgsql
set search_path = ''
as $$
declare
  n integer;
begin
  update public.schedule_runs
     set status = 'lost', finished_at = now(), nonce_hash = null,
         reason = case when status = 'dispatched' then 'NOT_STARTED' else 'NOT_FINISHED' end
   where (status = 'dispatched' and dispatched_at < now() - interval '10 minutes')
      or (status = 'running' and started_at < now() - interval '30 minutes');
  get diagnostics n = row_count;
  return n;
end;
$$;

-- 지금 정기 실행을 막는 이유(없으면 null). 예약 함수 판정·화면 표시가 같은 규칙을 쓴다
create or replace function private.sched_block_reason(p_deploy_context text, p_published boolean)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_w jsonb := private.auto_setting('automation.worker');
  v_s jsonb := private.auto_setting('automation.schedule');
  v_int numeric := (v_w ->> 'tick_interval_minutes')::numeric;
begin
  if p_deploy_context is distinct from 'production' or not coalesce(p_published, false) then
    return 'NOT_PRODUCTION_DEPLOY';
  elsif coalesce((v_s ->> 'enabled')::boolean, false) is not true then
    return 'SCHEDULE_DISABLED';
  elsif coalesce((v_w ->> 'emergency_stop')::boolean, false) then
    return 'EMERGENCY_STOP';
  elsif coalesce((v_w ->> 'enabled')::boolean, false) is not true then
    return 'WORKER_DISABLED';
  elsif v_int is null or v_int < 5 or v_int % 5 <> 0 then
    return 'INTERVAL_NOT_ALIGNED';
  end if;
  return null;
end;
$$;

create or replace function private.sched_slot(p_at timestamptz, p_interval_minutes integer)
returns timestamptz
language sql
immutable
set search_path = ''
as $$
  select to_timestamp(floor(extract(epoch from p_at) / (p_interval_minutes * 60)) * (p_interval_minutes * 60));
$$;

-- ---------------------------------------------------------------------
-- 3. 서버 전용 RPC (service_role)
-- ---------------------------------------------------------------------
-- 3-1. 예약 함수 점검: 신호 기록 + 차례 판정 + 슬롯 기록(1회) + 1회용 nonce 발급
create or replace function public.svc_sched_poll(p_deploy_id text, p_deploy_context text, p_published boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_w jsonb;
  v_int integer;
  v_slot timestamptz;
  v_reason text;
  v_run public.schedule_runs;
  v_nonce text;
  v_reaped integer;
begin
  -- 점검끼리 직렬화(예약 함수 중복 호출·재시도)
  perform pg_advisory_xact_lock(hashtext('w2.scheduler.poll'));
  v_reaped := private.sched_reap();
  v_w := private.auto_setting('automation.worker');
  v_int := (v_w ->> 'tick_interval_minutes')::integer;
  v_reason := private.sched_block_reason(p_deploy_context, p_published);

  if v_reason is null and exists (select 1 from public.schedule_runs where status in ('dispatched', 'running')) then
    v_reason := 'PREVIOUS_RUN_ACTIVE';
  end if;
  if v_reason is null then
    v_slot := private.sched_slot(now(), v_int);
    if exists (select 1 from public.schedule_runs where slot_at = v_slot) then
      v_reason := 'SLOT_DONE';
    end if;
  end if;
  -- 관리자 수동 실행 등 다른 tick 이 진행 중이면 슬롯을 쓰지 않고 다음 점검(5분 뒤, 같은 슬롯 안)에서 다시 판정
  if v_reason is null and exists (select 1 from public.worker_ticks where status = 'running' and lease_expires_at > now()) then
    v_reason := 'TICK_RUNNING';
  end if;

  if v_reason is null then
    v_nonce := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
    insert into public.schedule_runs (slot_at, interval_minutes, mode, nonce_hash, deploy_id)
    values (v_slot, v_int, coalesce(v_w ->> 'mode', 'mock'), encode(sha256(convert_to(v_nonce, 'UTF8')), 'hex'), p_deploy_id)
    returning * into v_run;
    perform private.collab_audit('scheduler.dispatch', 'schedule_runs', v_run.id::text,
      jsonb_build_object('slot_at', v_slot, 'interval_minutes', v_int, 'mode', v_run.mode, 'deploy_id', p_deploy_id));
  end if;

  insert into public.scheduler_beats as b (id, last_seen_at, deploy_id, deploy_context, deploy_published,
                                           last_decision, last_reason, last_run_id, beats_total)
  values (1, now(), p_deploy_id, p_deploy_context, p_published,
          case when v_run.id is null then 'skipped' else 'dispatched' end, v_reason, v_run.id, 1)
  on conflict (id) do update
     set last_seen_at = excluded.last_seen_at, deploy_id = excluded.deploy_id, deploy_context = excluded.deploy_context,
         deploy_published = excluded.deploy_published, last_decision = excluded.last_decision,
         last_reason = excluded.last_reason, last_run_id = coalesce(excluded.last_run_id, b.last_run_id),
         beats_total = b.beats_total + 1;

  return jsonb_build_object('due', v_run.id is not null, 'reason', v_reason, 'run_id', v_run.id, 'nonce', v_nonce,
                            'slot_at', v_slot, 'interval_minutes', v_int, 'mode', v_run.mode, 'reaped', v_reaped);
end;
$$;

-- 3-2. 백그라운드 워커 시작: nonce 1회 소모(재전송·플랫폼 재시도 거부) + 직전 재확인
create or replace function public.svc_sched_start(p_run_id uuid, p_nonce text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.schedule_runs;
  v_reason text;
begin
  select * into r from public.schedule_runs where id = p_run_id for update;
  if not found then
    perform private.collab_audit('scheduler.start_rejected', 'schedule_runs', coalesce(p_run_id::text, '?'),
      jsonb_build_object('reason', 'UNKNOWN_RUN'));
    return jsonb_build_object('ok', false, 'reason', 'UNKNOWN_RUN');
  end if;
  update public.schedule_runs set start_attempts = start_attempts + 1 where id = r.id;

  if r.status <> 'dispatched' or r.nonce_hash is null then
    v_reason := 'ALREADY_STARTED_OR_CLOSED';   -- 재전송·플랫폼 재시도: 같은 실행을 두 번 하지 않는다
  elsif p_nonce is null or encode(sha256(convert_to(p_nonce, 'UTF8')), 'hex') <> r.nonce_hash then
    v_reason := 'BAD_NONCE';
  elsif r.dispatched_at < now() - interval '10 minutes' then
    update public.schedule_runs set status = 'lost', finished_at = now(), nonce_hash = null, reason = 'START_TOO_LATE'
     where id = r.id;
    v_reason := 'START_TOO_LATE';
  end if;
  if v_reason is not null then
    perform private.collab_audit('scheduler.start_rejected', 'schedule_runs', r.id::text,
      jsonb_build_object('reason', v_reason, 'status', r.status));
    return jsonb_build_object('ok', false, 'reason', v_reason);
  end if;

  -- 트리거 이후 스위치·비상 정지·모드가 바뀌었으면 실행하지 않고 슬롯을 닫는다 (배포 조건은 트리거 시 확인됨)
  v_reason := private.sched_block_reason('production', true);
  if v_reason is null and coalesce(private.auto_setting('automation.worker') ->> 'mode', 'mock') <> r.mode then
    v_reason := 'MODE_CHANGED';
  end if;
  if v_reason is not null then
    update public.schedule_runs set status = 'skipped', finished_at = now(), nonce_hash = null, reason = v_reason
     where id = r.id;
    perform private.collab_audit('scheduler.start_skipped', 'schedule_runs', r.id::text, jsonb_build_object('reason', v_reason));
    return jsonb_build_object('ok', false, 'reason', v_reason);
  end if;

  update public.schedule_runs set status = 'running', started_at = now(), nonce_hash = null where id = r.id;
  return jsonb_build_object('ok', true, 'run_id', r.id, 'mode', r.mode, 'slot_at', r.slot_at);
end;
$$;

-- 3-3. 정기 실행 종료 기록 (running 인 실행만)
create or replace function public.svc_sched_finish(p_run_id uuid, p_status text, p_tick_id uuid default null,
                                                   p_reason text default null, p_summary jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.schedule_runs;
begin
  if p_status not in ('completed', 'failed', 'skipped') then
    raise exception 'invalid status' using errcode = '22023';
  end if;
  update public.schedule_runs
     set status = p_status, finished_at = now(), reason = left(p_reason, 300),
         tick_id = case when p_tick_id is not null and exists (select 1 from public.worker_ticks t where t.id = p_tick_id)
                        then p_tick_id end,
         summary = coalesce(p_summary, '{}'::jsonb)
   where id = p_run_id and status = 'running'
  returning * into r;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'NOT_RUNNING');
  end if;
  perform private.collab_audit('scheduler.finish', 'schedule_runs', r.id::text,
    jsonb_build_object('status', p_status, 'tick_id', r.tick_id, 'reason', p_reason));
  return jsonb_build_object('ok', true, 'status', r.status);
end;
$$;

-- 3-4. 트리거 전송 실패: 아직 시작되지 않은 실행만 닫는다(늦게 도착한 시작 요청은 ALREADY_STARTED_OR_CLOSED 로 거부됨)
create or replace function public.svc_sched_abandon(p_run_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.schedule_runs set status = 'failed', finished_at = now(), nonce_hash = null, reason = left(coalesce(p_reason, 'TRIGGER_FAILED'), 300)
   where id = p_run_id and status = 'dispatched';
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'NOT_DISPATCHED');
  end if;
  perform private.collab_audit('scheduler.trigger_failed', 'schedule_runs', p_run_id::text, jsonb_build_object('reason', p_reason));
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------------------------------------------------------------------
-- 4. 관리자 RPC
-- ---------------------------------------------------------------------
-- 4-1. 정기 실행 켜기(owner) / 끄기(admin 이상). 설정 이력·감사 기록
create or replace function private.auto_set_schedule(p_enabled boolean, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require(case when p_enabled then 'owner'::public.admin_role else 'admin'::public.admin_role end);
  v_row public.system_settings;
  v_old jsonb;
begin
  if p_enabled is null or p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'enabled flag and reason are required' using errcode = '22023';
  end if;
  select * into v_row from public.system_settings where key = 'automation.schedule' for update;
  if not found then
    raise exception 'setting not found: automation.schedule' using errcode = 'P0002';
  end if;
  v_old := v_row.value;
  if coalesce((v_old ->> 'enabled')::boolean, false) = p_enabled then
    return jsonb_build_object('enabled', p_enabled, 'changed', false);
  end if;
  update public.system_settings
     set value = jsonb_build_object('enabled', p_enabled), version = version + 1, updated_by = v_uid, updated_at = now()
   where key = 'automation.schedule'
  returning * into v_row;
  insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason, changed_by)
  values ('automation.schedule', v_row.version, v_old, v_row.value, 'update',
          case when p_enabled then '[정기 실행 켜기] ' else '[정기 실행 끄기] ' end || trim(p_reason), v_uid);
  perform private.collab_audit(case when p_enabled then 'scheduler.enable' else 'scheduler.disable' end,
    'system_settings', 'automation.schedule', jsonb_build_object('reason', p_reason));
  return jsonb_build_object('enabled', p_enabled, 'changed', true, 'version', v_row.version);
end;
$$;

create function public.auto_set_schedule(p_enabled boolean, p_reason text)
returns jsonb language sql security invoker set search_path = '' as $$
  select private.auto_set_schedule(p_enabled, p_reason);
$$;

-- 4-2. 정기 실행 현황(근거 있는 값만): 배포 신호, 스위치, 차단 사유, 최근 성공·실패, 다음 예정
--   배포 확인 = 운영(published) 배포의 예약 함수 신호가 최근 12분(점검 5분 × 2 + 여유) 안에 있음
create or replace function private.sched_status()
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_w jsonb := private.auto_setting('automation.worker');
  v_b public.scheduler_beats;
  v_int integer := (v_w ->> 'tick_interval_minutes')::integer;
  v_deployed boolean;
  v_block text;
  v_slot timestamptz;
  v_next timestamptz;
begin
  select * into v_b from public.scheduler_beats where id = 1;
  v_deployed := v_b.id is not null and v_b.last_seen_at > now() - interval '12 minutes'
                and v_b.deploy_context = 'production' and coalesce(v_b.deploy_published, false);
  v_block := case when not v_deployed then 'NOT_DEPLOYED' else private.sched_block_reason('production', true) end;
  if v_block is null and v_int is not null and v_int >= 5 and v_int % 5 = 0 then
    v_slot := private.sched_slot(now(), v_int);
    v_next := case when exists (select 1 from public.schedule_runs where slot_at = v_slot)
                   then v_slot + make_interval(mins => v_int) else v_slot end;
    -- 실제 시작은 그 시각 이후 첫 5분 점검(최대 5분 + 함수 기동 지연)
  end if;
  return jsonb_build_object(
    'enabled', coalesce((private.auto_setting('automation.schedule') ->> 'enabled')::boolean, false),
    'interval_minutes', v_int,
    'check_every_minutes', 5,
    'deployed', v_deployed,
    'heartbeat', case when v_b.id is null then null else jsonb_build_object(
        'last_seen_at', v_b.last_seen_at, 'deploy_id', v_b.deploy_id, 'deploy_context', v_b.deploy_context,
        'deploy_published', v_b.deploy_published, 'last_decision', v_b.last_decision, 'last_reason', v_b.last_reason,
        'beats_total', v_b.beats_total) end,
    'blocked_reason', v_block,
    'next_run_at', v_next,
    'last_success', (select to_jsonb(r) - 'nonce_hash' from public.schedule_runs r where status = 'completed'
                      order by dispatched_at desc limit 1),
    'last_failure', (select to_jsonb(r) - 'nonce_hash' from public.schedule_runs r where status in ('failed', 'lost')
                      order by dispatched_at desc limit 1),
    'active', (select to_jsonb(r) - 'nonce_hash' from public.schedule_runs r where status in ('dispatched', 'running') limit 1),
    'recent_runs', (select coalesce(jsonb_agg(to_jsonb(r) - 'nonce_hash' order by r.dispatched_at desc), '[]'::jsonb)
                      from (select * from public.schedule_runs order by dispatched_at desc limit 10) r)
  );
end;
$$;

-- 4-3. 자동화 현황 교체: scheduled_deployed·next_tick_at 을 근거 있는 값으로 (그 외 항목은 2-B 와 동일)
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
  v_sched jsonb := private.sched_status();
begin
  select * into v_last from public.worker_ticks order by started_at desc limit 1;
  return jsonb_build_object(
    'worker', v_cfg,
    'agent_api', private.auto_setting('automation.agent_api'),
    'budget_limits', private.auto_setting('budget.limits'),
    'budget_monthly', private.auto_setting('budget.monthly_krw'),
    -- Phase 2-C: 고정값이 아니라 예약 함수 신호로 판단, 다음 예정은 서버 슬롯 규칙(정기 실행 기록 기준)
    'scheduled_deployed', (v_sched ->> 'deployed')::boolean,
    'schedule', v_sched,
    'last_tick', case when v_last.id is null then null else to_jsonb(v_last) end,
    'next_tick_at', v_sched -> 'next_run_at',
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

-- ---------------------------------------------------------------------
-- 5. 함수 실행 권한 (최소 권한)
-- ---------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname, n.nspname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'public' and p.proname in ('svc_sched_poll', 'svc_sched_start', 'svc_sched_finish', 'svc_sched_abandon',
                                                  'auto_set_schedule'))
       or (n.nspname = 'private' and p.proname in ('sched_reap', 'sched_block_reason', 'sched_slot', 'sched_status',
                                                   'auto_set_schedule'))
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f.sig);
    if f.nspname = 'public' and f.proname like 'svc\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    elsif f.proname = 'auto_set_schedule' then
      -- public invoker 래퍼 + private definer 본체(내부에서 역할 재검사): 로그인 사용자만
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
    -- 그 외 private.sched_* 헬퍼: 소유자 외 실행 불가
  end loop;
end;
$$;
