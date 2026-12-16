-- 이미지 비용 가드 분할 1 적용 확인(읽기 전용). 모두 true.
with t(r, g) as (values (to_regclass('public.image_price_book'), 'image_price_book_immutable'),
  (to_regclass('public.image_cost_reservations'), 'image_cost_reservations_guard'),
  (to_regclass('public.system_settings'), 'system_settings_imgcost_validate'))
select (select count(*) = 2 from pg_class, t where relrowsecurity and oid = r and g like 'image%') rls_on,
  not exists (select from t, unnest('{anon,authenticated,service_role}'::text[]) u
    where g like 'image%' and has_table_privilege(u, r, 'select,insert,update,delete')) no_grants,
  (select count(*) = 3 from pg_trigger, t where tgenabled in ('O', 'A') and tgrelid = r and tgname = g) triggers_on,
  exists (select from public.system_settings where key = 'image.cost_guard'
    and (not (value ->> 'enabled')::boolean or version > 1)) setting_off_or_changed;
