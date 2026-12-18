-- 이미지 단가 owner 등록·조회·폐기(seed 없음). 허용 SKU = 12/18 공식 가격표(4:5 8cr, 9:16 5cr, USD 0.01/cr), 증빙(USD 단가 포함) 정확 일치
create function private.imgprice_row(p_id uuid) returns jsonb language sql stable set search_path = '' as $$
  select to_jsonb(b) || jsonb_build_object('evidence', (select a.details -> 'evidence'
    from public.audit_logs a where a.action = 'image_cost.price_register' and a.entity_id = p_id::text order by a.id limit 1))
  from public.image_price_book b where b.id = p_id $$;

-- SKU 는 runway/gpt_image_2_6_flare/high/USD 고정. 현재 단가가 있으면 p_replace_id 로 정확히 지정해야 교체
create function private.imgprice_register(p_size text, p_version text, p_source_url text,
  p_checked_on date, p_evidence jsonb, p_replace_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('owner'); v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_exp jsonb := (select jsonb_build_object('sku', jsonb_build_object('provider', 'runway', 'model', 'gpt_image_2_6_flare',
    'resolution', '1K', 'aspect_ratio', a, 'size', p_size, 'quality', 'high', 'output_format', 'png', 'reference_images', 0,
    'output_count', 1), 'credits', c, 'usd_per_credit', 0.01, 'usd_per_image', c * 0.01)
    from (values ('1536x1920', '4:5', 8), ('1088x1920', '9:16', 5)) x(sz, a, c) where sz = p_size);
  v_cur uuid; v_new uuid; v_err text;
begin
  if num_nulls(p_version, p_source_url, p_checked_on, p_evidence, v_exp) > 0
     or p_version !~ '^[A-Za-z0-9][A-Za-z0-9:._-]{0,59}$' or p_evidence <> v_exp
     or p_checked_on not between v_today - 31 and v_today
     or p_source_url not in ('https://docs.dev.runwayml.com/guides/pricing/',
       'https://docs.dev.runwayml.com/guides/pricing/#gpt-image-26-flare-and-sunburst') then
    raise exception 'invalid sku, price, evidence, source or date' using errcode = '22023';
  end if;
  perform private.imgcost_rc(); -- 예약과 같은 잠금 순서
  select id into v_cur from public.image_price_book where (provider, model_code, size, quality)
    = ('runway', 'gpt_image_2_6_flare', p_size, 'high') and retired_at is null for update;
  v_err := case
    when exists (select from public.image_price_book where (provider, model_code, size, quality, price_version)
      = ('runway', 'gpt_image_2_6_flare', p_size, 'high', p_version)) then 'DUPLICATE_VERSION'
    when v_cur is not null and p_replace_id is null then 'CURRENT_PRICE_EXISTS'
    when v_cur is distinct from p_replace_id then 'STALE_CURRENT' end;
  if v_err is not null then
    perform private.collab_audit('image_cost.price_register_denied', 'image_price_book', coalesce(v_cur::text, p_size),
      jsonb_build_object('reason', v_err, 'price_version', p_version));
    return jsonb_build_object('ok', false, 'error', v_err, 'current_id', v_cur);
  end if;
  update public.image_price_book set retired_at = clock_timestamp(), retired_by = v_uid,
    retire_reason = 'superseded by ' || p_version where id = v_cur;
  insert into public.image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url,
    source_checked_on, registered_by) values ('runway', 'gpt_image_2_6_flare', p_size, 'high', 'USD',
    jsonb_build_object('per_image', v_exp -> 'usd_per_image'), p_version, p_source_url, p_checked_on, v_uid)
  returning id into v_new;
  perform private.collab_audit('image_cost.price_register', 'image_price_book', v_new::text, jsonb_build_object(
    'source_url', p_source_url, 'checked_on', p_checked_on, 'evidence', v_exp, 'superseded', v_cur));
  return jsonb_build_object('ok', true, 'superseded', v_cur, 'price', private.imgprice_row(v_new));
end $$;

create function private.imgprice_retire(p_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('owner'); v_ret timestamptz;
begin
  if p_id is null or length(trim(coalesce(p_reason, ''))) not between 4 and 500 then raise exception 'invalid args' using errcode = '22023';
  end if;
  perform private.imgcost_rc();
  select retired_at into v_ret from public.image_price_book where id = p_id for update; -- 진행 중 예약(FOR SHARE) 대기
  if not found then raise exception 'not found' using errcode = 'P0002';
  elsif v_ret is not null then return jsonb_build_object('ok', false, 'error', 'ALREADY_RETIRED'); end if;
  update public.image_price_book set retired_at = clock_timestamp(), retired_by = v_uid, retire_reason = trim(p_reason)
   where id = p_id;
  perform private.collab_audit('image_cost.price_retire', 'image_price_book', p_id::text, jsonb_build_object('reason', trim(p_reason)));
  return jsonb_build_object('ok', true, 'price', private.imgprice_row(p_id));
end $$;

create function private.imgprice_list(p_include_retired boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.collab_require('owner');
  return coalesce((select jsonb_agg(private.imgprice_row(b.id) order by b.size, b.registered_at desc)
    from public.image_price_book b where coalesce(p_include_retired, false) or b.retired_at is null), '[]');
end $$;

-- invoker wrapper → owner 검사 helper
create function public.owner_image_price_register(p_size text, p_version text, p_source_url text,
  p_checked_on date, p_evidence jsonb, p_replace_id uuid default null) returns jsonb language sql security invoker
set search_path = '' as $$ select private.imgprice_register(p_size, p_version, p_source_url, p_checked_on,
  p_evidence, p_replace_id); $$;
create function public.owner_image_price_retire(p_id uuid, p_reason text) returns jsonb
language sql security invoker set search_path = '' as $$ select private.imgprice_retire(p_id, p_reason); $$;
create function public.owner_image_price_list(p_include_retired boolean default false) returns jsonb
language sql stable security invoker set search_path = '' as $$ select private.imgprice_list(p_include_retired); $$;

-- 권한: 스키마·시그니처 명시
revoke all on function private.imgprice_row(uuid),
  private.imgprice_register(text, text, text, date, jsonb, uuid),
  private.imgprice_retire(uuid, text), private.imgprice_list(boolean),
  public.owner_image_price_register(text, text, text, date, jsonb, uuid),
  public.owner_image_price_retire(uuid, text), public.owner_image_price_list(boolean)
  from public, anon, authenticated, service_role;
grant execute on function private.imgprice_register(text, text, text, date, jsonb, uuid),
  private.imgprice_retire(uuid, text), private.imgprice_list(boolean), public.owner_image_price_register(text, text, text, date, jsonb, uuid),
  public.owner_image_price_retire(uuid, text), public.owner_image_price_list(boolean)
  to authenticated;
