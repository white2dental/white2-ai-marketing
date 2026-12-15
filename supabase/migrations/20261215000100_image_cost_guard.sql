-- =====================================================================
-- Phase 3-A 후속 1: 이미지 전용 비용 가드 (운영 미적용 신규 파일, 기존 객체 무수정)
-- 설계: docs/CONTENT_STUDIO.md 7절 · 확인: supabase/snippets/check_image_cost_guard.sql · 롤백: supabase/rollback/
-- 흐름(실패 시 닫힘): svc_image_reserve(최대 비용·한도·예약) → svc_image_dispatch(직전 재확인, 1회) → 공급사 호출
--   → svc_image_settle(committed | released(NOT_SENT) | uncertain=최대 비용, 대사 전 재호출 차단)
-- 텍스트 원장(budget_reservations·api_usage)과 서로 읽거나 쓰지 않음. 워커 비상 정지는 공유.
-- 기본 OFF·한도 0·단가표 비어 있음(owner 가 공식 URL 과 함께 등록). 표 직접 권한 없음(service_role 포함).
-- 실제 공급사는 미연동(서버 PROVIDER_NOT_CONNECTED). 참조 이미지는 외부 전송 허용 자산만(현재 없음).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 설정 (기본 OFF · 한도 미설정, owner 만 변경 / 비상 정지는 admin 도 켤 수 있음)
-- ---------------------------------------------------------------------
insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
(
  'image.cost_guard', 'budget', '이미지 생성 비용 가드',
  '이미지 전용 한도(원)·환율·1회 장수·작업당 호출 수. 0 = 미설정 → 실제 이미지 호출 차단. 텍스트 예산과 별도.',
  '{"enabled":false,"emergency_stop":false,"usd_krw_rate":0,"per_call_max_krw":0,"per_job_krw":0,"daily_krw":0,"monthly_krw":0,'
  '"by_provider_monthly_krw":{},"max_images_per_call":1,"max_calls_per_job":3,"reservation_ttl_seconds":300,"call_timeout_seconds":120}'::jsonb,
  'owner', false,
  '비용 가드는 구현, 실제 이미지 공급사는 미연동(연동·키 등록은 별도 승인).'
)
on conflict (key) do nothing;
insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason)
select key, 1, null, value, 'create', '초기 기본값 (Phase 3-A 후속 1 이미지 비용 가드 마이그레이션)'
from public.system_settings where key = 'image.cost_guard'
  and not exists (select 1 from public.setting_history h where h.setting_key = 'image.cost_guard');

create or replace function private.imgcost_validate_settings()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v jsonb := new.value;
  k text;
  allowed constant text[] := array['enabled', 'emergency_stop', 'usd_krw_rate', 'per_call_max_krw', 'per_job_krw', 'daily_krw',
    'monthly_krw', 'by_provider_monthly_krw', 'max_images_per_call', 'max_calls_per_job', 'reservation_ttl_seconds',
    'call_timeout_seconds'];
begin
  if new.key <> 'image.cost_guard' then
    return new;
  end if;
  if jsonb_typeof(v) is distinct from 'object' then
    raise exception 'invalid value: image.cost_guard must be an object' using errcode = '22023';
  end if;
  for k in select jsonb_object_keys(v) loop
    if not (k = any (allowed)) then
      raise exception 'invalid value: unknown key image.cost_guard.%', k using errcode = '22023';
    end if;
  end loop;
  foreach k in array allowed loop
    if not (v ? k) then
      raise exception 'invalid value: missing key image.cost_guard.%', k using errcode = '22023';
    end if;
  end loop;
  if jsonb_typeof(v -> 'enabled') <> 'boolean' or jsonb_typeof(v -> 'emergency_stop') <> 'boolean' then
    raise exception 'invalid value: image.cost_guard enabled/emergency_stop must be boolean' using errcode = '22023';
  end if;
  foreach k in array array['usd_krw_rate', 'per_call_max_krw', 'per_job_krw', 'daily_krw', 'monthly_krw'] loop
    if jsonb_typeof(v -> k) <> 'number' or (v ->> k)::numeric < 0 or (v ->> k)::numeric > 100000000 then
      raise exception 'invalid value: image.cost_guard.% must be a number 0..100000000 (0 = 미설정)', k using errcode = '22023';
    end if;
  end loop;
  if jsonb_typeof(v -> 'by_provider_monthly_krw') <> 'object' then
    raise exception 'invalid value: image.cost_guard.by_provider_monthly_krw must be an object' using errcode = '22023';
  end if;
  for k in select jsonb_object_keys(v -> 'by_provider_monthly_krw') loop
    if k !~ '^[a-z0-9_]{2,40}$' or jsonb_typeof(v -> 'by_provider_monthly_krw' -> k) <> 'number'
       or (v -> 'by_provider_monthly_krw' ->> k)::numeric < 0 then
      raise exception 'invalid value: image.cost_guard.by_provider_monthly_krw.% (공급사 코드, 0 이상 숫자)', k using errcode = '22023';
    end if;
  end loop;
  if jsonb_typeof(v -> 'max_images_per_call') <> 'number' or (v ->> 'max_images_per_call')::numeric not in (1, 2, 3, 4)
     or jsonb_typeof(v -> 'max_calls_per_job') <> 'number' or (v ->> 'max_calls_per_job')::numeric not between 1 and 10
     or (v ->> 'max_calls_per_job')::numeric <> trunc((v ->> 'max_calls_per_job')::numeric)
     or jsonb_typeof(v -> 'reservation_ttl_seconds') <> 'number' or (v ->> 'reservation_ttl_seconds')::numeric not between 60 and 900
     or jsonb_typeof(v -> 'call_timeout_seconds') <> 'number' or (v ->> 'call_timeout_seconds')::numeric not between 10 and 300 then
    raise exception 'invalid value: image.cost_guard limits out of range' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger system_settings_imgcost_validate
  before insert or update of value on public.system_settings
  for each row execute function private.imgcost_validate_settings();

