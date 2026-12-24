-- TikTok Sandbox Login Kit 웹 인증 — 1회용 state, 암호화 토큰 보관 (docs/TIKTOK.md)
-- 원문 state·쿠키 값·토큰은 DB 에 오지 않는다: state·쿠키는 SHA-256, 토큰은 서버 함수가 AES-256-GCM 으로 암호화한 값만 받는다.
-- 표는 private(Data API 비노출), 함수는 service_role 전용. 게시·업로드 기능 없음.

create table private.tiktok_oauth_states (
  state_hash  text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
  binder_hash text not null check (binder_hash ~ '^[0-9a-f]{64}$'),   -- 시작한 브라우저의 HttpOnly 쿠키
  user_id     uuid not null references auth.users (id) on delete cascade,
  purpose     text not null check (purpose in ('identify', 'connect')), -- 계정 확인만(토큰 저장 없음) / 연결
  session_id  uuid not null,                                          -- 시작한 Supabase 로그인 세션
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  consumed_at timestamptz
);
create index tiktok_oauth_states_user_idx on private.tiktok_oauth_states (user_id);

-- 연결할 계정. 확인용 로그인에서 읽은 후보를 owner 가 확정해야 승인된 계정이 된다(토큰은 여기에 없다).
create table private.tiktok_identity (
  environment  text primary key check (environment = 'sandbox'),
  open_id      text not null check (length(open_id) between 1 and 200),
  display_name text not null check (length(display_name) between 1 and 200),
  seen_at      timestamptz not null default now(),
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users (id) on delete set null
);
create index tiktok_identity_confirmed_by_idx on private.tiktok_identity (confirmed_by);

create table private.tiktok_connections (
  environment        text primary key check (environment = 'sandbox'),
  open_id            text not null check (length(open_id) between 1 and 200),
  display_name       text not null check (length(display_name) between 1 and 200),
  scopes             text[] not null,
  access_token_enc   text not null check (access_token_enc ~ '^v1(\.[A-Za-z0-9_-]+){3}$'),
  refresh_token_enc  text not null check (refresh_token_enc ~ '^v1(\.[A-Za-z0-9_-]+){3}$'),
  access_expires_at  timestamptz not null,
  refresh_expires_at timestamptz not null,
  connected_by       uuid references auth.users (id) on delete set null,
  connected_at       timestamptz not null default now()
);
create index tiktok_connections_connected_by_idx on private.tiktok_connections (connected_by);

-- 활성 상태이고 역할이 p_min 이상이며 로그인 세션이 아직 살아 있는가(로그아웃하면 auth.sessions 행이 사라진다)
create function private.tiktok_actor_ok(p_user uuid, p_session uuid, p_min text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.admin_users a
    join public.roles r on r.code = a.role
    join auth.sessions s on s.user_id = a.user_id
    where a.user_id = p_user and a.is_active and s.id = p_session
      and (s.not_after is null or s.not_after > now())
      and r.rank >= (select x.rank from public.roles x where x.code = p_min::public.admin_role));
$$;

create function private.tiktok_approved_open_id() returns text
language sql stable security definer set search_path = '' as $$
  select open_id from private.tiktok_identity where environment = 'sandbox' and confirmed_at is not null;
$$;

create function public.svc_tiktok_oauth_begin(p_state_hash text, p_binder_hash text, p_user uuid, p_session uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_purpose text;
begin
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0)); -- 시작·콜백·확정을 한 줄로 세운다
  v_purpose := case when private.tiktok_approved_open_id() is null then 'identify' else 'connect' end;
  -- 계정 확인용 로그인은 owner 만 시작한다
  if not private.tiktok_actor_ok(p_user, p_session, case v_purpose when 'identify' then 'owner' else 'admin' end) then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  -- 사용자당 마지막 시도 1개만 유효. 처리 중인 계정 확인은 남겨 확정 함수가 볼 수 있게 한다
  delete from private.tiktok_oauth_states
  where (user_id = p_user and not (purpose = 'identify' and consumed_at is not null and consumed_at > now() - interval '2 minutes'))
     or expires_at < now() - interval '1 day';
  insert into private.tiktok_oauth_states (state_hash, binder_hash, user_id, purpose, session_id, expires_at)
  values (p_state_hash, p_binder_hash, p_user, v_purpose, p_session, now() + interval '10 minutes');
  return jsonb_build_object('ok', true, 'purpose', v_purpose);
end $$;

