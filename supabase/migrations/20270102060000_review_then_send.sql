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
-- 실제 선점은 아래 svc_publish_claim_automatic 이 매체마다 한다
create function public.svc_publish_approved(p_review_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('post_id', p.id, 'confirm_id', p.confirm_id, 'user_id', p.confirmed_by, 'channels', to_jsonb(p.approved_channels))
    from public.media_reviews r join public.publish_posts p on p.id = r.post_id
   where r.id = p_review_id and r.status = 'done' and r.verdict = 'pass' and p.status = 'confirmed'
     and r.approved_at = p.confirmed_at and r.snapshot_sha256 = p.snapshot_sha256 and p.confirm_id is not null and p.approved_channels is not null
$$;

-- 검수 통과에 이어 자동으로 시작한 전송. 사람이 화면에서 누른 전송과 달리 공개 직전까지 "품질 검수"도 켜져 있어야 한다
alter table public.publish_deliveries add column automatic boolean not null default false;

-- 서버: 자동 전송의 선점(검수 통과 직후, 또는 전에 통과한 내용을 확정하면서 이어서 올릴 때). 스위치 행을 잠가 끄는 것과 겹치지 않게 하고,
-- 나머지(확정 번호·승인 매체·발행 스위치·그 사람의 지금 권한·중복)는 기존 선점이 본다
create function public.svc_publish_claim_automatic(p_post_id uuid, p_channel text, p_user uuid, p_confirm_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_on jsonb; v jsonb;
begin
  if p_confirm_id is null then raise exception 'content changed: no confirm id' using errcode = '55000'; end if;
  select value -> 'quality_review' into v_on from public.system_settings where key = 'automation.switches' for share;
  if v_on is distinct from 'true'::jsonb then raise exception 'review is off' using errcode = '55000'; end if;
  v := public.svc_publish_claim(p_post_id, p_channel, p_user, p_confirm_id, true);
  update public.publish_deliveries set automatic = true where id = (v ->> 'delivery_id')::uuid;
  return v;
end;
$$;

-- 공개 요청 직전의 마지막 확인. 준비하는 동안 스위치를 껐으면 여기서 멈춘다(자동 전송은 두 스위치 모두)
create or replace function public.svc_publish_sending(p_delivery_id uuid, p_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare v jsonb; v_auto boolean;
begin
  select value into v from public.system_settings where key = 'automation.switches' for share;
  if v -> 'publishing' is distinct from 'true'::jsonb then raise exception 'publishing is off' using errcode = '55000'; end if;
  update public.publish_deliveries set status = 'sending', provider_ref = left(p_ref, 64), updated_at = now() where id = p_delivery_id and status = 'preparing' returning automatic into v_auto;
  if not found then raise exception 'delivery is not preparing' using errcode = '55000'; end if;
  if v_auto and v -> 'quality_review' is distinct from 'true'::jsonb then raise exception 'review is off' using errcode = '55000'; end if;
end;
$$;

revoke all on function private.publish_require_review(), public.svc_publish_approved(uuid), public.svc_publish_claim_automatic(uuid, text, uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.svc_publish_approved(uuid), public.svc_publish_claim_automatic(uuid, text, uuid, uuid) to service_role;
