-- YouTube 비공개 시험 업로드: 암호화 토큰 1개 + 업로드 원장(중복 방지·불확실 상태). 계약: docs/YOUTUBE_UPLOAD.md
-- 토큰·세션 주소 원문은 DB 에 오지 않는다(서버 함수가 AES-256-GCM 으로 암호화한 값만). 함수는 service_role 전용.
-- 로그인 확인은 20261224000100 의 private.tiktok_actor_ok(활성 역할 + 살아 있는 로그인 세션)를 그대로 쓴다.
-- 운영 적용은 관리자 승인 후. 적용 전에는 화면이 "저장소 사용 불가"로 표시되고 동의·업로드를 시작하지 않는다.
create table private.youtube_upload_grant (
  channel_id   text primary key check (channel_id = 'UCb6Q3lR-8TW-d5q9PvKJ8Bw'),
  token_enc    text not null check (token_enc ~ '^v1(\.[A-Za-z0-9_-]+){3}$'),
  expires_at   timestamptz not null,
  connected_by uuid references auth.users (id) on delete set null,
  connected_at timestamptz not null default now()
);
create index youtube_upload_grant_by_idx on private.youtube_upload_grant (connected_by);

create table private.youtube_uploads (
  id           uuid primary key default gen_random_uuid(),
  asset_sha256 text not null check (asset_sha256 ~ '^[0-9a-f]{64}$'),
  asset_bytes  integer not null check (asset_bytes between 12 and 33554432),
  -- starting 세션 저장 전(파일 안 보냄) · sending 세션 저장됨(보냈을 수 있음) · 나머지는 결과
  status       text not null default 'starting' check (status in ('starting', 'sending', 'not_sent', 'uncertain', 'uploaded_private')),
  code         text not null default 'STARTING' check (code ~ '^[A-Z_]{1,60}$'),
  session_enc  text check (session_enc ~ '^v1(\.[A-Za-z0-9_-]+){3}$'),
  session_at   timestamptz,
  video_id     text check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  requested_by uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check ((status in ('sending', 'uncertain')) = (session_enc is not null)),
  check (status <> 'uploaded_private' or video_id is not null),
  -- 세션이 저장된 뒤에는 파일이 갔을 수 있다. 어떤 경로로도 "보내지 않음"(재업로드 가능)으로 돌아가지 못한다
  check (status <> 'not_sent' or session_at is null)
);
create index youtube_uploads_by_idx on private.youtube_uploads (requested_by);
-- 중복 방지: 보내지 않은 것이 확실한 기록만 다시 시작할 수 있다. 동시 요청도 하나만 들어간다
create unique index youtube_uploads_once_idx on private.youtube_uploads (asset_sha256) where status <> 'not_sent';

create function private.youtube_audit(p_user uuid, p_action text, p_id text, p_details jsonb) returns void
language sql security definer set search_path = '' as $$
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', p_user, p_action, 'youtube_uploads', p_id, p_details);
$$;

create function public.svc_youtube_grant_save(p_user uuid, p_session uuid, p_channel text, p_token_enc text, p_expires_in integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'admin') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  if p_expires_in is null or p_expires_in <= 0 then return jsonb_build_object('ok', false, 'error', 'INVALID_INPUT'); end if;
  insert into private.youtube_upload_grant (channel_id, token_enc, expires_at, connected_by)
  values (p_channel, p_token_enc, now() + make_interval(secs => least(p_expires_in, 3600)), p_user)
  on conflict (channel_id) do update set token_enc = excluded.token_enc, expires_at = excluded.expires_at,
    connected_by = excluded.connected_by, connected_at = now();
  perform private.youtube_audit(p_user, 'youtube.upload_grant', null, jsonb_build_object('channel_id', p_channel));
  return jsonb_build_object('ok', true);
end $$;

