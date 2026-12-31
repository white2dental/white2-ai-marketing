-- 결과 기록이 SQLSTATE 21000(DELETE requires a WHERE clause)으로 실패한 문제: 토큰 삭제에 채널 조건을 붙인다.
-- 운영 DB 에는 같은 버전으로 이미 적용됨(다시 적용하지 않는다). create or replace 라 기존 소유자·실행 권한은 그대로다.
create or replace function public.svc_youtube_grant_delete(p_user uuid, p_session uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not private.tiktok_actor_ok(p_user, p_session, 'admin') then return jsonb_build_object('ok', false, 'error', 'FORBIDDEN'); end if;
  delete from private.youtube_upload_grant where channel_id = 'UCb6Q3lR-8TW-d5q9PvKJ8Bw';
  if found then perform private.youtube_audit(p_user, 'youtube.upload_grant_delete', null, '{}'::jsonb); end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function private.youtube_upload_set(p_id uuid, p_status text, p_code text, p_video_id text, p_actor uuid, p_action text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_status is null or p_status not in ('not_sent', 'uncertain', 'uploaded_private') then raise exception 'invalid status'; end if;
  update private.youtube_uploads set status = p_status, code = p_code, video_id = coalesce(p_video_id, video_id),
    session_enc = case when p_status = 'uncertain' then session_enc end, updated_at = now()
  where id = p_id;
  if p_status = 'uploaded_private' then delete from private.youtube_upload_grant where channel_id = 'UCb6Q3lR-8TW-d5q9PvKJ8Bw'; end if;
  perform private.youtube_audit(p_actor, p_action, p_id::text, jsonb_build_object('status', p_status, 'code', p_code, 'video_id', p_video_id));
end $$;
