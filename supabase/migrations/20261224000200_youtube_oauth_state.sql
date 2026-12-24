-- YouTube OAuth state 1회 사용 저장소. 서버 함수(service_role)만 사용한다. 원문 state·코드·토큰은 저장하지 않는다(SHA-256 해시만).
-- 계약: docs/YOUTUBE_OAUTH.md. 운영 적용은 관리자 승인 후. 적용 전에는 시작·콜백이 STATE_STORE_UNREACHABLE 로 거부된다.
create table private.youtube_oauth_states (
  state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null
);
alter table private.youtube_oauth_states enable row level security;

create function public.svc_youtube_oauth_state_issue(p_hash text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  delete from private.youtube_oauth_states where expires_at <= now();
  insert into private.youtube_oauth_states (state_hash, expires_at) values (p_hash, now() + interval '10 minutes');
  return true;
end;
$$;

-- 삭제에 성공한 한 요청만 true (동시 요청은 행 잠금으로 직렬화). 없음·사용됨·만료는 모두 false
create function public.svc_youtube_oauth_state_consume(p_hash text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_exp timestamptz;
begin
  delete from private.youtube_oauth_states where state_hash = p_hash returning expires_at into v_exp;
  return coalesce(v_exp > now(), false);
end;
$$;

revoke all on table private.youtube_oauth_states from public, anon, authenticated, service_role;
revoke all on function public.svc_youtube_oauth_state_issue(text), public.svc_youtube_oauth_state_consume(text)
  from public, anon, authenticated, service_role;
grant execute on function public.svc_youtube_oauth_state_issue(text), public.svc_youtube_oauth_state_consume(text) to service_role;