-- ---------------------------------------------------------------------
-- 2. 단가표 (owner 등록, 행 불변 — 변경은 새 버전 등록 + 이전 행 폐기 표시. 공급사 중단은 공급사 월 한도 0)
-- ---------------------------------------------------------------------
create table public.image_price_book (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider ~ '^[a-z0-9_]{2,40}$'),
  model_code text not null check (length(trim(model_code)) between 1 and 100),
  size text not null check (size ~ '^[0-9]{2,5}x[0-9]{2,5}$'),
  quality text not null check (quality in ('low', 'medium', 'high', 'standard', 'hd')),
  -- 과금 단위: 장당 / 토큰(입력·출력 100만 토큰당) / 크레딧(장당 크레딧 × 크레딧 단가)
  billing_unit text not null check (billing_unit in ('per_image', 'per_token', 'per_credit')),
  currency text not null check (currency in ('USD', 'KRW')),
  price jsonb not null,
  price_version text not null check (length(trim(price_version)) between 1 and 60),
  source_url text not null check (source_url ~ '^https://[^[:space:]]{4,}$' and length(source_url) <= 500),
  source_checked_on date not null,
  note text,
  registered_by uuid not null,
  registered_at timestamptz not null default now(),
  retired_at timestamptz,
  retired_by uuid,
  retire_reason text
);
create unique index image_price_book_one_current on public.image_price_book (provider, model_code, size, quality)
  where retired_at is null;
create unique index image_price_book_version_uq on public.image_price_book (provider, model_code, size, quality, price_version);

-- 가격 형식 검증 (단위별 필수 키·양수)
create or replace function private.imgcost_price_valid(p_unit text, p_price jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  keys text[];
  k text;
begin
  if jsonb_typeof(p_price) is distinct from 'object' then
    return false;
  end if;
  keys := case p_unit
    when 'per_image' then array['per_image']
    when 'per_token' then array['input_per_1m', 'output_per_1m', 'max_input_tokens', 'max_output_tokens_per_image']
    when 'per_credit' then array['credits_per_image', 'price_per_credit']
  end;
  if keys is null or (select count(*) from jsonb_object_keys(p_price)) <> cardinality(keys) then
    return false;
  end if;
  foreach k in array keys loop
    if jsonb_typeof(p_price -> k) is distinct from 'number' or (p_price ->> k)::numeric < 0 then
      return false;
    end if;
    -- 입력 토큰 단가만 0 허용(이미지 출력 비용은 반드시 양수)
    if k <> 'input_per_1m' and (p_price ->> k)::numeric = 0 then
      return false;
    end if;
  end loop;
  if p_unit = 'per_token' and ((p_price ->> 'max_input_tokens')::numeric <> trunc((p_price ->> 'max_input_tokens')::numeric)
     or (p_price ->> 'max_output_tokens_per_image')::numeric <> trunc((p_price ->> 'max_output_tokens_per_image')::numeric)) then
    return false;
  end if;
  return true;
end;
$$;
alter table public.image_price_book add constraint image_price_book_price_chk check (private.imgcost_price_valid(billing_unit, price));

-- 단가 행 불변: 삭제 금지, 수정은 폐기 표시(retired_*) 1회만
create or replace function private.imgcost_price_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'image_price_book rows are immutable (폐기 표시만 가능)' using errcode = '42501';
  end if;
  if old.retired_at is not null
     or (to_jsonb(new) - array['retired_at', 'retired_by', 'retire_reason']) <> (to_jsonb(old) - array['retired_at', 'retired_by', 'retire_reason'])
     or new.retired_at is null then
    raise exception 'image_price_book rows are immutable (폐기 표시만 가능)' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger image_price_book_immutable before update or delete on public.image_price_book
  for each row execute function private.imgcost_price_immutable();

-- ---------------------------------------------------------------------
-- 3. 이미지 비용 예약 원장 (텍스트 budget_reservations 와 분리)
-- ---------------------------------------------------------------------
create table public.image_cost_reservations (
  id uuid primary key default gen_random_uuid(),
  request_key text not null unique check (request_key ~ '^[A-Za-z0-9:._-]{8,200}$'), -- 호출자 멱등 키
  content_id uuid references public.contents (id) on delete set null,
  call_seq integer not null check (call_seq >= 1),
  provider text not null,
  model_code text not null,
  size text not null,
  quality text not null,
  image_count integer not null check (image_count between 1 and 4),
  price_id uuid not null references public.image_price_book (id) on delete restrict,
  billing_unit text not null,
  currency text not null,
  price_version text not null,
  price_snapshot jsonb not null, -- 예약 시점 단가 (정산은 이 값으로 → 가격 변경 경쟁 방지)
  usd_krw_rate numeric(12,4), -- 예약 시점 환율 (KRW 단가면 null)
  max_amount numeric(14,6) not null, -- 단가 통화 기준 최대 비용
  max_krw numeric(14,2) not null, -- 원화 최대 비용(올림) — 한도 계산 기준
  -- reserved → dispatched(호출 직전 1회) → committed | released | uncertain
  status text not null default 'reserved'
                        check (status in ('reserved', 'dispatched', 'committed', 'released', 'uncertain')),
  actual_units jsonb,
  actual_amount numeric(14,6),
  actual_krw numeric(14,2),
  over_estimate boolean not null default false,
  provider_request_id text,
  error_code text,
  requested_by uuid,
  reserved_at timestamptz not null default now(),
  expires_at timestamptz not null,
  dispatched_at timestamptz,
  settled_at timestamptz,
  reconciled_by uuid,
  reconciled_at timestamptz,
  note text
);
create index image_cost_reservations_status_idx on public.image_cost_reservations (status, reserved_at desc);
create index image_cost_reservations_content_idx on public.image_cost_reservations (content_id, reserved_at desc);
-- 콘텐츠(작업)당 진행 중 호출 1개 → 동시 호출·중복 예약 차단
create unique index image_cost_reservations_one_active on public.image_cost_reservations (content_id)
  where status in ('reserved', 'dispatched');

alter table public.image_price_book enable row level security;
alter table public.image_cost_reservations enable row level security;
-- 직접 쓰기·읽기 회수: 조회는 image_cost_get_status, 변경은 svc_image_* / image_cost_* 함수로만
revoke all on table public.image_price_book, public.image_cost_reservations from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 4. 헬퍼 (private, 외부 실행 불가)
-- ---------------------------------------------------------------------
create or replace function private.imgcost_cfg()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select value from public.system_settings where key = 'image.cost_guard'), '{}'::jsonb);
$$;

