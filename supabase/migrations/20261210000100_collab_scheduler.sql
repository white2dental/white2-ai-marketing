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
--   - 배포 여부는 고정값이 아니라 운영 게시 배포의 예약 함수가 남긴 최근 신호(scheduler_beats.prod_*)로만 판단한다.
--     비운영 배포의 신호는 별도 열(other_*)에 기록해 운영 신호를 덮어쓰지 않는다.
--   - (GPT 1차 검수 반영) 정기 tick 시작은 svc_sched_begin_tick 이 설정 행을 잠근 채 정기 실행 기록·고정 모드·스위치를 검사하고
--     같은 트랜잭션에서 tick 을 만들어 기록에 1회 연결한다. 이후 정기 실행 OFF·모드 변경·실제 호출 스위치 OFF 가 되면
--     새 예약·새 호출(dispatch)·다음 단계(heartbeat)를 거부한다(private.sched_tick_guard). 이미 보낸 호출의 정산·결과 기록은 막지 않는다.
--   - (GPT 1차 검수 반영) 정기 실행의 성공/실패는 서버가 판정한다: 연결된 tick 의 저장된 상태·요약과 그 tick 의 예약(불확실·미정산)을
--     읽어 completed(성공·할 일 없음·건너뜀만) / failed(작업 실패·부분 실패·과금 불확실·tick 미종료/중단) 로 기록한다.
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
  -- 운영(production + published) 배포의 신호만: 배포 확인·다음 예정·차단 사유 표시의 근거
  prod_seen_at      timestamptz,
  prod_deploy_id    text,
  prod_trigger_ready boolean,                 -- 트리거 서명 비밀·사이트 주소 준비 여부(값 아님)
  prod_decision     text,                     -- dispatched | skipped
  prod_reason       text,                     -- 건너뛴 이유 또는 null
  prod_run_id       uuid,
  prod_beats        bigint not null default 0,
  -- 비운영(미리보기·브랜치·미게시) 신호: 참고용, 운영 신호를 덮어쓰지 않음
  other_seen_at     timestamptz,
  other_deploy_id   text,
  other_context     text,
  other_published   boolean,
  other_beats       bigint not null default 0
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
-- tick 1개는 정기 실행 기록 1건에만 연결
create unique index schedule_runs_tick_once on public.schedule_runs (tick_id) where tick_id is not null;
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
create or replace function public.svc_sched_poll(p_deploy_id text, p_deploy_context text, p_published boolean,
                                                 p_trigger_ready boolean)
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
  -- 트리거 서명 비밀·사이트 주소가 준비되지 않았으면 슬롯을 쓰지 않는다(매 주기 실패 기록 대신 차단 사유로 표시)
  if v_reason is null and coalesce(p_trigger_ready, false) is not true then
    v_reason := 'TRIGGER_NOT_CONFIGURED';
  end if;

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

  insert into public.scheduler_beats (id) values (1) on conflict (id) do nothing;
  if p_deploy_context = 'production' and coalesce(p_published, false) then
    update public.scheduler_beats b
       set prod_seen_at = now(), prod_deploy_id = p_deploy_id, prod_trigger_ready = coalesce(p_trigger_ready, false),
           prod_decision = case when v_run.id is null then 'skipped' else 'dispatched' end, prod_reason = v_reason,
           prod_run_id = coalesce(v_run.id, b.prod_run_id), prod_beats = b.prod_beats + 1
     where id = 1;
  else
    update public.scheduler_beats b
       set other_seen_at = now(), other_deploy_id = p_deploy_id, other_context = p_deploy_context,
           other_published = p_published, other_beats = b.other_beats + 1
     where id = 1;
  end if;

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

