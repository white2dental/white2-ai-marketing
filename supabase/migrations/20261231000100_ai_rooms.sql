-- AI 단톡방 1단계 (docs/AI_ROOM.md). 관리자 말 1건 = 회의 1회(round). 정해진 순서의 AI 발언(turn 1..n)을 서버 함수가 1건씩 기록한다.
-- 기본은 모의 회의. automation.ai_room 을 owner 가 켜면 실제 회의가 되고, 실제 발언은 예산 예약·정산이 끝난 호출이 있어야만 기록된다.
-- 운영 적용은 관리자 승인 후.
create table public.ai_rooms (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(title) between 1 and 80),
  status text not null default 'queued' check (status in ('queued', 'running', 'idle', 'stopped', 'failed')),
  round int not null default 1 check (round between 1 and 50),
  turn int not null default 0 check (turn between 0 and 8),       -- 이번 회의에서 끝난 발언 수
  speaking text check (speaking in ('gpt', 'claude', 'gemini')),  -- 지금 말할 차례
  is_live boolean not null default false,                         -- 이번 회의가 실제 AI 회의인지(말한 시점의 설정)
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
  is_mock boolean not null,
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
grant select (id, title, status, round, turn, speaking, is_live, error_code, created_at, updated_at) on public.ai_rooms to authenticated;
grant select on public.ai_room_messages to authenticated;
create policy ai_rooms_select on public.ai_rooms for select to authenticated using ((select private.is_admin()));
create policy ai_room_messages_select on public.ai_room_messages for select to authenticated using ((select private.is_admin()));

-- 실제 회의 설정. 기본 꺼짐, 한도 0 = 미설정(호출 차단)
insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
  ('automation.ai_room', 'automation', 'AI 단톡방 실제 회의',
   '켜면 GPT·Gemini·Claude 를 실제로 부르며 발언마다 비용이 듭니다. 끄면 모의 회의입니다. 한도 0 은 미설정(호출 차단)입니다.',
   '{"enabled":false,"monthly_krw":0,"per_meeting_krw":0,"max_output_tokens":3000}'::jsonb, 'owner', true,
   '공통 예산 한도(1회·일·월·플랫폼별)와 비상 정지도 함께 적용됩니다. Gemini 는 서버에 GEMINI_API_KEY 가 있어야 합니다.')
on conflict (key) do nothing;
create function private.room_validate_settings() returns trigger language plpgsql set search_path = '' as $$
declare v jsonb := new.value;
begin
  if new.key = 'automation.ai_room' and not coalesce(case when jsonb_typeof(v) = 'object' then
    (select array_agg(k order by k) from jsonb_object_keys(v) k) = '{enabled,max_output_tokens,monthly_krw,per_meeting_krw}'
    and jsonb_typeof(v -> 'enabled') = 'boolean'
    and (select bool_and(case when jsonb_typeof(v -> k) = 'number' then (v ->> k)::numeric between 0 and 1e7 else false end)
         from unnest(array['monthly_krw', 'per_meeting_krw']) k)
    and case when jsonb_typeof(v -> 'max_output_tokens') = 'number'
        then (v ->> 'max_output_tokens')::numeric between 500 and 8000 and (v ->> 'max_output_tokens')::numeric % 1 = 0 else false end end, false) then
    raise exception 'invalid value: automation.ai_room' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger system_settings_room_validate before insert or update of value on public.system_settings
  for each row execute function private.room_validate_settings();
revoke all on function private.room_validate_settings() from public, anon, authenticated, service_role;

