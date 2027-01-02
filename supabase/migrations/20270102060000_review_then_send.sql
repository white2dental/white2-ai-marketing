-- 확정 → 실제 파일 검수 통과 → 올리기 (docs/PUBLISHING.md)
-- 전송 기록은 어느 길로 만들든(화면에서 올리기, 검수 통과 뒤 자동, 이후 추가되는 경로) 지금 확정한 내용 그대로가 검수를 통과했을 때만 생긴다.
-- 미검수, 고칠 점 있음(fix), 사람 확인 필요(human), 내용이 바뀐 지난 검수로는 올릴 수 없다.
create function private.publish_require_review() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.media_reviews r join public.publish_posts p on p.id = r.post_id
                  where p.id = new.post_id and p.status = 'confirmed' and p.snapshot_sha256 = new.snapshot_sha256
                    and r.snapshot_sha256 = new.snapshot_sha256 and r.status = 'done' and r.verdict = 'pass') then
    raise exception 'not reviewed' using errcode = '55000';
  end if;
  return new;
end;
$$;
create trigger publish_deliveries_reviewed before insert on public.publish_deliveries for each row execute function private.publish_require_review();

-- 서버: 방금 통과한 검수가, 확정할 때 관리자가 올리기까지 승인한 것이면 보낼 대상을 준다. 아니면 null.
-- 검수를 시작한 그 확정일 때만 이어진다. 그사이 풀고 다시 확정했으면 새 확정의 승인은 새로 누른 것이라 여기서 쓰지 않는다.
-- 실제 선점은 매체마다 svc_publish_claim 이 확정 번호·승인 매체·스위치·확정한 사람의 지금 권한을 다시 확인한다
create function public.svc_publish_approved(p_review_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('post_id', p.id, 'confirm_id', p.confirm_id, 'user_id', p.confirmed_by, 'channels', to_jsonb(p.approved_channels))
    from public.media_reviews r join public.publish_posts p on p.id = r.post_id
   where r.id = p_review_id and r.status = 'done' and r.verdict = 'pass' and p.status = 'confirmed'
     and r.approved_at = p.confirmed_at and r.snapshot_sha256 = p.snapshot_sha256 and p.confirm_id is not null and p.approved_channels is not null
$$;

revoke all on function private.publish_require_review(), public.svc_publish_approved(uuid) from public, anon, authenticated, service_role;
grant execute on function public.svc_publish_approved(uuid) to service_role;
