-- =====================================================================
-- WHITE E AI MARKETING CENTER — Phase 1 security: helpers, RLS, grants
-- Migration: 20261207000200_security_rls.sql
--
-- 접근 모델
--  * anon(비로그인): 어떤 테이블/함수에도 접근 불가
--  * authenticated(로그인): public.admin_users 에 is_active = true 로 등록된
--    계정만 데이터 조회 가능. 등록되지 않은 로그인 계정은 0건만 보게 된다.
--  * 쓰기 권한은 역할(rank) 기반: viewer < editor < admin < owner
--  * service_role(서버 전용): RLS 우회. Netlify Functions / 향후 워커에서만 사용.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 0. 기본 권한 초기화 — 명시적으로 부여한 것만 허용
-- ---------------------------------------------------------------------
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
revoke all on all functions in schema private from public, anon, authenticated;

alter default privileges in schema public revoke all on tables    from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
-- 함수의 PUBLIC EXECUTE 기본 권한은 전역 기본값이므로 스키마 지정 없이 제거해야 한다.
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;

-- ---------------------------------------------------------------------
-- 1. 권한 헬퍼 (private 스키마: Data API 비노출)
-- ---------------------------------------------------------------------
create or replace function private.current_admin_rank()
returns smallint
language sql
stable
security definer
set search_path = ''
as $$
  select r.rank
  from public.admin_users a
  join public.roles r on r.code = a.role
  where a.user_id = (select auth.uid())
    and a.is_active
  limit 1;
$$;

create or replace function private.has_min_role(p_role public.admin_role)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select private.current_admin_rank()) >= (select r.rank from public.roles r where r.code = p_role),
    false
  );
$$;

create or replace function private.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_min_role('viewer');
$$;

revoke all on all functions in schema private from public, anon;

-- RLS 정책 평가 시 authenticated 역할이 헬퍼를 호출할 수 있어야 한다.
grant usage on schema private to authenticated;
grant execute on function private.current_admin_rank() to authenticated;
grant execute on function private.has_min_role(public.admin_role) to authenticated;
grant execute on function private.is_admin() to authenticated;

