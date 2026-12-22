-- 검수 예산 예약 키 충돌 수정: svc_devloop_review_reserve 의 request_key 만 변경(나머지 본문은 20261212000100 과 동일).
-- 원인: review_seq 는 run 마다 1부터 다시 세는데 키는 작업:커밋:순번이라, 같은 커밋을 새 run 으로 재제출하면 이전 예약과 UNIQUE 충돌.
-- 새 키 = 'devloop-review:<검수 행 id>': 검수 1건당 1개로 고정, 구형 키(콜론 구분 3개)와 형식이 달라 겹치지 않음.
-- 기존 원장 행·키·UNIQUE·한도·잠금·권한 무변경(create or replace 는 소유자·GRANT 유지). 되돌리기: 20261212000100 의 같은 함수 정의 재실행.
create or replace function public.svc_devloop_review_reserve(p_review_id uuid, p_input_tokens integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg jsonb := private.devloop_cfg();
  v_limits jsonb := private.auto_setting('budget.limits');
  r public.devloop_reviews;
  v_agent public.ai_agents;
  v_model public.ai_models;
  v_platform public.ai_platforms;
  v_out integer := (v_cfg ->> 'review_max_output_tokens')::int;
  v_rate numeric;
  v_usd numeric;
  v_krw numeric;
  v_deny text;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  perform private.auto_expire_reservations();
  select * into r from public.devloop_reviews where id = p_review_id for update;
  if not found or r.status <> 'started' or r.mode <> 'live' then
    return jsonb_build_object('ok', false, 'error', 'REVIEW_NOT_RESERVABLE');
  end if;
  v_deny := private.devloop_block_reason();
  if v_deny is null and (p_input_tokens is null or p_input_tokens <= 0 or p_input_tokens > (v_cfg ->> 'review_max_input_tokens')::int) then
    v_deny := 'INPUT_TOO_LARGE';
  end if;
  if v_deny is null and (select is_test from public.work_tasks where id = r.task_id) then
    v_deny := 'TEST_TASK';  -- 테스트 작업은 실제 호출 금지(모의 검수만)
  end if;
  if v_deny is null then
    v_deny := private.auto_task_unresolved(r.task_id);
  end if;
  if v_deny is null and exists (select 1 from public.budget_reservations where task_id = r.task_id and status in ('reserved', 'dispatched')) then
    v_deny := 'CALL_IN_PROGRESS';
  end if;
  if v_deny is null then
    select * into v_agent from public.ai_agents where code = v_cfg ->> 'reviewer_agent';
    select * into v_platform from public.ai_platforms where id = v_agent.platform_id;
    select * into v_model from public.ai_models where id = v_agent.default_model_id;
    if v_model.id is null or not v_model.is_enabled or v_model.platform_id is distinct from v_platform.id
       or (v_model.pricing ->> 'input_usd') is null or (v_model.pricing ->> 'output_usd') is null then
      v_deny := 'MODEL_NOT_CONFIGURED';
    end if;
  end if;
  if v_deny is null then
    v_rate := coalesce((v_limits ->> 'usd_krw_rate')::numeric, 0);
    v_usd := round((p_input_tokens * (v_model.pricing ->> 'input_usd')::numeric
                   + v_out * (v_model.pricing ->> 'output_usd')::numeric) / 1000000.0, 6);
    v_krw := ceil(v_usd * v_rate);
    v_deny := private.auto_limit_violation(v_krw, v_krw, v_platform.id, v_platform.code, r.task_id);
  end if;
  if v_deny is not null then
    update public.devloop_reviews set status = 'error', error_code = v_deny, finished_at = now() where id = r.id;
    perform private.collab_audit('devloop.review_reserve_denied', 'work_tasks', r.task_id::text,
      jsonb_build_object('review_id', r.id, 'reason', v_deny, 'estimated_krw', v_krw));
    if v_deny not in ('DEVLOOP_DISABLED', 'DEVLOOP_EMERGENCY_STOP', 'WORKER_EMERGENCY_STOP') then
      perform private.devloop_hold(r.task_id, '검수 예산 예약 거부: ' || v_deny, 'review');
    end if;
    return jsonb_build_object('ok', false, 'error', v_deny, 'estimated_krw', v_krw);
  end if;
  insert into public.budget_reservations (request_key, result_ref, call_seq, task_id, run_id, agent_id, platform_id, model_id,
                                          purpose, max_input_tokens, max_output_tokens, estimated_usd, estimated_krw,
                                          pricing_snapshot, usd_krw_rate, expires_at, note)
  values ('devloop-review:' || r.id, 'sha:' || r.head_sha, r.review_seq, r.task_id,
          null, v_agent.id, v_platform.id, v_model.id, 'review', p_input_tokens, v_out, v_usd, v_krw,
          jsonb_build_object('input_usd', (v_model.pricing ->> 'input_usd')::numeric, 'output_usd', (v_model.pricing ->> 'output_usd')::numeric),
          v_rate, now() + interval '5 minutes', 'devloop review ' || r.id)
  returning id into v_id;
  update public.devloop_reviews set status = 'reserved', reservation_id = v_id where id = r.id;
  perform private.collab_audit('budget.reserve', 'budget_reservations', v_id::text,
    jsonb_build_object('task_id', r.task_id, 'purpose', 'devloop_review', 'model', v_model.model_code, 'estimated_krw', v_krw), v_agent.id);
  return jsonb_build_object('ok', true, 'reservation_id', v_id, 'model', v_model.model_code, 'platform', v_platform.code,
                            'estimated_krw', v_krw, 'max_output_tokens', v_out);
end;
$$;
