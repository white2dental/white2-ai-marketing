-- 릴스 올리기와 공개 확인
--   provider_ref     : 공개 요청 "직전"에 남기는 매체 쪽 번호(컨테이너·영상). 답을 못 받아도 이 번호로 실제 결과를 다시 읽는다
--   public_state     : 공식 계정에서 다시 읽은 공개 상태. 게시물 번호를 받은 것(published)과 구분한다
--   approved_channels: 확정할 때 함께 승인한 매체. 확정을 풀면 사라진다
--   confirm_id       : 확정할 때마다 새로 나오는 번호. 올리기 요청이 이 번호와 다르면 거부해, 옛 승인이 새 판에 쓰이지 않게 한다
-- 기존 서버 코드도 그대로 동작한다(새 인자는 기본값이 있다).

alter table public.publish_deliveries
  add column provider_ref text,
  add column public_state text check (public_state in ('public', 'not_public', 'processing', 'unknown')),
  add column public_checked_at timestamptz;
alter table public.publish_posts
  add column approved_channels text[] check (approved_channels <@ array['instagram', 'facebook', 'threads', 'youtube', 'tiktok']),
  add column confirm_id uuid;
update public.publish_posts set confirm_id = gen_random_uuid() where status = 'confirmed';

create or replace function private.publish_issues(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  p public.publish_posts; m record; v_len int; v_tags int;
  c text[] := '{}'; ig text[] := '{}'; fb text[] := '{}'; th text[] := '{}'; yt text[] := '{}'; tt text[] := '{}';
begin
  select * into p from public.publish_posts where id = p_id;
  select count(*) n, count(*) filter (where check_status = 'pending') pending, count(*) filter (where check_status = 'failed') failed,
         max(width) w, min(width) wmin, min(height) hmin, min(width::numeric / height) rmin, max(width::numeric / height) rmax, max(file_size) size, max(duration_ms) ms,
         bool_and(codec is null or codec in ('avc1', 'avc3', 'hvc1', 'hev1')) codec_ok
    into m from public.publish_media where post_id = p_id;
  v_len := char_length(p.body);
  v_tags := (select count(*) from regexp_matches(p.body, '#[^\s#]+', 'g'));
  if m.n = 0 then c := c || '이미지나 영상이 없습니다'::text; end if;
  if m.pending > 0 then c := c || '파일 확인이 끝나지 않았습니다'::text; end if;
  if m.failed > 0 then c := c || '쓸 수 없는 파일이 있습니다'::text; end if;
  if p.kind = 'video' and m.n > 1 then c := c || '영상은 1개만 넣을 수 있습니다'::text; end if;
  if not private.publish_source_ok(p) then c := c || '단톡방 초안이 그 뒤에 바뀌었습니다. 다시 확정해 주세요'::text; end if;
  if not m.codec_ok then c := c || '지원하지 않는 영상 방식입니다(H.264 권장)'::text; end if;

  if v_len > 2200 then ig := ig || '글이 2,200자를 넘습니다'::text; tt := tt || '글이 2,200자를 넘습니다'::text; end if;
  if v_tags > 30 then ig := ig || '해시태그가 30개를 넘습니다'::text; end if;
  if v_len > 500 then th := th || '글이 500자를 넘습니다'::text; end if;
  if p.kind = 'image' then
    if m.rmin < 0.79 or m.rmax > 1.92 then ig := ig || '이미지 비율은 세로 4:5에서 가로 1.91:1 사이여야 합니다'::text; end if;
    if m.size > 8000000 then ig := ig || '이미지가 8MB를 넘습니다'::text; th := th || '이미지가 8MB를 넘습니다'::text; end if;
    yt := yt || '영상만 올릴 수 있습니다'::text;
    tt := tt || '영상만 올릴 수 있습니다'::text;
  else
    if m.ms < 3000 then ig := ig || '영상이 3초보다 짧습니다'::text; tt := tt || '영상이 3초보다 짧습니다'::text; end if;
    if m.w > 1920 then ig := ig || '영상 너비가 1920px를 넘습니다'::text; end if;
    -- Facebook 은 영상을 릴스로 올린다
    if m.ms not between 3000 and 90000 then fb := fb || '페이스북 릴스는 3초에서 90초까지입니다'::text; end if;
    if m.rmin < 0.55 or m.rmax > 0.575 or m.wmin < 540 or m.hmin < 960 then fb := fb || '페이스북 릴스는 세로 9:16(540x960 이상)이어야 합니다'::text; end if;
    if m.ms > 900000 then ig := ig || '영상이 15분을 넘습니다'::text; end if;
    if m.ms > 300000 then th := th || '영상이 5분을 넘습니다'::text; end if;
    if m.ms > 600000 then tt := tt || '영상이 10분을 넘습니다'::text; end if;
    if octet_length(p.body) > 5000 then yt := yt || '설명이 너무 깁니다(한글 약 1,600자까지)'::text; end if;
    if p.title ~ '[<>]' or p.body ~ '[<>]' then yt := yt || '제목과 설명에 < > 기호를 쓸 수 없습니다'::text; end if;
  end if;
  return jsonb_build_object('common', to_jsonb(c), 'channels', jsonb_build_object('instagram', ig, 'facebook', fb, 'threads', th, 'youtube', yt, 'tiktok', tt));
end;
$$;

create or replace function private.publish_list() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'kind', p.kind, 'title', p.title, 'body', p.body, 'status', p.status, 'source_room_id', p.source_room_id,
      'source_round', p.source_round, 'confirmed_at', p.confirmed_at, 'approved_channels', p.approved_channels, 'confirm_id', p.confirm_id, 'updated_at', p.updated_at, 'issues', private.publish_issues(p.id),
      'media', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'path', m.storage_path, 'mime', m.mime_type, 'size', m.file_size, 'check', m.check_status, 'error', m.check_error,
                 'width', m.width, 'height', m.height, 'duration_ms', m.duration_ms) order by m.position), '[]') from public.publish_media m where m.post_id = p.id),
      'deliveries', (select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'channel', d.channel, 'status', d.status, 'permalink', d.permalink, 'error', d.error_code, 'started_at', d.started_at, 'public_state', d.public_state, 'public_checked_at', d.public_checked_at, 'updated_at', d.updated_at, 'tracked', d.provider_ref is not null) order by d.started_at desc), '[]')
                 from public.publish_deliveries d where d.post_id = p.id)) order by p.updated_at desc), '[]')
    from (select * from public.publish_posts where status <> 'cancelled' order by updated_at desc limit 50) p);