-- ---------------------------------------------------------------------
-- 2. 감사 로그 기록 헬퍼 + 트리거
-- ---------------------------------------------------------------------
create or replace function private.write_audit(
  p_action text,
  p_entity_table text,
  p_entity_id text,
  p_details jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values (case when v_uid is null then 'system'::public.actor_type else 'user'::public.actor_type end,
          v_uid, p_action, p_entity_table, p_entity_id, coalesce(p_details, '{}'::jsonb));
end;
$$;

create or replace function private.audit_row_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id text;
  v_details jsonb;
begin
  if tg_op = 'DELETE' then
    v_id := coalesce(to_jsonb(old) ->> 'id', to_jsonb(old) ->> 'user_id', to_jsonb(old) ->> 'code', to_jsonb(old) ->> 'key');
    v_details := jsonb_build_object('old', to_jsonb(old));
  elsif tg_op = 'UPDATE' then
    v_id := coalesce(to_jsonb(new) ->> 'id', to_jsonb(new) ->> 'user_id', to_jsonb(new) ->> 'code', to_jsonb(new) ->> 'key');
    v_details := jsonb_build_object('old', to_jsonb(old), 'new', to_jsonb(new));
  else
    v_id := coalesce(to_jsonb(new) ->> 'id', to_jsonb(new) ->> 'user_id', to_jsonb(new) ->> 'code', to_jsonb(new) ->> 'key');
    v_details := jsonb_build_object('new', to_jsonb(new));
  end if;

  perform private.write_audit(lower(tg_table_name || '.' || tg_op), tg_table_name, v_id, v_details);
  return coalesce(new, old);
end;
$$;

create trigger audit_admin_users after insert or update or delete on public.admin_users
  for each row execute function private.audit_row_change();
create trigger audit_ai_platforms after insert or update or delete on public.ai_platforms
  for each row execute function private.audit_row_change();
create trigger audit_ai_models after insert or update or delete on public.ai_models
  for each row execute function private.audit_row_change();
create trigger audit_ai_agents after insert or update or delete on public.ai_agents
  for each row execute function private.audit_row_change();
create trigger audit_approvals after insert or update or delete on public.approvals
  for each row execute function private.audit_row_change();
create trigger audit_integration_connections after insert or update or delete on public.integration_connections
  for each row execute function private.audit_row_change();
create trigger audit_market_sources after insert or update or delete on public.market_sources
  for each row execute function private.audit_row_change();

revoke all on function private.write_audit(text, text, text, jsonb) from public, anon, authenticated;
revoke all on function private.audit_row_change() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. RLS 활성화 (모든 내부 테이블)
-- ---------------------------------------------------------------------
alter table public.roles                   enable row level security;
alter table public.admin_users             enable row level security;
alter table public.projects                enable row level security;
alter table public.ai_platforms            enable row level security;
alter table public.ai_models               enable row level security;
alter table public.ai_agents               enable row level security;
alter table public.work_tasks              enable row level security;
alter table public.task_messages           enable row level security;
alter table public.task_runs               enable row level security;
alter table public.contents                enable row level security;
alter table public.content_versions        enable row level security;
alter table public.content_assets          enable row level security;
alter table public.quality_reviews         enable row level security;
alter table public.approvals               enable row level security;
alter table public.api_usage               enable row level security;
alter table public.market_sources          enable row level security;
alter table public.market_findings         enable row level security;
alter table public.notifications           enable row level security;
alter table public.system_settings         enable row level security;
alter table public.setting_history         enable row level security;
alter table public.integration_connections enable row level security;
alter table public.audit_logs              enable row level security;

-- 참고: security definer 함수는 테이블 소유자 권한으로 실행되어 RLS를 적용받지 않으므로,
-- 다음 마이그레이션의 RPC 함수들은 함수 내부에서 직접 역할을 검사한다.

-- ---------------------------------------------------------------------
-- 4. 정책 + 명시적 권한 부여
-- ---------------------------------------------------------------------

-- roles: 로그인 사용자 읽기 전용
grant select on public.roles to authenticated;
create policy roles_select on public.roles for select to authenticated
  using ((select private.is_admin()));

-- admin_users: 본인 행 또는 관리자 전체 조회. 쓰기는 SQL Editor(소유자) 또는 향후 owner 전용 RPC.
grant select on public.admin_users to authenticated;
create policy admin_users_select on public.admin_users for select to authenticated
  using (user_id = (select auth.uid()) or (select private.has_min_role('admin')));

-- 읽기 전용(브라우저) 테이블: 서버(service_role)만 기록
do $$
declare
  t text;
begin
  foreach t in array array['task_runs', 'api_usage', 'setting_history', 'system_settings'] loop
    execute format('grant select on public.%I to authenticated', t);
    execute format(
      'create policy %I on public.%I for select to authenticated using ((select private.is_admin()))',
      t || '_select', t);
  end loop;
end;
$$;

-- 감사 로그: admin 이상만 조회, 쓰기 불가(append-only, 함수/트리거로만 기록)
grant select on public.audit_logs to authenticated;
create policy audit_logs_select on public.audit_logs for select to authenticated
  using ((select private.has_min_role('admin')));

-- 편집자(editor) 이상 작성/수정 가능한 운영 데이터
do $$
declare
  t text;
begin
  foreach t in array array[
    'projects', 'work_tasks', 'task_messages', 'contents', 'content_versions',
    'content_assets', 'quality_reviews', 'market_sources', 'market_findings'
  ] loop
    execute format('grant select, insert, update on public.%I to authenticated', t);
    execute format(
      'create policy %I on public.%I for select to authenticated using ((select private.is_admin()))',
      t || '_select', t);
    execute format(
      'create policy %I on public.%I for insert to authenticated with check ((select private.has_min_role(''editor'')))',
      t || '_insert', t);
    execute format(
      'create policy %I on public.%I for update to authenticated using ((select private.has_min_role(''editor''))) with check ((select private.has_min_role(''editor'')))',
      t || '_update', t);
  end loop;
end;
$$;

-- 관리자(admin) 이상만 변경 가능한 구성 데이터
do $$
declare
  t text;
begin
  foreach t in array array['ai_platforms', 'ai_models', 'ai_agents', 'integration_connections'] loop
    execute format('grant select, insert, update on public.%I to authenticated', t);
    execute format(
      'create policy %I on public.%I for select to authenticated using ((select private.is_admin()))',
      t || '_select', t);
    execute format(
      'create policy %I on public.%I for insert to authenticated with check ((select private.has_min_role(''admin'')))',
      t || '_insert', t);
    execute format(
      'create policy %I on public.%I for update to authenticated using ((select private.has_min_role(''admin''))) with check ((select private.has_min_role(''admin'')))',
      t || '_update', t);
  end loop;
end;
$$;

-- 승인: 요청 생성은 editor 이상, 결정(update)은 admin 이상
grant select, insert, update on public.approvals to authenticated;
create policy approvals_select on public.approvals for select to authenticated
  using ((select private.is_admin()));
create policy approvals_insert on public.approvals for insert to authenticated
  with check ((select private.has_min_role('editor')) and status = 'pending');
create policy approvals_update on public.approvals for update to authenticated
  using ((select private.has_min_role('admin')))
  with check ((select private.has_min_role('admin')));

-- 알림: 전체 대상(recipient null) 또는 본인 대상만 조회, 읽음 처리(read_at)만 수정 가능
grant select on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;
create policy notifications_select on public.notifications for select to authenticated
  using ((select private.is_admin()) and (recipient_user_id is null or recipient_user_id = (select auth.uid())));
create policy notifications_update on public.notifications for update to authenticated
  using ((select private.is_admin()) and (recipient_user_id is null or recipient_user_id = (select auth.uid())))
  with check ((select private.is_admin()) and (recipient_user_id is null or recipient_user_id = (select auth.uid())));

-- service_role 은 Supabase에서 RLS를 우회한다(BYPASSRLS). 서버 측 워커 전용.
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
