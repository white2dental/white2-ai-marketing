-- 이미지 비용 2A RPC. 롤백 = image_cost_rpc_test.sql 끝 drop
create function private.imgcost_state(r public.image_cost_reservations, err text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('ok', err is null, 'error', err, 'state', jsonb_build_object('reservation_id', r.id, 'status', r.status,
    'max_krw', r.max_krw, 'actual_krw', r.actual_krw, 'settled_at', r.settled_at));
$$;

-- KST 기간은 dispatch(없으면 예약) 시각 기준, p_self 는 p_amt 로 재계상
create function private.imgcost_deny(c jsonb, p_amt numeric, p_now timestamptz, p_self uuid) returns text
language sql stable set search_path = '' as $$
  select case when coalesce((c ->> 'emergency_stop')::boolean, true) then 'EMERGENCY_STOP'
    when coalesce((private.auto_setting('automation.worker') ->> 'emergency_stop')::boolean, false) then 'WORKER_EMERGENCY_STOP'
    when not coalesce((c ->> 'enabled')::boolean, false) then 'GUARD_DISABLED'
    when num_nulls(pc, dl, mo) > 0 or least(pc, dl, mo) <= 0 then 'BUDGET_NOT_CONFIGURED'
    when p_amt > pc then 'PER_CALL_LIMIT' when sm + p_amt > mo then 'MONTHLY_LIMIT' when sd + p_amt > dl then 'DAILY_LIMIT' end
  from (select (c ->> 'per_call_max_krw')::numeric pc, (c ->> 'daily_krw')::numeric dl, (c ->> 'monthly_krw')::numeric mo) l,
    (select coalesce(sum(v) filter (where ts >= date_trunc('month', k)), 0) sm, coalesce(sum(v) filter (where ts >= date_trunc('day', k)), 0) sd
       from (select coalesce(dispatched_at, reserved_at) at time zone 'Asia/Seoul' ts, coalesce(actual_krw, max_krw) v, p_now at time zone 'Asia/Seoul' k
         from public.image_cost_reservations where status <> 'released' and id is distinct from p_self) x) s;
$$;

create function private.imgcost_quote(c jsonb, b public.image_price_book, n integer) returns numeric
language sql stable set search_path = '' as $$
  select ceil(n * (b.price ->> 'per_image')::numeric * case when b.currency = 'KRW' then 1
    when (c ->> 'usd_krw_rate')::numeric > 0 then (c ->> 'usd_krw_rate')::numeric end);
$$;

create function private.imgcost_rc() returns void language plpgsql set search_path = '' as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then raise exception 'READ COMMITTED only' using errcode = '0A000'; end if;
  perform pg_advisory_xact_lock(hashtext('w2.image_budget'));
end $$;

create function private.imgcost_expire(p_now timestamptz) returns bigint
language sql set search_path = '' as $$
  with x as (update public.image_cost_reservations set settled_at = p_now,
      status = case status when 'reserved' then 'released' else 'uncertain' end
    where id in (select id from public.image_cost_reservations where (status = 'reserved' and expires_at <= p_now)
      or (status = 'dispatched' and dispatched_at + interval '10 min' <= p_now) for update skip locked) returning id, status)
  select count(*) from x, lateral (select private.collab_audit('image_cost.expired', 'image_cost_reservations', x.id::text,
    jsonb_build_object('to', x.status))) a;
$$;

create function public.svc_image_reserve(p_key text, p_content uuid, p_provider text, p_model text,
  p_size text, p_quality text, p_count integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c jsonb; r public.image_cost_reservations; b public.image_price_book; v_max numeric; v_deny text; v_now timestamptz;
begin
  perform private.imgcost_rc();
  if p_key !~ '^[A-Za-z0-9:._-]{8,200}$' or num_nulls(p_key, p_content, p_provider, p_model, p_size, p_quality, p_count) > 0
     or p_count not between 1 and 4 then raise exception 'invalid args' using errcode = '22023'; end if;
  select * into r from public.image_cost_reservations where request_key = p_key;
  if not found then -- 신규 키만 단가 잠금 후 시각·설정
    select * into b from public.image_price_book where (provider, model_code, size, quality)
      = (p_provider, p_model, p_size, p_quality) and retired_at is null for share;
    v_now := clock_timestamp();
    c := private.auto_setting('image.cost_guard');
    perform private.imgcost_expire(v_now);
    v_max := private.imgcost_quote(c, b, p_count);
    v_deny := coalesce(private.imgcost_deny(c, coalesce(v_max, 0), v_now, null),
      (select case when bool_or(status in ('reserved', 'dispatched')) then 'CALL_IN_PROGRESS'
         when bool_or(status = 'uncertain') then 'BILLING_UNCERTAIN' end from public.image_cost_reservations where content_id = p_content),
      case when b.id is null then 'PRICE_NOT_CONFIGURED' when v_max is null then 'FX_RATE_NOT_CONFIGURED' end);
  elsif (r.content_id, r.image_count) = (p_content, p_count) and exists (select from public.image_price_book
      where id = r.price_id and (provider, model_code, size, quality) = (p_provider, p_model, p_size, p_quality)) then
    perform private.imgcost_expire(clock_timestamp());
    select * into r from public.image_cost_reservations where id = r.id;
    return private.imgcost_state(r, case when r.status <> 'reserved' then 'REQUEST_KEY_USED' end) || '{"reused":true}';
  else
    v_deny := 'REQUEST_KEY_CONFLICT'; -- 단가 조회·잠금 없음
  end if;
  if v_deny is not null then
    perform private.collab_audit('image_cost.reserve_denied', 'contents', p_content::text, jsonb_build_object('reason', v_deny));
    return jsonb_build_object('ok', false, 'error', v_deny);
  end if;
  insert into public.image_cost_reservations (request_key, content_id, image_count, price_id, price_version, price_snapshot,
    max_krw, reserved_at, expires_at)
  values (p_key, p_content, p_count, b.id, b.price_version, b.price, v_max, v_now, v_now + interval '5 min') returning * into r;
  perform private.collab_audit('image_cost.reserve', 'image_cost_reservations', r.id::text,
    jsonb_build_object('fx', c -> 'usd_krw_rate', 'max_krw', v_max));
  return private.imgcost_state(r, null);
end $$;

create function public.svc_image_dispatch(p_id uuid, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c jsonb; r public.image_cost_reservations; b public.image_price_book; v_deny text; v_now timestamptz;
begin
  perform private.imgcost_rc();
  select * into r from public.image_cost_reservations where id = p_id and request_key = p_key for update;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  select * into b from public.image_price_book where id = r.price_id for share;
  v_now := clock_timestamp();
  v_deny := case when r.status = 'reserved' and r.expires_at <= v_now then 'RESERVATION_EXPIRED' end;
  perform private.imgcost_expire(v_now);
  select * into r from public.image_cost_reservations where id = r.id;
  if r.status <> 'reserved' then return private.imgcost_state(r, coalesce(v_deny, 'NOT_RESERVED')); end if;
  c := private.auto_setting('image.cost_guard');
  v_deny := coalesce(v_deny, private.imgcost_deny(c, r.max_krw, v_now, r.id), case when b.retired_at is not null
    or private.imgcost_quote(c, b, r.image_count) is distinct from r.max_krw then 'PRICING_CHANGED' end);
  update public.image_cost_reservations set status = case when v_deny is null then 'dispatched' else 'released' end,
    dispatched_at = case when v_deny is null then v_now end, settled_at = case when v_deny is not null then v_now end
   where id = r.id returning * into r;
  perform private.collab_audit('image_cost.dispatch' || case when v_deny is not null then '_denied' else '' end,
    'image_cost_reservations', r.id::text, jsonb_build_object('reason', v_deny));
  return private.imgcost_state(r, v_deny);
end $$;

-- 늦은 성공 uncertain → committed, 종결 후 = 실제 상태
create function public.svc_image_settle(p_id uuid, p_key text, p_outcome text,
  p_actual integer default null, p_code text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.image_cost_reservations; v_krw numeric; v_to text := p_outcome; v_err text;
begin
  perform private.imgcost_rc();
  if p_outcome is null or p_outcome not in ('committed', 'released', 'uncertain')
     or (p_outcome = 'committed') <> (p_actual is not null) or p_actual < 0 then
    raise exception 'invalid args' using errcode = '22023';
  end if;
  select * into r from public.image_cost_reservations where id = p_id and request_key = p_key for update;
  if not found then raise exception 'not found' using errcode = 'P0002';
  elsif p_actual > r.image_count then v_to := 'uncertain'; v_err := 'ACTUAL_EXCEEDS_RESERVED';
  elsif v_to = 'committed' then v_krw := round(r.max_krw * p_actual / r.image_count, 2);
  end if;
  if r.status in ('committed', 'released') or (r.status = 'uncertain' and v_to <> 'committed') then
    v_err := coalesce(v_err, case when (r.status, r.actual_krw) is distinct from (v_to, v_krw) then 'ALREADY_SETTLED' end);
    return private.imgcost_state(r, v_err) || '{"applied":false}';
  elsif (r.status = 'reserved' and v_to <> 'released')
     or (r.status = 'dispatched' and v_to = 'released' and p_code is distinct from 'NOT_SENT') then
    return private.imgcost_state(r, 'INVALID_TRANSITION') || '{"applied":false}';
  end if;
  update public.image_cost_reservations set status = v_to, actual_krw = v_krw, settled_at = coalesce(settled_at, clock_timestamp())
   where id = r.id returning * into r;
  perform private.collab_audit('image_cost.settle', 'image_cost_reservations', r.id::text, jsonb_build_object('outcome', v_to,
    'actual_images', p_actual, 'actual_krw', v_krw, 'error_code', coalesce(v_err, left(p_code, 100))));
  return private.imgcost_state(r, v_err) || '{"applied":true}';
end $$;

revoke all on function private.imgcost_state(public.image_cost_reservations, text),
  private.imgcost_deny(jsonb, numeric, timestamptz, uuid), private.imgcost_quote(jsonb, public.image_price_book, integer),
  private.imgcost_rc(), private.imgcost_expire(timestamptz),
  public.svc_image_reserve(text, uuid, text, text, text, text, integer), public.svc_image_dispatch(uuid, text),
  public.svc_image_settle(uuid, text, text, integer, text) from public, anon, authenticated, service_role;
grant execute on function public.svc_image_reserve(text, uuid, text, text, text, text, integer),
  public.svc_image_dispatch(uuid, text), public.svc_image_settle(uuid, text, text, integer, text) to service_role;
