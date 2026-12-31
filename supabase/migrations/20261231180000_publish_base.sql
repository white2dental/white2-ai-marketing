-- 업로드 공통 기반: 완성된 이미지·영상을 담는 "업로드 꾸러미"와 매체별 전송 기록
-- 여기에는 실제로 게시하는 기능이 없다. 매체별 전송은 서버 코드(netlify/lib/publishing/deliver.ts)에 붙인다.
--   꾸러미(publish_posts)  : 편집 중(draft) → 관리자 확정(confirmed) / 취소(cancelled). 확정 뒤에는 고칠 수 없다
--   파일(publish_media)     : 비공개 버킷 publish-media. 서버가 실제 바이트로 형식·크기·해시를 확인해야 확정 가능
--   전송(publish_deliveries): 꾸러미·매체마다 살아 있는 기록은 1건. 결과를 모르면 uncertain 으로 막고 다시 보내지 않는다

create table public.publish_posts (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('image', 'video')),
  title text not null check (char_length(title) between 1 and 100),
  body text not null default '' check (char_length(body) <= 5000),
  status text not null default 'draft' check (status in ('draft', 'confirmed', 'cancelled')),
  -- 단톡방 초안에서 온 경우. 그 초안의 확정 시각을 함께 남겨, 뒤에 초안이 바뀌면 올리지 못하게 한다
  source_room_id uuid,
  source_round int,
  source_confirmed_at timestamptz,
  snapshot_sha256 text check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  created_by uuid not null references public.admin_users (user_id),
  confirmed_by uuid references public.admin_users (user_id),
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (source_room_id, source_round) references public.ai_room_productions (room_id, round),
  check ((source_room_id is null) = (source_round is null) and (source_room_id is null) = (source_confirmed_at is null)),
  check ((status = 'confirmed') <= (confirmed_at is not null and confirmed_by is not null and snapshot_sha256 is not null))
);
create unique index publish_posts_source_uq on public.publish_posts (source_room_id, source_round, source_confirmed_at) where status <> 'cancelled';
create index publish_posts_updated_idx on public.publish_posts (updated_at desc);

create table public.publish_media (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.publish_posts (id),
  position int not null check (position between 1 and 10),
  storage_path text not null unique,
  storage_object_id uuid not null,
  storage_etag text not null,
  mime_type text not null check (mime_type in ('image/jpeg', 'video/mp4')),
  file_size bigint not null check (file_size > 0),
  -- 아래는 서버가 실제 파일에서 읽은 값만 들어간다
  check_status text not null default 'pending' check (check_status in ('pending', 'verified', 'failed')),
  check_error text,
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  width int,
  height int,
  duration_ms int,
  codec text,
  created_at timestamptz not null default now(),
  unique (post_id, position) deferrable initially immediate,
  check (check_status <> 'verified' or (sha256 is not null and width > 0 and height > 0 and (mime_type = 'image/jpeg' or (duration_ms > 0 and codec is not null))))
);

create table public.publish_deliveries (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.publish_posts (id),
  channel text not null check (channel in ('instagram', 'facebook', 'threads', 'youtube', 'tiktok')),
  -- preparing: 아직 공개 요청 전 / sending: 공개 요청을 보냈거나 보내는 중
  -- published: 확인됨 / not_sent: 보내지 않은 것이 확실 / rejected: 매체가 분명히 거부 / uncertain: 올라갔을 수 있음
  status text not null default 'preparing' check (status in ('preparing', 'sending', 'published', 'not_sent', 'rejected', 'uncertain')),
  snapshot_sha256 text not null,
  external_id text,
  permalink text check (permalink ~ '^https://'),
  error_code text,
  requested_by uuid not null references public.admin_users (user_id),
  resolved_by uuid references public.admin_users (user_id),
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz
);
create unique index publish_deliveries_live_uq on public.publish_deliveries (post_id, channel) where status in ('preparing', 'sending', 'published', 'uncertain');
create index publish_deliveries_post_idx on public.publish_deliveries (post_id, started_at desc);