-- 차단 사유(없으면 null): 스위치 → 자체 비상 정지 → 공유 워커 비상 정지
create or replace function private.imgcost_block_reason()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when coalesce((private.imgcost_cfg() ->> 'emergency_stop')::boolean, false) then 'EMERGENCY_STOP'
    when coalesce((private.auto_setting('automation.worker') ->> 'emergency_stop')::boolean, false) then 'WORKER_EMERGENCY_STOP'
    when not coalesce((private.imgcost_cfg() ->> 'enabled')::boolean, false) then 'GUARD_DISABLED'
  end;
$$;

-- 단가 통화 기준 최대 비용 (요청 장수 n)
create or replace function private.imgcost_max_amount(p_unit text, p_price jsonb, p_count integer)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case p_unit
    when 'per_image' then p_count * (p_price ->> 'per_image')::numeric
    when 'per_token' then ((p_price ->> 'max_input_tokens')::numeric * (p_price ->> 'input_per_1m')::numeric
                           + p_count * (p_price ->> 'max_output_tokens_per_image')::numeric * (p_price ->> 'output_per_1m')::numeric)
                          / 1000000.0
    when 'per_credit' then p_count * (p_price ->> 'credits_per_image')::numeric * (p_price ->> 'price_per_credit')::numeric
  end;
$$;

-- 실제 사용량 → 단가 통화 금액. 단위에 맞는 사용량이 없으면 null (정산 거부)
create or replace function private.imgcost_actual_amount(p_unit text, p_price jsonb, p_actual jsonb)
returns numeric
language plpgsql
immutable
set search_path = ''
as $$
declare
  k text;
  keys text[] := case p_unit when 'per_image' then array['images'] when 'per_token' then array['input_tokens', 'output_tokens']
                             when 'per_credit' then array['credits'] end;
begin
  if keys is null or jsonb_typeof(p_actual) is distinct from 'object' then
    return null;
  end if;
  foreach k in array keys loop
    if jsonb_typeof(p_actual -> k) is distinct from 'number' or (p_actual ->> k)::numeric < 0 then
      return null;
    end if;
  end loop;
  return case p_unit
    when 'per_image' then (p_actual ->> 'images')::numeric * (p_price ->> 'per_image')::numeric
    when 'per_token' then ((p_actual ->> 'input_tokens')::numeric * (p_price ->> 'input_per_1m')::numeric
                           + (p_actual ->> 'output_tokens')::numeric * (p_price ->> 'output_per_1m')::numeric) / 1000000.0
    else (p_actual ->> 'credits')::numeric * (p_price ->> 'price_per_credit')::numeric
  end;
end;
$$;

create or replace function private.imgcost_period_start(p_kind text)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select (date_trunc(p_kind, now() at time zone 'Asia/Seoul')) at time zone 'Asia/Seoul';
$$;

-- 지출 = 진행 중 최대 비용 + 정산 실제(불확실은 최대) 비용, released 0
create or replace function private.imgcost_spend_krw(p_since timestamptz, p_provider text default null, p_content uuid default null)
returns numeric
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(case when status = 'released' then 0
                           when status in ('reserved', 'dispatched') then max_krw
                           else coalesce(actual_krw, max_krw) end), 0)
    from public.image_cost_reservations
   where reserved_at >= p_since
     and (p_provider is null or provider = p_provider)
     and (p_content is null or content_id = p_content);
$$;