-- 3-3. 정기 tick 시작(원자적): 설정 행을 잠근 채 정기 실행 기록(running·미연결)·고정 모드·스위치를 확인하고
--       같은 트랜잭션에서 svc_worker_begin_tick('scheduled') 로 tick 을 만들어 기록에 1회 연결한다.
--       설정 행 잠금(FOR SHARE) 동안 설정 변경(UPDATE)은 이 트랜잭션이 끝날 때까지 기다린다 → 검사와 tick 생성 사이의 경쟁 없음.
--       관리자 수동 실행은 기존 svc_worker_begin_tick('manual') 그대로(호환).
create or replace function public.svc_sched_begin_tick(p_run_id uuid, p_lease_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.schedule_runs;
  v_reason text;
  v_begin jsonb;
begin
  select * into r from public.schedule_runs where id = p_run_id for update;
  if not found or r.status <> 'running' or r.tick_id is not null then
    return jsonb_build_object('started', false, 'reason', 'SCHEDULE_RUN_NOT_STARTABLE',
                              'message', '정기 실행 기록이 시작 가능한 상태가 아닙니다(미시작·종료·이미 연결됨).');
  end if;
  perform 1 from public.system_settings where key in ('automation.worker', 'automation.schedule') for share;
  v_reason := private.sched_block_reason('production', true);
  if v_reason is null and coalesce(private.auto_setting('automation.worker') ->> 'mode', 'mock') <> r.mode then
    v_reason := 'MODE_CHANGED';
  end if;
  if v_reason is not null then
    return jsonb_build_object('started', false, 'reason', v_reason, 'message', '정기 실행 시작 직전 확인에서 차단되었습니다.');
  end if;
  v_begin := public.svc_worker_begin_tick('scheduled', null, p_lease_seconds);
  if not coalesce((v_begin ->> 'started')::boolean, false) then
    return v_begin;
  end if;
  if v_begin ->> 'mode' is distinct from r.mode then
    raise exception 'scheduled tick mode mismatch (% <> %)', v_begin ->> 'mode', r.mode using errcode = '55000';
  end if;
  update public.schedule_runs set tick_id = (v_begin ->> 'tick_id')::uuid where id = r.id;
  return v_begin || jsonb_build_object('schedule_run_id', r.id);
end;
$$;

-- 3-4. 정기 tick 진행 중 차단: 정기 실행 OFF·모드 변경·실제 호출 스위치 OFF·실행 기록 비활성 → 새 예약·새 호출·다음 단계 거부
--      (수동 tick 은 null = 해당 없음). 이미 보낸 호출의 정산(svc_budget_settle)·결과/실패 기록(게이트웨이)은 이 검사를 쓰지 않는다.
create or replace function private.sched_tick_guard(p_tick_id uuid)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  t public.worker_ticks;
  v_w jsonb;
begin
  select * into t from public.worker_ticks where id = p_tick_id;
  if not found or t.trigger <> 'scheduled' then
    return null;
  end if;
  if coalesce((private.auto_setting('automation.schedule') ->> 'enabled')::boolean, false) is not true then
    return 'SCHEDULE_DISABLED';
  end if;
  v_w := private.auto_setting('automation.worker');
  if coalesce(v_w ->> 'mode', 'mock') <> t.mode then
    return 'MODE_CHANGED';
  end if;
  if coalesce((v_w ->> 'enabled')::boolean, false) is not true then
    return 'WORKER_DISABLED';
  end if;
  if not exists (select 1 from public.schedule_runs r where r.tick_id = t.id and r.status = 'running') then
    return 'SCHEDULE_RUN_NOT_ACTIVE';
  end if;
  return null;
end;
$$;

-- 3-5. 정기 실행 종료 기록 (running 인 실행만). 결과는 서버가 판정한다
--   p_kind: 'tick_done'(runTick 이 끝남) | 'not_started'(tick 시작 전 차단) | 'error'(워커 오류)
--   연결된 tick 이 있으면 클라이언트 보고와 무관하게 저장된 tick 상태·요약·예약으로 판정:
--     tick 미종료(running)            → failed  TICK_NOT_CLOSED (완료 확인 실패를 성공으로 표시하지 않음)
--     정기 실행 OFF 등으로 단계 사이에서 멈춤(호출·실패 없음) → skipped  STOPPED_<사유>
--     tick failed/aborted/expired     → failed  TICK_<상태>
--     예약 dispatched(미정산)         → failed  CALL_UNSETTLED
--     예약 uncertain(과금 불확실)      → failed  BILLING_UNCERTAIN
--     실패·오류 > 0                    → failed  PARTIAL_FAILURE(처리 1건 이상) / TASK_FAILED
--     처리(실행·검수) > 0              → completed  outcome=success
--     건너뜀만(예산·설정·유형·시간)     → completed  outcome=skipped_only
--     없음                             → completed  outcome=no_work
create or replace function public.svc_sched_finish(p_run_id uuid, p_kind text, p_reason text default null,
                                                   p_summary jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.schedule_runs;
  t public.worker_ticks;
  v_status text;
  v_reason text;
  v_outcome text;
  v_done integer;
  v_failed integer;
  v_errors integer;
  v_skipped integer;
  v_uncertain integer;
  v_unsettled integer;
begin
  if p_kind not in ('tick_done', 'not_started', 'error') then
    raise exception 'invalid kind' using errcode = '22023';
  end if;
  select * into r from public.schedule_runs where id = p_run_id for update;
  if not found or r.status <> 'running' then
    return jsonb_build_object('ok', false, 'reason', 'NOT_RUNNING');
  end if;

  if r.tick_id is null then
    if p_kind = 'not_started' then
      v_status := 'skipped'; v_outcome := 'not_started'; v_reason := coalesce(p_reason, 'TICK_NOT_STARTED');
    else
      v_status := 'failed'; v_outcome := 'error'; v_reason := coalesce(p_reason, 'NO_TICK');
    end if;
  else
    select * into t from public.worker_ticks where id = r.tick_id;
    select count(*) filter (where status = 'uncertain'), count(*) filter (where status = 'dispatched')
      into v_uncertain, v_unsettled
      from public.budget_reservations where tick_id = r.tick_id;
    v_done := coalesce((t.summary ->> 'executed')::int, 0) + coalesce((t.summary ->> 'reviewed')::int, 0);
    v_failed := coalesce((t.summary ->> 'failed')::int, 0);
    v_errors := coalesce((t.summary ->> 'errors')::int, 0);
    v_skipped := coalesce((t.summary ->> 'skipped')::int, 0);
    v_status := 'failed';
    if t.status = 'running' then
      v_outcome := 'error'; v_reason := 'TICK_NOT_CLOSED';
    elsif t.status = 'aborted' and t.error like '%scheduled tick stopped: %'
          and v_unsettled = 0 and v_uncertain = 0 and v_failed = 0 then
      -- 정기 실행 OFF·모드 변경 등으로 다음 단계 전에 멈춤(호출·실패 없음): 관리자 조치에 따른 중지
      v_status := 'skipped'; v_outcome := 'stopped';
      v_reason := 'STOPPED_' || coalesce(substring(t.error from 'scheduled tick stopped: ([A-Z_]+)'), 'BY_SETTING');
    elsif t.status <> 'completed' then
      v_outcome := 'error'; v_reason := 'TICK_' || upper(t.status);
    elsif v_unsettled > 0 then
      v_outcome := 'uncertain'; v_reason := 'CALL_UNSETTLED';
    elsif v_uncertain > 0 then
      v_outcome := 'uncertain'; v_reason := 'BILLING_UNCERTAIN';
    elsif v_failed + v_errors > 0 then
      v_outcome := case when v_done > 0 then 'partial_failure' else 'task_failed' end;
      v_reason := case when v_done > 0 then 'PARTIAL_FAILURE' else 'TASK_FAILED' end;
    else
      v_status := 'completed';
      v_outcome := case when v_done > 0 then 'success' when v_skipped > 0 then 'skipped_only' else 'no_work' end;
      v_reason := null;
    end if;
  end if;

  update public.schedule_runs
     set status = v_status, finished_at = now(), reason = left(v_reason, 300),
         summary = coalesce(p_summary, '{}'::jsonb) || jsonb_build_object(
           'outcome', v_outcome, 'reported_kind', p_kind, 'reported_reason', left(p_reason, 300),
           'tick_status', t.status, 'tick_summary', case when t.id is null then null else jsonb_build_object(
             'executed', t.summary -> 'executed', 'reviewed', t.summary -> 'reviewed', 'failed', t.summary -> 'failed',
             'skipped', t.summary -> 'skipped', 'errors', t.summary -> 'errors', 'deadline_hit', t.summary -> 'deadline_hit') end,
           'uncertain_reservations', v_uncertain, 'unsettled_reservations', v_unsettled)
   where id = r.id
  returning * into r;
  perform private.collab_audit('scheduler.finish', 'schedule_runs', r.id::text,
    jsonb_build_object('status', r.status, 'outcome', v_outcome, 'tick_id', r.tick_id, 'reason', v_reason));
  return jsonb_build_object('ok', true, 'status', r.status, 'outcome', v_outcome, 'reason', v_reason);
end;
$$;

-- 3-6. 트리거 전송 실패: 아직 시작되지 않은 실행만 닫는다(늦게 도착한 시작 요청은 ALREADY_STARTED_OR_CLOSED 로 거부됨)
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
-- 3-7. 2-B 함수 교체(정기 tick 차단 검사 추가만): heartbeat·예약·dispatch
--      본문은 20261209000100_collab_automation.sql 과 같고(운영 정의 해시 일치 확인), private.sched_tick_guard 검사 1곳씩만 추가.
--      정산(svc_budget_settle)·게이트웨이(결과·실패 기록)는 바꾸지 않는다 → 이미 보낸 호출의 기록은 막지 않음
-- ---------------------------------------------------------------------
create or replace function public.svc_worker_heartbeat(p_tick_id uuid, p_lease_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.worker_ticks := private.auto_running_tick(p_tick_id);
  v_guard text := private.sched_tick_guard(p_tick_id);
begin
  -- Phase 2-C: 정기 tick 이 정기 실행 OFF·모드 변경 등으로 멈춰야 하면 다음 단계로 가지 않는다(워커는 tick 중단)
  if v_guard is not null then
    raise exception 'scheduled tick stopped: %', v_guard using errcode = '55000';
  end if;
  update public.worker_ticks
     set lease_expires_at = now() + make_interval(secs => greatest(30, least(900, coalesce(p_lease_seconds, 120))))
   where id = v.id
  returning * into v;
  return jsonb_build_object('tick_id', v.id, 'lease_expires_at', v.lease_expires_at);
end;
$$;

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
  -- Phase 2-C: 정기 tick 은 정기 실행 ON·고정 모드·실제 호출 스위치·실행 기록 활성일 때만 새 예약
  if private.sched_tick_guard(p_tick_id) is not null then
    perform private.collab_audit('budget.reserve_denied', 'work_tasks', p_task_id::text,
      jsonb_build_object('reason', private.sched_tick_guard(p_tick_id), 'purpose', p_purpose, 'tick_id', p_tick_id));
    return jsonb_build_object('ok', false, 'error', private.sched_tick_guard(p_tick_id));
  end if;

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
  elsif private.sched_tick_guard(p_tick_id) is not null then
    -- Phase 2-C: 정기 tick 의 호출 직전 재확인(정기 실행 OFF·모드 변경 등) → 호출 없이 해제
    v_deny := private.sched_tick_guard(p_tick_id);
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
  -- 운영 게시 배포 신호만 근거(비운영 신호는 other_* 에 따로 기록되어 여기에 영향 없음)
  v_deployed := v_b.prod_seen_at is not null and v_b.prod_seen_at > now() - interval '12 minutes';
  v_block := case when not v_deployed then 'NOT_DEPLOYED' else private.sched_block_reason('production', true) end;
  if v_block is null and v_b.prod_trigger_ready is not true then
    v_block := 'TRIGGER_NOT_CONFIGURED';
  end if;
  -- 다음 예정은 실행 가능할 때만 계산(진행 중 실행이 있어도 다음 슬롯은 계산하되 현재 상태는 active 로 표시)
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
    'heartbeat', case when v_b.prod_seen_at is null then null else jsonb_build_object(
        'last_seen_at', v_b.prod_seen_at, 'deploy_id', v_b.prod_deploy_id, 'trigger_ready', v_b.prod_trigger_ready,
        'last_decision', v_b.prod_decision, 'last_reason', v_b.prod_reason, 'beats_total', v_b.prod_beats) end,
    'other_signal', case when v_b.other_seen_at is null then null else jsonb_build_object(
        'last_seen_at', v_b.other_seen_at, 'deploy_id', v_b.other_deploy_id, 'deploy_context', v_b.other_context,
        'deploy_published', v_b.other_published, 'beats_total', v_b.other_beats) end,
    'blocked_reason', v_block,
    'running_now', exists (select 1 from public.schedule_runs where status in ('dispatched', 'running')),
    'next_run_at', v_next,
    -- 최근 성공 = 실제로 처리(실행·검수)했고 실패·불확실 없음. 할 일 없음·건너뜀만은 성공으로 세지 않는다
    'last_success', (select to_jsonb(r) - 'nonce_hash' from public.schedule_runs r
                      where status = 'completed' and r.summary ->> 'outcome' = 'success'
                      order by dispatched_at desc limit 1),
    'last_completed', (select to_jsonb(r) - 'nonce_hash' from public.schedule_runs r where status = 'completed'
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
    where (n.nspname = 'public' and p.proname in ('svc_sched_poll', 'svc_sched_start', 'svc_sched_begin_tick', 'svc_sched_finish',
                                                  'svc_sched_abandon', 'auto_set_schedule'))
       or (n.nspname = 'private' and p.proname in ('sched_reap', 'sched_block_reason', 'sched_slot', 'sched_status',
                                                   'sched_tick_guard', 'auto_set_schedule'))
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
