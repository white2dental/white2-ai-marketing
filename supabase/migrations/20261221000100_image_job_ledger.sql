-- 이미지 작업 ID 원장(2B-3): 예약↔공급사 task UUID 불변 1:1. 기존 예약 객체 무변경. 프롬프트·URL 열 없음.
-- 요청 키 원문은 원장에 저장하지 않음(예약 테이블에서만 검증). task UUID 는 advisory 잠금으로 직렬화
-- 계약: task id 수신 즉시 register, 늦은 응답은 late 기록만, 실패·불명이면 재제출 없이 uncertain 정산. 긴급 정지 중에도 기록 허용
create table private.image_generation_jobs ( -- FK 없음: 예약은 삭제 불가(기존 트리거), 기존 시험 truncate 유지
  reservation_id uuid primary key, content_id uuid not null, provider_task_id uuid not null unique,
  provider text not null, model_code text not null, size text not null, quality text not null, image_count integer not null,
  max_krw numeric(14,2) not null, late boolean not null, registered_at timestamptz not null default now());

create function private.imgjob_guard() returns trigger language plpgsql set search_path = '' as $$
begin raise exception 'image job rows are immutable' using errcode = '42501'; end $$;
create trigger image_generation_jobs_guard before update or delete on private.image_generation_jobs
  for each row execute function private.imgjob_guard();

-- 예약 FOR UPDATE + task UUID advisory 잠금 직렬화(다른 예약·같은 task 동시 등록도 순차와 같은 결과·감사). 같은 예약·task·인자 재호출 = 저장 결과 그대로
create function public.svc_imgjob_register(p_id uuid, p_key text, p_content uuid, p_task uuid, p_provider text,
  p_model text, p_size text, p_quality text, p_count integer, p_max_krw numeric) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.image_cost_reservations; b public.image_price_book; j private.image_generation_jobs; v_err text;
begin
  if num_nulls(p_id, p_key, p_content, p_task, p_provider, p_model, p_size, p_quality, p_count, p_max_krw) > 0 then raise exception 'invalid args' using errcode = '22023'; end if;
  select * into r from public.image_cost_reservations where id = p_id and request_key = p_key for update;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  perform pg_advisory_xact_lock(hashtext('w2.imgjob_task'), hashtext(p_task::text)); -- 이후 조회는 선행 커밋을 봄(READ COMMITTED)
  select * into j from private.image_generation_jobs where reservation_id = r.id;
  select * into b from public.image_price_book where id = r.price_id; -- 스냅샷 일치는 예약 트리거·단가 불변이 보장
  v_err := case
    when j.reservation_id is not null and j.provider_task_id <> p_task then 'JOB_ALREADY_REGISTERED'
    when j.reservation_id is not null then case when (j.content_id, j.provider, j.model_code, j.size, j.quality, j.image_count, j.max_krw)
      <> (p_content, p_provider, p_model, p_size, p_quality, p_count, p_max_krw) then 'JOB_MISMATCH' end
    when exists (select from private.image_generation_jobs where provider_task_id = p_task) then 'TASK_ID_CONFLICT'
    when r.content_id is distinct from p_content then 'CONTENT_MISMATCH'
    when (b.provider, b.model_code, b.size, b.quality, r.image_count) is distinct from (p_provider, p_model, p_size, p_quality, p_count)
      then 'SPEC_MISMATCH'
    when r.max_krw <> p_max_krw then 'AMOUNT_MISMATCH'
    when r.status = 'reserved' then 'NOT_DISPATCHED'
    when r.status = 'released' then 'RESERVATION_RELEASED'
    when r.status = 'committed' then 'RESERVATION_SETTLED'
  end;
  if v_err is null and j.reservation_id is null then
    begin
      insert into private.image_generation_jobs values (r.id, p_content, p_task, p_provider, p_model, p_size, p_quality,
        p_count, p_max_krw, r.status = 'uncertain' or r.dispatched_at + interval '10 min' <= clock_timestamp()) returning * into j;
    exception when unique_violation then v_err := 'TASK_ID_CONFLICT'; -- 잠금 우회 시 대비(예약은 FOR UPDATE 로 이미 직렬화)
    end;
    if v_err is null then
      perform private.collab_audit('image_job.register', 'image_cost_reservations', r.id::text, jsonb_build_object('late', j.late));
    end if;
  end if;
  if v_err is not null then
    perform private.collab_audit('image_job.register_denied', 'image_cost_reservations', r.id::text, jsonb_build_object('reason', v_err));
    return jsonb_build_object('ok', false, 'error', v_err);
  end if;
  return jsonb_build_object('ok', true, 'error', null, 'job', to_jsonb(j));
end $$;

-- 조회(FOR SHARE). 미등록이면 재제출 말고 uncertain
create function public.svc_imgjob_get(p_id uuid, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.image_cost_reservations; j private.image_generation_jobs;
begin
  select * into r from public.image_cost_reservations where id = p_id and request_key = p_key for share;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  select * into j from private.image_generation_jobs where reservation_id = r.id;
  return jsonb_build_object('ok', found, 'error', case when not found then 'JOB_NOT_REGISTERED' end,
    'job', case when found then to_jsonb(j) end,
    'reservation', jsonb_build_object('status', r.status, 'actual_krw', r.actual_krw));
end $$;

alter table private.image_generation_jobs enable row level security;
revoke all on table private.image_generation_jobs from public, anon, authenticated, service_role;
revoke all on function private.imgjob_guard(),
  public.svc_imgjob_register(uuid, text, uuid, uuid, text, text, text, text, integer, numeric), public.svc_imgjob_get(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.svc_imgjob_register(uuid, text, uuid, uuid, text, text, text, text, integer, numeric),
  public.svc_imgjob_get(uuid, text) to service_role;
