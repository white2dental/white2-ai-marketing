-- AI 이미지 제작 1건의 실행 기록: 예산 예약·작업 번호 등록(20261217000100, 20261221000100)에 시작 요청과 결과 파일을 잇는다.
-- 원칙: 공급사에 새 이미지를 요청하는 것은 실행 1건에 한 번뿐이다. 끊기거나 결과를 모르면 등록된 작업 번호로만 이어서 확인한다.
-- 결과(원본 PNG 해시 → 게시용 JPEG 해시 → 발행 꾸러미 파일)는 출처 기록이다. 환자 정보가 없다는 증거가 아니므로 꾸러미는 편집 중으로 만들고 확정하지 않는다.
create table public.image_runs (
  id uuid primary key default gen_random_uuid(),
  content_id uuid not null references public.contents (id),
  prompt text not null check (char_length(prompt) between 1 and 1000),
  ratio text not null check (ratio in ('1536:1920', '1088:1920')),
  -- 시작한 관리자가 이 글에 환자 정보가 없음을 확인했다. 확인할 때 본 의뢰의 수정 시각을 남겨, 그 뒤 의뢰가 바뀌면 보내지 않는다
  requested_by uuid not null references public.admin_users (user_id),
  no_patient boolean not null check (no_patient),
  brief_version timestamptz not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  note text,                                        -- 멈춘 이유 또는 마지막 확인 결과(코드)
  -- 결과 자리는 처음에 정해 두어, 다시 이어 받아도 같은 자리에 저장된다
  post_id uuid not null unique default gen_random_uuid(),
  file_id uuid not null unique default gen_random_uuid(),
  source_sha256 text check (source_sha256 ~ '^[0-9a-f]{64}$'),
  source_size bigint,
  media_sha256 text check (media_sha256 ~ '^[0-9a-f]{64}$'),
  media_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default now(),
  check ((status = 'done') = (source_sha256 is not null and media_sha256 is not null and media_id is not null))
);
create unique index image_runs_live_uq on public.image_runs (content_id) where status in ('queued', 'running');
create index image_runs_content_idx on public.image_runs (content_id, created_at desc);
alter table public.image_runs enable row level security;
revoke all on public.image_runs from public, anon, authenticated, service_role;
grant select on public.image_runs to authenticated;
create policy image_runs_select on public.image_runs for select to authenticated using ((select private.is_admin()));

-- 원본 보관함. 화면에서 쓰거나 지우는 길은 없고 서버만 넣는다
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('generated-media', 'generated-media', false, 15728640, array['image/png']) on conflict (id) do nothing;
create policy generated_objects_select on storage.objects for select to authenticated using (bucket_id = 'generated-media' and (select private.is_admin()));

