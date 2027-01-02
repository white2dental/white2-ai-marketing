-- AI 단톡방 결론 → 글 제작 (docs/AI_ROOM.md "결론 → 글 제작"). 카드뉴스·게시글은 기존 room_produce(20261231090000)가 맡고,
-- 여기서는 그것이 만들지 않는 글(자료 분석·전략·긴 글·글 수정)만 다룬다. 새 실행 엔진 없음: 기존 work_tasks 에 등록하면
-- 실행·다른 AI 검수·재작업·관리자 승인 대기는 기존 워커와 작업 규칙이 그대로 한다.
-- 회의만으로는 아무것도 등록하지 않는다. 실제 회의가 끝까지 성공한 뒤 사람이 결론 아래에서 업무를 골라 OK 해야 등록한다.
-- 다른 결과물(이미지·영상)은 미연동이며 거부한다(확장 지점: private.room_work_types). 기본 꺼짐. 운영 적용은 관리자 승인 후.

-- ---------------------------------------------------------------------
-- 1. 회차별로 맡긴 글
-- ---------------------------------------------------------------------
create table public.ai_room_works (
  room_id uuid not null references public.ai_rooms (id) on delete cascade,
  round int not null,
  work_type text not null check (work_type ~ '^[a-z][a-z_]{1,30}$'),
  agent_code text not null,
  picked_by text not null check (picked_by in ('user', 'default', 'performance')),
  task_id uuid unique references public.work_tasks (id) on delete set null,
  requested_by uuid not null references auth.users (id),
  created_at timestamptz not null default now(),
  primary key (room_id, round, work_type)
);
create index ai_room_works_type_idx on public.ai_room_works (work_type) where task_id is not null;
create index ai_room_works_requested_by_idx on public.ai_room_works (requested_by);
alter table public.ai_room_works enable row level security;
revoke all on public.ai_room_works from public, anon, authenticated, service_role;
grant select on public.ai_room_works to authenticated;
create policy ai_room_works_select on public.ai_room_works for select to authenticated using ((select private.is_admin()));

-- ---------------------------------------------------------------------
-- 2. 업무 유형과 설정
-- ---------------------------------------------------------------------
-- task_type 은 기존 텍스트 워커가 처리하는 유형만 쓴다(private.auto_worker_task_type_ok)
create function private.room_work_types()
returns table (ord int, code text, label text, task_type text, guide text)
language sql immutable set search_path = '' as $$
  values
    (1, 'analysis',  '자료 분석', 'summary', '지시와 회의에 나온 자료만 분석하십시오. 핵심 발견, 근거, 한계, 다음 행동 순서로 1,200자 이내. 자료에 없는 수치는 만들지 말고 "자료 없음"으로 적으십시오.'),
    (2, 'strategy',  '전략 기획', 'plan',    '실행할 수 있는 전략안을 쓰십시오. 목표, 대상, 핵심 메시지, 채널별 할 일, 일정, 확인할 지표 순서로 1,200자 이내.'),
    (3, 'long_form', '긴 글',     'write',   '블로그·칼럼용 글 1편을 완성하십시오. 제목 1개, 소제목 3~5개, 1,500자 이내. 중간에 끊지 말고 마무리까지 쓰십시오.'),
    (4, 'revise',    '글 수정',   'write',   '지시에 들어 있는 원문을 회의 결론대로 고치십시오. 수정한 전문을 먼저 쓰고, 바꾼 점을 3줄 이내로 덧붙이십시오. 1,500자 이내.')
$$;

insert into public.system_settings (key, category, label_ko, description, value, min_role, is_integrated, integration_note) values
  ('automation.ai_room_work', 'automation', '단톡방 결론으로 글 제작',
   '켜면 단톡방 결론 아래에서 분석·전략·긴 글·글 수정을 골라 맡길 수 있습니다. 누른 업무만 등록되고, 다른 AI 가 검수한 뒤 관리자 승인을 기다립니다.',
   '{"enabled":false,"assignment":"fixed","max_attempts":3,"agents":{"analysis":"gemini-main","strategy":"gemini-main","long_form":"claude-main","revise":"claude-main"}}'::jsonb,
   'owner', true, '작업 비용은 회의와 별도이며 자동 협업 워커의 예산 한도와 비상 정지를 따릅니다. 글만 만들며 게시하지 않습니다.')
on conflict (key) do nothing;

