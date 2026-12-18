-- 이미지 비용 2A 후속: 예약 단가 증빙 조회(서비스 전용, 읽기 전용). 롤백 = drop function 1개(image_proof_test.sql 참고)
-- 예약 ID+요청 키 일치 시에만, 예약이 참조한 불변 단가 행과 같은 예약의 reserve 감사 FX 로 max_krw(ceil) 재검증.
-- committed 는 같은 예약의 settle 감사(정산 수량·금액) 1건과 대조해 actual_krw 를 증명(가능 금액 범위가 아닌 실제 정산).
-- 하나라도 어긋나면 증빙 값 없이 실패(fail closed).
create function public.svc_image_reservation_price_proof(p_id uuid, p_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r public.image_cost_reservations; b public.image_price_book; a jsonb; st jsonb; v_n integer; v_sn integer; v_img integer; v_unit numeric; v_fx numeric; v_err text;
begin
  select * into r from public.image_cost_reservations where id = p_id and request_key = p_key;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  select * into b from public.image_price_book where id = r.price_id; -- 현재 단가가 아닌 예약 당시 행(폐기 후에도 유지)
  select count(*), min(l.details::text)::jsonb into v_n, a from public.audit_logs l
   where l.action = 'image_cost.reserve' and l.entity_table = 'image_cost_reservations' and l.entity_id = r.id::text;
  select count(*), min(l.details::text)::jsonb into v_sn, st from public.audit_logs l
   where l.action = 'image_cost.settle' and l.entity_table = 'image_cost_reservations' and l.entity_id = r.id::text
     and l.details ->> 'outcome' = 'committed';
  if jsonb_typeof(st -> 'actual_images') = 'number' and st ->> 'actual_images' ~ '^\d{1,9}$' then
    v_img := (st ->> 'actual_images')::integer;
  end if;
  if jsonb_typeof(r.price_snapshot -> 'per_image') = 'number' and r.price_snapshot - 'per_image' = '{}' then
    v_unit := (r.price_snapshot ->> 'per_image')::numeric;
  end if;
  if v_n = 1 and jsonb_typeof(a -> 'fx') = 'number' and (a ->> 'fx')::numeric > 0 then v_fx := (a ->> 'fx')::numeric; end if;
  v_err := case
    when b.id is null then 'PRICE_ROW_MISSING'
    when b.price_version is distinct from r.price_version then 'PRICE_VERSION_MISMATCH'
    when b.price is distinct from r.price_snapshot then 'PRICE_SNAPSHOT_MISMATCH'
    when v_unit is null or not v_unit > 0 then 'PRICE_INVALID'
    when b.registered_at > r.reserved_at then 'PRICE_NOT_EFFECTIVE'
    when b.retired_at <= r.reserved_at then 'PRICE_RETIRED_BEFORE_RESERVATION' -- 예약 이후 퇴역은 허용
    when b.currency not in ('USD', 'KRW') then 'CURRENCY_INVALID'
    when v_n <> 1 or jsonb_typeof(a -> 'max_krw') is distinct from 'number' or (b.currency = 'USD' and v_fx is null) then 'FX_EVIDENCE_MISSING'
    when (a ->> 'max_krw')::numeric <> r.max_krw
      or ceil(r.image_count * v_unit * case when b.currency = 'KRW' then 1 else v_fx end) <> r.max_krw then 'AMOUNT_MISMATCH'
    when r.status = 'committed' and (v_sn <> 1 or v_img is null or v_img > r.image_count
      or jsonb_typeof(st -> 'actual_krw') is distinct from 'number') then 'SETTLE_EVIDENCE_MISSING'
    when r.status = 'committed' and (round(r.max_krw * v_img / r.image_count, 2) is distinct from r.actual_krw
      or (st ->> 'actual_krw')::numeric <> r.actual_krw) then 'AMOUNT_MISMATCH'
    when r.status <> 'committed' and (r.actual_krw is not null or v_sn <> 0) then 'AMOUNT_MISMATCH'
  end;
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;
  return jsonb_build_object('ok', true, 'error', null, 'proof', jsonb_build_object(
    'reservation_id', r.id, 'content_id', r.content_id, 'image_count', r.image_count, 'status', r.status,
    'max_krw', r.max_krw, 'actual_krw', r.actual_krw, 'actual_images', v_img, 'price_id', r.price_id, 'price_version', r.price_version,
    'price_snapshot', r.price_snapshot, 'fx_usd_krw', case when b.currency = 'USD' then v_fx end,
    'price', jsonb_build_object('provider', b.provider, 'model_code', b.model_code, 'size', b.size, 'quality', b.quality,
      'currency', b.currency, 'per_image', v_unit, 'source_url', b.source_url, 'source_checked_on', b.source_checked_on)));
end $$;

revoke all on function public.svc_image_reservation_price_proof(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.svc_image_reservation_price_proof(uuid, text) to service_role;
