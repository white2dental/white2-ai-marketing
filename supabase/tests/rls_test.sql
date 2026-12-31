-- RLS / 권한 검증 테스트 (로컬 PostgreSQL + local_supabase_stub.sql 전용)
-- 실패 시 예외가 발생하며 psql -v ON_ERROR_STOP=1 로 실행합니다.
\set ON_ERROR_STOP 1

-- 테스트 사용자 생성 (postgres 권한)
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-000000000001', 'owner@test.local'),
  ('00000000-0000-0000-0000-000000000002', 'viewer@test.local'),
  ('00000000-0000-0000-0000-000000000003', 'stranger@test.local'),
  ('00000000-0000-0000-0000-000000000004', 'editor@test.local'),
  ('00000000-0000-0000-0000-000000000005', 'disabled@test.local');
insert into public.admin_users (user_id, email, role, is_active) values
  ('00000000-0000-0000-0000-000000000001', 'owner@test.local', 'owner', true),
  ('00000000-0000-0000-0000-000000000002', 'viewer@test.local', 'viewer', true),
  ('00000000-0000-0000-0000-000000000004', 'editor@test.local', 'editor', true),
  ('00000000-0000-0000-0000-000000000005', 'disabled@test.local', 'admin', false);

-- 1) anon: 모든 테이블/함수 접근 거부
set role anon;
do $$ begin
  begin perform 1 from public.system_settings; raise exception 'FAIL anon read settings';
  exception when insufficient_privilege then raise notice 'ok: anon blocked (table)'; end;
  begin perform public.get_dashboard_overview(now() - interval '7 days', now(), 'day'); raise exception 'FAIL anon rpc';
  exception when insufficient_privilege then raise notice 'ok: anon blocked (rpc)'; end;
end $$;
reset role;

-- 2) 승인되지 않은 로그인 사용자: 0건, RPC 거부
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  if (select count(*) from public.system_settings) <> 0 then raise exception 'FAIL stranger sees settings'; end if;
  if (select count(*) from public.ai_platforms) <> 0 then raise exception 'FAIL stranger sees platforms'; end if;
  if public.get_my_admin_profile() is not null then raise exception 'FAIL stranger has profile'; end if;
  begin perform public.get_dashboard_overview(now() - interval '7 days', now(), 'day'); raise exception 'FAIL stranger rpc';
  exception when insufficient_privilege then raise notice 'ok: stranger blocked (rpc)'; end;
  begin insert into public.contents (content_type, title) values ('column', 'x'); raise exception 'FAIL stranger insert';
  exception when insufficient_privilege then raise notice 'ok: stranger insert blocked'; end;
  raise notice 'ok: stranger sees 0 rows';
end $$;

-- 3) 비활성 관리자: 차단
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000005', false);
do $$ begin
  if (select count(*) from public.system_settings) <> 0 then raise exception 'FAIL disabled sees settings'; end if;
  if (public.get_my_admin_profile() ->> 'is_active')::boolean then raise exception 'FAIL disabled active'; end if;
  raise notice 'ok: disabled admin blocked';
end $$;

-- 4) viewer: 조회 가능, 쓰기/설정 변경 불가, 감사로그 조회 불가
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ begin
  -- 설정 14개 (Phase 2-C: automation.schedule, 개발 자동화: automation.devloop, 단톡방: automation.ai_room·room_production·ai_room_work 추가)
  if (select count(*) from public.system_settings) <> 18 then raise exception 'FAIL viewer settings count'; end if;
  perform public.get_dashboard_overview(now() - interval '30 days', now(), 'week');
  if (select count(*) from public.audit_logs) <> 0 then raise exception 'FAIL viewer sees audit'; end if;
  if (select count(*) from public.admin_users) <> 1 then raise exception 'FAIL viewer sees other admins'; end if;
  begin insert into public.contents (content_type, title) values ('column', 'x'); raise exception 'FAIL viewer insert';
  exception when insufficient_privilege then raise notice 'ok: viewer insert blocked'; end;
  begin perform public.update_setting('generation.limits', '{"max_retries":1}'::jsonb, 1, 't'); raise exception 'FAIL viewer setting';
  exception when insufficient_privilege then raise notice 'ok: viewer setting blocked'; end;
  begin update public.system_settings set value = '{}'::jsonb; raise exception 'FAIL viewer direct update';
  exception when insufficient_privilege then raise notice 'ok: viewer direct update blocked'; end;
  begin delete from public.audit_logs; raise exception 'FAIL viewer delete audit';
  exception when insufficient_privilege then raise notice 'ok: audit delete blocked'; end;
  raise notice 'ok: viewer read-only';
end $$;