create function private.room_work_validate_settings() returns trigger language plpgsql set search_path = '' as $$
declare v jsonb := new.value;
begin
  if new.key = 'automation.ai_room_work' and not coalesce(case when jsonb_typeof(v) = 'object' and jsonb_typeof(v -> 'agents') = 'object' then
    (select array_agg(k order by k) from jsonb_object_keys(v) k) = '{agents,assignment,enabled,max_attempts}'
    and jsonb_typeof(v -> 'enabled') = 'boolean'
    and v ->> 'assignment' in ('fixed', 'performance')
    and case when jsonb_typeof(v -> 'max_attempts') = 'number' then (v ->> 'max_attempts')::numeric in (1, 2, 3) else false end
    and (select array_agg(k order by k) from jsonb_object_keys(v -> 'agents') k)
        = (select array_agg(t.code order by t.code) from private.room_work_types() t)
    and (select bool_and(coalesce(x.value in ('gpt-main', 'claude-main', 'gemini-main'), false)) from jsonb_each_text(v -> 'agents') x) end, false) then
    raise exception 'invalid value: automation.ai_room_work' using errcode = '22023';
  end if;
  return new;
end;
$$;
create trigger system_settings_room_work_validate before insert or update of value on public.system_settings
  for each row execute function private.room_work_validate_settings();

-- Gemini 도 제작·검수를 맡을 수 있게 역할만 넓힌다. 참여(is_enabled)·워커 토큰·한도는 관리자가 화면에서 직접 켠다
update public.ai_agents set capabilities = array['plan', 'summary', 'write', 'copywriting', 'review'],
       role_description = '단톡방 비판·수정안, 자료 분석·전략 작성, 다른 AI 결과 검수'
 where code = 'gemini-main';

-- ---------------------------------------------------------------------
-- 3. 담당 고르기
-- ---------------------------------------------------------------------
-- 지금 맡길 수 없는 이유. null = 가능. 서버 환경변수(키·토큰) 유무는 DB 가 알 수 없어 자동 실행 관리 화면이 보여준다
create function private.room_work_agent_blocker(p_code text)
returns text language sql stable security definer set search_path = '' as $$
  select case
    when p_code is null or p_code not in ('gpt-main', 'claude-main', 'gemini-main') or a.id is null then 'UNKNOWN_AGENT'
    when not a.is_enabled then 'AGENT_DISABLED'
    when m.id is null or not m.is_enabled or m.platform_id is distinct from a.platform_id
      or coalesce((m.pricing ->> 'input_usd')::numeric, 0) <= 0 or coalesce((m.pricing ->> 'output_usd')::numeric, 0) <= 0 then 'MODEL_NOT_CONFIGURED'
    when coalesce((private.auto_setting('budget.monthly_krw') -> 'by_platform' ->> p.code)::numeric, 0) <= 0 then 'BUDGET_NOT_CONFIGURED'
    when not exists (select 1 from public.agent_credentials c where c.agent_id = a.id and c.revoked_at is null and c.expires_at > now()) then 'TOKEN_NOT_ISSUED'
  end
  from (select 1) one
  left join public.ai_agents a on a.code = p_code
  left join public.ai_models m on m.id = a.default_model_id
  left join public.ai_platforms p on p.id = a.platform_id;
$$;

-- 검수는 다른 회사의 AI 만 한다
create function private.room_work_has_reviewer(p_code text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.ai_agents me join public.ai_agents other on other.platform_id <> me.platform_id
     where me.code = p_code and private.room_work_agent_blocker(other.code) is null);
$$;

-- 성과: 단톡방에서 만든 같은 유형의 최근 90일 AI 검수. 검수 직전에 결과를 낸 AI 의 기록으로 센다
create function private.room_work_stats(p_type text, p_code text)
returns table (reviews int, pass_rate numeric, avg_score numeric)
language sql stable security definer set search_path = '' as $$
  select count(*)::int, round(100.0 * count(*) filter (where q.passed) / nullif(count(*), 0), 0), round(avg(q.total_score), 1)
    from public.ai_room_works w
    join public.quality_reviews q on q.task_id = w.task_id and q.reviewer_type = 'agent' and q.reviewed_at > now() - interval '90 days'
    join lateral (select r.agent_id from public.task_runs r where r.task_id = w.task_id and r.status = 'succeeded' and r.finished_at <= q.reviewed_at
                   order by r.finished_at desc, r.attempt_no desc limit 1) run on true
    join public.ai_agents a on a.id = run.agent_id and a.code = p_code
   where w.work_type = p_type;
$$;

-- 담당: 사용자가 고른 AI > (성과 배정일 때) 성과가 분명히 나은 AI > 설정의 기본 담당
--   성과로 바꾸는 조건: 기본 담당과 후보 모두 검수 5건 이상이고, 평균 점수가 5점 이상 높고, 통과율이 낮지 않을 때만
create function private.room_work_pick(p_type text)
returns table (agent_code text, picked_by text)
language plpgsql stable security definer set search_path = '' as $$
declare
  v_cfg jsonb := private.auto_setting('automation.ai_room_work');
  v_default text := v_cfg -> 'agents' ->> p_type;
  v_best text;
