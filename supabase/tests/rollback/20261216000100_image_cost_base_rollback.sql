-- 롤백(운영은 SQL Editor 1회 실행, CI 는 migrations·tests 만 복사하므로 tests/ 아래 둠): 20261216000100_image_cost_base.sql 추가 객체만 삭제. 예약 기록이 있으면 중단. 검증: tests/image_cost_test.sql
begin;
do $$ begin
  if exists (select 1 from public.image_cost_reservations) then raise exception '예약 기록 있음 — 보존 결정 전 롤백 금지'; end if;
end $$;
drop trigger if exists system_settings_imgcost_validate on public.system_settings;
drop table if exists public.image_cost_reservations, public.image_price_book;
drop function if exists private.imgcost_reservation_guard(), private.imgcost_price_immutable(),
  private.imgcost_price_valid(text, jsonb), private.imgcost_validate_settings();
delete from public.setting_history where setting_key = 'image.cost_guard';
delete from public.system_settings where key = 'image.cost_guard';
commit;
