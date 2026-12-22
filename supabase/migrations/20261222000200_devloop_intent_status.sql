-- 승인 의사 위임 조회(admin). 1단계 20261222000100 이후
create function private.devintent_status() returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.collab_require('admin');
  return jsonb_build_object(
    'expires_at', (select expires_at from private.devintent_grants where revoked_at is null and expires_at > now()),
    'records', coalesce((select jsonb_agg(x) from (select occurred_at, entity_id, details
      from public.audit_logs where action = 'devintent.record' order by id desc limit 10) x), '[]'));
end $$;
create function public.devintent_status() returns jsonb language sql security invoker
set search_path = '' as $$ select private.devintent_status() $$;
revoke all on function public.devintent_status, private.devintent_status from public, anon, authenticated, service_role;
grant execute on function public.devintent_status, private.devintent_status to authenticated;