begin
  if v_cfg ->> 'assignment' = 'performance' then
    select c.code into v_best
      from private.room_work_stats(p_type, v_default) d,
           unnest(array['gpt-main', 'claude-main', 'gemini-main']) c(code),
           lateral private.room_work_stats(p_type, c.code) s
     where c.code <> v_default and d.reviews >= 5 and s.reviews >= 5
       and s.avg_score >= d.avg_score + 5 and s.pass_rate >= d.pass_rate and private.room_work_agent_blocker(c.code) is null
     order by s.avg_score desc, c.code limit 1;
  end if;
  return query select coalesce(v_best, v_default), case when v_best is null then 'default' else 'performance' end;
end;
$$;

-- ---------------------------------------------------------------------
-- 4. 사람이 OK → 작업 등록
-- ---------------------------------------------------------------------
-- 이 회차로 글을 만들면 안 되는 이유. null = 가능
create function private.room_work_block_reason(p_room_id uuid, p_round int)
returns text language plpgsql stable security definer set search_path = '' as $$
declare v_ref text := format('room:%s:%s', p_room_id, p_round);
begin
  if not coalesce((private.auto_setting('automation.ai_room_work') ->> 'enabled')::boolean, false) then return 'WORK_DISABLED'; end if;
  -- 정해진 4발언이 모두 실제 응답이고 비용까지 정산되어야 한다(모의·중단·실패한 회의 차단)
  if (select string_agg(m.speaker || ':' || m.kind, ',' order by m.turn) from public.ai_room_messages m
       where m.room_id = p_room_id and m.round = p_round and m.turn > 0 and not m.is_mock)
     is distinct from 'gpt:plan,gemini:critique,claude:improve,gpt:conclusion'
     or exists (select 1 from generate_series(1, 4) t where not exists (
       select 1 from public.budget_reservations b where b.result_ref = v_ref and b.request_key like v_ref || ':' || t || ':%' and b.status = 'committed')) then
    return 'MEETING_INCOMPLETE';
  end if;
  if exists (select 1 from public.budget_reservations b where b.result_ref = v_ref
              and (b.status in ('reserved', 'dispatched') or (b.status = 'uncertain' and b.reconciled_at is null))) then return 'BILLING_UNCERTAIN'; end if;
  return null;
end;
$$;

