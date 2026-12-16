-- 이미지 비용 가드 분할 1: 최소 DB 기초 (PR #5 발췌·축소, 기존 객체 무수정). 확인 snippets/check_image_cost_base.sql
-- 다음 분할: 정산·대사 열, 단가 등록·상태 조회 RPC, svc_image_* 예약/정산, 서버 실행기, UI.

-- 1. 설정 (기본 OFF · 한도 0)
insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
(
  'image.cost_guard', 'budget', '이미지 생성 비용 가드',
  '이미지 전용 한도(원)·환율·장수·호출 수. 0 = 미설정 → 호출 차단. 텍스트 예산과 별도.',
  '{"enabled":false,"emergency_stop":false,"usd_krw_rate":0,"per_call_max_krw":0,"per_job_krw":0,"daily_krw":0,"monthly_krw":0,'
  '"by_provider_monthly_krw":{},"max_images_per_call":1,"max_calls_per_job":3,"reservation_ttl_seconds":300,"call_timeout_seconds":120}'::jsonb,
  'owner', false,
  'DB 기초만 적용. 예약·정산 함수·공급사 미연동.'
)
on conflict (key) do nothing;
insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason)
select key, 1, null, value, 'create', '초기 기본값 (이미지 비용 가드 분할 1)'
from public.system_settings where key = 'image.cost_guard'
  and not exists (select 1 from public.setting_history h where h.setting_key = 'image.cost_guard');

create or replace function private.imgcost_validate_settings()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v jsonb := new.value;
  r constant jsonb := '{"usd_krw_rate":[0,1e8],"per_call_max_krw":[0,1e8],"per_job_krw":[0,1e8],"daily_krw":[0,1e8],'
    '"monthly_krw":[0,1e8],"max_images_per_call":[1,4],"max_calls_per_job":[1,10],"reservation_ttl_seconds":[60,900],'
    '"call_timeout_seconds":[10,300]}';
  e record;