end;
$$;

create or replace function private.publish_close(p_post_id uuid, p_to text) returns void
language plpgsql security definer set search_path = '' as $$
declare p public.publish_posts;
begin
  select * into p from public.publish_posts where id = p_post_id for update;
  if not found then raise exception 'post not found' using errcode = 'P0002'; end if;
  perform private.collab_require(case when p.status = 'confirmed' then 'admin' else 'editor' end::public.admin_role);
  if p_to is null or not ((p_to = 'draft' and p.status = 'confirmed') or (p_to = 'cancelled' and p.status in ('draft', 'confirmed'))) then
    raise exception 'post is %', p.status using errcode = '55000';
  end if;
  if exists (select 1 from public.publish_deliveries where post_id = p_post_id and status in ('preparing', 'sending', 'published', 'uncertain')) then
    raise exception 'already sent' using errcode = '55000';
  end if;
  update public.publish_posts set status = p_to, confirmed_by = null, confirmed_at = null, snapshot_sha256 = null, approved_channels = null, confirm_id = null, updated_at = now() where id = p_post_id;
  perform private.collab_audit('publish.' || p_to, 'publish_posts', p_post_id::text, jsonb_build_object('from', p.status));
end;
$$;

drop function public.svc_publish_claim(uuid, text, uuid);
create function public.svc_publish_claim(p_post_id uuid, p_channel text, p_user uuid, p_confirm_id uuid default null, p_approved boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.publish_posts; v jsonb; v_id uuid;
begin
  perform private.publish_require_user(p_user, 'admin');
  if (select value -> 'publishing' from public.system_settings where key = 'automation.switches') is distinct from 'true'::jsonb then
    raise exception 'publishing is off' using errcode = '55000';
  end if;
  p := private.publish_lock(p_post_id, 'confirmed');
  -- 요청이 본 확정본과 지금 확정본이 같아야 한다. 그사이 풀고 고쳐 다시 확정했으면 다른 번호다
  if p.confirm_id is distinct from coalesce(p_confirm_id, p.confirm_id) then raise exception 'content changed after confirm' using errcode = '55000'; end if;
  -- 다시 묻지 않고 보내는 요청은 확정할 때 승인한 매체만
  if p_approved and not coalesce(p_channel = any (p.approved_channels), false) then raise exception 'content changed: channel not approved' using errcode = '55000'; end if;
  v := private.publish_issues(p_post_id);
  if v -> 'channels' -> p_channel is null then raise exception 'invalid channel' using errcode = '22023'; end if;
  if jsonb_array_length(v -> 'common') > 0 then raise exception 'not ready: %', v -> 'common' ->> 0 using errcode = '55000'; end if;
  if jsonb_array_length(v -> 'channels' -> p_channel) > 0 then raise exception 'not fit: %', v -> 'channels' -> p_channel ->> 0 using errcode = '55000'; end if;
  if p.snapshot_sha256 is distinct from private.publish_snapshot(p_post_id)
     or exists (select 1 from public.publish_media m where m.post_id = p_post_id and not exists (select 1 from storage.objects o
          where o.bucket_id = 'publish-media' and o.name = m.storage_path and o.id = m.storage_object_id and o.metadata ->> 'eTag' = m.storage_etag)) then
    raise exception 'content changed after confirm' using errcode = '55000';
  end if;
  -- 도중에 멈춘 기록 정리: 공개 요청 전이면 안 보낸 것, 그 뒤면 결과 모름
  update public.publish_deliveries set status = case status when 'preparing' then 'not_sent' else 'uncertain' end, error_code = 'STALLED', updated_at = now(),
         finished_at = case status when 'preparing' then now() end
   where post_id = p_post_id and channel = p_channel and status in ('preparing', 'sending') and updated_at < now() - interval '15 minutes';
  begin
    insert into public.publish_deliveries (post_id, channel, snapshot_sha256, requested_by) values (p_post_id, p_channel, p.snapshot_sha256, p_user) returning id into v_id;
  exception when unique_violation then
    -- 예외로 끝내면 위 정리까지 되돌려지므로 결과로 알린다
    return jsonb_build_object('blocked', (select status from public.publish_deliveries where post_id = p_post_id and channel = p_channel and status in ('preparing', 'sending', 'published', 'uncertain')));
  end;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', p_user, 'publish.claim', 'publish_deliveries', v_id::text, jsonb_build_object('post_id', p_post_id, 'channel', p_channel, 'approved_at_confirm', p_approved, 'confirm_id', p.confirm_id));
  return jsonb_build_object('delivery_id', v_id, 'kind', p.kind, 'title', p.title, 'body', p.body,
    'media', (select jsonb_agg(jsonb_build_object('path', storage_path, 'mime', mime_type, 'size', file_size, 'width', width, 'height', height, 'duration_ms', duration_ms, 'sha256', sha256) order by position)
                from public.publish_media where post_id = p_post_id));
end;
$$;

-- 결과 모름을 사람이 정리한다. 매체 번호가 있는 전송은 매체가 실패·만료를 분명히 알려 준 뒤(not_public)에만 '올라가지 않음'이 된다.
-- 읽지 못함·처리 중은 실패의 증거가 아니며 시간이 지나도 풀리지 않는다. 번호가 없는 전송(Facebook 이미지)은 다시 읽을 방법이 없어 사람이 확인한다
create or replace function private.publish_resolve(p_delivery_id uuid, p_published boolean, p_permalink text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('admin'); d public.publish_deliveries;
begin
  if p_published is null or (p_permalink is not null and (p_permalink !~ '^https://[^\s]+$' or char_length(p_permalink) > 500)) then raise exception 'invalid result' using errcode = '22023'; end if;
  select * into d from public.publish_deliveries where id = p_delivery_id for update;
  if not found or d.status <> 'uncertain' then raise exception 'nothing to resolve' using errcode = '55000'; end if;
  if not p_published and d.provider_ref is not null and d.public_state is distinct from 'not_public' then
    raise exception 'no proof of failure' using errcode = '55000';
  end if;
  update public.publish_deliveries set status = case when p_published then 'published' else 'not_sent' end, permalink = case when p_published then coalesce(p_permalink, permalink) end,
         resolved_by = v_uid, finished_at = now(), updated_at = now() where id = p_delivery_id;
  perform private.collab_audit('publish.resolve', 'publish_deliveries', p_delivery_id::text, jsonb_build_object('published', p_published));
end;
$$;

drop function public.svc_publish_sending(uuid);
create function public.svc_publish_sending(p_delivery_id uuid, p_ref text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- 준비하는 동안 비상으로 스위치를 껐으면 여기서 멈춘다
  if (select value -> 'publishing' from public.system_settings where key = 'automation.switches') is distinct from 'true'::jsonb then
    raise exception 'publishing is off' using errcode = '55000';
  end if;
  update public.publish_deliveries set status = 'sending', provider_ref = left(p_ref, 64), updated_at = now() where id = p_delivery_id and status = 'preparing';
  if not found then raise exception 'delivery is not preparing' using errcode = '55000'; end if;
end;
$$;

drop function public.publish_confirm(uuid, boolean);
drop function private.publish_confirm(uuid, boolean);
create function private.publish_confirm(p_post_id uuid, p_no_patient boolean, p_channels text[], p_seen_at timestamptz) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('admin'); v jsonb; v_all jsonb; c text; p public.publish_posts; v_confirm uuid := gen_random_uuid();
begin
  p := private.publish_lock(p_post_id, 'draft');
  -- 화면에서 본 내용과 다르면 멈춘다(그사이 다른 사람이 고침)
  if p.updated_at is distinct from coalesce(p_seen_at, p.updated_at) then raise exception 'post is changed' using errcode = '55000'; end if;
  if p_no_patient is not true then raise exception 'patient check required' using errcode = '22023'; end if;
  v_all := private.publish_issues(p_post_id);
  v := v_all -> 'common';
  if jsonb_array_length(v) > 0 then raise exception 'not ready: %', v ->> 0 using errcode = '55000'; end if;
  foreach c in array coalesce(p_channels, '{}') loop
    if c is null or v_all -> 'channels' -> c is null then raise exception 'invalid channel' using errcode = '22023'; end if;
    if jsonb_array_length(v_all -> 'channels' -> c) > 0 then raise exception 'not ready: %', v_all -> 'channels' -> c ->> 0 using errcode = '55000'; end if;
  end loop;
  update public.publish_posts set status = 'confirmed', confirmed_by = v_uid, confirmed_at = now(), confirm_id = v_confirm, approved_channels = nullif(p_channels, '{}'), updated_at = now(), snapshot_sha256 = private.publish_snapshot(p_post_id) where id = p_post_id;
  perform private.collab_audit('publish.confirm', 'publish_posts', p_post_id::text, jsonb_build_object('no_patient', true, 'channels', to_jsonb(p_channels), 'confirm_id', v_confirm, 'snapshot', private.publish_snapshot(p_post_id)));
  return v_confirm;
end;
$$;
create function public.publish_confirm(p_post_id uuid, p_no_patient boolean, p_channels text[] default null, p_seen_at timestamptz default null) returns uuid
language sql security invoker set search_path = '' as $$ select private.publish_confirm(p_post_id, p_no_patient, p_channels, p_seen_at) $$;

-- 다시 읽을 대상. 읽기만 하므로 업로드 스위치와 상관없다. 도중에 멈춘 기록은 여기서도 결과 모름으로 정리한다
create function public.svc_publish_check_target(p_delivery_id uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v jsonb;
begin
  perform private.publish_require_user(p_user, 'admin');
  update public.publish_deliveries set status = 'uncertain', error_code = 'STALLED', updated_at = now()
   where id = p_delivery_id and status = 'sending' and updated_at < now() - interval '15 minutes';
  select jsonb_build_object('channel', d.channel, 'kind', p.kind, 'ref', d.provider_ref, 'external_id', d.external_id) into v
    from public.publish_deliveries d join public.publish_posts p on p.id = d.post_id where d.id = p_delivery_id and d.status in ('published', 'uncertain');
  if v is null then raise exception 'nothing to check' using errcode = '55000'; end if;
  return v;
end;
$$;

-- 다시 읽은 결과. 결과 모름은 올라간 것이 확인될 때만 게시됨으로 바꾼다. "안 보임"으로는 재전송을 풀지 않는다(사람이 정리)
create function public.svc_publish_checked(p_delivery_id uuid, p_state text, p_published boolean, p_external_id text, p_permalink text) returns text
language plpgsql security definer set search_path = '' as $$
declare d public.publish_deliveries; v_new text;
begin
  if p_state is null or p_state not in ('public', 'not_public', 'processing', 'unknown') then raise exception 'invalid state' using errcode = '22023'; end if;
  select * into d from public.publish_deliveries where id = p_delivery_id for update;
  -- 읽는 사이 사람이 '올라가지 않음'으로 정리했어도, 올라간 것이 확인되고 다시 보낸 기록이 없으면 게시됨으로 되돌린다
  if not found or not (d.status in ('published', 'uncertain') or (d.status = 'not_sent' and d.resolved_by is not null and (p_published or p_state = 'public')
       and not exists (select 1 from public.publish_deliveries x where x.post_id = d.post_id and x.channel = d.channel and x.status in ('preparing', 'sending', 'published', 'uncertain')))) then raise exception 'nothing to check' using errcode = '55000'; end if;
  v_new := case when p_published or p_state = 'public' then 'published' else d.status end;
  update public.publish_deliveries set status = v_new, -- 읽지 못했다고 앞서 확인한 근거를 지우지 않는다
         public_state = case when p_state = 'unknown' and v_new = 'uncertain' then coalesce(d.public_state, p_state) else p_state end, public_checked_at = now(), updated_at = now(),
         external_id = coalesce(left(p_external_id, 200), external_id), permalink = coalesce(p_permalink, permalink),
         error_code = case when v_new = 'published' then null else error_code end,
         finished_at = case when v_new = 'published' then coalesce(finished_at, now()) end
   where id = p_delivery_id;
  if v_new <> d.status or p_state is distinct from d.public_state then
    insert into public.audit_logs (actor_type, action, entity_table, entity_id, details)
    values ('system', 'publish.checked', 'publish_deliveries', p_delivery_id::text, jsonb_build_object('state', p_state, 'from', d.status, 'to', v_new));
  end if;
  return v_new;
end;
$$;

revoke all on function public.svc_publish_claim(uuid, text, uuid, uuid, boolean), public.svc_publish_sending(uuid, text), public.svc_publish_check_target(uuid, uuid), public.svc_publish_checked(uuid, text, boolean, text, text),
  public.publish_confirm(uuid, boolean, text[], timestamptz), private.publish_confirm(uuid, boolean, text[], timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.publish_confirm(uuid, boolean, text[], timestamptz), private.publish_confirm(uuid, boolean, text[], timestamptz) to authenticated;
grant execute on function public.svc_publish_claim(uuid, text, uuid, uuid, boolean), public.svc_publish_sending(uuid, text), public.svc_publish_check_target(uuid, uuid), public.svc_publish_checked(uuid, text, boolean, text, text) to service_role;