create function public.svc_youtube_grant_get(p_min_seconds integer) returns text
language plpgsql security definer set search_path = '' as $$
declare v_enc text;
begin
  delete from private.youtube_upload_grant where expires_at <= now(); -- 쓸 수 없는 토큰은 남겨 두지 않는다
  select token_enc into v_enc from private.youtube_upload_grant where expires_at > now() + make_interval(secs => p_min_seconds);
  return v_enc;
end $$;

-- 시험을 마치거나 잠글 때 관리자가 저장된 토큰을 지운다(만료돼 남아 있는 암호문 포함). 업로드 원장은 건드리지 않는다
create function public.svc_youtube_grant_delete(p_user uuid, p_session uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'admin') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  delete from private.youtube_upload_grant;
  if found then perform private.youtube_audit(p_user, 'youtube.upload_grant_delete', null, '{}'::jsonb); end if;
  return jsonb_build_object('ok', true);
end $$;

create function public.svc_youtube_upload_begin(p_user uuid, p_session uuid, p_sha256 text, p_bytes integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'admin') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  -- 세션 저장 전에 서버가 끊긴 기록은 파일을 보내지 않은 것이 확실하다(이 상태를 벗어나면 upload_session 이 거부한다)
  update private.youtube_uploads set status = 'not_sent', code = 'STOPPED_BEFORE_SEND', updated_at = now()
  where asset_sha256 = p_sha256 and status = 'starting' and created_at < now() - interval '3 minutes';
  insert into private.youtube_uploads (asset_sha256, asset_bytes, requested_by) values (p_sha256, p_bytes, p_user)
  on conflict (asset_sha256) where status <> 'not_sent' do nothing returning id into v_id;
  if v_id is null then return jsonb_build_object('ok', false, 'error', 'DUPLICATE'); end if;
  perform private.youtube_audit(p_user, 'youtube.upload_start', v_id::text, jsonb_build_object('asset_sha256', p_sha256));
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create function public.svc_youtube_upload_session(p_id uuid, p_session_enc text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update private.youtube_uploads set status = 'sending', code = 'SENDING', session_enc = p_session_enc, session_at = now(), updated_at = now()
  where id = p_id and status = 'starting' and p_session_enc is not null;
  return found;
end $$;

-- 결과 기록 공통부. 업로드가 확인되면 더 쓸 일이 없는 토큰도 지운다
create function private.youtube_upload_set(p_id uuid, p_status text, p_code text, p_video_id text, p_actor uuid, p_action text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_status is null or p_status not in ('not_sent', 'uncertain', 'uploaded_private') then raise exception 'invalid status'; end if;
  update private.youtube_uploads set status = p_status, code = p_code, video_id = coalesce(p_video_id, video_id),
    session_enc = case when p_status = 'uncertain' then session_enc end, updated_at = now()
  where id = p_id;
  if p_status = 'uploaded_private' then delete from private.youtube_upload_grant; end if;
  perform private.youtube_audit(p_actor, p_action, p_id::text, jsonb_build_object('status', p_status, 'code', p_code, 'video_id', p_video_id));
end $$;

-- 실제로 기록된 상태를 돌려준다(기록하지 못하면 null). 세션 저장 응답만 유실된 경우의 not_sent 도 uncertain 으로 남긴다
create function public.svc_youtube_upload_finish(p_id uuid, p_status text, p_code text, p_video_id text) returns text
language plpgsql security definer set search_path = '' as $$
declare u private.youtube_uploads; v_status text := p_status;
begin
  select * into u from private.youtube_uploads where id = p_id and status in ('starting', 'sending') for update;
  if not found then return null; end if;
  if v_status = 'not_sent' and u.session_at is not null then v_status := 'uncertain'; end if;
  perform private.youtube_upload_set(p_id, v_status, p_code, p_video_id, u.requested_by, 'youtube.upload_finish');
  return v_status;
end $$;

-- 재조회 대상: 불확실, 또는 보내는 중에 서버가 끊긴 지 3분이 지난 기록(함수 실행 한도보다 길다)
create function private.youtube_can_recheck(u private.youtube_uploads) returns boolean
language sql stable set search_path = '' as $$
  select u.status = 'uncertain' or (u.status = 'sending' and u.session_at < now() - interval '3 minutes');
$$;

create function public.svc_youtube_upload_recheck(p_user uuid, p_session uuid, p_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u private.youtube_uploads;
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'admin') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  select * into u from private.youtube_uploads where id = p_id;
  if not found or not private.youtube_can_recheck(u) then return jsonb_build_object('ok', false, 'error', 'NOT_RECHECKABLE'); end if;
  return jsonb_build_object('ok', true, 'session_enc', u.session_enc, 'bytes', u.asset_bytes, 'video_id', u.video_id);
end $$;

create function public.svc_youtube_upload_resolve(p_user uuid, p_session uuid, p_id uuid, p_status text, p_code text, p_video_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u private.youtube_uploads;
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'admin') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  select * into u from private.youtube_uploads where id = p_id for update;
  if not found or not private.youtube_can_recheck(u) then return jsonb_build_object('ok', false, 'error', 'NOT_RECHECKABLE'); end if;
  -- 재조회로는 재업로드를 허용할 수 없다: 확인됨 또는 계속 불확실뿐
  if p_status is null or p_status not in ('uncertain', 'uploaded_private') then return jsonb_build_object('ok', false, 'error', 'INVALID_INPUT'); end if;
  perform private.youtube_upload_set(p_id, p_status, p_code, p_video_id, p_user, 'youtube.upload_recheck');
  return jsonb_build_object('ok', true, 'status', p_status, 'code', p_code, 'video_id', coalesce(p_video_id, u.video_id));
end $$;

-- 화면용. 토큰·세션 주소는 암호문도 반환하지 않는다
create function public.svc_youtube_upload_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'grant', (select jsonb_build_object('expires_at', g.expires_at) from private.youtube_upload_grant g where g.expires_at > now()),
    'grant_stored', exists (select 1 from private.youtube_upload_grant), -- 만료됐지만 아직 지우지 않은 암호문 포함
    'uploads', coalesce((select jsonb_agg(jsonb_build_object('id', u.id, 'status', u.status, 'code', u.code, 'video_id', u.video_id,
        'created_at', u.created_at, 'updated_at', u.updated_at, 'can_recheck', private.youtube_can_recheck(u)) order by u.created_at desc)
      from (select * from private.youtube_uploads order by created_at desc limit 5) u), '[]'::jsonb));
$$;

alter table private.youtube_upload_grant enable row level security;
alter table private.youtube_uploads enable row level security;
revoke all on table private.youtube_upload_grant, private.youtube_uploads from public, anon, authenticated, service_role;
revoke all on function private.youtube_audit(uuid, text, text, jsonb), private.youtube_can_recheck(private.youtube_uploads),
  private.youtube_upload_set(uuid, text, text, text, uuid, text),
  public.svc_youtube_grant_save(uuid, uuid, text, text, integer), public.svc_youtube_grant_get(integer), public.svc_youtube_grant_delete(uuid, uuid),
  public.svc_youtube_upload_begin(uuid, uuid, text, integer), public.svc_youtube_upload_session(uuid, text),
  public.svc_youtube_upload_finish(uuid, text, text, text), public.svc_youtube_upload_recheck(uuid, uuid, uuid),
  public.svc_youtube_upload_resolve(uuid, uuid, uuid, text, text, text), public.svc_youtube_upload_status()
  from public, anon, authenticated, service_role;
grant execute on function
  public.svc_youtube_grant_save(uuid, uuid, text, text, integer), public.svc_youtube_grant_get(integer), public.svc_youtube_grant_delete(uuid, uuid),
  public.svc_youtube_upload_begin(uuid, uuid, text, integer), public.svc_youtube_upload_session(uuid, text),
  public.svc_youtube_upload_finish(uuid, text, text, text), public.svc_youtube_upload_recheck(uuid, uuid, uuid),
  public.svc_youtube_upload_resolve(uuid, uuid, uuid, text, text, text), public.svc_youtube_upload_status()
  to service_role;
