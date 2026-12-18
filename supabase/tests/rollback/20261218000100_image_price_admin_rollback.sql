-- 롤백: 20261218000100_image_price_admin 의 함수만 삭제(단가·감사 데이터는 유지, 시그니처 명시)
begin;
drop function if exists public.owner_image_price_register(text, text, text, text, text, numeric, text, text, date, jsonb, uuid),
  public.owner_image_price_retire(uuid, text), public.owner_image_price_list(boolean),
  private.imgprice_register(text, text, text, text, text, numeric, text, text, date, jsonb, uuid),
  private.imgprice_retire(uuid, text), private.imgprice_list(boolean),
  private.imgprice_row(public.image_price_book), private.imgprice_expected(text);
do $$ begin raise notice 'image_price_admin rollback applied'; end $$;
commit;
