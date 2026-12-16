-- 이미지 비용 가드 분할 1 적용 확인(읽기 전용). 모두 true 여야 한다.
select (select count(*) = 2 from pg_class where relrowsecurity
          and oid in (to_regclass('public.image_price_book'), to_regclass('public.image_cost_reservations'))) as rls_on,
       not exists (select 1 from information_schema.role_table_grants where table_schema = 'public'
         and table_name in ('image_price_book', 'image_cost_reservations') and grantee in ('anon', 'authenticated', 'service_role')) as no_grants,
       (select count(*) = 3 from pg_trigger where tgenabled in ('O', 'A') and (tgrelid, tgname) in (
         (to_regclass('public.system_settings'), 'system_settings_imgcost_validate'),
         (to_regclass('public.image_price_book'), 'image_price_book_immutable'),
         (to_regclass('public.image_cost_reservations'), 'image_cost_reservations_guard'))) as triggers_on,
       exists (select 1 from public.system_settings where key = 'image.cost_guard'
         and (not (value ->> 'enabled')::boolean or version > 1)) as setting_off_or_changed;