-- Gemini 참여자. is_enabled=false: 작업 배정 대상이 아니라 단톡방 발언만 한다. 월 한도(by_platform.google)를 정하기 전에는 호출되지 않는다.
-- 가격은 2027-01-01 인상 후 값으로 넉넉히 둔다. 공식 요금표로 확인하지 못한 값이므로 켜기 전에 확인한다(docs/AI_ROOM.md)
insert into public.ai_platforms (code, name, category, vendor, website_url, integration_status, credential_env_var, notes)
values ('google', 'Google (Gemini)', 'llm', 'Google', 'https://aistudio.google.com', 'not_connected', 'GEMINI_API_KEY', 'AI 단톡방 비판·수정안 담당')
on conflict (code) do nothing;
insert into public.ai_models (platform_id, model_code, display_name, modality, pricing, is_enabled, notes)
select id, 'gemini-3.8-flash', 'Gemini 3.8 Flash', 'text', '{"unit":"1M_tokens","input_usd":1.5,"output_usd":7.5}'::jsonb, true, '가격 공식 요금표 확인 필요'
from public.ai_platforms where code = 'google' on conflict (platform_id, model_code) do nothing;
insert into public.ai_agents (code, name, platform_id, default_model_id, role_description, capabilities, status, is_enabled)
select 'gemini-main', 'Gemini 에이전트', p.id, m.id, 'AI 단톡방 비판·수정안 담당', array['review'], 'offline', false
from public.ai_platforms p join public.ai_models m on m.platform_id = p.id and m.model_code = 'gemini-3.8-flash'
where p.code = 'google' on conflict (code) do nothing;

