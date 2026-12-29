-- 만료된 OAuth 임시 state 정리 (docs/OAUTH_STATE_CLEANUP.md). 운영 적용·정기 호출은 보존 정책 확정과 관리자 승인 후.
-- 이 파일은 함수만 만든다: 적용해도 아무것도 삭제되지 않고, 예약 작업도 생기지 않는다. 기존 표·함수·권한은 그대로다.
-- 선행: 20261224000100_tiktok_oauth.sql, 20261224000200_youtube_oauth_state.sql

-- 이미 쓸 수 없는 state 만 지우고 건수만 돌려준다.
--   TikTok : 만료됐고, 소비된 적이 없거나 소비 후 5분(private.tiktok_state_finish 의 완료 창)이 지난 것
--   YouTube: 만료된 것(소비하면 그 자리에서 삭제되므로 완료 창이 없다. svc_youtube_oauth_state_issue 와 같은 기준)
create function public.svc_oauth_state_cleanup() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_tiktok bigint; v_youtube bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('tiktok_identity', 0)); -- 시작·콜백·확정과 같은 줄에 선다
  -- skip locked: 토큰 저장(advisory lock 없음)이나 YouTube 발급이 잡은 행은 기다리지 않고 다음 정리로 넘긴다(교착 방지)
  delete from private.tiktok_oauth_states where state_hash in (
    select s.state_hash from private.tiktok_oauth_states s
    where s.expires_at <= now() and (s.consumed_at is null or s.consumed_at <= now() - interval '5 minutes')
    for update skip locked);
  get diagnostics v_tiktok = row_count;
  delete from private.youtube_oauth_states where state_hash in (
    select s.state_hash from private.youtube_oauth_states s where s.expires_at <= now()
    for update skip locked);
  get diagnostics v_youtube = row_count;
  return jsonb_build_object('tiktok', v_tiktok, 'youtube', v_youtube);
end $$;

revoke all on function public.svc_oauth_state_cleanup() from public, anon, authenticated, service_role;
grant execute on function public.svc_oauth_state_cleanup() to service_role;
