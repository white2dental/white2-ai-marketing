-- =====================================================================
-- 개발 자동화 정체 해소: 저위험 통과 기준 · 저위험 자동 승인/병합(기본 OFF) · 정체 경보
--   - 저위험 = 서버가 diff 로 판정(evidence.risk.tier) + 같은 커밋 CI 통과 + 차단 결함 0건. 그 밖은 기존 pass_score 그대로
--   - 자동 승인은 사람을 사칭하지 않는다: approvals.decided_by 는 비우고 사유·감사 기록에 자동 승인으로 남긴다
--   - 운영 DB·배포·유료 호출·발행 권한은 추가하지 않는다
-- 기존 함수는 필요한 줄만 바꾼다. 원문이 예상과 다르면(정확히 1곳이 아니면) 전체가 취소된다.
-- =====================================================================
alter table public.devloop_reviews
  add column auto_approved_at timestamptz,
  add column merge_status text check (merge_status in ('started', 'merged', 'failed', 'unknown')),
  add column merge_sha text check (merge_sha ~ '^[0-9a-f]{40}$'),
  add column merge_error text;

create function private.devloop_low_risk(p_evidence jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(p_evidence #>> '{risk,tier}' = 'low' and p_evidence ->> 'tests' = 'ci_passed'
                  and p_evidence -> 'blocking_count' = '0'::jsonb, false);
$$;

-- 적용할 통과 기준: 저위험이면 low_risk_pass_score(기본 85), 아니면 pass_score. 저위험 기준이 일반 기준보다 높아지지는 않는다
create function private.devloop_pass_score(p_evidence jsonb)
returns numeric language sql stable security definer set search_path = '' as $$
  select case when private.devloop_low_risk(p_evidence) then least(s, coalesce((c ->> 'low_risk_pass_score')::numeric, 85)) else s end
    from (select c, coalesce((c ->> 'pass_score')::numeric, 90) as s from private.devloop_cfg() c) x;
$$;

-- 정체 경보: 두 AI 와 관리자가 같은 숫자를 본다(작업 제목·본문은 담지 않음)
create function private.devloop_alerts()
returns jsonb language sql stable security definer set search_path = '' as $$
  with v as (select status, score, coalesce((private.devloop_cfg() ->> 'pass_score')::numeric, 90) as need
               from public.devloop_reviews where mode = 'live' and status in ('passed', 'failed') order by created_at desc limit 20),
  area as (select a from (select distinct on (task_id) task_id, created_at, evidence #>> '{risk,area}' as a from public.devloop_reviews
                           where mode = 'live' and evidence #>> '{risk,area}' is not null order by task_id, created_at desc) t
            order by created_at desc limit 10),
  tasks as (select t.* from public.work_tasks t where private.devloop_eligible(t) and not t.is_test),
  obj as (select m.task_id, max(m.created_at) as at from public.task_messages m join tasks t on t.id = m.task_id
           where m.from_agent_id = t.assigned_agent_id and m.message_type = 'question' and m.body like '[이의]%'
             and m.created_at > now() - interval '14 days' group by m.task_id),
  a(code, n, why) as (
    select 'REWORK_HEAVY', count(*) filter (where status = 'failed'), '최근 검수 20건 중 불합격 60% 이상' from v
      having count(*) >= 10 and count(*) filter (where status = 'failed') >= count(*) * 0.6
    union all
    select 'NEAR_MISS', count(*), '최근 검수 20건 중 기준에 5점 이내로 미달 5건 이상' from v
      where status = 'failed' and score >= need - 5 having count(*) >= 5
    union all
    select 'INTERNAL_OVERLOAD', count(*) filter (where a = 'internal'), '최근 작업 10건 중 자동화·협업 장치 개발이 60% 이상' from area
      having count(*) >= 5 and count(*) filter (where a = 'internal') >= count(*) * 0.6
    union all
    select 'INPUT_BLOCKED', count(*), '24시간 안에 검수 입력 초과로 멈춤 2건 이상' from public.devloop_reviews
      where error_code = 'INPUT_TOO_LARGE' and created_at > now() - interval '24 hours' having count(*) >= 2
    union all
    select 'APPROVAL_WAIT', count(*), '관리자 승인 대기 24시간 초과' from tasks
      where status = 'awaiting_approval' and updated_at < now() - interval '24 hours' having count(*) > 0
    union all
    select 'OBJECTION_OPEN', count(*), '답변되지 않은 이의' from obj
      where not exists (select 1 from public.task_messages m join tasks t on t.id = m.task_id
                         where m.task_id = obj.task_id and m.created_at > obj.at and m.message_type in ('instruction', 'answer', 'feedback', 'note')
                           and m.from_actor <> 'system' and m.from_agent_id is distinct from t.assigned_agent_id)
      having count(*) > 0)
  select coalesce(jsonb_agg(jsonb_build_object('code', code, 'count', n, 'why', why) order by code), '[]'::jsonb) from a;
$$;

-- 검수 종료 직후(같은 트랜잭션): 저위험 자동 승인 + 경보 알림(6시간에 1회)
create function private.devloop_after_review(p_review_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  c jsonb := private.devloop_cfg();
  r public.devloop_reviews;
  t public.work_tasks;
  v_n integer;
  v_alerts jsonb;
begin
  select * into r from public.devloop_reviews where id = p_review_id;
  select * into t from public.work_tasks where id = r.task_id for update;
  if coalesce((c ->> 'auto_approve_low_risk')::boolean, false) and private.devloop_block_reason() is null
     and r.status = 'passed' and r.mode = 'live' and not t.is_test and private.devloop_low_risk(r.evidence)
     and t.status = 'awaiting_approval'
     and (select count(*) from public.approvals where task_id = t.id and status = 'pending') = 1 then
    update public.approvals set status = 'approved', decided_at = now(),
           comment = format('자동 승인(사람 결정 아님): 저위험 변경 · 검수 %s점 · 차단 결함 0건 · 커밋 %s', r.score, left(r.head_sha, 12))
     where task_id = t.id and status = 'pending';
    get diagnostics v_n = row_count;
    if v_n <> 1 then
      raise exception 'auto approval expected 1 pending row' using errcode = '55000';
    end if;
    update public.work_tasks set status = 'done', completed_at = now(), progress_pct = 100 where id = t.id;
    update public.devloop_reviews set auto_approved_at = now() where id = r.id;
    perform private.collab_add_message(t.id, 'system', null, null, null, 'system',
      format('[개발 자동화] 저위험 변경을 자동 승인했습니다 (커밋 %s). 운영 배포·DB 적용은 포함되지 않습니다.', left(r.head_sha, 12)), null, null, 'devloop');
    perform private.collab_audit('devloop.auto_approve', 'work_tasks', t.id::text,
      jsonb_build_object('review_id', r.id, 'head_sha', r.head_sha, 'score', r.score, 'risk', r.evidence -> 'risk'));
  end if;

  if r.mode = 'live' and r.status in ('passed', 'failed', 'error') then
    v_alerts := private.devloop_alerts();
    if v_alerts <> '[]'::jsonb and not exists (select 1 from public.audit_logs where action = 'devloop.stall_alert'
                                                 and occurred_at > now() - interval '6 hours') then
      perform private.collab_add_message(t.id, 'system', null, null,
        (select id from public.ai_agents where code = c ->> 'reviewer_agent'), 'system',
        '[정체 경보] ' || (select string_agg(format('%s(%s건): %s', x ->> 'code', x ->> 'count', x ->> 'why'), ' / ')
                             from jsonb_array_elements(v_alerts) x) || ' — AGENTS.md 8절에 따라 새 작업 등록 전에 원인과 조정안을 남기십시오.',
        null, null, 'devloop');
      perform private.collab_audit('devloop.stall_alert', 'work_tasks', t.id::text, jsonb_build_object('alerts', v_alerts));
    end if;
  end if;
end;
$$;

-- 자동 병합 1회 점유: 자동 승인된 검수만, 스위치·비상 정지 재확인
create function public.svc_devloop_merge_begin(p_review_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c jsonb := private.devloop_cfg();
  r public.devloop_reviews;
  v_block text := private.devloop_block_reason();
begin
  if v_block is not null then return jsonb_build_object('ok', false, 'error', v_block); end if;
  if not (coalesce((c ->> 'auto_merge_low_risk')::boolean, false) and coalesce((c ->> 'auto_approve_low_risk')::boolean, false)) then
    return jsonb_build_object('ok', false, 'error', 'AUTO_MERGE_OFF');
  end if;
  select * into r from public.devloop_reviews where id = p_review_id for update;
  if not found or r.auto_approved_at is null or r.status <> 'passed' or r.merge_status is not null or r.repo <> c ->> 'repo'
     or (select status from public.work_tasks where id = r.task_id) <> 'done' then
    return jsonb_build_object('ok', false, 'error', 'NOT_MERGEABLE');
  end if;
  update public.devloop_reviews set merge_status = 'started' where id = r.id;
  perform private.collab_audit('devloop.merge_begin', 'work_tasks', r.task_id::text, jsonb_build_object('review_id', r.id, 'head_sha', r.head_sha));
  return jsonb_build_object('ok', true, 'repo', r.repo, 'pr', substring(r.pr_url from '/pull/([0-9]+)$')::int, 'branch', r.branch,
                            'base_branch', c ->> 'base_branch', 'head_sha', r.head_sha);
end;
$$;

create function public.svc_devloop_merge_finish(p_review_id uuid, p_status text, p_merge_sha text, p_error text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r public.devloop_reviews;
begin
  if p_status is null or p_status not in ('merged', 'failed', 'unknown') or (p_status = 'merged') <> (p_merge_sha is not null) then
    raise exception 'invalid merge result' using errcode = '22023';
  end if;
  update public.devloop_reviews set merge_status = p_status, merge_sha = p_merge_sha, merge_error = left(p_error, 100)
   where id = p_review_id and merge_status = 'started' returning * into r;
  if not found then return jsonb_build_object('ok', false, 'error', 'NOT_STARTED'); end if;
  perform private.collab_add_message(r.task_id, 'system', null, null, null, 'system',
    case p_status when 'merged' then format('[개발 자동화] main 에 병합했습니다 (%s). 운영 게시는 별도 승인입니다.', left(p_merge_sha, 12))
                  when 'failed' then format('[개발 자동화] 자동 병합하지 않았습니다 (%s). 관리자가 PR 을 확인해 병합하십시오.', coalesce(p_error, '-'))
                  else format('[개발 자동화] 병합 결과를 확인하지 못했습니다 (%s). 재시도하지 않으니 PR 상태를 확인하십시오.', coalesce(p_error, '-')) end,
    null, null, 'devloop');
  perform private.collab_audit('devloop.merge_finish', 'work_tasks', r.task_id::text,
    jsonb_build_object('review_id', r.id, 'status', p_status, 'merge_sha', p_merge_sha, 'error', p_error));
  return jsonb_build_object('ok', true);
end;
$$;

-- 기존 함수의 필요한 줄만 교체 (권한·소유자 유지)
create function pg_temp.patch(p_fn regprocedure, p_old text, p_new text) returns void language plpgsql as $$
declare
  d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_old, ''))) <> length(p_old) then
    raise exception 'patch target must appear exactly once in %: %', p_fn, p_old;
  end if;
  execute replace(d, p_old, p_new);
end;
$$;
do $do$
declare
  fin constant regprocedure := 'public.svc_devloop_review_finish(uuid,text,numeric,text,jsonb,text,integer,integer,text,text,integer,text,text,jsonb)';
  val constant regprocedure := 'private.devloop_validate_settings()';
begin
  perform pg_temp.patch(fin, $q$v_score >= coalesce((v_cfg ->> 'pass_score')::numeric, 90)$q$, $q$v_score >= private.devloop_pass_score(p_evidence)$q$);
  perform pg_temp.patch(fin, $q$'pass_score', (v_cfg ->> 'pass_score')::numeric$q$, $q$'pass_score', private.devloop_pass_score(p_evidence)$q$);
  perform pg_temp.patch(fin, $q$  return jsonb_build_object('ok', true, 'status', v_final, 'task_status'$q$,
    $q$  perform private.devloop_after_review(r.id);
  return jsonb_build_object('ok', true, 'status', v_final, 'task_status'$q$);
  perform pg_temp.patch('public.svc_devloop_review_begin(uuid,uuid)', $q$'pass_score', (v_cfg ->> 'pass_score')::numeric,$q$,
    $q$'pass_score', (v_cfg ->> 'pass_score')::numeric,
    'low_risk_pass_score', least((v_cfg ->> 'pass_score')::numeric, coalesce((v_cfg ->> 'low_risk_pass_score')::numeric, 85)),$q$);
  perform pg_temp.patch('private.devloop_executor_payload(public.work_tasks)', $q$    'devloop', jsonb_build_object($q$,
    $q$    'alerts', private.devloop_alerts(),
    'devloop', jsonb_build_object($q$);
  perform pg_temp.patch('private.devloop_get_status()', $q$    'block_reason', private.devloop_block_reason(),$q$,
    $q$    'block_reason', private.devloop_block_reason(),
    'alerts', private.devloop_alerts(),$q$);
  perform pg_temp.patch(val, $q$'allow_self_reported_tests'];$q$,
    $q$'allow_self_reported_tests', 'low_risk_pass_score', 'auto_approve_low_risk', 'auto_merge_low_risk'];$q$);
  perform pg_temp.patch(val, $q$  if jsonb_typeof(v -> 'pass_score') is distinct from 'number'$q$,
    $q$  if jsonb_typeof(coalesce(v -> 'auto_approve_low_risk', 'false'::jsonb)) is distinct from 'boolean'
     or jsonb_typeof(coalesce(v -> 'auto_merge_low_risk', 'false'::jsonb)) is distinct from 'boolean'
     or jsonb_typeof(coalesce(v -> 'low_risk_pass_score', '85'::jsonb)) is distinct from 'number'
     or coalesce((v ->> 'low_risk_pass_score')::numeric, 85) not between 80 and 100 then
    raise exception 'invalid value: low_risk_pass_score 80~100, auto_* boolean' using errcode = '22023';
  end if;
  if coalesce((v ->> 'auto_merge_low_risk')::boolean, false) and not coalesce((v ->> 'auto_approve_low_risk')::boolean, false) then
    raise exception 'invalid value: 자동 병합은 자동 승인이 켜져 있어야 합니다' using errcode = '22023';
  end if;
  if jsonb_typeof(v -> 'pass_score') is distinct from 'number'$q$);
  -- 자동 승인·병합 끄기는 정지와 같은 안전 방향이므로 admin 도 가능
  perform pg_temp.patch('private.devloop_update(jsonb,text)', $q$(e.key = 'enabled' and e.value = 'false'::jsonb)$q$,
    $q$(e.key in ('enabled', 'auto_approve_low_risk', 'auto_merge_low_risk') and e.value = 'false'::jsonb)$q$);
end;
$do$;
drop function pg_temp.patch(regprocedure, text, text);

revoke all on function private.devloop_low_risk(jsonb), private.devloop_pass_score(jsonb), private.devloop_alerts(),
  private.devloop_after_review(uuid), public.svc_devloop_merge_begin(uuid), public.svc_devloop_merge_finish(uuid, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.svc_devloop_merge_begin(uuid), public.svc_devloop_merge_finish(uuid, text, text, text) to service_role;