-- 한 번만 성공한다: 조건부 UPDATE 1회로 소비(동시 콜백도 1건만)
create function public.svc_tiktok_oauth_consume(p_state_hash text, p_binder_hash text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s private.tiktok_oauth_states;
begin
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0)); -- 시작·콜백·확정을 한 줄로 세운다
  update private.tiktok_oauth_states set consumed_at = now()
  where state_hash = p_state_hash and binder_hash = p_binder_hash and consumed_at is null and expires_at > now()
  returning * into s;
  if not found then return jsonb_build_object('ok', false, 'error', 'STATE_INVALID'); end if;
  if not private.tiktok_actor_ok(s.user_id, s.session_id, case s.purpose when 'identify' then 'owner' else 'admin' end) then
    return jsonb_build_object('ok', false, 'error', 'SESSION_ENDED');
  end if;
  -- 확정 전에 시작한 계정 확인이 늦게 돌아오면 TikTok 호출 전에 끝낸다(그 철회가 새 연결을 끊지 않게)
  if s.purpose = 'identify' and private.tiktok_approved_open_id() is not null then
    delete from private.tiktok_oauth_states t where t.state_hash = p_state_hash;
    return jsonb_build_object('ok', false, 'error', 'ALREADY_CONFIRMED');
  end if;
  -- 새 계정 확인이 시작되면 이전 후보는 무효다. 이번 철회가 확인되지 않으면 확정할 후보가 없게 한다
  if s.purpose = 'identify' then delete from private.tiktok_identity where confirmed_at is null; end if;
  return jsonb_build_object('ok', true, 'purpose', s.purpose, 'approved_open_id', private.tiktok_approved_open_id());
end $$;

-- 소비된 state 를 끝낸다(1건당 1회). 시작한 관리자가 여전히 유효할 때만 그 사용자 ID 를 돌려준다.
create function private.tiktok_state_finish(p_state_hash text, p_purpose text, out user_id uuid, out error text)
language plpgsql security definer set search_path = '' as $$
declare s private.tiktok_oauth_states;
begin
  delete from private.tiktok_oauth_states t
  where t.state_hash = p_state_hash and t.purpose = p_purpose and t.consumed_at > now() - interval '5 minutes' returning * into s;
  if not found then error := 'STATE_INVALID';
  elsif not private.tiktok_actor_ok(s.user_id, s.session_id, case s.purpose when 'identify' then 'owner' else 'admin' end) then error := 'SESSION_ENDED';
  else user_id := s.user_id; end if;
end $$;

-- 확인용 로그인 결과: 후보만 남긴다(토큰 인자 자체가 없다). 이미 확정된 계정은 덮어쓰지 못한다.
create function public.svc_tiktok_identity_save(p_state_hash text, p_open_id text, p_display_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare f record;
begin
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0));
  select * into f from private.tiktok_state_finish(p_state_hash, 'identify');
  if f.error is not null then return jsonb_build_object('ok', false, 'error', f.error); end if;
  -- 철회 결과를 모르는 다른 계정 확인이 있으면 후보를 남기지 않는다(마지막으로 끝난 확인만 후보가 된다)
  if exists (select 1 from private.tiktok_oauth_states where purpose = 'identify' and consumed_at > now() - interval '2 minutes') then
    return jsonb_build_object('ok', false, 'error', 'IDENTIFY_IN_PROGRESS');
  end if;
  insert into private.tiktok_identity as i (environment, open_id, display_name) values ('sandbox', p_open_id, p_display_name)
  on conflict (environment) do update set open_id = excluded.open_id, display_name = excluded.display_name, seen_at = now()
  where i.confirmed_at is null;
  if not found then return jsonb_build_object('ok', false, 'error', 'ALREADY_CONFIRMED'); end if;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', f.user_id, 'tiktok.identify', 'tiktok_identity', 'sandbox', jsonb_build_object('display_name', p_display_name));
  return jsonb_build_object('ok', true);
end $$;

-- owner 가 화면에서 본 바로 그 후보만 확정한다(그 사이 후보가 바뀌었으면 거부).
-- 서버 함수는 철회를 끝낸 뒤에 후보를 저장(state 삭제)하므로, 처리 중인 계정 확인이 남아 있으면 확정하지 않는다(최대 2분).
create function public.svc_tiktok_identity_confirm(p_user uuid, p_session uuid, p_open_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_name text;
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'owner') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0)); -- 시작·콜백·확정을 한 줄로 세운다
  if exists (select 1 from private.tiktok_oauth_states where purpose = 'identify' and consumed_at > now() - interval '2 minutes') then
    return jsonb_build_object('ok', false, 'error', 'IDENTIFY_IN_PROGRESS');
  end if;
  update private.tiktok_identity set confirmed_at = now(), confirmed_by = p_user
  where environment = 'sandbox' and open_id = p_open_id and confirmed_at is null returning display_name into v_name;
  if not found then return jsonb_build_object('ok', false, 'error', 'CANDIDATE_CHANGED'); end if;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', p_user, 'tiktok.identity_confirm', 'tiktok_identity', 'sandbox', jsonb_build_object('display_name', v_name));
  return jsonb_build_object('ok', true);
end $$;

