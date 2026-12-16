-- 이미지 비용 가드 분할 1: 최소 DB 기초(PR #5 발췌, 기존 객체 무수정). 확인 snippets/check_image_cost_base.sql

-- 1. 설정 (기본 OFF · 한도 0)
insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
('image.cost_guard', 'budget', '이미지 생성 비용 가드', '이미지 전용 한도(원). 0 = 호출 차단.',
 '{"enabled":false,"emergency_stop":false,"usd_krw_rate":0,"per_call_max_krw":0,"daily_krw":0,"monthly_krw":0}',
 'owner', false, 'DB 기초만. 공급사 미연동.')
on conflict (key) do nothing;
insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason)
select key, 1, null, value, 'create', '초기 기본값 (이미지 비용 가드 분할 1)'
from public.system_settings where key = 'image.cost_guard'
  and not exists (select 1 from public.setting_history h where h.setting_key = 'image.cost_guard');

create or replace function private.imgcost_validate_settings() returns trigger language plpgsql set search_path = '' as $$
declare
  v jsonb := new.value;
begin
  if new.key = 'image.cost_guard' and not coalesce(case when jsonb_typeof(v) = 'object' then
       (select array_agg(k order by k) from jsonb_object_keys(v) k)
         = '{daily_krw,emergency_stop,enabled,monthly_krw,per_call_max_krw,usd_krw_rate}'
       and jsonb_typeof(v -> 'enabled') = 'boolean' and jsonb_typeof(v -> 'emergency_stop') = 'boolean'
       and (select bool_and(case when jsonb_typeof(v -> k) = 'number' then (v ->> k)::numeric between 0 and 1e8 else false end)
              from unnest(array['usd_krw_rate', 'per_call_max_krw', 'daily_krw', 'monthly_krw']) k) end, false) then
    raise exception 'invalid value: image.cost_guard' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger system_settings_imgcost_validate before insert or update of value on public.system_settings
  for each row execute function private.imgcost_validate_settings();

-- 2. 단가표 (미등록 시작, 분할 1 은 장당 단가 {per_image}만. 행 불변 — 새 버전 + 이전 행 폐기 표시)
create table public.image_price_book (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider ~ '^[a-z0-9_]{2,40}$'),
  model_code text not null check (length(trim(model_code)) between 1 and 100),
  size text not null check (size ~ '^[0-9]{2,5}x[0-9]{2,5}$'),
  quality text not null check (quality in ('low', 'medium', 'high', 'standard', 'hd')),
  currency text not null check (currency in ('USD', 'KRW')),
  price jsonb not null check (case when jsonb_typeof(price -> 'per_image') = 'number' and price - 'per_image' = '{}'
                                   then (price ->> 'per_image')::numeric > 0 else false end),
  price_version text not null check (length(trim(price_version)) between 1 and 60),
  source_url text not null check (source_url ~ '^https://[^[:space:]]{4,}$' and length(source_url) <= 500),
  source_checked_on date not null,
  registered_by uuid not null,
  registered_at timestamptz not null default now(),
  retired_at timestamptz,
  retired_by uuid,
  retire_reason text
);
create unique index image_price_book_one_current on public.image_price_book (provider, model_code, size, quality)
  where retired_at is null;
create unique index image_price_book_version_uq on public.image_price_book (provider, model_code, size, quality, price_version);

-- 단가 행 불변: 수정은 폐기 표시 1회만
create or replace function private.imgcost_price_immutable() returns trigger language plpgsql set search_path = '' as $$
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