-- 5) editor: 운영 데이터 작성 가능, admin 설정 변경 불가, 플랫폼 변경 불가
--    Phase 3-A: 콘텐츠·버전·자산·검수는 감사 로그·승인 게이트가 있는 studio_* 함수로만 (직접 쓰기 회수)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$ begin
  begin insert into public.contents (content_type, title, status) values ('card_news', '테스트', 'completed');
    raise exception 'FAIL editor direct contents insert';
  exception when insufficient_privilege then raise notice 'ok: direct contents insert blocked (3-A)'; end;
  begin insert into public.quality_reviews (content_id, reviewer_type, passed) values (gen_random_uuid(), 'user', true);
    raise exception 'FAIL editor direct review insert';
  exception when insufficient_privilege then raise notice 'ok: direct review insert blocked (3-A)'; end;
  -- 감사 트리거가 걸린 테이블에도 editor 쓰기가 정상 동작해야 함
  insert into public.market_sources (name, source_type) values ('테스트 출처', 'competitor_dental');
  -- Phase 2-A: 승인 요청·결정은 감사 로그가 남는 함수로만 (직접 쓰기 권한 회수)
  begin insert into public.approvals (content_id) select id from public.contents limit 1; raise exception 'FAIL editor direct approval insert';
  exception when insufficient_privilege then raise notice 'ok: direct approval insert blocked'; end;
  begin perform public.update_setting('generation.limits', '{"max_retries":1}'::jsonb, 1, 't'); raise exception 'FAIL editor setting';
  exception when insufficient_privilege then raise notice 'ok: editor admin-setting blocked'; end;
  update public.ai_platforms set notes = 'x';
  if found then raise exception 'FAIL editor updated platform'; end if;
  raise notice 'ok: editor scope';
end $$;

-- 6) owner: 설정 변경, 버전 충돌, 복원, 이력/감사 기록
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare r public.system_settings;
begin
  r := public.update_setting('budget.monthly_krw', '{"total":500000,"by_platform":{"openai":300000,"anthropic":200000},"alert_threshold_pct":80,"hard_stop_on_exceed":true}'::jsonb, 1, '예산 설정');
  if r.version <> 2 then raise exception 'FAIL version %', r.version; end if;
  begin perform public.update_setting('budget.monthly_krw', '{"total":1}'::jsonb, 1, 'stale'); raise exception 'FAIL no conflict';
  exception when serialization_failure then raise notice 'ok: version conflict detected'; end;
  begin perform public.update_setting('budget.monthly_krw', '[1]'::jsonb, 2, 'bad'); raise exception 'FAIL type';
  exception when invalid_parameter_value then raise notice 'ok: type mismatch rejected'; end;
  r := public.restore_setting('budget.monthly_krw', 1, 2, '되돌리기');
  if r.version <> 3 or (r.value ->> 'total')::int <> 0 then raise exception 'FAIL restore'; end if;
  if (select count(*) from public.setting_history where setting_key = 'budget.monthly_krw') <> 3 then raise exception 'FAIL history'; end if;
  if (select count(*) from public.audit_logs where action like 'setting.%') <> 2 then raise exception 'FAIL audit'; end if;
  raise notice 'ok: owner setting update/restore/history/audit';
end $$;

-- 7) 대시보드 결과 구조 및 기간 검증
do $$
declare j jsonb;
begin
  j := public.get_dashboard_overview('2026-11-01T00:00:00+09', '2026-12-08T00:00:00+09', 'week');
  if jsonb_array_length(j -> 'content_trend') < 5 then raise exception 'FAIL trend buckets'; end if;
  if (j -> 'content_totals' ->> 'total')::int < 0 then raise exception 'FAIL totals'; end if;
  if jsonb_array_length(j -> 'usage_by_platform') <> 3 then raise exception 'FAIL platforms'; end if;
  if jsonb_array_length(j -> 'agents') <> 3 then raise exception 'FAIL agents'; end if;
  j := public.get_dashboard_overview('2026-01-01T00:00:00+09', '2026-12-08T00:00:00+09', 'month');
  if jsonb_array_length(j -> 'content_trend') <> 12 then raise exception 'FAIL month buckets %', jsonb_array_length(j -> 'content_trend'); end if;
  begin perform public.get_dashboard_overview(now(), now() - interval '1 day', 'day'); raise exception 'FAIL period';
  exception when invalid_parameter_value then raise notice 'ok: invalid period rejected'; end;
  begin perform public.get_dashboard_overview(now() - interval '1 day', now(), 'year'); raise exception 'FAIL bucket';
  exception when invalid_parameter_value then raise notice 'ok: invalid bucket rejected'; end;
  raise notice 'ok: dashboard overview';
end $$;
reset role;

-- 8) 모든 public 테이블에 RLS가 켜져 있고, anon 에 부여된 권한이 없어야 함
do $$
declare v text;
begin
  select string_agg(c.relname, ', ') into v
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
  if v is not null then raise exception 'FAIL tables without RLS: %', v; end if;

  select string_agg(table_name || ':' || privilege_type, ', ') into v
  from information_schema.role_table_grants
  where grantee = 'anon' and table_schema = 'public';
  if v is not null then raise exception 'FAIL anon table grants: %', v; end if;

  select string_agg(p.proname, ', ') into v
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'private') and has_function_privilege('anon', p.oid, 'execute');
  if v is not null then raise exception 'FAIL anon can execute: %', v; end if;
  raise notice 'ok: RLS on all tables, no anon grants';
end $$;

select 'ALL RLS TESTS PASSED' as result;