alter table public.publish_posts enable row level security;
alter table public.publish_media enable row level security;
alter table public.publish_deliveries enable row level security;
revoke all on public.publish_posts, public.publish_media, public.publish_deliveries from public, anon, authenticated, service_role;
grant select on public.publish_posts, public.publish_media, public.publish_deliveries to authenticated;
create policy publish_posts_select on public.publish_posts for select to authenticated using ((select private.is_admin()));
create policy publish_media_select on public.publish_media for select to authenticated using ((select private.is_admin()));
create policy publish_deliveries_select on public.publish_deliveries for select to authenticated using ((select private.is_admin()));

-- ---------------------------------------------------------------------
-- 비공개 저장소. 경로 <꾸러미 id>/<uuid>.<jpg|mp4>, 50MB, 덮어쓰기 없음
-- 등록된 파일은 지울 수 없다(먼저 꾸러미에서 빼야 한다)
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('publish-media', 'publish-media', false, 52428800, array['image/jpeg', 'video/mp4']) on conflict (id) do nothing;

create function private.publish_object_insertable(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.has_min_role('editor') and p_name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|mp4)$'
     and exists (select 1 from public.publish_posts p where p.id::text = split_part(p_name, '/', 1) and p.status = 'draft')
     and not exists (select 1 from public.publish_media m where m.storage_path = p_name)