-- 관리자(editor 이상)가 말하면 새 회의가 대기 상태가 된다. 방이 없으면 만든다.
-- 회의 중에 말하면 진행 중이던 회의를 멈추고(진행권 회수) 그 의견까지 넣어 다시 시작한다
-- p_live 는 화면이 사용자에게 보여준 모드다. 그사이 설정이 바뀌었으면 아무것도 만들지 않고 거부한다(모르는 사이 유료 호출 방지)
create function private.room_send(p_body text, p_live boolean, p_room_id uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('editor');
  v_body text := btrim(p_body, E' \t\r\n');
  v_live boolean := coalesce((private.auto_setting('automation.ai_room') ->> 'enabled')::boolean, false);
  r public.ai_rooms;
begin
  if v_body is null or length(v_body) not between 1 and 2000 then
    raise exception 'body must be 1~2000 chars' using errcode = '22023';
  end if;
  if private.devloop_sensitive(v_body) is not null then
    raise exception 'personal data or secret detected' using errcode = '22023';
  end if;
  if p_live is distinct from v_live then raise exception 'room mode changed' using errcode = '55000'; end if;
  if p_room_id is null then
    insert into public.ai_rooms (title, speaking, is_live, created_by)
    values (left(regexp_replace(v_body, '\s+', ' ', 'g'), 60), 'gpt', v_live, v_uid) returning * into r;
  else
    select * into r from public.ai_rooms where id = p_room_id for update;
    if not found then raise exception 'room not found' using errcode = 'P0002'; end if;
    if r.round >= 50 then raise exception 'room is full' using errcode = '55000'; end if;
    update public.ai_rooms set status = 'queued', round = round + 1, turn = 0, speaking = 'gpt', is_live = v_live, error_code = null,
      lease = null, lease_expires_at = null, updated_at = now()
    where id = r.id returning * into r;
  end if;
  insert into public.ai_room_messages (room_id, round, turn, speaker, kind, body, is_mock)
  values (r.id, r.round, 0, 'owner', 'directive', v_body, false);
  perform private.collab_audit('ai_room.send', 'ai_rooms', r.id::text, jsonb_build_object('round', r.round, 'live', v_live));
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
create function public.room_send(p_body text, p_live boolean, p_room_id uuid default null)
returns uuid language sql security invoker set search_path = '' as $$ select private.room_send(p_body, p_live, p_room_id) $$;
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
  return jsonb_build_object('lease', r.lease, 'turn', r.turn, 'live', r.is_live, 'messages', (
    select jsonb_agg(jsonb_build_object('round', m.round, 'speaker', m.speaker, 'kind', m.kind, 'body', m.body) order by m.round, m.turn)
    from public.ai_room_messages m where m.room_id = r.id and m.round > r.round - 5));
end;
$$;

-- 서버: 발언 1건 기록. 실제 회의의 발언은 정산된 호출이 있어야 한다. 진행권을 잃었으면(중지·만료 후 인계) false 이고 기록하지 않는다. p_next 가 없으면 회의 종료
create function public.svc_room_say(p_room_id uuid, p_lease uuid, p_turn int, p_speaker text, p_kind text, p_body text, p_next text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare r public.ai_rooms;
begin
  select * into r from public.ai_rooms where id = p_room_id for update;
  if not found or r.status <> 'running' or r.lease is distinct from p_lease then return false; end if;
  if p_turn is distinct from r.turn + 1 then raise exception 'unexpected turn' using errcode = '22023'; end if;
  if r.is_live and not exists (select 1 from public.budget_reservations b join public.ai_agents a on a.id = b.agent_id
      where b.result_ref = format('room:%s:%s', r.id, r.round) and b.request_key like format('room:%s:%s:%s:%%', r.id, r.round, p_turn)
        and a.code = p_speaker || '-main' and b.status = 'committed') then
    raise exception 'live message without a settled call' using errcode = '55000';
  end if;
  insert into public.ai_room_messages (room_id, round, turn, speaker, kind, body, is_mock)
  values (r.id, r.round, p_turn, p_speaker, p_kind, p_body, not r.is_live);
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

-- 서버: 실제 호출 직전 1회. 한도를 확인하고 예산을 잡으면서 곧바로 "보냄"으로 기록한다(서버가 죽으면 2분 뒤 과금 불확실로 남는다).
-- 공통 예산 원장·한도(auto_limit_violation)를 공유한다. 작업 한도 자리에는 방 id 를 넣어 1회 금액만 비교되고, 회의·단톡방 월 한도는 여기서 본다.
-- 과금 불확실 뒤 다시 부르는 것은 사람이 "이어하기"를 누른 경우뿐이며, 두 번 모두 한도에 들어간다
create function public.svc_room_reserve(p_room_id uuid, p_lease uuid, p_turn int, p_speaker text, p_input_tokens int)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_cfg jsonb := private.auto_setting('automation.ai_room');
  v_rate numeric := coalesce((private.auto_setting('budget.limits') ->> 'usd_krw_rate')::numeric, 0);
  v_out int := (v_cfg ->> 'max_output_tokens')::int;
  r public.ai_rooms;
  a public.ai_agents;
  m public.ai_models;
  v_platform text;
  v_ref text;
  v_seq int;
  v_usd numeric;
  v_krw numeric;
  v_deny text;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  perform private.auto_expire_reservations();
  select * into r from public.ai_rooms where id = p_room_id for update;
  if not found or r.status <> 'running' or r.lease is distinct from p_lease or not r.is_live
     or p_turn is distinct from r.turn + 1 or p_speaker is distinct from r.speaking then
    return jsonb_build_object('ok', false, 'error', 'NOT_YOUR_TURN');
  end if;
  v_ref := format('room:%s:%s', r.id, r.round);
  select * into a from public.ai_agents where code = p_speaker || '-main';
  select * into m from public.ai_models where id = a.default_model_id and platform_id = a.platform_id and is_enabled;
  select code into v_platform from public.ai_platforms where id = a.platform_id;
  select count(*) + 1 into v_seq from public.budget_reservations where result_ref = v_ref and request_key like v_ref || ':' || p_turn || ':%';
  v_usd := round((p_input_tokens * (m.pricing ->> 'input_usd')::numeric + v_out * (m.pricing ->> 'output_usd')::numeric) / 1000000.0, 6);
  v_krw := ceil(v_usd * v_rate);
  v_deny := case
    when not coalesce((v_cfg ->> 'enabled')::boolean, false) then 'ROOM_DISABLED'
    when coalesce((private.auto_setting('automation.worker') ->> 'emergency_stop')::boolean, true) then 'EMERGENCY_STOP'
    when m.id is null or coalesce((m.pricing ->> 'input_usd')::numeric, 0) <= 0 or coalesce((m.pricing ->> 'output_usd')::numeric, 0) <= 0 then 'MODEL_NOT_CONFIGURED'
    when p_input_tokens is null or p_input_tokens not between 1 and 40000 then 'INPUT_TOO_LARGE'
    when coalesce((v_cfg ->> 'monthly_krw')::numeric, 0) <= 0 or coalesce((v_cfg ->> 'per_meeting_krw')::numeric, 0) <= 0 then 'BUDGET_NOT_CONFIGURED'
    when exists (select 1 from public.budget_reservations where result_ref = v_ref and status in ('reserved', 'dispatched')) then 'CALL_IN_PROGRESS'
    when v_krw + coalesce((select sum(coalesce(b.actual_krw, b.estimated_krw)) from public.budget_reservations b
      where b.result_ref = v_ref and b.status <> 'released'), 0) > (v_cfg ->> 'per_meeting_krw')::numeric then 'MEETING_LIMIT'
    when v_krw + coalesce((select sum(coalesce(b.actual_krw, b.estimated_krw)) from public.budget_reservations b
      where b.result_ref like 'room:%' and b.status <> 'released' and b.reserved_at >= private.auto_period_start('month')), 0)
      > (v_cfg ->> 'monthly_krw')::numeric then 'ROOM_MONTHLY_LIMIT'
    else private.auto_limit_violation(v_krw, v_krw, a.platform_id, v_platform, r.id) end;
  if v_deny is not null then
    perform private.collab_audit('ai_room.call_denied', 'ai_rooms', r.id::text,
      jsonb_build_object('turn', p_turn, 'reason', v_deny, 'estimated_krw', v_krw), a.id);
    return jsonb_build_object('ok', false, 'error', v_deny);
  end if;
  insert into public.budget_reservations (request_key, result_ref, call_seq, agent_id, platform_id, model_id, purpose, max_input_tokens, max_output_tokens,
    estimated_usd, estimated_krw, pricing_snapshot, usd_krw_rate, status, dispatched_at, expires_at, note)
  values (format('%s:%s:%s', v_ref, p_turn, v_seq), v_ref, v_seq, a.id, a.platform_id, m.id, 'execute', p_input_tokens, v_out,
    v_usd, v_krw, jsonb_build_object('input_usd', (m.pricing ->> 'input_usd')::numeric, 'output_usd', (m.pricing ->> 'output_usd')::numeric),
    v_rate, 'dispatched', now(), now() + interval '2 minutes', 'AI 단톡방')
  returning id into v_id;
  perform private.collab_audit('budget.dispatch', 'budget_reservations', v_id::text,
    jsonb_build_object('purpose', 'ai_room', 'model', m.model_code, 'estimated_krw', v_krw), a.id);
  return jsonb_build_object('ok', true, 'reservation_id', v_id, 'platform', v_platform, 'model', m.model_code, 'max_output_tokens', v_out);
end;
$$;

-- 서버: 호출 정산(기존 정산 함수 사용). 회의가 멈춰 발언을 버려도 비용은 남는다. 금액이 확정되면 따로 대사할 것이 없다
create function public.svc_room_settle(p_reservation_id uuid, p_outcome text, p_input_tokens int, p_output_tokens int, p_request_id text, p_error_code text)
returns text language plpgsql security definer set search_path = '' as $$
declare v_status text;
begin
  if not exists (select 1 from public.budget_reservations where id = p_reservation_id and result_ref like 'room:%') then
    raise exception 'not a room reservation' using errcode = '22023';
  end if;
  v_status := public.svc_budget_settle(p_reservation_id, null, p_outcome, p_input_tokens, p_output_tokens, p_request_id, p_error_code) ->> 'status';
  update public.budget_reservations set acked_at = now(), ack_action = 'ai_room' where id = p_reservation_id and status = 'committed' and acked_at is null;
  return v_status;
end;
$$;

revoke all on function private.room_send(text, boolean, uuid), private.room_stop(uuid), public.room_send(text, boolean, uuid), public.room_stop(uuid), public.svc_room_begin(uuid),
  public.svc_room_say(uuid, uuid, int, text, text, text, text), public.svc_room_fail(uuid, uuid, text),
  public.svc_room_reserve(uuid, uuid, int, text, int), public.svc_room_settle(uuid, text, int, int, text, text)
  from public, anon, authenticated, service_role;
grant execute on function private.room_send(text, boolean, uuid), private.room_stop(uuid), public.room_send(text, boolean, uuid), public.room_stop(uuid) to authenticated;
grant execute on function public.svc_room_begin(uuid), public.svc_room_say(uuid, uuid, int, text, text, text, text),
  public.svc_room_fail(uuid, uuid, text), public.svc_room_reserve(uuid, uuid, int, text, int),
  public.svc_room_settle(uuid, text, int, int, text, text) to service_role;
