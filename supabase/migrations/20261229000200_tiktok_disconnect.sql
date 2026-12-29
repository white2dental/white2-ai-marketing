-- TikTok 연결 해제(docs/TIKTOK.md): 토큰을 먼저 지우고, 서버의 철회 1회 결과만 기록한다. 연결 버전 = connected_at
create table private.tiktok_disconnects (
  environment text primary key check (environment = 'sandbox'), -- 최근 1건
  id          uuid not null default gen_random_uuid(),
  version     timestamptz not null,
  started_at  timestamptz not null default now(),
  revoked     boolean, -- null = 결과 모름
  manual_at   timestamptz -- owner 가 TikTok 앱에서 직접 해제했다고 확인한 시각
);
alter table private.tiktok_disconnects enable row level security;

create function public.svc_tiktok_disconnect_begin(p_user uuid, p_session uuid, p_version timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c private.tiktok_connections; d private.tiktok_disconnects;
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'owner') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0));
  -- 응답을 잃은 재요청: 다시 철회하지 않고 결과만 알린다
  select * into d from private.tiktok_disconnects where version = p_version;
  if found then return jsonb_build_object('ok', false, 'revoked', d.revoked is true, 'error',
    case when d.revoked is null and d.started_at > now() - interval '2 minutes' then 'DISCONNECT_IN_PROGRESS' else 'ALREADY_DISCONNECTED' end); end if;
  -- 처리 중인 콜백의 새 권한을 끊지 않는다(소비된 state 는 5분까지 저장 가능)
  if exists (select 1 from private.tiktok_oauth_states where purpose = 'connect' and consumed_at > now() - interval '5 minutes') then
    return jsonb_build_object('ok', false, 'error', 'CONNECT_IN_PROGRESS');
  end if;
  select * into c from private.tiktok_connections for update;
  if c.connected_at is null or c.connected_at is distinct from p_version then return jsonb_build_object('ok', false, 'error', 'CONNECTION_CHANGED'); end if;
  if c.open_id is distinct from private.tiktok_approved_open_id() then return jsonb_build_object('ok', false, 'error', 'ACCOUNT_MISMATCH'); end if;

  delete from private.tiktok_connections where environment = c.environment;
  delete from private.tiktok_oauth_states where purpose = 'connect'; -- 먼저 시작한 인증이 뒤늦게 재연결하지 않게
  delete from private.tiktok_disconnects where environment = c.environment;
  insert into private.tiktok_disconnects (environment, version) values (c.environment, p_version) returning * into d;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id)
  values ('user', p_user, 'tiktok.disconnect', 'tiktok_connections', 'sandbox');
  return jsonb_build_object('ok', true, 'id', d.id, 'open_id', c.open_id, 'access_enc', c.access_token_enc, 'refresh_enc', c.refresh_token_enc,
    'access_expired', c.access_expires_at <= now() + interval '1 minute');
end $$;

create function public.svc_tiktok_disconnect_finish(p_id uuid, p_revoked boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  update private.tiktok_disconnects set revoked = p_revoked is true where id = p_id and revoked is null;
  if not found then return jsonb_build_object('ok', false, 'error', 'NOT_PENDING'); end if;
  insert into public.audit_logs (actor_type, action, entity_table, entity_id, details)
  values ('system', 'tiktok.disconnect_result', 'tiktok_connections', 'sandbox', jsonb_build_object('revoked', p_revoked is true));
  return jsonb_build_object('ok', true);
end $$;

-- owner 가 TikTok 앱에서 직접 해제한 뒤 누르는 확인. 재연결 차단을 푸는 길은 철회 성공과 이것뿐이다(서버의 철회 요청이 끝날 2분 뒤부터)
create function public.svc_tiktok_disconnect_manual(p_user uuid, p_session uuid, p_version timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d private.tiktok_disconnects;
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'owner') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0));
  select * into d from private.tiktok_disconnects where version = p_version and revoked is not true and manual_at is null for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'CONNECTION_CHANGED'); end if;
  if d.started_at > now() - interval '2 minutes' then return jsonb_build_object('ok', false, 'error', 'DISCONNECT_IN_PROGRESS'); end if;
  update private.tiktok_disconnects set manual_at = now() where id = d.id;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id)
  values ('user', p_user, 'tiktok.disconnect_manual', 'tiktok_connections', 'sandbox');
  return jsonb_build_object('ok', true);
end $$;

-- 20261224000100 과 다른 점: ① 철회가 확인될 때까지 시작 거부(시간이 지나도 풀리지 않음) ② 처리 중(2분)인 연결 콜백도 지우지 않음
create or replace function public.svc_tiktok_oauth_begin(p_state_hash text, p_binder_hash text, p_user uuid, p_session uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_purpose text; d private.tiktok_disconnects;
begin
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0));
  v_purpose := case when private.tiktok_approved_open_id() is null then 'identify' else 'connect' end;
  if not private.tiktok_actor_ok(p_user, p_session, case v_purpose when 'identify' then 'owner' else 'admin' end) then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  select * into d from private.tiktok_disconnects where revoked is not true and manual_at is null;
  if found then return jsonb_build_object('ok', false, 'connected_at', d.version, 'error',
    case when d.started_at > now() - interval '2 minutes' then 'DISCONNECT_IN_PROGRESS' else 'REVOKE_UNCONFIRMED' end); end if;
  delete from private.tiktok_oauth_states
  where (user_id = p_user and (consumed_at is null or consumed_at <= now() - interval '2 minutes')) or expires_at < now() - interval '1 day';
  insert into private.tiktok_oauth_states (state_hash, binder_hash, user_id, purpose, session_id, expires_at)
  values (p_state_hash, p_binder_hash, p_user, v_purpose, p_session, now() + interval '10 minutes');
  return jsonb_build_object('ok', true, 'purpose', v_purpose);
end $$;

revoke all on table private.tiktok_disconnects from public, anon, authenticated, service_role;
revoke all on function public.svc_tiktok_disconnect_begin(uuid, uuid, timestamptz), public.svc_tiktok_disconnect_finish(uuid, boolean),
  public.svc_tiktok_disconnect_manual(uuid, uuid, timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.svc_tiktok_disconnect_begin(uuid, uuid, timestamptz), public.svc_tiktok_disconnect_finish(uuid, boolean),
  public.svc_tiktok_disconnect_manual(uuid, uuid, timestamptz) to service_role;