$$;
create function private.publish_object_deletable(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.has_min_role('editor') and not exists (select 1 from public.publish_media m where m.storage_path = p_name)
$$;
create policy publish_objects_select on storage.objects for select to authenticated using (bucket_id = 'publish-media' and (select private.is_admin()));
create policy publish_objects_insert on storage.objects for insert to authenticated with check (bucket_id = 'publish-media' and private.publish_object_insertable(name));
create policy publish_objects_delete on storage.objects for delete to authenticated using (bucket_id = 'publish-media' and private.publish_object_deletable(name));

-- ---------------------------------------------------------------------
-- 내부 도우미
-- ---------------------------------------------------------------------
create function private.publish_lock(p_id uuid, p_status text) returns public.publish_posts
language plpgsql security definer set search_path = '' as $$
declare p public.publish_posts;
begin
  select * into p from public.publish_posts where id = p_id for update;
  if not found then raise exception 'post not found' using errcode = 'P0002'; end if;
  if p.status <> p_status then raise exception 'post is %', p.status using errcode = '55000'; end if;
  return p;
end;
$$;

-- 단톡방 초안이 지금도 그때 확정한 그대로인지
create function private.publish_source_ok(p public.publish_posts) returns boolean
language sql stable security definer set search_path = '' as $$
  select p.source_room_id is null or exists (select 1 from public.ai_room_productions r
    where r.room_id = p.source_room_id and r.round = p.source_round and r.confirmed_at = p.source_confirmed_at)
$$;

create function private.publish_snapshot(p_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select encode(sha256(convert_to(jsonb_build_object('schema', 'w2.publish_post.v1', 'kind', p.kind, 'title', p.title, 'body', p.body,
    'media', (select jsonb_agg(jsonb_build_array(m.storage_path, m.storage_object_id, m.storage_etag, m.sha256) order by m.position) from public.publish_media m where m.post_id = p.id))::text, 'UTF8')), 'hex')
    from public.publish_posts p where p.id = p_id
$$;

-- 확정을 막는 문제(common)와 매체별로 맞지 않는 점(channels). 빈 목록이면 문제 없음
create function private.publish_issues(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  p public.publish_posts; m record; v_len int; v_tags int;
  c text[] := '{}'; ig text[] := '{}'; fb text[] := '{}'; th text[] := '{}'; yt text[] := '{}'; tt text[] := '{}';
begin
  select * into p from public.publish_posts where id = p_id;
  select count(*) n, count(*) filter (where check_status = 'pending') pending, count(*) filter (where check_status = 'failed') failed,
         min(width::numeric / height) rmin, max(width::numeric / height) rmax, max(file_size) size, max(duration_ms) ms,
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
    if m.ms > 900000 then ig := ig || '영상이 15분을 넘습니다'::text; end if;
    if m.ms > 300000 then th := th || '영상이 5분을 넘습니다'::text; end if;
    if m.ms > 600000 then tt := tt || '영상이 10분을 넘습니다'::text; end if;
    if octet_length(p.body) > 5000 then yt := yt || '설명이 너무 깁니다(한글 약 1,600자까지)'::text; end if;
    if p.title ~ '[<>]' or p.body ~ '[<>]' then yt := yt || '제목과 설명에 < > 기호를 쓸 수 없습니다'::text; end if;
  end if;
  return jsonb_build_object('common', to_jsonb(c), 'channels', jsonb_build_object('instagram', ig, 'facebook', fb, 'threads', th, 'youtube', yt, 'tiktok', tt));
end;
$$;

-- ---------------------------------------------------------------------
-- 화면에서 부르는 기능
-- ---------------------------------------------------------------------
create function private.publish_save(p_id uuid, p_kind text, p_title text, p_body text, p_room_id uuid, p_round int) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('editor'); v_id uuid; v_at timestamptz; v_title text := btrim(coalesce(p_title, '')); v_body text := btrim(coalesce(p_body, ''));
begin
  if char_length(v_title) not between 1 and 100 then raise exception 'title 1..100 chars required' using errcode = '22023'; end if;
  if char_length(v_body) > 5000 then raise exception 'body too long' using errcode = '22023'; end if;
  if v_title || ' ' || v_body ~ '01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}|[0-9]{6}[- ]?[1-4][0-9]{6}' then
    raise exception 'personal data in post' using errcode = '22023';
  end if;
  if p_id is not null then
    perform private.publish_lock(p_id, 'draft');
    update public.publish_posts set title = v_title, body = v_body, updated_at = now() where id = p_id;
    return p_id;
  end if;
  if p_kind is null or p_kind not in ('image', 'video') then raise exception 'invalid kind' using errcode = '22023'; end if;
  if p_room_id is not null then
    select confirmed_at into v_at from public.ai_room_productions where room_id = p_room_id and round = p_round for share;
    if v_at is null then raise exception 'room draft is not confirmed' using errcode = '55000'; end if;
    select id into v_id from public.publish_posts where source_room_id = p_room_id and source_round = p_round and source_confirmed_at = v_at and status <> 'cancelled';
    if found then return v_id; end if;
  end if;
  insert into public.publish_posts (kind, title, body, source_room_id, source_round, source_confirmed_at, created_by)
  values (p_kind, v_title, v_body, p_room_id, case when p_room_id is not null then p_round end, v_at, v_uid) returning id into v_id;
  perform private.collab_audit('publish.create', 'publish_posts', v_id::text, jsonb_build_object('kind', p_kind, 'room_id', p_room_id, 'round', p_round));
  return v_id;
end;
$$;

create function private.publish_add_media(p_post_id uuid, p_path text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare p public.publish_posts; o record; v_id uuid; v_n int;
begin
  perform private.collab_require('editor');
  p := private.publish_lock(p_post_id, 'draft');
  if p_path is null or p_path !~ ('^' || p_post_id::text || '/[0-9a-f-]{36}\.' || (case p.kind when 'image' then 'jpg' else 'mp4' end) || '$') then
    raise exception 'invalid path' using errcode = '22023';
  end if;
  select id, metadata ->> 'mimetype' mime, (metadata ->> 'size')::bigint size, metadata ->> 'eTag' etag into o from storage.objects where bucket_id = 'publish-media' and name = p_path;
  if not found or o.etag is null then raise exception 'storage object not found' using errcode = 'P0002'; end if;
  if o.mime is distinct from (case p.kind when 'image' then 'image/jpeg' else 'video/mp4' end) then raise exception 'mime mismatch' using errcode = '22023'; end if;
  select count(*) into v_n from public.publish_media where post_id = p_post_id;
  if v_n >= (case p.kind when 'image' then 10 else 1 end) then raise exception 'too many files' using errcode = '22023'; end if;
  insert into public.publish_media (post_id, position, storage_path, storage_object_id, storage_etag, mime_type, file_size)
  values (p_post_id, v_n + 1, p_path, o.id, o.etag, o.mime, o.size) returning id into v_id;
  update public.publish_posts set updated_at = now() where id = p_post_id;
  return v_id;
end;
$$;

-- 순서 바꾸기와 빼기를 함께: 남길 파일 id 를 원하는 순서로 준다. 빠진 파일의 저장 경로를 돌려준다(화면이 파일을 지운다)
create function private.publish_arrange(p_post_id uuid, p_ids uuid[]) returns text[]
language plpgsql security definer set search_path = '' as $$
declare v_gone text[];
begin
  perform private.collab_require('editor');
  perform private.publish_lock(p_post_id, 'draft');
  if p_ids is null or (select count(distinct x) from unnest(p_ids) x) <> cardinality(p_ids)
     or exists (select 1 from unnest(p_ids) x where not exists (select 1 from public.publish_media m where m.id = x and m.post_id = p_post_id)) then
    raise exception 'invalid file list' using errcode = '22023';
  end if;
  with d as (delete from public.publish_media where post_id = p_post_id and not (id = any (p_ids)) returning storage_path)
  select coalesce(array_agg(storage_path), '{}') into v_gone from d;
  set constraints public.publish_media_post_id_position_key deferred;
  update public.publish_media m set position = x.n from unnest(p_ids) with ordinality x(id, n) where m.id = x.id;
  set constraints public.publish_media_post_id_position_key immediate;
  update public.publish_posts set updated_at = now() where id = p_post_id;
  return v_gone;
end;
$$;

create function private.publish_confirm(p_post_id uuid, p_no_patient boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('admin'); v jsonb;
begin
  perform private.publish_lock(p_post_id, 'draft');
  if p_no_patient is not true then raise exception 'patient check required' using errcode = '22023'; end if;
  v := private.publish_issues(p_post_id) -> 'common';
  if jsonb_array_length(v) > 0 then raise exception 'not ready: %', v ->> 0 using errcode = '55000'; end if;
  update public.publish_posts set status = 'confirmed', confirmed_by = v_uid, confirmed_at = now(), updated_at = now(), snapshot_sha256 = private.publish_snapshot(p_post_id) where id = p_post_id;
  perform private.collab_audit('publish.confirm', 'publish_posts', p_post_id::text, jsonb_build_object('no_patient', true, 'snapshot', private.publish_snapshot(p_post_id)));
end;
$$;

-- 확정 취소(다시 고치기)와 꾸러미 취소. 한 곳이라도 올라갔거나 올라갔을 수 있으면 막는다
create function private.publish_close(p_post_id uuid, p_to text) returns void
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
  update public.publish_posts set status = p_to, confirmed_by = null, confirmed_at = null, snapshot_sha256 = null, updated_at = now() where id = p_post_id;
  perform private.collab_audit('publish.' || p_to, 'publish_posts', p_post_id::text, jsonb_build_object('from', p.status));
end;
$$;

-- 결과를 모르는 전송을 사람이 매체에서 직접 보고 정리한다
create function private.publish_resolve(p_delivery_id uuid, p_published boolean, p_permalink text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('admin');
begin
  if p_published is null or (p_permalink is not null and (p_permalink !~ '^https://[^\s]+$' or char_length(p_permalink) > 500)) then raise exception 'invalid result' using errcode = '22023'; end if;
  update public.publish_deliveries set status = case when p_published then 'published' else 'not_sent' end, permalink = case when p_published then coalesce(p_permalink, permalink) end,
         resolved_by = v_uid, finished_at = now(), updated_at = now() where id = p_delivery_id and status = 'uncertain';
  if not found then raise exception 'nothing to resolve' using errcode = '55000'; end if;
  perform private.collab_audit('publish.resolve', 'publish_deliveries', p_delivery_id::text, jsonb_build_object('published', p_published));
end;
$$;

create function private.publish_list() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_admin() then raise exception 'not authorized' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'kind', p.kind, 'title', p.title, 'body', p.body, 'status', p.status, 'source_room_id', p.source_room_id,
      'source_round', p.source_round, 'confirmed_at', p.confirmed_at, 'updated_at', p.updated_at, 'issues', private.publish_issues(p.id),
      'media', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'path', m.storage_path, 'mime', m.mime_type, 'size', m.file_size, 'check', m.check_status, 'error', m.check_error,
                 'width', m.width, 'height', m.height, 'duration_ms', m.duration_ms) order by m.position), '[]') from public.publish_media m where m.post_id = p.id),
      'deliveries', (select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'channel', d.channel, 'status', d.status, 'permalink', d.permalink, 'error', d.error_code, 'started_at', d.started_at) order by d.started_at desc), '[]')
                 from public.publish_deliveries d where d.post_id = p.id)) order by p.updated_at desc), '[]')
    from (select * from public.publish_posts where status <> 'cancelled' order by updated_at desc limit 50) p);