-- 시작 요청(관리자). 글이 외부로 나가므로 환자 정보가 없다는 관리자의 명시적 확인과, 화면에서 본 의뢰 그대로인지가 먼저다. 유료 호출이라 제작 스위치가 켜져 있어야 한다. 글로만 그리며 참조 사진은 받지 않는다
create function public.svc_imgrun_begin(p_content uuid, p_user uuid, p_prompt text, p_ratio text, p_no_patient boolean, p_brief_version timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_prompt text := btrim(coalesce(p_prompt, '')); v_stage text; v_title text; v_version timestamptz;
begin
  perform private.publish_require_user(p_user, 'admin');
  if (select value -> 'content_generation' from public.system_settings where key = 'automation.switches') is distinct from 'true'::jsonb then
    return jsonb_build_object('error', 'SWITCH_OFF');
  end if;
  if char_length(v_prompt) not between 1 and 1000 or p_ratio is null or p_ratio not in ('1536:1920', '1088:1920') then return jsonb_build_object('error', 'INVALID_INPUT'); end if;
  if p_no_patient is not true then return jsonb_build_object('error', 'PATIENT_CHECK_REQUIRED'); end if;
  select b.stage, c.title, b.updated_at into v_stage, v_title, v_version from public.studio_briefs b join public.contents c on c.id = b.content_id where b.content_id = p_content for update of b;
  if v_stage is null then return jsonb_build_object('error', 'BRIEF_NOT_FOUND'); end if;
  if v_stage in ('approved', 'rejected', 'cancelled', 'withdrawn') then return jsonb_build_object('error', 'BRIEF_CLOSED'); end if;
  if v_version is distinct from p_brief_version then return jsonb_build_object('error', 'BRIEF_CHANGED'); end if;
  -- 확인을 실수로 눌렀을 때의 보조 검사. 이름처럼 형식이 없는 정보는 잡지 못하므로 위의 확인을 대신하지 않는다
  if private.devloop_sensitive(v_prompt || ' ' || v_title) is not null
     or v_prompt ~* '환자|치료 ?전|치료 ?후|전후 ?사진|차트|엑스레이|파노라마|x-?ray|patient|before ?(and|&|/) ?after' then
    return jsonb_build_object('error', 'PATIENT_RISK');
  end if;
  insert into public.image_runs (content_id, prompt, ratio, requested_by, no_patient, brief_version) values (p_content, v_prompt, p_ratio, p_user, true, v_version)
  on conflict (content_id) where status in ('queued', 'running') do nothing returning id into v_id;
  if v_id is null then return jsonb_build_object('error', 'IN_PROGRESS'); end if;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', p_user, 'image_run.begin', 'image_runs', v_id::text, jsonb_build_object('content_id', p_content, 'ratio', p_ratio, 'no_patient', true, 'brief_version', v_version, 'prompt_sha256', encode(sha256(convert_to(v_prompt, 'UTF8')), 'hex')));
  return jsonb_build_object('id', v_id);
end;
$$;

-- 시작할 때의 허가가 지금도 그대로인지. 의뢰·요청자·스위치 행을 잠가, 이 거래가 끝날 때까지 바뀌지 않게 한다. null 이면 그대로다
create function private.imgrun_stop(r public.image_runs) returns text
language plpgsql security definer set search_path = '' as $$
declare b public.studio_briefs; v_on jsonb;
begin
  select * into b from public.studio_briefs where content_id = r.content_id for update;
  perform 1 from public.admin_users where user_id = r.requested_by for share;
  select value -> 'content_generation' into v_on from public.system_settings where key = 'automation.switches' for share;
  if v_on is distinct from 'true'::jsonb then return 'SWITCH_OFF'; end if;
  if r.no_patient is not true then return 'PATIENT_CHECK_REQUIRED'; end if;
  if b.content_id is null or b.updated_at is distinct from r.brief_version or b.stage in ('approved', 'rejected', 'cancelled', 'withdrawn') then return 'BRIEF_CHANGED'; end if;
  begin
    perform private.publish_require_user(r.requested_by, 'admin');
  exception when insufficient_privilege then return 'USER_NOT_ALLOWED';
  end;
  return null;
end;
$$;

-- 제출 권한은 한 번만 준다. null 이면 이미 시작된 실행이므로 이어서 확인만 한다
create function public.svc_imgrun_take(p_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.image_runs; v_stop text;
begin
  perform 1 from public.studio_briefs where content_id = (select content_id from public.image_runs where id = p_id) for update;
  update public.image_runs set status = 'running', updated_at = now() where id = p_id and status = 'queued' returning * into r;
  if not found then return null; end if;
  v_stop := private.imgrun_stop(r);
  if v_stop is not null then
    update public.image_runs set status = 'failed', note = v_stop where id = p_id;
    return null;
  end if;
  return jsonb_build_object('content_id', r.content_id, 'request_key', 'imgrun:' || r.id, 'prompt', r.prompt, 'ratio', r.ratio);
end;
$$;

-- 제출 직전의 마지막 허가. take 뒤에 의뢰·권한·스위치가 바뀌었으면 예약을 풀고 거절한다. 그대로면 같은 거래에서 기존 svc_image_dispatch 로 넘긴다
create function public.svc_imgrun_dispatch(p_id uuid, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.image_runs; v_stop text;
begin
  perform private.imgcost_rc();
  select i.* into r from public.image_runs i join public.image_cost_reservations c on c.request_key = 'imgrun:' || i.id and c.content_id = i.content_id
   where c.id = p_id and c.request_key = p_key;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  v_stop := private.imgrun_stop(r);
  -- 잠금을 기다리는 동안 실행이 끝났을 수 있다
  perform 1 from public.image_runs where id = r.id and status = 'running' for update;
  if not found then v_stop := coalesce(v_stop, 'RUN_NOT_RUNNING'); end if;
  if v_stop is null then return public.svc_image_dispatch(p_id, p_key); end if;
  return public.svc_image_settle(p_id, p_key, 'released', null, v_stop) || jsonb_build_object('ok', false, 'error', v_stop);
end;
$$;

-- 이어서 확인할 작업. 등록된 작업 번호가 없으면 새로 요청하지 않는다: 11분(제출 제한 10분) 안이면 WAIT, 지나면 끝낸다
create function public.svc_imgrun_job(p_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.image_runs; c public.image_cost_reservations; j private.image_generation_jobs; v_code text;
begin
  select * into r from public.image_runs where id = p_id for update;
  if not found then return null; end if;
  if r.status in ('done', 'failed') then return jsonb_build_object('status', r.status, 'note', r.note); end if;
  select * into c from public.image_cost_reservations where request_key = 'imgrun:' || r.id;
  select * into j from private.image_generation_jobs where reservation_id = c.id;
  if j.reservation_id is not null then
    return jsonb_build_object('status', 'running', 'ratio', r.ratio, 'content_id', r.content_id, 'post_id', r.post_id, 'file_id', r.file_id,
      'reservation_id', c.id, 'request_key', c.request_key, 'task_id', j.provider_task_id, 'max_krw', c.max_krw);
  end if;
  if r.updated_at > now() - interval '11 minutes' then return jsonb_build_object('status', 'wait'); end if;
  v_code := case when c.dispatched_at is not null then 'SUBMIT_UNKNOWN' else 'NOT_SENT' end;
  update public.image_runs set status = 'failed', note = v_code, updated_at = now() where id = r.id;
  return jsonb_build_object('status', 'failed', 'note', v_code);
end;
$$;

-- 진행 기록. 끝낸 실행은 바꾸지 않는다
create function public.svc_imgrun_note(p_id uuid, p_code text, p_failed boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.image_runs set note = left(p_code, 60), status = case when p_failed then 'failed' else status end, updated_at = case when p_failed then now() else updated_at end
   where id = p_id and status in ('queued', 'running');
  if found and p_failed then
    insert into public.audit_logs (actor_type, action, entity_table, entity_id, details) values ('system', 'image_run.failed', 'image_runs', p_id::text, jsonb_build_object('code', left(p_code, 60)));
  end if;
end;
$$;

-- 결과 연결. 비용이 확정되고 두 파일이 저장소에 실제로 있을 때만, 편집 중인 꾸러미 1개를 만든다. 다시 불러도 같은 꾸러미다
create function public.svc_imgrun_done(p_id uuid, p_source jsonb, p_media jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare r public.image_runs; s record; m record; v_media uuid; v_path text;
begin
  select * into r from public.image_runs where id = p_id for update;
  if r.status = 'done' and r.source_sha256 = p_source ->> 'sha256' and r.media_sha256 = p_media ->> 'sha256' then return r.post_id; end if;
  if not found or r.status <> 'running' then raise exception 'run is not running' using errcode = '55000'; end if;
  if not exists (select 1 from public.image_cost_reservations c join private.image_generation_jobs j on j.reservation_id = c.id
                  where c.request_key = 'imgrun:' || r.id and c.status = 'committed') then raise exception 'not settled' using errcode = '55000'; end if;
  if (p_media ->> 'width') || ':' || (p_media ->> 'height') is distinct from r.ratio then raise exception 'size mismatch' using errcode = '22023'; end if;
  v_path := r.post_id || '/' || r.file_id || '.jpg';
  select id, metadata ->> 'eTag' etag, (metadata ->> 'size')::bigint size, metadata ->> 'mimetype' mime into s from storage.objects where bucket_id = 'generated-media' and name = r.id || '.png';
  select id, metadata ->> 'eTag' etag, (metadata ->> 'size')::bigint size, metadata ->> 'mimetype' mime into m from storage.objects where bucket_id = 'publish-media' and name = v_path;
  if s.id is null or m.id is null or m.etag is null or s.mime is distinct from 'image/png' or m.mime is distinct from 'image/jpeg'
     or s.size is distinct from (p_source ->> 'size')::bigint or m.size is distinct from (p_media ->> 'size')::bigint then raise exception 'stored file mismatch' using errcode = '22023'; end if;
  insert into public.publish_posts (id, kind, title, created_by)
  select r.post_id, 'image', left(btrim(c.title), 100), r.requested_by from public.contents c where c.id = r.content_id;
  insert into public.publish_media (post_id, position, storage_path, storage_object_id, storage_etag, mime_type, file_size, check_status, sha256, width, height)
  values (r.post_id, 1, v_path, m.id, m.etag, m.mime, m.size, 'verified', p_media ->> 'sha256', (p_media ->> 'width')::int, (p_media ->> 'height')::int) returning id into v_media;
  update public.image_runs set status = 'done', note = null, source_sha256 = p_source ->> 'sha256', source_size = s.size, media_sha256 = p_media ->> 'sha256', media_id = v_media, updated_at = now() where id = r.id;
  insert into public.audit_logs (actor_type, action, entity_table, entity_id, details)
  values ('system', 'image_run.done', 'image_runs', r.id::text, jsonb_build_object('post_id', r.post_id, 'media_id', v_media, 'source_sha256', p_source ->> 'sha256', 'media_sha256', p_media ->> 'sha256'));
  return r.post_id;
end;
$$;

revoke all on function private.imgrun_stop(public.image_runs), public.svc_imgrun_dispatch(uuid, text), public.svc_imgrun_begin(uuid, uuid, text, text, boolean, timestamptz), public.svc_imgrun_take(uuid), public.svc_imgrun_job(uuid),
  public.svc_imgrun_note(uuid, text, boolean), public.svc_imgrun_done(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.svc_imgrun_dispatch(uuid, text), public.svc_imgrun_begin(uuid, uuid, text, text, boolean, timestamptz), public.svc_imgrun_take(uuid), public.svc_imgrun_job(uuid),
  public.svc_imgrun_note(uuid, text, boolean), public.svc_imgrun_done(uuid, jsonb, jsonb) to service_role;