begin
  if new.key <> 'image.cost_guard' then
    return new;
  end if;
  if jsonb_typeof(v) is distinct from 'object'
     or (select array_agg(x order by x) from jsonb_object_keys(v) x)
        is distinct from (select array_agg(x order by x)
                            from jsonb_object_keys(r || '{"enabled":0,"emergency_stop":0,"by_provider_monthly_krw":0}') x) then
    raise exception 'invalid value: image.cost_guard keys' using errcode = '22023';
  end if;
  if jsonb_typeof(v -> 'enabled') <> 'boolean' or jsonb_typeof(v -> 'emergency_stop') <> 'boolean' then
    raise exception 'invalid value: image.cost_guard flags must be boolean' using errcode = '22023';
  end if;
  for e in select key, (value ->> 0)::numeric lo, (value ->> 1)::numeric hi from jsonb_each(r) loop
    if jsonb_typeof(v -> e.key) <> 'number' or (v ->> e.key)::numeric not between e.lo and e.hi
       or (e.key like 'max\_%' and (v ->> e.key)::numeric <> trunc((v ->> e.key)::numeric)) then
      raise exception 'invalid value: image.cost_guard.% must be %..%', e.key, e.lo, e.hi using errcode = '22023';
    end if;
  end loop;
  if jsonb_typeof(v -> 'by_provider_monthly_krw') <> 'object'
     or exists (select 1 from jsonb_each(v -> 'by_provider_monthly_krw') p
                 where p.key !~ '^[a-z0-9_]{2,40}$' or jsonb_typeof(p.value) <> 'number' or (p.value #>> '{}')::numeric < 0) then
    raise exception 'invalid value: image.cost_guard.by_provider_monthly_krw' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger system_settings_imgcost_validate
  before insert or update of value on public.system_settings
  for each row execute function private.imgcost_validate_settings();

-- 2. 단가표 (미등록 시작. 행 불변 — 새 버전 + 이전 행 폐기 표시)
create table public.image_price_book (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider ~ '^[a-z0-9_]{2,40}$'),
  model_code text not null check (length(trim(model_code)) between 1 and 100),
  size text not null check (size ~ '^[0-9]{2,5}x[0-9]{2,5}$'),
  quality text not null check (quality in ('low', 'medium', 'high', 'standard', 'hd')),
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

-- 가격 형식: 단위별 필수 키만, 입력 토큰 단가 외 양수, 상한은 정수
create or replace function private.imgcost_price_valid(p_unit text, p_price jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  with k(keys) as (select case p_unit
    when 'per_image' then array['per_image']
    when 'per_token' then array['input_per_1m', 'output_per_1m', 'max_input_tokens', 'max_output_tokens_per_image']
    when 'per_credit' then array['credits_per_image', 'price_per_credit'] end)
  select coalesce(jsonb_typeof(p_price) = 'object' and k.keys is not null
    and (select array_agg(x order by x) from jsonb_object_keys(p_price) x) = (select array_agg(x order by x) from unnest(k.keys) x)
    and not exists (select 1 from unnest(k.keys) x
                     where jsonb_typeof(p_price -> x) <> 'number' or (p_price ->> x)::numeric < 0
                        or (x <> 'input_per_1m' and (p_price ->> x)::numeric = 0)
                        or (x like 'max\_%' and (p_price ->> x)::numeric <> trunc((p_price ->> x)::numeric))), false)
  from k;
$$;
alter table public.image_price_book add constraint image_price_book_price_chk check (private.imgcost_price_valid(billing_unit, price));

-- 단가 행 불변: 삭제 금지, 수정은 폐기 표시(retired_*) 1회만
create or replace function private.imgcost_price_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' or old.retired_at is not null or new.retired_at is null
     or (to_jsonb(new) - array['retired_at', 'retired_by', 'retire_reason']) <> (to_jsonb(old) - array['retired_at', 'retired_by', 'retire_reason']) then
    raise exception 'image_price_book rows are immutable (폐기 표시만 가능)' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger image_price_book_immutable before update or delete on public.image_price_book
  for each row execute function private.imgcost_price_immutable();

-- 3. 예약 원장 핵심 구조 (텍스트 budget_reservations 와 분리)
create table public.image_cost_reservations (
  id uuid primary key default gen_random_uuid(),
  request_key text not null unique check (request_key ~ '^[A-Za-z0-9:._-]{8,200}$'),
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
  price_snapshot jsonb not null, -- 정산은 예약 시점 단가로
  usd_krw_rate numeric(12,4),
  max_amount numeric(14,6) not null,
  max_krw numeric(14,2) not null, -- 한도 계산 기준
  -- reserved → dispatched → committed | released | uncertain(→ 대사 후 committed)
  status text not null default 'reserved'
                        check (status in ('reserved', 'dispatched', 'committed', 'released', 'uncertain')),
  actual_krw numeric(14,2),
  requested_by uuid,
  reserved_at timestamptz not null default now(),
  expires_at timestamptz not null,
  dispatched_at timestamptz,
  settled_at timestamptz
);
-- 콘텐츠당 진행 중 호출 1개
create unique index image_cost_reservations_one_active on public.image_cost_reservations (content_id)
  where status in ('reserved', 'dispatched');

-- 보호: 삭제 금지, reserved 로 생성, 스냅샷 불변, 상태 전이 제한
create or replace function private.imgcost_reservation_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'image_cost_reservations rows cannot be deleted' using errcode = '42501';
  elsif tg_op = 'INSERT' then
    if new.status <> 'reserved' or new.dispatched_at is not null or new.settled_at is not null then
      raise exception 'new reservation must start as reserved' using errcode = '55000';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - array['content_id', 'status', 'actual_krw', 'dispatched_at', 'settled_at'])
       <> (to_jsonb(old) - array['content_id', 'status', 'actual_krw', 'dispatched_at', 'settled_at'])
     or (new.content_id is distinct from old.content_id and new.content_id is not null) then
    raise exception 'image_cost_reservations snapshot columns are immutable' using errcode = '42501';
  end if;
  if new.status <> old.status and not (
       (old.status = 'reserved' and new.status in ('dispatched', 'released'))
    or (old.status = 'dispatched' and new.status in ('committed', 'released', 'uncertain'))
    or (old.status = 'uncertain' and new.status = 'committed')) then
    raise exception 'invalid reservation transition % -> %', old.status, new.status using errcode = '55000';
  end if;
  return new;
end;
$$;
create trigger image_cost_reservations_guard before insert or update or delete on public.image_cost_reservations
  for each row execute function private.imgcost_reservation_guard();

-- 4. RLS + 직접 권한 회수(service_role 포함), 함수는 소유자만 실행
alter table public.image_price_book enable row level security;
alter table public.image_cost_reservations enable row level security;
revoke all on table public.image_price_book, public.image_cost_reservations from public, anon, authenticated, service_role;
revoke all on function private.imgcost_validate_settings(), private.imgcost_price_valid(text, jsonb),
  private.imgcost_price_immutable(), private.imgcost_reservation_guard() from public, anon, authenticated, service_role;
