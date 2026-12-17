-- 이미지 비용 분할 2A: reserve → dispatch(호출 직전) → 호출 → settle. 응답 state = 잠금 후 실제 행

create function private.imgcost_state(r public.image_cost_reservations, ok boolean, err text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('ok', ok, 'error', err, 'state', jsonb_build_object('reservation_id', r.id, 'status', r.status,
    'max_krw', r.max_krw, 'actual_krw', r.actual_krw, 'expires_at', r.expires_at, 'settled_at', r.settled_at));
$$;

-- 차단·한도 사유. 지출: 진행·불확실 = 최대, committed = 실제 (Asia/Seoul)
create function private.imgcost_deny(c jsonb, p_max numeric, p_add numeric) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when coalesce((c ->> 'emergency_stop')::boolean, true) then 'EMERGENCY_STOP'
    when coalesce((private.auto_setting('automation.worker') ->> 'emergency_stop')::boolean, false) then 'WORKER_EMERGENCY_STOP'
    when not coalesce((c ->> 'enabled')::boolean, false) then 'GUARD_DISABLED'
    when coalesce(least(pc, dl, mo), 0) <= 0 or num_nulls(pc, dl, mo) > 0 then 'BUDGET_NOT_CONFIGURED'
    when p_max > pc then 'PER_CALL_LIMIT'
    when sm + p_add > mo then 'MONTHLY_LIMIT'
    when sd + p_add > dl then 'DAILY_LIMIT'
  end
  from (select (c ->> 'per_call_max_krw')::numeric pc, (c ->> 'daily_krw')::numeric dl, (c ->> 'monthly_krw')::numeric mo) l,
    (select coalesce(sum(v) filter (where ts >= ms), 0) sm, coalesce(sum(v) filter (where ts >= ds), 0) sd
       from (select reserved_at ts, case status when 'released' then 0 when 'committed' then actual_krw else max_krw end v
               from public.image_cost_reservations) x,
         (select date_trunc('month', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul' ms,
                 date_trunc('day', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul' ds) t) s;
$$;

-- 최대 비용(원, 올림). 환율 미설정 null
create function private.imgcost_quote(c jsonb, b public.image_price_book, p_count integer) returns numeric
language sql stable set search_path = '' as $$
  select ceil(p_count * (b.price ->> 'per_image')::numeric * case when b.currency = 'KRW' then 1
    when (c ->> 'usd_krw_rate')::numeric > 0 then (c ->> 'usd_krw_rate')::numeric end);
$$;

-- 만료: reserved 5분 → released, dispatched 10분 → uncertain
create function private.imgcost_expire() returns bigint
language sql security definer set search_path = '' as $$
  with x as (update public.image_cost_reservations set settled_at = now(),
      status = case status when 'reserved' then 'released' else 'uncertain' end
    where id in (select id from public.image_cost_reservations where (status = 'reserved' and expires_at <= now())
      or (status = 'dispatched' and dispatched_at + interval '10 minutes' <= now()) for update skip locked) returning id, status)
  select count(*) from x, lateral (select private.collab_audit('image_cost.expired', 'image_cost_reservations', x.id::text,
    jsonb_build_object('to', x.status))) a;
$$;

create function public.svc_image_reserve(p_request_key text, p_content_id uuid, p_provider text, p_model_code text,
  p_size text, p_quality text, p_image_count integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c jsonb; r public.image_cost_reservations; b public.image_price_book; v_max numeric; v_deny text;
begin
  if p_request_key !~ '^[A-Za-z0-9:._-]{8,200}$' or num_nulls(p_request_key, p_content_id, p_provider, p_model_code, p_size,
     p_quality, p_image_count) > 0 or p_image_count not between 1 and 4 then
    raise exception 'invalid reserve arguments' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('w2.image_budget'));
  perform private.imgcost_expire();
  c := private.auto_setting('image.cost_guard');

  select * into r from public.image_cost_reservations where request_key = p_request_key;
  if found then -- 멱등: 같은 조건이면 새 예약 없이 현재 상태
    select * into b from public.image_price_book where id = r.price_id;
    if (r.content_id, r.image_count, b.provider, b.model_code, b.size, b.quality)
       is distinct from (p_content_id, p_image_count, p_provider, p_model_code, p_size, p_quality) then
      v_deny := 'REQUEST_KEY_CONFLICT';
    else
      return private.imgcost_state(r, r.status = 'reserved', case when r.status <> 'reserved' then 'REQUEST_KEY_USED' end)
        || '{"reused":true}';
    end if;
  end if;

  v_deny := coalesce(v_deny, private.imgcost_deny(c, 0, 0),
    (select case when bool_or(status in ('reserved', 'dispatched')) then 'CALL_IN_PROGRESS'
                 when bool_or(status = 'uncertain') then 'BILLING_UNCERTAIN' end
       from public.image_cost_reservations where content_id = p_content_id));
  if v_deny is null then
    select * into b from public.image_price_book where (provider, model_code, size, quality)
      = (p_provider, p_model_code, p_size, p_quality) and retired_at is null for share;
    v_max := private.imgcost_quote(c, b, p_image_count);
    v_deny := case when b.id is null then 'PRICE_NOT_CONFIGURED' when v_max is null then 'FX_RATE_NOT_CONFIGURED'
                   else private.imgcost_deny(c, v_max, v_max) end;
  end if;
  if v_deny is not null then
    perform private.collab_audit('image_cost.reserve_denied', 'contents', p_content_id::text, jsonb_build_object('reason', v_deny, 'max_krw', v_max));
    return jsonb_build_object('ok', false, 'error', v_deny);
  end if;

  insert into public.image_cost_reservations (request_key, content_id, image_count, price_id, price_version, price_snapshot,
    max_krw, expires_at)
  values (p_request_key, p_content_id, p_image_count, b.id, b.price_version, b.price, v_max, now() + interval '5 minutes')
  returning * into r;
  perform private.collab_audit('image_cost.reserve', 'image_cost_reservations', r.id::text, jsonb_build_object('price_version',
    b.price_version, 'usd_krw_rate', c -> 'usd_krw_rate', 'max_krw', v_max));
  return private.imgcost_state(r, true, null);
end;
$$;

-- 호출 직전 재확인, 실패 → released
create function public.svc_image_dispatch(p_reservation_id uuid, p_request_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c jsonb; r public.image_cost_reservations; b public.image_price_book; v_deny text;
begin
  perform pg_advisory_xact_lock(hashtext('w2.image_budget'));
  perform private.imgcost_expire();
  select * into r from public.image_cost_reservations where id = p_reservation_id and request_key = p_request_key for update;
  if not found then
    raise exception 'reservation not found' using errcode = 'P0002';
  elsif r.status <> 'reserved' then
    return private.imgcost_state(r, false, 'NOT_RESERVED');
  end if;
  c := private.auto_setting('image.cost_guard');
  select * into b from public.image_price_book where id = r.price_id for share;
  v_deny := coalesce(private.imgcost_deny(c, r.max_krw, 0), case when b.retired_at is not null
    or private.imgcost_quote(c, b, r.image_count) is distinct from r.max_krw then 'PRICING_CHANGED' end);
  update public.image_cost_reservations set status = case when v_deny is null then 'dispatched' else 'released' end,
    dispatched_at = case when v_deny is null then now() end, settled_at = case when v_deny is not null then now() end
   where id = r.id returning * into r;
  perform private.collab_audit(case when v_deny is null then 'image_cost.dispatch' else 'image_cost.dispatch_denied' end,
    'image_cost_reservations', r.id::text, jsonb_build_object('reason', v_deny));
  return private.imgcost_state(r, v_deny is null, v_deny);
end;
$$;

-- 정산: 늦은 성공은 uncertain → committed, 장수 초과 → uncertain. 종결 후 재호출 = 실제 상태 확인(applied=false)
create function public.svc_image_settle(p_reservation_id uuid, p_request_key text, p_outcome text,
  p_actual_images integer default null, p_error_code text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.image_cost_reservations; v_krw numeric; v_to text := p_outcome; v_err text;
begin
  if p_outcome is null or p_outcome not in ('committed', 'released', 'uncertain')
     or (p_outcome = 'committed') <> (p_actual_images is not null) or p_actual_images < 0 then
    raise exception 'invalid settle arguments' using errcode = '22023';
  end if;
  select * into r from public.image_cost_reservations where id = p_reservation_id and request_key = p_request_key for update;
  if not found then
    raise exception 'reservation not found' using errcode = 'P0002';
  elsif p_actual_images > r.image_count then
    v_to := 'uncertain'; v_err := 'ACTUAL_EXCEEDS_RESERVED';
  elsif v_to = 'committed' then
    v_krw := round(r.max_krw * p_actual_images / r.image_count, 2);
  end if;
  if r.status in ('committed', 'released') or (r.status = 'uncertain' and v_to <> 'committed') then
    v_err := coalesce(v_err, case when (r.status, r.actual_krw) is distinct from (v_to, v_krw) then 'ALREADY_SETTLED' end);
    return private.imgcost_state(r, v_err is null, v_err) || '{"applied":false}';
  elsif (r.status = 'reserved' and v_to <> 'released')
     or (r.status = 'dispatched' and v_to = 'released' and p_error_code is distinct from 'NOT_SENT') then
    return private.imgcost_state(r, false, 'INVALID_TRANSITION') || '{"applied":false}';
  end if;
  update public.image_cost_reservations set status = v_to, actual_krw = v_krw, settled_at = coalesce(settled_at, now())
   where id = r.id returning * into r;
  perform private.collab_audit('image_cost.settle', 'image_cost_reservations', r.id::text, jsonb_build_object('outcome', v_to,
    'actual_images', p_actual_images, 'actual_krw', v_krw, 'error_code', coalesce(v_err, left(p_error_code, 100))));
  return private.imgcost_state(r, v_err is null, v_err) || '{"applied":true}';
end;
$$;

do $$
declare f regprocedure;
begin
  for f in select oid from pg_proc where proname ~ '^(svc_image_(reserve|dispatch|settle)|imgcost_(state|deny|quote|expire))$' loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
    if f::text like 'svc\_%' then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;
