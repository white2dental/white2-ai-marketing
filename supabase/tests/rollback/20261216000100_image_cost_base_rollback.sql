-- 롤백: 20261216000100_image_cost_base.sql 객체만 삭제. 잠금 후 단가·예약 데이터가 있으면 중단.
begin;
do $$ begin perform private.imgcost_rollback_guard(); end $$;
drop trigger if exists system_settings_imgcost_validate on public.system_settings;
drop table if exists public.image_cost_reservations, public.image_price_book;
drop function if exists private.imgcost_reservation_guard(), private.imgcost_price_immutable(), private.imgcost_rollback_guard(),
  private.imgcost_validate_settings();
delete from public.setting_history where setting_key = 'image.cost_guard';
delete from public.system_settings where key = 'image.cost_guard';
commit;
