-- 예약 원장 단가 증빙 조회(읽기 전용, service_role 전용). 형식: docs/CONTENT_STUDIO.md 7절
-- 롤백 = image_price_evidence_test.sql 끝 drop. 기존 2A 함수·표 무변경

-- 단가표 원행 + 불변 예약 스냅샷 → 증빙. 하나라도 이상하면 null(호출부가 fail closed)
create function private.imgcost_evidence(r public.image_cost_reservations, b public.image_price_book) returns jsonb
language sql stable set search_path = '' as $$
  select case when r.price_id = b.id and jsonb_typeof(b.price -> 'per_image') = 'number' and b.price - 'per_image' = '{}'
    and num_nulls(r.id, r.status, r.image_count, r.max_krw, b.provider, b.model_code, b.size, b.quality, b.currency,
      b.price_version, b.source_url, b.source_checked_on) = 0 then
    case when (b.price ->> 'per_image')::numeric > 0 and r.image_count between 1 and 4
      and r.max_krw > 0 and r.max_krw <> 'NaN' and b.currency in ('USD', 'KRW') and b.size ~ '^[0-9]{2,5}x[0-9]{2,5}$'
      -- 표 제약(https://+비공백 4자, date)은 호스트 없는 URL·infinity·먼 연도를 허용하므로 여기서 다시 좁힌다
      -- 호스트: 점 포함 라벨, 마지막 라벨은 영문자 시작(IPv4 거부). 포트 1~65535
      and length(b.source_url) <= 500 and b.source_url ~ ('^https://([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+'
        '[A-Za-z]([A-Za-z0-9-]*[A-Za-z0-9])?(:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}'
        '|655[0-2][0-9]|6553[0-5]))?([/?#][^[:space:]]*)?$')
      and isfinite(b.source_checked_on) and b.source_checked_on between '2000-01-01' and '2099-12-31'
      and b.provider ~ '^[a-z0-9_]{2,40}$'
      and r.status in ('reserved', 'dispatched', 'committed', 'released', 'uncertain') then
      jsonb_build_object('reservation_id', r.id, 'status', r.status, 'price_id', b.id, 'provider', b.provider,
        'model_code', b.model_code, 'size', b.size, 'quality', b.quality, 'currency', b.currency,
        'per_image', (b.price ->> 'per_image')::numeric, 'price_version', b.price_version, 'source_url', b.source_url,
        'source_checked_on', to_char(b.source_checked_on::timestamp, 'YYYY-MM-DD'), 'image_count', r.image_count, 'max_krw', r.max_krw,
        'price_retired', b.retired_at is not null)
      -- ::timestamp 명시: date 그대로면 timestamptz 로 암시 변환되어 세션 TimeZone 에 따라 날짜가 바뀔 수 있음
    end
  end;
$$;

-- stable = 쓰기 불가(감사 로그·잠금·만료 처리 없음). 잘못된 인자 22023, ID+키 불일치 P0002
create function public.svc_image_price_evidence(p_id uuid, p_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r public.image_cost_reservations; b public.image_price_book; e jsonb;
begin
  if p_id is null or p_key is null or p_key !~ '^[A-Za-z0-9:._-]{8,200}$' then
    raise exception 'invalid args' using errcode = '22023';
  end if;
  select * into r from public.image_cost_reservations where id = p_id and request_key = p_key;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  select * into b from public.image_price_book where id = r.price_id;
  if not found or r.price_version is distinct from b.price_version or r.price_snapshot is distinct from b.price then
    return jsonb_build_object('ok', false, 'error', 'SNAPSHOT_MISMATCH');
  end if;
  e := private.imgcost_evidence(r, b);
  if e is null or (select count(*) from jsonb_each(e) where jsonb_typeof(value) <> 'null') <> 15 then
    return jsonb_build_object('ok', false, 'error', 'EVIDENCE_INVALID');
  end if;
  return jsonb_build_object('ok', true, 'error', null, 'evidence', e);
end $$;

revoke all on function private.imgcost_evidence(public.image_cost_reservations, public.image_price_book),
  public.svc_image_price_evidence(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.svc_image_price_evidence(uuid, text) to service_role;