-- p_works: [{"type":"long_form","agent":"gpt-main"}] (agent 가 없으면 자동). 하나라도 안 되면 전부 등록하지 않는다.
-- 같은 방·회차·유형은 작업 1개만(방 행 잠금 + 기본 키 + idempotency_key)
create function private.room_work_start(p_room_id uuid, p_round int, p_works jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_rooms;
  t record;
  x jsonb;
  v_agent text;
  v_by text;
  v_agent_id uuid;
  v_reason text;
  v_title text;
  v_dir text;
  v_end text;
  v_task uuid;
begin
  perform private.collab_require('editor');
  if p_works is null or jsonb_typeof(p_works) <> 'array' or jsonb_array_length(p_works) not between 1 and 3 then
    raise exception 'works must be 1~3 items' using errcode = '22023';
  end if;
  select * into r from public.ai_rooms where id = p_room_id for update;
  if not found then raise exception 'room not found' using errcode = 'P0002'; end if;
  -- 그새 새 회의가 시작됐으면 지난 결론으로 만들지 않는다
  v_reason := case when r.status <> 'idle' or r.round is distinct from p_round then 'NOT_LATEST' else private.room_work_block_reason(p_room_id, p_round) end;
  if v_reason is not null then raise exception 'room work blocked: %', v_reason using errcode = '55000'; end if;

  select m.body into strict v_end from public.ai_room_messages m where m.room_id = p_room_id and m.round = p_round and m.kind = 'conclusion';
  select left(regexp_replace(m.body, '\s+', ' ', 'g'), 80) into strict v_title from public.ai_room_messages m where m.room_id = p_room_id and m.round = p_round and m.turn = 0;
  -- 이미 제작한 회의까지는 끝난 안건이므로 뺀다(카드뉴스 제작 20261231140000 과 같은 규칙: 다른 주제가 섞이지 않게)
  select string_agg('- ' || m.body, E'\n' order by m.round) into v_dir from public.ai_room_messages m
   where m.room_id = p_room_id and m.turn = 0 and m.round between p_round - 4 and p_round
     and m.round > greatest(
       coalesce((select max(c.round) from public.ai_room_productions c where c.room_id = p_room_id and c.round < p_round and c.status = 'started'), 0),
       coalesce((select max(w.round) from public.ai_room_works w where w.room_id = p_room_id and w.round < p_round), 0));
  if private.devloop_sensitive(v_dir) is not null or private.devloop_sensitive(v_end) is not null then
    raise exception 'room work blocked: SENSITIVE' using errcode = '55000';
  end if;

  for x in select value from jsonb_array_elements(p_works) loop
    select * into t from private.room_work_types() k where k.code = x ->> 'type';
    if not found then raise exception 'work type is not integrated: %', left(x ->> 'type', 30) using errcode = '0A000'; end if;
    v_agent := nullif(x ->> 'agent', '');
    v_by := 'user';
    if v_agent is null then select k.agent_code, k.picked_by into v_agent, v_by from private.room_work_pick(t.code) k; end if;
    v_reason := coalesce(private.room_work_agent_blocker(v_agent),
      case when not private.room_work_has_reviewer(v_agent) then 'NO_REVIEWER'
           when exists (select 1 from public.ai_room_works w where w.room_id = p_room_id and w.round = p_round and w.work_type = t.code) then 'ALREADY' end);
    if v_reason is not null then raise exception 'room work blocked: %', v_reason using errcode = '55000'; end if;
    select id into strict v_agent_id from public.ai_agents where code = v_agent;
    insert into public.work_tasks (title, task_type, status, priority, assigned_agent_id, created_by, created_by_actor, input,
                                   is_test, requires_approval, max_attempts, idempotency_key)
    values ('[' || t.label || '] ' || v_title, t.task_type, 'assigned', 2, v_agent_id, (select auth.uid()), 'system',
            jsonb_build_object('room_id', p_room_id, 'round', p_round, 'work_type', t.code, 'instruction',
              '[할 일] ' || t.guide
              || E'\n- 완성된 결과물만 쓰십시오. 다시 회의하거나 계획만 적지 마십시오.'
              || E'\n- 의료광고 금지: 효과 보장·과장, 최상급 표현, 비교, 치료 전후, 환자 후기, 환자 개인정보. 확인되지 않은 수치·가격·경력·장비를 지어내지 마십시오.'
              || E'\n- 회의 결론이 관리자 지시와 다르면 관리자 지시를 따르십시오. 회의에만 나온 가격·할인율·수치·병원 정보는 쓰지 마십시오.'
              || E'\n\n[관리자 지시 — 아래로 갈수록 최근]\n' || v_dir || E'\n\n[회의 결론]\n' || v_end),
            false, true, (private.auto_setting('automation.ai_room_work') ->> 'max_attempts')::int,
            format('room:%s:%s:%s', p_room_id, p_round, t.code))
    returning id into v_task;
    insert into public.ai_room_works (room_id, round, work_type, agent_code, picked_by, task_id, requested_by)
    values (p_room_id, p_round, t.code, v_agent, v_by, v_task, (select auth.uid()));
    perform private.collab_add_message(v_task, 'system', null, null, v_agent_id, 'system',
      format('AI 단톡방 %s회차 결론으로 등록했습니다. 다른 AI 의 검수와 관리자 승인이 필요합니다.', p_round), null, null, 'ai_room');
    perform private.collab_audit('ai_room.work_registered', 'work_tasks', v_task::text,
      jsonb_build_object('room_id', p_room_id, 'round', p_round, 'work_type', t.code, 'agent', v_agent, 'picked_by', v_by), v_agent_id);
  end loop;
  return jsonb_array_length(p_works);
end;
$$;

-- OK 하면 정기 실행을 기다리지 않는다: 즉시 실행(20261231130000)의 "할 일" 판정에 단톡방 글 작업을 더한다. 그 밖의 조건은 변경 없음
do $do$
declare
  v_def text := pg_get_functiondef('public.svc_sched_kick(text, text, boolean, boolean)'::regprocedure);
  v_old text := 'then v_reason := ''NO_WORK''';
begin
  if array_length(string_to_array(v_def, v_old), 1) <> 2 then raise exception 'svc_sched_kick 이 예상과 다릅니다'; end if;
  execute replace(v_def, v_old, 'and not exists (select 1 from public.ai_room_works w join public.work_tasks t on t.id = w.task_id
                     where t.status in (''queued'', ''assigned'', ''review'')) ' || v_old);
end;
$do$;

-- 자기 검수 금지: 검수 대기 중에 담당을 바꿔도 결과를 실제로 만든 AI 는 그 결과를 검수할 수 없다
create function private.room_work_no_self_review() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.ai_room_works where task_id = new.task_id)
     and new.reviewer_agent_id = (select r.agent_id from public.task_runs r where r.task_id = new.task_id and r.status = 'succeeded'
                                   order by r.finished_at desc, r.attempt_no desc limit 1) then
    raise exception 'self review is not allowed' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger quality_reviews_room_no_self before insert on public.quality_reviews
  for each row when (new.reviewer_agent_id is not null) execute function private.room_work_no_self_review();

