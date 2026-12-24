-- YouTube OAuth state 저장소(20261224000100). 가상 해시만
\set ON_ERROR_STOP 1
do $$ declare r text; f text; begin
  foreach r in array array['anon', 'authenticated'] loop
    foreach f in array array['public.svc_youtube_oauth_state_issue(text)', 'public.svc_youtube_oauth_state_consume(text)'] loop
      if has_function_privilege(r, f, 'execute') then raise exception 'FAIL % can execute %', r, f; end if;
    end loop;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(r, 'private.youtube_oauth_states', 'select,insert,update,delete') then raise exception 'FAIL % table access', r; end if;
  end loop;
  if not (select relrowsecurity from pg_class where oid = 'private.youtube_oauth_states'::regclass) then raise exception 'FAIL rls off'; end if;
end $$;
set role service_role;
do $$ declare h text := repeat('a', 64); begin
  if public.svc_youtube_oauth_state_consume(h) then raise exception 'FAIL unissued consumed'; end if;
  if not public.svc_youtube_oauth_state_issue(h) then raise exception 'FAIL issue'; end if;
  begin perform public.svc_youtube_oauth_state_issue(h); raise exception 'FAIL duplicate issue';
  exception when unique_violation then null; end;
  begin perform public.svc_youtube_oauth_state_issue('raw-state'); raise exception 'FAIL raw state stored';
  exception when check_violation then null; end;
  if not public.svc_youtube_oauth_state_consume(h) then raise exception 'FAIL first consume'; end if;
  if public.svc_youtube_oauth_state_consume(h) then raise exception 'FAIL reused'; end if;
  if public.svc_youtube_oauth_state_consume(null) is not false then raise exception 'FAIL null'; end if;
end $$;
reset role;
insert into private.youtube_oauth_states values (repeat('b', 64), now() - interval '1 second'), (repeat('c', 64), now() - interval '1 second');
do $$ begin
  if public.svc_youtube_oauth_state_consume(repeat('b', 64)) then raise exception 'FAIL expired consumed'; end if;
  perform public.svc_youtube_oauth_state_issue(repeat('d', 64));
  if (select array_agg(state_hash) from private.youtube_oauth_states) <> array[repeat('d', 64)] then raise exception 'FAIL expired not purged'; end if;
  if (select expires_at from private.youtube_oauth_states) <> now() + interval '10 minutes' then raise exception 'FAIL ttl'; end if;
  delete from private.youtube_oauth_states;
  raise notice 'youtube_oauth_state PASSED';
end $$;
