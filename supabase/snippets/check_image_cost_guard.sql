-- 이미지 비용 가드(20261215000100) 적용 확인 — 읽기 전용. 모든 ok 가 true 여야 한다.
select 'tables + RLS' as item, count(*) = 2 as ok from pg_class
 where relnamespace = 'public'::regnamespace and relname in ('image_price_book', 'image_cost_reservations') and relrowsecurity
union all
select 'no direct table grants', not exists (select 1 from information_schema.role_table_grants
  where table_schema = 'public' and table_name in ('image_price_book', 'image_cost_reservations') and grantee in ('anon', 'authenticated', 'service_role'))
union all
select 'svc_image_* service_role only (3)', count(*) = 3 and bool_and(has_function_privilege('service_role', p.oid, 'execute')
  and not has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'svc\_image\_%'
union all
select 'image_cost_* invoker wrappers (4)', count(*) = 4 and bool_and(not p.prosecdef and not has_function_privilege('anon', p.oid, 'execute'))
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'image\_cost\_%'
union all
select 'setting OFF by default (or changed with history)', exists (select 1 from public.system_settings
  where key = 'image.cost_guard' and (not (value ->> 'enabled')::boolean or version > 1))
union all
select 'validation + immutability triggers', (select count(*) from pg_trigger
  where tgname in ('system_settings_imgcost_validate', 'image_price_book_immutable')) = 2
union all
select 'prices only owner-registered with https source', not exists (select 1 from public.image_price_book where source_url !~ '^https://')
union all
select 'text worker still excludes image types', not private.auto_worker_task_type_ok('image') and not private.auto_worker_task_type_ok('content_studio');