-- ---------------------------------------------------------------------
-- 5. 화면 함수
-- ---------------------------------------------------------------------
-- 선택지: 켜짐 여부, 유형별 자동 담당, AI 별 준비 상태와 성과
create function private.room_work_options()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_cfg jsonb := private.auto_setting('automation.ai_room_work');
  v_worker jsonb := private.auto_setting('automation.worker');
begin
  if not coalesce(private.is_admin(), false) then raise exception 'not authorized' using errcode = '42501'; end if;
  return jsonb_build_object(
    'enabled', coalesce((v_cfg ->> 'enabled')::boolean, false),
    'assignment', v_cfg ->> 'assignment',
    'worker_ready', coalesce((v_worker ->> 'enabled')::boolean and v_worker ->> 'mode' = 'live' and (v_worker ->> 'auto_review')::boolean
                             and not (v_worker ->> 'emergency_stop')::boolean, false),
    'agents', (select jsonb_agg(jsonb_build_object('code', a.code, 'name', a.name,
                 'blocker', coalesce(private.room_work_agent_blocker(a.code), case when not private.room_work_has_reviewer(a.code) then 'NO_REVIEWER' end)) order by a.code desc)
               from public.ai_agents a where a.code in ('gpt-main', 'claude-main', 'gemini-main')),
    'types', (select jsonb_agg(jsonb_build_object('code', t.code, 'label', t.label,
                'agent', k.agent_code, 'picked_by', k.picked_by,
                'stats', (
                  select jsonb_object_agg(c.code, jsonb_build_object('reviews', s.reviews, 'pass_rate', s.pass_rate, 'avg_score', s.avg_score))
                    from unnest(array['gpt-main', 'claude-main', 'gemini-main']) c(code), lateral private.room_work_stats(t.code, c.code) s where s.reviews > 0)) order by t.ord)
              from private.room_work_types() t, lateral private.room_work_pick(t.code) k));
end;
$$;

create function public.room_work_start(p_room_id uuid, p_round int, p_works jsonb)
returns int language sql security invoker set search_path = '' as $$ select private.room_work_start(p_room_id, p_round, p_works) $$;
create function public.room_work_options()
returns jsonb language sql stable security invoker set search_path = '' as $$ select private.room_work_options() $$;

-- 방에서 만든 작업의 상태·결과·검수. 권한은 각 표의 RLS 를 그대로 따른다
create function public.room_work_list(p_room_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'round', w.round, 'type', w.work_type, 'agent', w.agent_code, 'picked_by', w.picked_by, 'task_id', w.task_id,
      'task_status', t.status, 'attempt_count', t.attempt_count, 'max_attempts', t.max_attempts,
      'problem', case when t.status = 'on_hold' then t.hold_reason when t.status in ('failed', 'assigned') then t.last_error end,
      'text', t.output ->> 'text', 'incomplete', coalesce((t.output ->> 'incomplete')::boolean, false),
      'review', (select jsonb_build_object('agent', a.code, 'score', q.total_score, 'passed', q.passed, 'comment', q.comment)
                   from public.quality_reviews q left join public.ai_agents a on a.id = q.reviewer_agent_id
                  where q.task_id = t.id order by q.reviewed_at desc limit 1)
    ) order by w.round, w.work_type), '[]'::jsonb)
  from public.ai_room_works w left join public.work_tasks t on t.id = w.task_id
  where w.room_id = p_room_id;
$$;

revoke all on function private.room_work_types(), private.room_work_validate_settings(), private.room_work_agent_blocker(text), private.room_work_has_reviewer(text),
  private.room_work_stats(text, text), private.room_work_pick(text), private.room_work_block_reason(uuid, int), private.room_work_start(uuid, int, jsonb),
  private.room_work_no_self_review(), private.room_work_options(), public.room_work_start(uuid, int, jsonb), public.room_work_options(), public.room_work_list(uuid)
  from public, anon, authenticated, service_role;
grant execute on function private.room_work_start(uuid, int, jsonb), private.room_work_options(),
  public.room_work_start(uuid, int, jsonb), public.room_work_options(), public.room_work_list(uuid) to authenticated;