end;
$$;

-- ---------------------------------------------------------------------
-- 서버 함수 전용(service_role)
-- ---------------------------------------------------------------------
create function private.publish_require_user(p_user uuid, p_role text) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.admin_users u join public.roles r on r.code = u.role where u.user_id = p_user and u.is_active
                  and r.rank >= (select rank from public.roles where code::text = p_role)) then
    raise exception 'user not allowed' using errcode = '42501';
  end if;
end;
$$;

create function public.svc_publish_media_target(p_media_id uuid, p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  perform private.publish_require_user(p_user, 'editor');
  select jsonb_build_object('path', storage_path, 'etag', storage_etag, 'size', file_size, 'mime', mime_type) into v from public.publish_media where id = p_media_id;
  if v is null then raise exception 'media not found' using errcode = 'P0002'; end if;
  return v;
end;
$$;

-- p_info: {sha256,width,height,duration_ms,codec} 또는 {error}
create function public.svc_publish_media_checked(p_media_id uuid, p_user uuid, p_etag text, p_size bigint, p_info jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare m public.publish_media; v_bad text := p_info ->> 'error';
begin
  perform private.publish_require_user(p_user, 'editor');
  perform private.publish_lock((select post_id from public.publish_media where id = p_media_id), 'draft');
  select * into m from public.publish_media where id = p_media_id for update;
  if m.storage_etag is distinct from p_etag or m.file_size is distinct from p_size
     or not exists (select 1 from storage.objects o where o.bucket_id = 'publish-media' and o.name = m.storage_path and o.id = m.storage_object_id and o.metadata ->> 'eTag' = m.storage_etag) then
    raise exception 'storage object changed' using errcode = '22023';
  end if;
  update public.publish_media set check_status = case when v_bad is null then 'verified' else 'failed' end, check_error = left(v_bad, 60),
         sha256 = p_info ->> 'sha256', width = (p_info ->> 'width')::int, height = (p_info ->> 'height')::int,
         duration_ms = (p_info ->> 'duration_ms')::int, codec = left(p_info ->> 'codec', 10) where id = p_media_id;
  return case when v_bad is null then 'verified' else 'failed' end;
end;
$$;

-- 전송 시작을 선점한다. 게시 스위치가 꺼져 있거나, 확정본이 아니거나, 같은 매체로 이미 보냈으면 거부
create function public.svc_publish_claim(p_post_id uuid, p_channel text, p_user uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.publish_posts; v jsonb; v_id uuid;
begin
  perform private.publish_require_user(p_user, 'admin');
  if (select value -> 'publishing' from public.system_settings where key = 'automation.switches') is distinct from 'true'::jsonb then
    raise exception 'publishing is off' using errcode = '55000';
  end if;
  p := private.publish_lock(p_post_id, 'confirmed');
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
  values ('user', p_user, 'publish.claim', 'publish_deliveries', v_id::text, jsonb_build_object('post_id', p_post_id, 'channel', p_channel));
  return jsonb_build_object('delivery_id', v_id, 'kind', p.kind, 'title', p.title, 'body', p.body,
    'media', (select jsonb_agg(jsonb_build_object('path', storage_path, 'mime', mime_type, 'size', file_size, 'width', width, 'height', height, 'duration_ms', duration_ms, 'sha256', sha256) order by position)
                from public.publish_media where post_id = p_post_id));
end;
$$;

-- 되돌릴 수 없는 공개 요청 직전에 부른다. 거부되면 보내면 안 된다
create function public.svc_publish_sending(p_delivery_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- 준비하는 동안 비상으로 스위치를 껐으면 여기서 멈춘다
  if (select value -> 'publishing' from public.system_settings where key = 'automation.switches') is distinct from 'true'::jsonb then
    raise exception 'publishing is off' using errcode = '55000';
  end if;
  update public.publish_deliveries set status = 'sending', updated_at = now() where id = p_delivery_id and status = 'preparing';
  if not found then raise exception 'delivery is not preparing' using errcode = '55000'; end if;
end;
$$;

create function public.svc_publish_finish(p_delivery_id uuid, p_status text, p_external_id text, p_permalink text, p_error text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.publish_deliveries set status = p_status, external_id = left(p_external_id, 200), permalink = p_permalink, error_code = left(p_error, 60), updated_at = now(),
         finished_at = case when p_status <> 'uncertain' then now() end
   where id = p_delivery_id
     -- 보내기 전: 안 보냄만. 보낸 뒤: 게시됨·거부·모름. 모름으로 정리된 뒤 늦게 온 확실한 답도 받는다
     and ((status = 'preparing' and p_status = 'not_sent') or (status in ('sending', 'uncertain') and p_status in ('published', 'rejected', 'uncertain')));
  if not found then raise exception 'invalid delivery transition' using errcode = '55000'; end if;
  insert into public.audit_logs (actor_type, action, entity_table, entity_id, details)
  values ('system', 'publish.' || p_status, 'publish_deliveries', p_delivery_id::text, jsonb_build_object('external_id', left(p_external_id, 200), 'error', left(p_error, 60)));
end;
$$;

create function public.publish_save(p_id uuid, p_kind text, p_title text, p_body text, p_room_id uuid default null, p_round int default null) returns uuid
language sql security invoker set search_path = '' as $$ select private.publish_save(p_id, p_kind, p_title, p_body, p_room_id, p_round) $$;
create function public.publish_add_media(p_post_id uuid, p_path text) returns uuid
language sql security invoker set search_path = '' as $$ select private.publish_add_media(p_post_id, p_path) $$;
create function public.publish_arrange(p_post_id uuid, p_ids uuid[]) returns text[]
language sql security invoker set search_path = '' as $$ select private.publish_arrange(p_post_id, p_ids) $$;
create function public.publish_confirm(p_post_id uuid, p_no_patient boolean) returns void
language sql security invoker set search_path = '' as $$ select private.publish_confirm(p_post_id, p_no_patient) $$;
create function public.publish_close(p_post_id uuid, p_to text) returns void
language sql security invoker set search_path = '' as $$ select private.publish_close(p_post_id, p_to) $$;
create function public.publish_resolve(p_delivery_id uuid, p_published boolean, p_permalink text default null) returns void
language sql security invoker set search_path = '' as $$ select private.publish_resolve(p_delivery_id, p_published, p_permalink) $$;
create function public.publish_list() returns jsonb
language sql stable security invoker set search_path = '' as $$ select private.publish_list() $$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'private') and (p.proname like 'publish\_%' or p.proname like 'svc\_publish\_%') loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
end $$;
grant execute on function private.publish_object_insertable(text), private.publish_object_deletable(text),
  private.publish_save(uuid, text, text, text, uuid, int), private.publish_add_media(uuid, text), private.publish_arrange(uuid, uuid[]),
  private.publish_confirm(uuid, boolean), private.publish_close(uuid, text), private.publish_resolve(uuid, boolean, text), private.publish_list(),
  public.publish_save(uuid, text, text, text, uuid, int), public.publish_add_media(uuid, text), public.publish_arrange(uuid, uuid[]),
  public.publish_confirm(uuid, boolean), public.publish_close(uuid, text), public.publish_resolve(uuid, boolean, text), public.publish_list() to authenticated;
grant execute on function public.svc_publish_media_target(uuid, uuid), public.svc_publish_media_checked(uuid, uuid, text, bigint, jsonb),
  public.svc_publish_claim(uuid, text, uuid), public.svc_publish_sending(uuid), public.svc_publish_finish(uuid, text, text, text, text) to service_role;
