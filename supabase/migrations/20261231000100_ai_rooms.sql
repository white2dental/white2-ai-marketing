-- AI 단톡방 1단계 (docs/AI_ROOM.md). 관리자 말 1건 = 회의 1회(round). 정해진 순서의 AI 발언(turn 1..n)을 서버 함수가 1건씩 기록한다.
-- 1단계는 모의 응답만: 실제 AI 발언을 기록할 방법이 없다(is_mock 은 항상 true). 운영 적용은 관리자 승인 후.
create table public.ai_rooms (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(title) between 1 and 80),
  status text not null default 'queued' check (status in ('queued', 'running', 'idle', 'stopped', 'failed')),
  round int not null default 1 check (round between 1 and 50),
  turn int not null default 0 check (turn between 0 and 8),       -- 이번 회의에서 끝난 발언 수
  speaking text check (speaking in ('gpt', 'claude', 'gemini')),  -- 지금 말할 차례
  error_code text,
  lease uuid,
  lease_expires_at timestamptz,
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.ai_room_messages (
  room_id uuid not null references public.ai_rooms (id) on delete cascade,
  round int not null,
  turn int not null,  -- 0 = 관리자
  speaker text not null check (speaker in ('owner', 'gpt', 'claude', 'gemini')),
  kind text not null check (kind in ('directive', 'plan', 'critique', 'improve', 'conclusion')),
  body text not null check (length(body) between 1 and 8000),
  is_mock boolean not null default true check (is_mock or speaker = 'owner'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (room_id, round, turn),
  check ((turn = 0) = (speaker = 'owner'))
);
create index ai_rooms_updated_idx on public.ai_rooms (updated_at desc);
create index ai_rooms_created_by_idx on public.ai_rooms (created_by);

alter table public.ai_rooms enable row level security;
alter table public.ai_room_messages enable row level security;
revoke all on public.ai_rooms, public.ai_room_messages from public, anon, authenticated, service_role;
-- 읽기만. 임대 값(lease)은 브라우저에 보이지 않는다
grant select (id, title, status, round, turn, speaking, error_code, created_at, updated_at) on public.ai_rooms to authenticated;
grant select on public.ai_room_messages to authenticated;
create policy ai_rooms_select on public.ai_rooms for select to authenticated using ((select private.is_admin()));
create policy ai_room_messages_select on public.ai_room_messages for select to authenticated using ((select private.is_admin()));

-- 관리자(editor 이상)가 말하면 새 회의가 대기 상태가 된다. 방이 없으면 만든다
create function private.room_send(p_body text, p_room_id uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('editor');
  v_body text := btrim(p_body, E' \t\r\n');
  r public.ai_rooms;
begin
  if v_body is null or length(v_body) not between 1 and 2000 then
    raise exception 'body must be 1~2000 chars' using errcode = '22023';
  end if;
  if private.devloop_sensitive(v_body) is not null then
    raise exception 'personal data or secret detected' using errcode = '22023';
  end if;
  if p_room_id is null then
    insert into public.ai_rooms (title, speaking, created_by)
    values (left(regexp_replace(v_body, '\s+', ' ', 'g'), 60), 'gpt', v_uid) returning * into r;
  else
    select * into r from public.ai_rooms where id = p_room_id for update;
    if not found then raise exception 'room not found' using errcode = 'P0002'; end if;
    if r.status in ('queued', 'running') then raise exception 'meeting in progress' using errcode = '55000'; end if;
    if r.round >= 50 then raise exception 'room is full' using errcode = '55000'; end if;
    update public.ai_rooms set status = 'queued', round = round + 1, turn = 0, speaking = 'gpt', error_code = null,
      lease = null, lease_expires_at = null, updated_at = now()
    where id = r.id returning * into r;
  end if;
  insert into public.ai_room_messages (room_id, round, turn, speaker, kind, body, is_mock)
  values (r.id, r.round, 0, 'owner', 'directive', v_body, false);
  perform private.collab_audit('ai_room.send', 'ai_rooms', r.id::text, jsonb_build_object('round', r.round));
  return r.id;
end;
$$;

create function private.room_stop(p_room_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform private.collab_require('editor');
  update public.ai_rooms set status = 'stopped', speaking = null, lease = null, lease_expires_at = null, updated_at = now()
  where id = p_room_id and status in ('queued', 'running', 'failed');
  if not found then return false; end if;
  perform private.collab_audit('ai_room.stop', 'ai_rooms', p_room_id::text, '{}'::jsonb);
  return true;
end;
$$;

-- 브라우저가 부르는 입구(권한 상승 없음). 실제 처리와 역할 검사는 private 함수가 한다
create function public.room_send(p_body text, p_room_id uuid default null)
returns uuid language sql security invoker set search_path = '' as $$ select private.room_send(p_body, p_room_id) $$;
create function public.room_stop(p_room_id uuid)
returns boolean language sql security invoker set search_path = '' as $$ select private.room_stop(p_room_id) $$;

-- 서버: 회의 진행권을 얻는다. 대기·실패, 또는 2분 넘게 멈춘 회의만. 이미 진행 중이면 null(중복 실행 차단)
create function public.svc_room_begin(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.ai_rooms;
begin
  update public.ai_rooms set status = 'running', error_code = null, lease = gen_random_uuid(),
    lease_expires_at = now() + interval '2 minutes', updated_at = now()
  where id = p_room_id and (status in ('queued', 'failed') or (status = 'running' and lease_expires_at <= now()))
  returning * into r;
  if not found then return null; end if;
  return jsonb_build_object('lease', r.lease, 'turn', r.turn, 'messages', (
    select jsonb_agg(jsonb_build_object('round', m.round, 'speaker', m.speaker, 'kind', m.kind, 'body', m.body) order by m.round, m.turn)
    from public.ai_room_messages m where m.room_id = r.id and m.round > r.round - 5));
end;
$$;

-- 서버: 발언 1건 기록. 진행권을 잃었으면(중지·만료 후 인계) false 이고 기록하지 않는다. p_next 가 없으면 회의 종료
create function public.svc_room_say(p_room_id uuid, p_lease uuid, p_turn int, p_speaker text, p_kind text, p_body text, p_next text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare r public.ai_rooms;
begin
  select * into r from public.ai_rooms where id = p_room_id for update;
  if not found or r.status <> 'running' or r.lease is distinct from p_lease then return false; end if;
  if p_turn is distinct from r.turn + 1 then raise exception 'unexpected turn' using errcode = '22023'; end if;
  insert into public.ai_room_messages (room_id, round, turn, speaker, kind, body) values (r.id, r.round, p_turn, p_speaker, p_kind, p_body);
  update public.ai_rooms set turn = p_turn, speaking = p_next, updated_at = now(),
    status = case when p_next is null then 'idle' else 'running' end,
    lease = case when p_next is null then null else lease end,
    lease_expires_at = case when p_next is null then null else now() + interval '2 minutes' end
  where id = r.id;
  return true;
end;
$$;

create function public.svc_room_fail(p_room_id uuid, p_lease uuid, p_code text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.ai_rooms set status = 'failed', error_code = left(p_code, 60), lease = null, lease_expires_at = null, updated_at = now()
  where id = p_room_id and status = 'running' and lease = p_lease;
  return found;
end;
$$;

revoke all on function private.room_send(text, uuid), private.room_stop(uuid), public.room_send(text, uuid), public.room_stop(uuid), public.svc_room_begin(uuid),
  public.svc_room_say(uuid, uuid, int, text, text, text, text), public.svc_room_fail(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function private.room_send(text, uuid), private.room_stop(uuid), public.room_send(text, uuid), public.room_stop(uuid) to authenticated;
grant execute on function public.svc_room_begin(uuid), public.svc_room_say(uuid, uuid, int, text, text, text, text),
  public.svc_room_fail(uuid, uuid, text) to service_role;
