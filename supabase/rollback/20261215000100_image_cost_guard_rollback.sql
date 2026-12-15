-- 롤백: 20261215000100_image_cost_guard.sql — 추가한 객체만 삭제(기존 객체 교체 없음). 한 트랜잭션으로 1회 실행.
-- 로컬 검증: 적용 전 지문(함수·권한·열·트리거·제약·정책·설정) = 롤백 후 지문. 예약 기록이 있으면 중단, 감사 로그는 유지.
begin;

do $$
begin
  if exists (select 1 from public.image_cost_reservations) then
    raise exception '이미지 비용 예약·정산 기록이 있습니다. 기록 보존 결정 전에는 롤백하지 않습니다.';
  end if;
end $$;

drop trigger if exists system_settings_imgcost_validate on public.system_settings;

drop function if exists public.image_cost_get_status();
drop function if exists public.image_cost_register_price(text, text, text, text, text, text, jsonb, text, text, date, text);
drop function if exists public.image_cost_reconcile(uuid, numeric, text);
drop function if exists public.image_cost_set_emergency_stop(boolean, text);
drop function if exists public.svc_image_reserve(text, uuid, text, text, text, text, integer, uuid[], uuid);
drop function if exists public.svc_image_dispatch(uuid, text);
drop function if exists public.svc_image_settle(uuid, text, text, jsonb, text, text);
drop function if exists private.imgcost_get_status();
drop function if exists private.imgcost_register_price(text, text, text, text, text, text, jsonb, text, text, date, text);
drop function if exists private.imgcost_reconcile(uuid, numeric, text);
drop function if exists private.imgcost_set_emergency_stop(boolean, text);

drop table if exists public.image_cost_reservations;
drop table if exists public.image_price_book;

drop function if exists private.imgcost_to_krw(numeric, text, numeric, boolean);
drop function if exists private.imgcost_expire();
drop function if exists private.imgcost_unresolved(uuid, text);
drop function if exists private.imgcost_limit_violation(numeric, numeric, text, uuid);
drop function if exists private.imgcost_spend_krw(timestamptz, text, uuid);
drop function if exists private.imgcost_period_start(text);
drop function if exists private.imgcost_actual_amount(text, jsonb, jsonb);
drop function if exists private.imgcost_max_amount(text, jsonb, integer);
drop function if exists private.imgcost_block_reason();
drop function if exists private.imgcost_cfg();
drop function if exists private.imgcost_price_immutable();
drop function if exists private.imgcost_price_valid(text, jsonb);
drop function if exists private.imgcost_validate_settings();

delete from public.setting_history where setting_key = 'image.cost_guard';
delete from public.system_settings where key = 'image.cost_guard';

commit;
