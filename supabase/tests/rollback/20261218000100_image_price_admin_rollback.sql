-- 롤백: 20261218000100_image_price_admin 함수만 삭제(데이터 유지)
begin;
drop function if exists public.owner_image_price_register(text, text, text, date, jsonb, uuid),
  public.owner_image_price_retire(uuid, text), public.owner_image_price_list(boolean),
  private.imgprice_register(text, text, text, date, jsonb, uuid),
  private.imgprice_retire(uuid, text), private.imgprice_list(boolean),
  private.imgprice_row(uuid);
do $$ begin raise notice 'image_price_admin rollback applied'; end $$;
commit;
