-- 분할 2A 롤백(함수만). 분할 1 롤백보다 먼저
begin;
drop function if exists public.svc_image_reserve(text, uuid, text, text, text, text, integer),
  public.svc_image_dispatch(uuid, text), public.svc_image_settle(uuid, text, text, integer, text),
  private.imgcost_expire(), private.imgcost_quote(jsonb, public.image_price_book, integer),
  private.imgcost_deny(jsonb, numeric, numeric), private.imgcost_state(public.image_cost_reservations, boolean, text);
commit;