-- 3. 예약 원장 (텍스트 예산과 분리)
create table public.image_cost_reservations (
  id uuid primary key default gen_random_uuid(),
  request_key text not null unique check (request_key ~ '^[A-Za-z0-9:._-]{8,200}$'),
  content_id uuid references public.contents (id) on delete set null,
  image_count integer not null check (image_count between 1 and 4),
  price_id uuid not null references public.image_price_book (id) on delete restrict,
  price_version text not null, -- 공급사·모델·크기·품질은 불변 단가 행(price_id)이 기준
  price_snapshot jsonb not null, -- 예약 시점 단가(= price_id 행과 일치 강제)
  max_krw numeric(14,2) not null check (max_krw > 0), -- 한도 계산 기준(환율·정산 열은 다음 분할)
  -- reserved → dispatched → committed | released | uncertain(→ 대사 후 committed)
  status text not null default 'reserved' check (status in ('reserved', 'dispatched', 'committed', 'released', 'uncertain')),
  actual_krw numeric(14,2) check (actual_krw >= 0),
  reserved_at timestamptz not null default now(),
  expires_at timestamptz not null,
  dispatched_at timestamptz,
  settled_at timestamptz,
  -- 상태별 불변식: 확정 비용은 committed 에만, 정산 시각은 종결·불확실에만, 발송 시각은 발송 후에만
  constraint image_cost_reservations_state_chk check (
    (actual_krw is not null) = (status = 'committed')
    and (settled_at is null) = (status in ('reserved', 'dispatched'))
    and (status <> 'reserved' or dispatched_at is null)
    and (status not in ('dispatched', 'uncertain', 'committed') or dispatched_at is not null))
);
-- 콘텐츠당 진행 중 호출 1개
create unique index image_cost_reservations_one_active on public.image_cost_reservations (content_id)
  where status in ('reserved', 'dispatched');

-- 보호: 삭제 금지, reserved 생성·현행 단가 일치, 스냅샷 불변, 전이 제한, 종결 행 불변
create or replace function private.imgcost_reservation_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'reservation rows cannot be deleted' using errcode = '42501';
  elsif tg_op = 'INSERT' then
    if new.status <> 'reserved' then
      raise exception 'new reservation must start as reserved' using errcode = '55000';
    end if;
    if not exists (select 1 from public.image_price_book b where b.id = new.price_id and b.retired_at is null
                      and b.price_version = new.price_version and b.price = new.price_snapshot) then
      raise exception 'snapshot must match current price row' using errcode = '23514';
    end if;
    return new;
  end if;
  if old.status in ('committed', 'released') then
    -- 종결 행: 콘텐츠 삭제에 따른 content_id null 처리만 허용
    if (to_jsonb(new) - 'content_id') <> (to_jsonb(old) - 'content_id') or new.content_id is not null then
      raise exception 'settled reservation is immutable' using errcode = '42501';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - array['content_id', 'status', 'actual_krw', 'dispatched_at', 'settled_at'])
       <> (to_jsonb(old) - array['content_id', 'status', 'actual_krw', 'dispatched_at', 'settled_at'])
     or (new.content_id is distinct from old.content_id and new.content_id is not null)
     or (old.dispatched_at is not null and new.dispatched_at is distinct from old.dispatched_at) then
    raise exception 'reservation snapshot is immutable' using errcode = '42501';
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

-- 롤백 사전 검사(롤백 SQL 트랜잭션 안): 두 표를 잠근 뒤 데이터가 있으면 중단
create or replace function private.imgcost_rollback_guard() returns void language plpgsql set search_path = '' as $$
begin
  lock table public.image_cost_reservations, public.image_price_book in access exclusive mode;
  if exists (select 1 from public.image_cost_reservations) or exists (select 1 from public.image_price_book) then
    raise exception 'image cost data exists — rollback refused' using errcode = '55000';
  end if;
end;
$$;

-- 4. RLS + 직접 권한 회수(service_role 포함), 함수는 소유자만 실행
alter table public.image_price_book enable row level security;
alter table public.image_cost_reservations enable row level security;
revoke all on table public.image_price_book, public.image_cost_reservations from public, anon, authenticated, service_role;
revoke all on function private.imgcost_validate_settings(), private.imgcost_price_immutable(), private.imgcost_reservation_guard(),
  private.imgcost_rollback_guard() from public, anon, authenticated, service_role;