-- owner 가 확정한 open_id 와 같은 계정만 저장한다. 표시 이름은 표시용이며 판정에 쓰지 않는다.
create function public.svc_tiktok_connection_save(
  p_state_hash text, p_open_id text, p_display_name text, p_scopes text[],
  p_access_enc text, p_refresh_enc text, p_access_expires_in integer, p_refresh_expires_in integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare f record;
begin
  select * into f from private.tiktok_state_finish(p_state_hash, 'connect');
  if f.error is not null then return jsonb_build_object('ok', false, 'error', f.error); end if;
  if p_open_id is null or p_open_id is distinct from private.tiktok_approved_open_id() then
    return jsonb_build_object('ok', false, 'error', 'ACCOUNT_MISMATCH');
  end if;
  if p_access_expires_in is null or p_access_expires_in <= 0 or p_refresh_expires_in is null or p_refresh_expires_in <= 0
     or not coalesce('user.info.basic' = any (p_scopes), false) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_INPUT');
  end if;

  insert into private.tiktok_connections (environment, open_id, display_name, scopes, access_token_enc, refresh_token_enc,
    access_expires_at, refresh_expires_at, connected_by)
  values ('sandbox', p_open_id, p_display_name, p_scopes, p_access_enc, p_refresh_enc,
    now() + make_interval(secs => p_access_expires_in), now() + make_interval(secs => p_refresh_expires_in), f.user_id)
  on conflict (environment) do update set
    open_id = excluded.open_id, display_name = excluded.display_name, scopes = excluded.scopes,
    access_token_enc = excluded.access_token_enc, refresh_token_enc = excluded.refresh_token_enc,
    access_expires_at = excluded.access_expires_at, refresh_expires_at = excluded.refresh_expires_at,
    connected_by = excluded.connected_by, connected_at = now();

  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', f.user_id, 'tiktok.connect', 'tiktok_connections', 'sandbox',
    jsonb_build_object('display_name', p_display_name, 'scopes', to_jsonb(p_scopes)));
  return jsonb_build_object('ok', true);
end $$;

-- 승인되지 않은 계정: 토큰 없이 식별자만 감사 기록에 남긴다(승인되지는 않는다).
-- in_use = 저장된 연결이 쓰는 계정. 이때 권한을 철회하면 기존 연결이 끊기므로 서버 함수가 철회하지 않는다.
create function public.svc_tiktok_account_reject(p_state_hash text, p_open_id text, p_display_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare f record;
begin
  select * into f from private.tiktok_state_finish(p_state_hash, 'connect');
  if f.error is not null then return jsonb_build_object('ok', false, 'error', f.error); end if;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', f.user_id, 'tiktok.reject', 'tiktok_connections', 'sandbox',
    jsonb_build_object('open_id', left(p_open_id, 200), 'display_name', left(p_display_name, 200)));
  return jsonb_build_object('ok', true, 'in_use', exists (select 1 from private.tiktok_connections c where c.open_id = p_open_id));
end $$;

-- 화면용 상태: 토큰(암호문 포함)과 확정·연결된 계정의 open_id 는 반환하지 않는다. 확정 전 후보의 open_id 만 확정 요청에 쓰도록 보낸다. rejected 는 마지막 연결 뒤에 거부된 최근 계정.
create function public.svc_tiktok_connection_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'identity', (
      select jsonb_build_object('confirmed', i.confirmed_at is not null, 'display_name', i.display_name, 'seen_at', i.seen_at,
        'open_id', case when i.confirmed_at is null then i.open_id end)
      from private.tiktok_identity i where i.environment = 'sandbox'),
    'connection', (
      select jsonb_build_object('approved', c.open_id is not distinct from private.tiktok_approved_open_id(), 'display_name', c.display_name, 'scopes', to_jsonb(c.scopes),
        'connected_at', c.connected_at, 'access_expires_at', c.access_expires_at, 'refresh_expires_at', c.refresh_expires_at)
      from private.tiktok_connections c where c.environment = 'sandbox'),
    'rejected', (
      select a.details || jsonb_build_object('at', a.occurred_at)
      from public.audit_logs a
      where a.action = 'tiktok.reject'
        and a.occurred_at > coalesce((select c.connected_at from private.tiktok_connections c where c.environment = 'sandbox'), '-infinity')
      order by a.id desc limit 1));
$$;

alter table private.tiktok_oauth_states enable row level security;
alter table private.tiktok_connections enable row level security;
alter table private.tiktok_identity enable row level security;
revoke all on table private.tiktok_oauth_states, private.tiktok_connections, private.tiktok_identity from public, anon, authenticated, service_role;
revoke all on function private.tiktok_actor_ok(uuid, uuid, text), private.tiktok_state_finish(text, text), private.tiktok_approved_open_id(),
  public.svc_tiktok_oauth_begin(text, text, uuid, uuid), public.svc_tiktok_oauth_consume(text, text),
  public.svc_tiktok_connection_save(text, text, text, text[], text, text, integer, integer), public.svc_tiktok_connection_status(),
  public.svc_tiktok_account_reject(text, text, text), public.svc_tiktok_identity_save(text, text, text),
  public.svc_tiktok_identity_confirm(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function
  public.svc_tiktok_oauth_begin(text, text, uuid, uuid), public.svc_tiktok_oauth_consume(text, text),
  public.svc_tiktok_connection_save(text, text, text, text[], text, text, integer, integer), public.svc_tiktok_connection_status(),
  public.svc_tiktok_account_reject(text, text, text), public.svc_tiktok_identity_save(text, text, text),
  public.svc_tiktok_identity_confirm(uuid, uuid, text)
  to service_role;
