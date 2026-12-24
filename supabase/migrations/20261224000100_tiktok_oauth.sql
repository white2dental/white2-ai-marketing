-- TikTok Sandbox Login Kit 웹 인증 — 1회용 state, 암호화 토큰 보관 (docs/TIKTOK.md)
-- 원문 state·쿠키 값·토큰은 DB 에 오지 않는다: state·쿠키는 SHA-256, 토큰은 서버 함수가 AES-256-GCM 으로 암호화한 값만 받는다.
-- 표는 private(Data API 비노출), 함수는 service_role 전용. 게시·업로드 기능 없음.

create table private.tiktok_oauth_states (
  state_hash  text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
  binder_hash text not null check (binder_hash ~ '^[0-9a-f]{64}$'),   -- 시작한 브라우저의 HttpOnly 쿠키
  user_id     uuid not null references auth.users (id) on delete cascade,
  session_id  uuid not null,                                          -- 시작한 Supabase 로그인 세션
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  consumed_at timestamptz
);
create index tiktok_oauth_states_user_idx on private.tiktok_oauth_states (user_id);

create table private.tiktok_connections (
  environment        text primary key check (environment = 'sandbox'),
  open_id            text not null check (length(open_id) between 1 and 200),
  target_name        text not null check (length(target_name) between 1 and 200),  -- 연결 당시 서버 설정의 대상 계정 이름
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

-- 활성 admin 이상이고 로그인 세션이 아직 살아 있는가(로그아웃하면 auth.sessions 행이 사라진다)
create function private.tiktok_actor_ok(p_user uuid, p_session uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.admin_users a
    join public.roles r on r.code = a.role
    join auth.sessions s on s.user_id = a.user_id
    where a.user_id = p_user and a.is_active and s.id = p_session
      and (s.not_after is null or s.not_after > now())
      and r.rank >= (select x.rank from public.roles x where x.code = 'admin'));
$$;

create function public.svc_tiktok_oauth_begin(p_state_hash text, p_binder_hash text, p_user uuid, p_session uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not private.tiktok_actor_ok(p_user, p_session) then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  -- 사용자당 마지막 시도 1개만 유효
  delete from private.tiktok_oauth_states where user_id = p_user or expires_at < now() - interval '1 day';
  insert into private.tiktok_oauth_states (state_hash, binder_hash, user_id, session_id, expires_at)
  values (p_state_hash, p_binder_hash, p_user, p_session, now() + interval '10 minutes');
  return jsonb_build_object('ok', true);
end $$;

-- 한 번만 성공한다: 조건부 UPDATE 1회로 소비(동시 콜백도 1건만)
create function public.svc_tiktok_oauth_consume(p_state_hash text, p_binder_hash text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s private.tiktok_oauth_states;
begin
  update private.tiktok_oauth_states set consumed_at = now()
  where state_hash = p_state_hash and binder_hash = p_binder_hash and consumed_at is null and expires_at > now()
  returning * into s;
  if not found then return jsonb_build_object('ok', false, 'error', 'STATE_INVALID'); end if;
  if not private.tiktok_actor_ok(s.user_id, s.session_id) then return jsonb_build_object('ok', false, 'error', 'SESSION_ENDED'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- 소비된 state 1건당 저장 1회. 이미 연결된 계정과 open_id 가 다르면, 관리자가 서버 설정의 대상 이름을 바꾼 경우에만 교체한다.
create function public.svc_tiktok_connection_save(
  p_state_hash text, p_open_id text, p_target_name text, p_display_name text, p_scopes text[],
  p_access_enc text, p_refresh_enc text, p_access_expires_in integer, p_refresh_expires_in integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s private.tiktok_oauth_states;
begin
  delete from private.tiktok_oauth_states
  where state_hash = p_state_hash and consumed_at > now() - interval '5 minutes' returning * into s;
  if not found then return jsonb_build_object('ok', false, 'error', 'STATE_INVALID'); end if;
  if not private.tiktok_actor_ok(s.user_id, s.session_id) then return jsonb_build_object('ok', false, 'error', 'SESSION_ENDED'); end if;
  if p_access_expires_in is null or p_access_expires_in <= 0 or p_refresh_expires_in is null or p_refresh_expires_in <= 0
     or p_display_name is distinct from p_target_name or not coalesce('user.info.basic' = any (p_scopes), false) then
    return jsonb_build_object('ok', false, 'error', 'INVALID_INPUT');
  end if;

  insert into private.tiktok_connections as c (environment, open_id, target_name, display_name, scopes, access_token_enc, refresh_token_enc,
    access_expires_at, refresh_expires_at, connected_by)
  values ('sandbox', p_open_id, p_target_name, p_display_name, p_scopes, p_access_enc, p_refresh_enc,
    now() + make_interval(secs => p_access_expires_in), now() + make_interval(secs => p_refresh_expires_in), s.user_id)
  on conflict (environment) do update set
    open_id = excluded.open_id, target_name = excluded.target_name, display_name = excluded.display_name, scopes = excluded.scopes,
    access_token_enc = excluded.access_token_enc, refresh_token_enc = excluded.refresh_token_enc,
    access_expires_at = excluded.access_expires_at, refresh_expires_at = excluded.refresh_expires_at,
    connected_by = excluded.connected_by, connected_at = now()
  where c.open_id = excluded.open_id or c.target_name <> excluded.target_name;
  if not found then return jsonb_build_object('ok', false, 'error', 'ACCOUNT_MISMATCH'); end if;

  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', s.user_id, 'tiktok.connect', 'tiktok_connections', 'sandbox',
    jsonb_build_object('display_name', p_display_name, 'scopes', to_jsonb(p_scopes)));
  return jsonb_build_object('ok', true);
end $$;

-- 화면용 상태: 토큰(암호문 포함)·open_id 는 반환하지 않는다
create function public.svc_tiktok_connection_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('connection', (
    select jsonb_build_object('display_name', c.display_name, 'target_name', c.target_name, 'scopes', to_jsonb(c.scopes),
      'connected_at', c.connected_at, 'access_expires_at', c.access_expires_at, 'refresh_expires_at', c.refresh_expires_at)
    from private.tiktok_connections c where c.environment = 'sandbox'));
$$;

alter table private.tiktok_oauth_states enable row level security;
alter table private.tiktok_connections enable row level security;
revoke all on table private.tiktok_oauth_states, private.tiktok_connections from public, anon, authenticated, service_role;
revoke all on function private.tiktok_actor_ok(uuid, uuid),
  public.svc_tiktok_oauth_begin(text, text, uuid, uuid), public.svc_tiktok_oauth_consume(text, text),
  public.svc_tiktok_connection_save(text, text, text, text, text[], text, text, integer, integer), public.svc_tiktok_connection_status()
  from public, anon, authenticated, service_role;
grant execute on function
  public.svc_tiktok_oauth_begin(text, text, uuid, uuid), public.svc_tiktok_oauth_consume(text, text),
  public.svc_tiktok_connection_save(text, text, text, text, text[], text, text, integer, integer), public.svc_tiktok_connection_status()
  to service_role;