-- 한도 검사. p_add_krw = 합계에 아직 없는 금액(예약 시 최대 비용, dispatch 시 0)
create or replace function private.imgcost_limit_violation(p_max_krw numeric, p_add_krw numeric, p_provider text, p_content uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c jsonb := private.imgcost_cfg();
  v_per_call numeric := coalesce((c ->> 'per_call_max_krw')::numeric, 0);
  v_per_job numeric := coalesce((c ->> 'per_job_krw')::numeric, 0);
  v_daily numeric := coalesce((c ->> 'daily_krw')::numeric, 0);
  v_monthly numeric := coalesce((c ->> 'monthly_krw')::numeric, 0);
  v_provider numeric := coalesce((c -> 'by_provider_monthly_krw' ->> p_provider)::numeric, 0);
begin
  if v_per_call <= 0 or v_per_job <= 0 or v_daily <= 0 or v_monthly <= 0 then
    return 'BUDGET_NOT_CONFIGURED';
  elsif v_provider <= 0 then
    return 'PROVIDER_BUDGET_NOT_CONFIGURED';
  elsif p_max_krw > v_per_call then
    return 'PER_CALL_LIMIT';
  elsif private.imgcost_spend_krw(private.imgcost_period_start('month')) + p_add_krw > v_monthly then
    return 'MONTHLY_LIMIT';
  elsif private.imgcost_spend_krw(private.imgcost_period_start('month'), p_provider) + p_add_krw > v_provider then
    return 'PROVIDER_MONTHLY_LIMIT';
  elsif private.imgcost_spend_krw(private.imgcost_period_start('day')) + p_add_krw > v_daily then
    return 'DAILY_LIMIT';
  elsif private.imgcost_spend_krw('-infinity'::timestamptz, null, p_content) + p_add_krw > v_per_job then
    return 'JOB_LIMIT';
  end if;
  return null;
end;
$$;

-- 미해결 호출: 같은 콘텐츠 호출 중·불확실 미대사, 같은 공급사 불확실 미대사 → 새 호출 금지
create or replace function private.imgcost_unresolved(p_content uuid, p_provider text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when exists (select 1 from public.image_cost_reservations where content_id = p_content and status = 'dispatched')
      then 'CALL_IN_FLIGHT'
    when exists (select 1 from public.image_cost_reservations
                  where content_id = p_content and status = 'uncertain' and reconciled_at is null)
      then 'BILLING_UNCERTAIN'
    when exists (select 1 from public.image_cost_reservations
                  where provider = p_provider and status = 'uncertain' and reconciled_at is null)
      then 'PROVIDER_BILLING_UNCERTAIN'
  end;
$$;

-- 만료: reserved → released, dispatched → uncertain(최대 비용)
create or replace function private.imgcost_expire()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.image_cost_reservations;
  n integer := 0;
begin
  for r in select * from public.image_cost_reservations
            where status in ('reserved', 'dispatched') and expires_at <= now() for update skip locked loop
    if r.status = 'reserved' then
      update public.image_cost_reservations set status = 'released', settled_at = now(), error_code = 'EXPIRED_NOT_DISPATCHED'
       where id = r.id;
    else
      update public.image_cost_reservations
         set status = 'uncertain', settled_at = now(), error_code = 'DISPATCHED_NOT_SETTLED',
             actual_amount = r.max_amount, actual_krw = r.max_krw
       where id = r.id;
    end if;
    perform private.collab_audit('image_cost.expired', 'image_cost_reservations', r.id::text,
      jsonb_build_object('dispatched', r.status = 'dispatched', 'max_krw', r.max_krw, 'provider', r.provider));
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- 원화 환산: KRW 단가는 그대로, USD 단가는 환율 필요(없으면 null)
create or replace function private.imgcost_to_krw(p_amount numeric, p_currency text, p_rate numeric, p_ceil boolean)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case when p_currency = 'KRW' then case when p_ceil then ceil(p_amount) else round(p_amount, 2) end
              when coalesce(p_rate, 0) > 0 then case when p_ceil then ceil(p_amount * p_rate) else round(p_amount * p_rate, 2) end
         end;
$$;

-- ---------------------------------------------------------------------
-- 5. 서버 전용(service_role) 함수: svc_image_*
-- ---------------------------------------------------------------------

-- 5-1. 예약: 최대 비용 계산 + 한도 + 미해결·중복·경합 차단. 거부도 감사 기록
create or replace function public.svc_image_reserve(
  p_request_key text,
  p_content_id uuid,
  p_provider text,
  p_model_code text,
  p_size text,
  p_quality text,
  p_image_count integer,
  p_reference_asset_ids uuid[] default '{}',
  p_requested_by uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c jsonb;
  v_existing public.image_cost_reservations;
  v_stage text;
  v_price public.image_price_book;
  v_rate numeric;
  v_max numeric;
  v_max_krw numeric;
  v_used integer;
  v_seq integer;
  v_id uuid;
  v_deny text;
begin
  if p_request_key is null or p_request_key !~ '^[A-Za-z0-9:._-]{8,200}$' then
    raise exception 'request_key must match ^[A-Za-z0-9:._-]{8,200}$' using errcode = '22023';
  end if;
  if p_content_id is null or p_provider is null or p_model_code is null or p_size is null or p_quality is null
     or p_image_count is null then
    raise exception 'content, provider, model, size, quality, image_count are required' using errcode = '22023';
  end if;

  -- 전역 잠금으로 직렬화(동시 요청이 같은 한도를 함께 통과 못 함)
  perform pg_advisory_xact_lock(hashtext('w2.image_budget'));
  perform private.imgcost_expire();
  c := private.imgcost_cfg();

  -- 멱등: 같은 키 재요청은 같은 조건일 때만 진행 중 예약을 돌려준다(새 예약·새 과금 없음)
  select * into v_existing from public.image_cost_reservations where request_key = p_request_key;
  if found then
    if v_existing.content_id is distinct from p_content_id or v_existing.provider <> p_provider
       or v_existing.model_code <> p_model_code or v_existing.size <> p_size or v_existing.quality <> p_quality
       or v_existing.image_count <> p_image_count then
      v_deny := 'REQUEST_KEY_CONFLICT';
    elsif v_existing.status <> 'reserved' then
      return jsonb_build_object('ok', false, 'error', 'REQUEST_KEY_USED', 'reservation_id', v_existing.id,
                                'status', v_existing.status);
    elsif private.imgcost_block_reason() is null then
      return jsonb_build_object('ok', true, 'reused', true, 'reservation_id', v_existing.id, 'status', v_existing.status,
                                'max_krw', v_existing.max_krw, 'price_version', v_existing.price_version,
                                'billing_unit', v_existing.billing_unit, 'expires_at', v_existing.expires_at);
    end if;
  end if;

  if v_deny is null then
    v_deny := private.imgcost_block_reason();
  end if;

  if v_deny is null then
    select stage into v_stage from public.studio_briefs where content_id = p_content_id;
    if v_stage is null then
      v_deny := 'CONTENT_NOT_FOUND';
    elsif v_stage not in ('copy_concept', 'production', 'revision') then
      -- 검수·승인·철회·취소 이후에는 새 생성 금지(승인 매니페스트·검수 대상 고정)
      v_deny := 'STAGE_NOT_ALLOWED';
    end if;
  end if;

  -- 참조 이미지: 외부 전송 허용 자산만(현재 제약상 없음) → 원본·잠금·민감·모의 자산 보호
  if v_deny is null and coalesce(cardinality(p_reference_asset_ids), 0) > 0 then
    if exists (select 1 from unnest(p_reference_asset_ids) as rid(id)
                left join public.content_assets a on a.id = rid.id
               where a.id is null or a.content_id is distinct from p_content_id or not a.external_transfer_allowed
                  or a.locked or a.sensitivity <> 'none' or a.is_mock
                  or coalesce(a.asset_role, '') in ('logo', 'doctor_photo', 'clinical_photo', 'final_artwork')
                  or a.sha256_source <> 'server_verified') then
      v_deny := 'REFERENCE_TRANSFER_NOT_ALLOWED';
    end if;
  end if;

  if v_deny is null and (p_image_count < 1 or p_image_count > coalesce((c ->> 'max_images_per_call')::int, 1)) then
    v_deny := 'IMAGE_COUNT_LIMIT';
  end if;
  if v_deny is null then
    v_deny := private.imgcost_unresolved(p_content_id, p_provider);
  end if;
  if v_deny is null and exists (select 1 from public.image_cost_reservations
                                 where content_id = p_content_id and status in ('reserved', 'dispatched')) then
    v_deny := 'CALL_IN_PROGRESS';
  end if;
  if v_deny is null then
    select count(*) filter (where status <> 'released'), count(*) into v_used, v_seq
      from public.image_cost_reservations where content_id = p_content_id;
    if v_used >= coalesce((c ->> 'max_calls_per_job')::int, 1) then
      v_deny := 'JOB_CALL_LIMIT';
    end if;
  end if;

  if v_deny is null then
    select * into v_price from public.image_price_book
     where provider = p_provider and model_code = p_model_code and size = p_size and quality = p_quality and retired_at is null;
    if not found then
      v_deny := 'PRICE_NOT_CONFIGURED';
    elsif v_price.currency = 'USD' and coalesce((c ->> 'usd_krw_rate')::numeric, 0) <= 0 then
      v_deny := 'FX_RATE_NOT_CONFIGURED';
    end if;
  end if;

  if v_deny is null then
    v_rate := case when v_price.currency = 'USD' then (c ->> 'usd_krw_rate')::numeric end;
    v_max := round(private.imgcost_max_amount(v_price.billing_unit, v_price.price, p_image_count), 6);
    v_max_krw := private.imgcost_to_krw(v_max, v_price.currency, v_rate, true);
    if v_max is null or v_max <= 0 or v_max_krw is null or v_max_krw <= 0 then
      v_deny := 'PRICE_NOT_CONFIGURED';
    else
      v_deny := private.imgcost_limit_violation(v_max_krw, v_max_krw, p_provider, p_content_id);
    end if;
  end if;

  if v_deny is not null then
    perform private.collab_audit('image_cost.reserve_denied', 'contents', p_content_id::text,
      jsonb_build_object('reason', v_deny, 'provider', p_provider, 'model', p_model_code, 'size', p_size, 'quality', p_quality,
                         'image_count', p_image_count, 'max_krw', v_max_krw, 'request_key', p_request_key,
                         'requested_by', p_requested_by));
    return jsonb_build_object('ok', false, 'error', v_deny, 'max_krw', v_max_krw);
  end if;

  insert into public.image_cost_reservations (request_key, content_id, call_seq, provider, model_code, size, quality, image_count,
                                              price_id, billing_unit, currency, price_version, price_snapshot, usd_krw_rate,
                                              max_amount, max_krw, requested_by, expires_at)
  values (p_request_key, p_content_id, v_seq + 1, p_provider, p_model_code, p_size, p_quality, p_image_count,
          v_price.id, v_price.billing_unit, v_price.currency, v_price.price_version, v_price.price, v_rate,
          v_max, v_max_krw, p_requested_by,
          now() + make_interval(secs => coalesce((c ->> 'reservation_ttl_seconds')::int, 300)))
  returning id into v_id;
  perform private.collab_audit('image_cost.reserve', 'image_cost_reservations', v_id::text,
    jsonb_build_object('content_id', p_content_id, 'provider', p_provider, 'model', p_model_code, 'size', p_size,
                       'quality', p_quality, 'image_count', p_image_count, 'billing_unit', v_price.billing_unit,
                       'price_version', v_price.price_version, 'usd_krw_rate', v_rate, 'max_krw', v_max_krw,
                       'requested_by', p_requested_by));
  return jsonb_build_object('ok', true, 'reused', false, 'reservation_id', v_id, 'status', 'reserved', 'max_krw', v_max_krw,
                            'max_amount', v_max, 'currency', v_price.currency, 'billing_unit', v_price.billing_unit,
                            'price_version', v_price.price_version, 'call_seq', v_seq + 1);
end;
$$;

-- 5-2. 호출 직전 원자적 기록(1회). 재확인 실패 → 호출 없이 released. 응답 값이 호출에 쓸 권위 있는 값
create or replace function public.svc_image_dispatch(p_reservation_id uuid, p_request_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c jsonb;
  r public.image_cost_reservations;
  v_price public.image_price_book;
  v_stage text;
  v_deny text;
begin
  perform pg_advisory_xact_lock(hashtext('w2.image_budget'));
  select * into r from public.image_cost_reservations where id = p_reservation_id for update;
  if not found or r.request_key is distinct from p_request_key then
    raise exception 'reservation not found' using errcode = 'P0002';
  end if;
  if r.status <> 'reserved' then
    return jsonb_build_object('ok', false, 'error', 'NOT_RESERVED', 'status', r.status);
  end if;
  c := private.imgcost_cfg();
  select * into v_price from public.image_price_book where id = r.price_id;
  select stage into v_stage from public.studio_briefs where content_id = r.content_id;

  if r.expires_at <= now() then
    v_deny := 'RESERVATION_EXPIRED';
  else
    v_deny := private.imgcost_block_reason();
  end if;
  if v_deny is null and (v_stage is null or v_stage not in ('copy_concept', 'production', 'revision')) then
    v_deny := 'STAGE_NOT_ALLOWED';
  end if;
  if v_deny is null and (v_price.retired_at is not null or v_price.price is distinct from r.price_snapshot
       or (r.currency = 'USD' and coalesce((c ->> 'usd_krw_rate')::numeric, 0) is distinct from r.usd_krw_rate)) then
    v_deny := 'PRICING_CHANGED';
  end if;
  if v_deny is null and r.image_count > coalesce((c ->> 'max_images_per_call')::int, 1) then
    v_deny := 'IMAGE_COUNT_LIMIT';
  end if;
  if v_deny is null then
    v_deny := private.imgcost_unresolved(r.content_id, r.provider);
  end if;
  if v_deny is null then
    -- 이미 합계에 들어 있으므로 추가 0 (설정 한도가 낮아졌는지 재확인)
    v_deny := private.imgcost_limit_violation(r.max_krw, 0, r.provider, r.content_id);
  end if;

  if v_deny is not null then
    update public.image_cost_reservations set status = 'released', settled_at = now(), error_code = v_deny where id = r.id;
    perform private.collab_audit('image_cost.dispatch_denied', 'image_cost_reservations', r.id::text,
      jsonb_build_object('reason', v_deny, 'provider', r.provider));
    return jsonb_build_object('ok', false, 'error', v_deny, 'status', 'released');
  end if;

  update public.image_cost_reservations
     set status = 'dispatched', dispatched_at = now(),
         expires_at = now() + make_interval(secs => coalesce((c ->> 'call_timeout_seconds')::int, 120) + 60)
   where id = r.id
  returning * into r;
  perform private.collab_audit('image_cost.dispatch', 'image_cost_reservations', r.id::text,
    jsonb_build_object('provider', r.provider, 'model', r.model_code, 'max_krw', r.max_krw));
  return jsonb_build_object('ok', true, 'reservation_id', r.id, 'status', r.status, 'expires_at', r.expires_at,
                            'provider', r.provider, 'model_code', r.model_code, 'size', r.size, 'quality', r.quality,
                            'image_count', r.image_count, 'timeout_seconds', coalesce((c ->> 'call_timeout_seconds')::int, 120));
end;
$$;

-- 5-3. 정산 (예약 시점 단가·환율 사용, 멱등)
--   committed: dispatched 에서만, 단위별 실제 사용량 필수 / released: reserved 또는 NOT_SENT / uncertain: 최대 비용
create or replace function public.svc_image_settle(
  p_reservation_id uuid,
  p_request_key text,
  p_outcome text,
  p_actual jsonb default null,
  p_provider_request_id text default null,
  p_error_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.image_cost_reservations;
  v_amount numeric;
  v_krw numeric;
  v_over boolean := false;
begin
  if p_outcome is null or p_outcome not in ('committed', 'released', 'uncertain') then
    raise exception 'outcome must be committed | released | uncertain' using errcode = '22023';
  end if;
  select * into r from public.image_cost_reservations where id = p_reservation_id for update;
  if not found or r.request_key is distinct from p_request_key then
    raise exception 'reservation not found' using errcode = 'P0002';
  end if;
  if r.status in ('committed', 'released', 'uncertain') then
    return jsonb_build_object('ok', true, 'idempotent', true, 'reservation_id', r.id, 'status', r.status,
                              'actual_krw', r.actual_krw);
  end if;
  if r.status = 'reserved' and p_outcome <> 'released' then
    raise exception 'reservation was not dispatched; only released is allowed' using errcode = '55000';
  end if;
  if r.status = 'dispatched' and p_outcome = 'released' and p_error_code is distinct from 'NOT_SENT' then
    raise exception 'dispatched call can be released only when not sent (NOT_SENT); otherwise uncertain' using errcode = '55000';
  end if;

  if p_outcome = 'committed' then
    v_amount := private.imgcost_actual_amount(r.billing_unit, r.price_snapshot, p_actual);
    if v_amount is null then
      raise exception 'committed requires actual usage for billing unit %', r.billing_unit using errcode = '22023';
    end if;
    v_amount := round(v_amount, 6);
    v_krw := private.imgcost_to_krw(v_amount, r.currency, r.usd_krw_rate, false);
    v_over := v_krw > r.max_krw;
  elsif p_outcome = 'uncertain' then
    v_amount := r.max_amount;
    v_krw := r.max_krw;
  end if;

  update public.image_cost_reservations
     set status = p_outcome, settled_at = now(), actual_units = case when p_outcome = 'committed' then p_actual end,
         actual_amount = v_amount, actual_krw = v_krw, over_estimate = v_over,
         provider_request_id = left(p_provider_request_id, 200), error_code = left(p_error_code, 100)
   where id = r.id;
  perform private.collab_audit(case when v_over then 'image_cost.over_estimate' else 'image_cost.settle' end,
    'image_cost_reservations', r.id::text,
    jsonb_build_object('outcome', p_outcome, 'max_krw', r.max_krw, 'actual_krw', v_krw, 'error_code', p_error_code,
                       'provider', r.provider));
  return jsonb_build_object('ok', true, 'reservation_id', r.id, 'status', p_outcome, 'actual_krw', v_krw,
                            'max_krw', r.max_krw, 'over_estimate', v_over);
end;
$$;

-- ---------------------------------------------------------------------
-- 6. 관리자 함수 (private SECURITY DEFINER 본체 + public SECURITY INVOKER 래퍼)
-- ---------------------------------------------------------------------

-- 6-1. 상태 조회 (admin 이상): 설정·차단 사유·단가표·최근 예약·지출 요약·미해결
create or replace function private.imgcost_get_status()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c jsonb;
begin
  perform private.collab_require('admin');
  c := private.imgcost_cfg();
  return jsonb_build_object(
    'settings', c,
    'block_reason', private.imgcost_block_reason(),
    'provider_connected', false, -- 실제 공급사 adapter 미연동(서버 코드 PROVIDER_NOT_CONNECTED)
    'prices', coalesce((select jsonb_agg(to_jsonb(p) - 'registered_by' - 'retired_by' order by p.retired_at nulls first, p.registered_at desc)
                          from (select * from public.image_price_book order by registered_at desc limit 50) p), '[]'::jsonb),
    'reservations', coalesce((select jsonb_agg(to_jsonb(r) - array['request_key', 'requested_by', 'reconciled_by', 'price_snapshot']
                                               order by r.reserved_at desc)
                          from (select * from public.image_cost_reservations order by reserved_at desc limit 50) r), '[]'::jsonb),
    'spend', jsonb_build_object(
      'today_krw', private.imgcost_spend_krw(private.imgcost_period_start('day')),
      'month_krw', private.imgcost_spend_krw(private.imgcost_period_start('month')),
      'month_by_provider', coalesce((select jsonb_object_agg(provider, private.imgcost_spend_krw(private.imgcost_period_start('month'), provider))
                                       from (select distinct provider from public.image_cost_reservations
                                              where reserved_at >= private.imgcost_period_start('month')) d), '{}'::jsonb)),
    'unresolved_uncertain', (select count(*) from public.image_cost_reservations where status = 'uncertain' and reconciled_at is null),
    'in_flight', (select count(*) from public.image_cost_reservations where status = 'dispatched'),
    'recent_denials', coalesce((select jsonb_agg(jsonb_build_object('at', a.occurred_at, 'action', a.action,
                                  'reason', a.details ->> 'reason', 'provider', a.details ->> 'provider') order by a.occurred_at desc)
                                  from (select * from public.audit_logs
                                         where action in ('image_cost.reserve_denied', 'image_cost.dispatch_denied')
                                         order by occurred_at desc limit 20) a), '[]'::jsonb)
  );
end;
$$;

-- 6-2. 단가 등록 (owner). 공식 문서 URL·확인일·가격 버전 필수. 같은 조건의 현재 단가는 폐기 처리 후 새 행
create or replace function private.imgcost_register_price(
  p_provider text, p_model_code text, p_size text, p_quality text, p_billing_unit text, p_currency text,
  p_price jsonb, p_price_version text, p_source_url text, p_source_checked_on date, p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('owner');
  v_old uuid;
  v_id uuid;
begin
  if not private.imgcost_price_valid(p_billing_unit, p_price) then
    raise exception 'invalid price for billing unit % (단위별 필수 키·양수)', p_billing_unit using errcode = '22023';
  end if;
  if p_source_checked_on is null or p_source_checked_on > (now() at time zone 'Asia/Seoul')::date then
    raise exception 'source_checked_on is required and cannot be in the future' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('w2.image_budget'));
  update public.image_price_book
     set retired_at = now(), retired_by = v_uid, retire_reason = 'superseded by ' || p_price_version
   where provider = p_provider and model_code = p_model_code and size = p_size and quality = p_quality and retired_at is null
  returning id into v_old;
  insert into public.image_price_book (provider, model_code, size, quality, billing_unit, currency, price, price_version,
                                       source_url, source_checked_on, note, registered_by)
  values (p_provider, p_model_code, p_size, p_quality, p_billing_unit, p_currency, p_price, trim(p_price_version),
          p_source_url, p_source_checked_on, left(p_note, 1000), v_uid)
  returning id into v_id;
  perform private.collab_audit('image_cost.price_register', 'image_price_book', v_id::text,
    jsonb_build_object('provider', p_provider, 'model', p_model_code, 'size', p_size, 'quality', p_quality,
                       'billing_unit', p_billing_unit, 'currency', p_currency, 'price', p_price,
                       'price_version', p_price_version, 'source_url', p_source_url, 'superseded', v_old));
  return jsonb_build_object('id', v_id, 'superseded', v_old);
end;
$$;

-- 6-3. 대사 (owner): 공급사 청구 화면과 비교해 실제 금액 확정 → 같은 콘텐츠·공급사 차단 해제
create or replace function private.imgcost_reconcile(p_reservation_id uuid, p_actual_krw numeric, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require('owner');
  r public.image_cost_reservations;
begin
  if p_actual_krw is null or p_actual_krw < 0 or p_note is null or length(trim(p_note)) = 0 then
    raise exception 'actual_krw (>=0) and note are required' using errcode = '22023';
  end if;
  select * into r from public.image_cost_reservations where id = p_reservation_id for update;
  if not found then
    raise exception 'reservation not found' using errcode = 'P0002';
  end if;
  if r.status not in ('uncertain', 'committed') then
    raise exception 'only settled reservations can be reconciled (status %)', r.status using errcode = '55000';
  end if;
  update public.image_cost_reservations
     set actual_krw = p_actual_krw, reconciled_by = v_uid, reconciled_at = now(), note = left(trim(p_note), 1000),
         status = case when status = 'uncertain' then 'committed' else status end
   where id = r.id;
  perform private.collab_audit('image_cost.reconcile', 'image_cost_reservations', r.id::text,
    jsonb_build_object('before_status', r.status, 'before_krw', coalesce(r.actual_krw, r.max_krw), 'actual_krw', p_actual_krw,
                       'note', p_note));
  return jsonb_build_object('reservation_id', r.id, 'actual_krw', p_actual_krw);
end;
$$;

-- 6-4. 이미지 비상 정지: 켜기 admin, 해제 owner. 진행 중 예약(reserved)은 즉시 해제, dispatched 는 정산 대기
create or replace function private.imgcost_set_emergency_stop(p_stop boolean, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.collab_require(case when p_stop then 'admin'::public.admin_role else 'owner'::public.admin_role end);
  v_row public.system_settings;
  v_old jsonb;
  v_released integer := 0;
begin
  if p_stop is null or p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'stop flag and reason are required' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('w2.image_budget'));
  select * into v_row from public.system_settings where key = 'image.cost_guard' for update;
  v_old := v_row.value;
  if coalesce((v_old ->> 'emergency_stop')::boolean, false) = p_stop then
    return jsonb_build_object('emergency_stop', p_stop, 'changed', false);
  end if;
  update public.system_settings
     set value = v_old || jsonb_build_object('emergency_stop', p_stop), version = version + 1, updated_by = v_uid, updated_at = now()
   where key = 'image.cost_guard'
  returning * into v_row;
  insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason, changed_by)
  values ('image.cost_guard', v_row.version, v_old, v_row.value, 'update',
          case when p_stop then '[이미지 비상 정지] ' else '[이미지 비상 정지 해제] ' end || trim(p_reason), v_uid);
  if p_stop then
    update public.image_cost_reservations set status = 'released', settled_at = now(), error_code = 'EMERGENCY_STOP'
     where status = 'reserved';
    get diagnostics v_released = row_count;
  end if;
  perform private.collab_audit(case when p_stop then 'image_cost.emergency_stop' else 'image_cost.emergency_resume' end,
    'system_settings', 'image.cost_guard', jsonb_build_object('reason', p_reason, 'released', v_released));
  return jsonb_build_object('emergency_stop', p_stop, 'changed', true, 'released', v_released, 'version', v_row.version);
end;
$$;

create function public.image_cost_get_status() returns jsonb language sql security invoker set search_path = ''
as $$ select private.imgcost_get_status(); $$;
create function public.image_cost_register_price(
  p_provider text, p_model_code text, p_size text, p_quality text, p_billing_unit text, p_currency text,
  p_price jsonb, p_price_version text, p_source_url text, p_source_checked_on date, p_note text default null
) returns jsonb language sql security invoker set search_path = ''
as $$ select private.imgcost_register_price(p_provider, p_model_code, p_size, p_quality, p_billing_unit, p_currency, p_price,
                                             p_price_version, p_source_url, p_source_checked_on, p_note); $$;
create function public.image_cost_reconcile(p_reservation_id uuid, p_actual_krw numeric, p_note text) returns jsonb
language sql security invoker set search_path = '' as $$ select private.imgcost_reconcile(p_reservation_id, p_actual_krw, p_note); $$;
create function public.image_cost_set_emergency_stop(p_stop boolean, p_reason text) returns jsonb language sql security invoker
set search_path = '' as $$ select private.imgcost_set_emergency_stop(p_stop, p_reason); $$;

-- ---------------------------------------------------------------------
-- 7. 함수 실행 권한 (최소 권한)
-- ---------------------------------------------------------------------
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname, n.nspname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'public' and (p.proname like 'svc\_image\_%' or p.proname like 'image\_cost\_%'))
       or (n.nspname = 'private' and p.proname like 'imgcost\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f.sig);
    if f.nspname = 'public' and f.proname like 'svc\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    elsif f.nspname = 'public' then
      execute format('grant execute on function %s to authenticated', f.sig);
    elsif f.proname in ('imgcost_get_status', 'imgcost_register_price', 'imgcost_reconcile', 'imgcost_set_emergency_stop') then
      -- 래퍼가 호출하는 definer 본체: 로그인 사용자 실행 가능(비노출 스키마), 내부에서 역할 재검사
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
    -- 그 외 private.imgcost_* 헬퍼(트리거·계산 포함): 소유자 외 실행 불가
  end loop;
end;
$$;
-- 테이블 제약(image_price_book_price_chk)이 쓰는 검증 함수는 표 소유자가 실행하므로 별도 권한 불필요
