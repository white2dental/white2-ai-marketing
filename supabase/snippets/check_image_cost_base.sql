-- 이미지 비용 가드 분할 1 적용 확인(읽기 전용). 모두 true 여야 한다.
select (select count(*) = 2 from pg_class where relname in ('image_price_book', 'image_cost_reservations') and relrowsecurity)
   and not exists (select 1 from information_schema.role_table_grants where table_name in ('image_price_book', 'image_cost_reservations')
                    and grantee in ('anon', 'authenticated', 'service_role')) as rls_no_grants,
       (select count(*) = 3 from pg_trigger where tgname in
         ('system_settings_imgcost_validate', 'image_price_book_immutable', 'image_cost_reservations_guard')) as triggers,
       exists (select 1 from public.system_settings where key = 'image.cost_guard'
                and (not (value ->> 'enabled')::boolean or version > 1)) as off_or_changed_with_history;
