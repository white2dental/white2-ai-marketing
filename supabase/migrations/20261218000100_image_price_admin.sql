-- 이미지 단가 owner 등록·조회·폐기 RPC. 기존 마이그레이션 무변경, seed 없음, 설정은 기존 update_setting 으로만.
-- 롤백 = image_price_admin_test.sql 끝 drop. 공식 출처 = 공급사별 허용 접두사(목록 밖 공급사 등록 불가)
create function private.imgcost_price_row(b public.image_price_book) returns jsonb
language sql stable set search_path = '' as $$
  select to_jsonb(b) - 'registered_by' - 'retired_by' || jsonb_build_object('evidence',
    (select a.details ->> 'evidence' from public.audit_logs a where a.action = 'image_cost.price_register'
      and a.entity_table = 'image_price_book' and a.entity_id = b.id::text order by a.id limit 1));
$$;

-- 등록: 현재 단가가 있으면 p_replace_id 로 정확히 지정해야 교체(낙관적 동시성)
create function private.imgcost_price_register(p_provider text, p_model text, p_size text, p_quality text,
  p_currency text, p_per_image numeric, p_version text, p_source_url text, p_checked_on date, p_evidence text,
  p_replace_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := private.collab_require('owner');
  v_today date := (now() at time zone 'Asia/Seoul')::date;
  v_cur public.image_price_book; v_new public.image_price_book; v_err text;
begin
  if num_nulls(p_provider, p_model, p_size, p_quality, p_currency, p_per_image, p_version, p_source_url, p_checked_on, p_evidence) > 0
     or p_provider !~ '^[a-z0-9_]{2,40}$' or p_model !~ '^[a-z0-9][a-z0-9._-]{0,99}$'
     or p_size !~ '^[0-9]{2,5}x[0-9]{2,5}$' or p_quality not in ('low', 'medium', 'high', 'standard', 'hd')
     or p_version !~ '^[A-Za-z0-9][A-Za-z0-9:._-]{0,59}$' or length(trim(p_evidence)) not between 10 and 1000 then
    raise exception 'invalid args' using errcode = '22023';
  elsif p_currency not in ('USD', 'KRW') or p_per_image <= 0 or p_per_image = 'NaN'
     or p_per_image > (case p_currency when 'USD' then 5 else 7000 end) or scale(p_per_image) > 6 then
    raise exception 'invalid price' using errcode = '22023';
  elsif not coalesce(p_source_url ~ case p_provider when 'runway' then '^https://docs\.dev\.runwayml\.com/'
     when 'openai' then '^https://(platform\.)?openai\.com/' end, false) or p_source_url ~ '[[:space:]]' or length(p_source_url) > 500 then
    raise exception 'unofficial source' using errcode = '22023';
  elsif p_checked_on > v_today or p_checked_on < v_today - 31 then
    raise exception 'checked_on not within 31 days' using errcode = '22023';
  end if;
  perform private.imgcost_rc(); -- 예약 경로와 같은 잠금 순서(advisory → 단가 행)
  select * into v_cur from public.image_price_book where (provider, model_code, size, quality)
    = (p_provider, p_model, p_size, p_quality) and retired_at is null for update;
  v_err := case
    when exists (select from public.image_price_book where (provider, model_code, size, quality, price_version)
      = (p_provider, p_model, p_size, p_quality, p_version)) then 'DUPLICATE_VERSION'
    when v_cur.id is null and p_replace_id is not null then 'STALE_CURRENT'
    when v_cur.id is not null and p_replace_id is null then 'CURRENT_PRICE_EXISTS'
    when v_cur.id is distinct from p_replace_id then 'STALE_CURRENT' end;
  if v_err is not null then
    perform private.collab_audit('image_cost.price_register_denied', 'image_price_book', coalesce(v_cur.id::text, p_provider),
      jsonb_build_object('reason', v_err, 'price_version', p_version));
    return jsonb_build_object('ok', false, 'error', v_err, 'current_id', v_cur.id);
  end if;
  if v_cur.id is not null then
    update public.image_price_book set retired_at = clock_timestamp(), retired_by = v_uid,
      retire_reason = 'superseded by ' || p_version where id = v_cur.id;
  end if;
  insert into public.image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url,
    source_checked_on, registered_by) values (p_provider, p_model, p_size, p_quality, p_currency, jsonb_build_object('per_image', p_per_image), p_version,
    p_source_url, p_checked_on, v_uid) returning * into v_new;
  perform private.collab_audit('image_cost.price_register', 'image_price_book', v_new.id::text, jsonb_build_object(
    'per_image', p_per_image, 'currency', p_currency, 'source_url', p_source_url, 'evidence', trim(p_evidence), 'superseded', v_cur.id));
  return jsonb_build_object('ok', true, 'superseded', v_cur.id, 'price', private.imgcost_price_row(v_new));
end $$;

create function private.imgcost_price_retire(p_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := private.collab_require('owner'); b public.image_price_book;
begin
  if p_id is null or length(trim(coalesce(p_reason, ''))) not between 4 and 500 then
    raise exception 'invalid args' using errcode = '22023';
  end if;
  perform private.imgcost_rc();
  select * into b from public.image_price_book where id = p_id for update; -- 진행 중 예약(FOR SHARE) 대기
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  if b.retired_at is not null then
    return jsonb_build_object('ok', false, 'error', 'ALREADY_RETIRED', 'price', private.imgcost_price_row(b));
  end if;
  update public.image_price_book set retired_at = clock_timestamp(), retired_by = v_uid, retire_reason = trim(p_reason)
   where id = p_id returning * into b;
  perform private.collab_audit('image_cost.price_retire', 'image_price_book', b.id::text,
    jsonb_build_object('reason', trim(p_reason), 'price_version', b.price_version));
  return jsonb_build_object('ok', true, 'price', private.imgcost_price_row(b));
end $$;

create function private.imgcost_price_list(p_include_retired boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.collab_require('owner');
  return coalesce((select jsonb_agg(private.imgcost_price_row(b) order by b.provider, b.model_code, b.size, b.quality,
    b.registered_at desc) from public.image_price_book b where coalesce(p_include_retired, false) or b.retired_at is null), '[]');
end $$;

-- 제한된 wrapper(invoker) → owner 검사 helper(devloop_* 구조). price_row 미노출
create function public.owner_image_price_register(p_provider text, p_model text, p_size text, p_quality text, p_currency text,
  p_per_image numeric, p_version text, p_source_url text, p_checked_on date, p_evidence text, p_replace_id uuid default null)
returns jsonb language sql security invoker set search_path = '' as $$ select private.imgcost_price_register(p_provider, p_model,
  p_size, p_quality, p_currency, p_per_image, p_version, p_source_url, p_checked_on, p_evidence, p_replace_id); $$;
create function public.owner_image_price_retire(p_id uuid, p_reason text) returns jsonb
language sql security invoker set search_path = '' as $$ select private.imgcost_price_retire(p_id, p_reason); $$;
create function public.owner_image_price_list(p_include_retired boolean default false) returns jsonb
language sql stable security invoker set search_path = '' as $$ select private.imgcost_price_list(p_include_retired); $$;
do $$ declare f regprocedure; begin
  for f in select oid from pg_proc where proname in ('owner_image_price_register', 'owner_image_price_retire', 'owner_image_price_list',
    'imgcost_price_register', 'imgcost_price_retire', 'imgcost_price_list', 'imgcost_price_row') loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
    if f::text !~ 'price_row\(' then execute format('grant execute on function %s to authenticated', f); end if;
  end loop;
end $$;
