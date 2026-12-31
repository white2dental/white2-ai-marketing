-- 제작 즉시 실행: 관리자가 OK 하면 정기 실행 차례(5분 단위)를 기다리지 않고 바로 워커를 부르고, 할 일이 남으면 이어서 부른다 (docs/AUTOMATION.md)
-- 새 실행 엔진·새 비용 규칙 없음. 정기 실행과 같은 기록(schedule_runs)·1회용 nonce·비상 정지·예산 한도를 그대로 쓴다.
-- 진행 중인 자동 제작에 지금 처리할 작업이 있을 때만 차례를 만든다. 반환 형식은 svc_sched_poll 과 같다.
create function public.svc_sched_kick(p_deploy_id text, p_deploy_context text, p_published boolean, p_trigger_ready boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_w jsonb;
  v_reason text;
  v_nonce text;
  v_run public.schedule_runs;
begin
  perform pg_advisory_xact_lock(hashtext('w2.scheduler.poll'));   -- 정기 점검과 같은 잠금
  perform private.sched_reap();
  v_w := private.auto_setting('automation.worker');
  v_reason := private.sched_block_reason(p_deploy_context, p_published);
  if v_reason is not null then null;
  elsif coalesce(p_trigger_ready, false) is not true then v_reason := 'TRIGGER_NOT_CONFIGURED';
  elsif exists (select 1 from public.schedule_runs where status in ('dispatched', 'running')) then v_reason := 'PREVIOUS_RUN_ACTIVE';
  elsif exists (select 1 from public.worker_ticks where status = 'running' and lease_expires_at > now()) then v_reason := 'TICK_RUNNING';
  elsif not exists (select 1 from public.studio_campaigns c join public.work_tasks t on t.id in (c.cards_task_id, c.caption_task_id, c.check_task_id)
                     where c.status in ('producing', 'checking') and t.status in ('queued', 'assigned', 'review')) then v_reason := 'NO_WORK';
  end if;
  if v_reason is null then
    v_nonce := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
    -- slot_at 은 실제 시각(마이크로초)이라 정기 차례(5분 정각)를 대신 쓰지 않는다
    insert into public.schedule_runs (slot_at, interval_minutes, mode, nonce_hash, deploy_id)
    values (clock_timestamp(), (v_w ->> 'tick_interval_minutes')::int, coalesce(v_w ->> 'mode', 'mock'), encode(sha256(convert_to(v_nonce, 'UTF8')), 'hex'), p_deploy_id)
    returning * into v_run;
    perform private.collab_audit('scheduler.kick', 'schedule_runs', v_run.id::text, jsonb_build_object('mode', v_run.mode, 'deploy_id', p_deploy_id));
  end if;
  return jsonb_build_object('due', v_run.id is not null, 'reason', v_reason, 'run_id', v_run.id, 'nonce', v_nonce, 'slot_at', v_run.slot_at);
end;
$$;
revoke all on function public.svc_sched_kick(text, text, boolean, boolean) from public, anon, authenticated, service_role;
grant execute on function public.svc_sched_kick(text, text, boolean, boolean) to service_role;
