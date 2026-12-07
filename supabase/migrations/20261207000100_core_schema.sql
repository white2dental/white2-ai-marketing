-- =====================================================================
-- WHITE E AI MARKETING CENTER — Phase 1 core schema
-- Migration: 20261207000100_core_schema.sql
--
-- 원칙
--  * 모든 내부 테이블은 public 스키마에 두되, 다음 마이그레이션에서 RLS를 켜고
--    필요한 권한만 authenticated 역할에 명시적으로 부여한다.
--  * 보안 헬퍼 함수는 Data API에 노출되지 않는 private 스키마에 둔다.
--  * 환자 개인정보 / CRM 데이터는 이 단계에서 저장하지 않는다.
--  * 금액은 원화(KRW) 정수 단위와 USD numeric을 함께 저장할 수 있게 한다.
-- =====================================================================

-- gen_random_uuid()는 PostgreSQL 13+ 기본 내장 함수이므로 확장 설치가 필요 없다.

create schema if not exists private;
revoke all on schema private from public;

-- ---------------------------------------------------------------------
-- 공통: updated_at 자동 갱신
-- ---------------------------------------------------------------------
create or replace function private.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- Enum 타입
-- ---------------------------------------------------------------------
create type public.admin_role as enum ('owner', 'admin', 'editor', 'viewer');

create type public.task_status as enum (
  'queued',        -- 대기
  'assigned',      -- 에이전트 배정됨
  'in_progress',   -- 진행
  'review',        -- 검토 중
  'awaiting_approval', -- 관리자 승인 대기
  'on_hold',       -- 보류
  'done',          -- 완료
  'failed',        -- 실패
  'cancelled'      -- 취소
);

create type public.content_status as enum (
  'draft',          -- 기획/초안
  'in_production',  -- 제작 진행
  'in_review',      -- 검수 중
  'completed',      -- 완료
  'on_hold',        -- 보류
  'failed',         -- 실패
  'archived'        -- 보관
);

create type public.run_status as enum ('running', 'succeeded', 'failed', 'cancelled', 'timeout');

create type public.approval_status as enum ('pending', 'approved', 'rejected', 'changes_requested');

create type public.integration_status as enum ('not_connected', 'testing', 'connected', 'disabled', 'error');

create type public.severity_level as enum ('info', 'low', 'medium', 'high', 'critical');

create type public.finding_status as enum ('new', 'reviewing', 'adopted', 'rejected', 'archived');

create type public.actor_type as enum ('user', 'agent', 'system');

-- ---------------------------------------------------------------------
-- 1. 관리자 및 역할
-- ---------------------------------------------------------------------
create table public.roles (
  code        public.admin_role primary key,
  name_ko     text not null,
  rank        smallint not null unique,       -- 높을수록 권한 큼
  description text
);

insert into public.roles (code, name_ko, rank, description) values
  ('owner',  '소유자', 40, '전체 권한. 관리자 승인·역할 변경·모든 설정 변경'),
  ('admin',  '관리자', 30, '운영 설정 변경, 콘텐츠 승인, 알림 관리'),
  ('editor', '편집자', 20, '콘텐츠·작업 등록 및 수정, 검수 의견 작성'),
  ('viewer', '조회자', 10, '읽기 전용');

-- Supabase Auth 사용자 중 "관리자가 승인한" 계정만 이 테이블에 존재한다.
-- 이 테이블에 없거나 is_active = false 인 계정은 내부 데이터에 접근할 수 없다.
create table public.admin_users (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  email        text not null,
  display_name text,
  role         public.admin_role not null default 'viewer' references public.roles (code),
  is_active    boolean not null default true,
  approved_by  uuid references auth.users (id) on delete set null,
  approved_at  timestamptz,
  last_seen_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index admin_users_email_key on public.admin_users (lower(email));
create trigger admin_users_touch before update on public.admin_users
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------
-- 2. 프로젝트
-- ---------------------------------------------------------------------
create table public.projects (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique,             -- 예: 'white2-column', 'sns-2027-q1'
  name        text not null,
  description text,
  status      text not null default 'active' check (status in ('planning', 'active', 'paused', 'closed')),
  owner_id    uuid references auth.users (id) on delete set null,
  starts_on   date,
  ends_on     date,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create trigger projects_touch before update on public.projects
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------
-- 3. AI 플랫폼 및 모델 설정 (AI 에이전트보다 먼저 정의)
-- ---------------------------------------------------------------------
create table public.ai_platforms (
  id                 uuid primary key default gen_random_uuid(),
  code               text not null unique,       -- 'openai', 'anthropic', ...
  name               text not null,
  category           text not null check (category in ('llm', 'image', 'video', 'voice', 'music', 'avatar', 'design', 'analytics', 'other')),
  vendor             text,
  website_url        text,
  integration_status public.integration_status not null default 'not_connected',
  -- 키 자체는 절대 저장하지 않는다. 서버 환경변수 "이름"만 기록한다.
  credential_env_var text,
  notes              text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create trigger ai_platforms_touch before update on public.ai_platforms
  for each row execute function private.touch_updated_at();

create table public.ai_models (
  id            uuid primary key default gen_random_uuid(),
  platform_id   uuid not null references public.ai_platforms (id) on delete cascade,
  model_code    text not null,                   -- 공급사 모델 ID
  display_name  text not null,
  modality      text not null check (modality in ('text', 'image', 'video', 'audio', 'multimodal', 'embedding', 'other')),
  -- 단가 정보 (공급사 공시 기준, 관리자가 갱신). 예: {"unit":"1M_tokens","input_usd":3,"output_usd":15}
  pricing       jsonb not null default '{}'::jsonb,
  is_enabled    boolean not null default false,
  notes         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (platform_id, model_code)
);
create trigger ai_models_touch before update on public.ai_models
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------
-- 4. AI 에이전트
-- ---------------------------------------------------------------------
create table public.ai_agents (
  id               uuid primary key default gen_random_uuid(),
  code             text not null unique,         -- 'gpt-planner', 'claude-reviewer' ...
  name             text not null,
  platform_id      uuid references public.ai_platforms (id) on delete set null,
  default_model_id uuid references public.ai_models (id) on delete set null,
  role_description text,
  capabilities     text[] not null default '{}',
  -- idle: 대기, busy: 작업 중, paused: 일시정지, offline: 미연동/오프라인, error: 오류
  status           text not null default 'offline' check (status in ('idle', 'busy', 'paused', 'offline', 'error')),
  is_enabled       boolean not null default false,
  last_heartbeat_at timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create trigger ai_agents_touch before update on public.ai_agents
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------
-- 5. 공동 작업 큐 및 작업 상태 (GPT ↔ Claude 협업)
-- ---------------------------------------------------------------------
create table public.work_tasks (
  id                 uuid primary key default gen_random_uuid(),
  project_id         uuid references public.projects (id) on delete set null,
  parent_task_id     uuid references public.work_tasks (id) on delete set null,
  title              text not null,
  task_type          text not null,               -- 'plan', 'write', 'review', 'image', 'video', 'research' ...
  status             public.task_status not null default 'queued',
  priority           smallint not null default 3 check (priority between 1 and 5), -- 1 = 최우선
  assigned_agent_id  uuid references public.ai_agents (id) on delete set null,
  requested_by_agent_id uuid references public.ai_agents (id) on delete set null,
  created_by         uuid references auth.users (id) on delete set null,
  input              jsonb not null default '{}'::jsonb,
  output             jsonb,
  content_id         uuid,                         -- FK는 contents 생성 후 추가
  max_attempts       smallint not null default 3,
  attempt_count      smallint not null default 0,
  -- 에이전트 작업 점유(lock). 향후 워커가 사용.
  locked_by_agent_id uuid references public.ai_agents (id) on delete set null,
  locked_at          timestamptz,
  due_at             timestamptz,
  started_at         timestamptz,
  completed_at       timestamptz,
  last_error         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index work_tasks_status_idx on public.work_tasks (status, priority, created_at);
create index work_tasks_agent_idx on public.work_tasks (assigned_agent_id, status);
create index work_tasks_created_idx on public.work_tasks (created_at desc);
create trigger work_tasks_touch before update on public.work_tasks
  for each row execute function private.touch_updated_at();

-- 에이전트 간 지시/결과/피드백 메시지 (관리자가 복사·전달하던 내용을 구조화)
create table public.task_messages (
  id             uuid primary key default gen_random_uuid(),
  task_id        uuid not null references public.work_tasks (id) on delete cascade,
  from_actor     public.actor_type not null,
  from_agent_id  uuid references public.ai_agents (id) on delete set null,
  from_user_id   uuid references auth.users (id) on delete set null,
  to_agent_id    uuid references public.ai_agents (id) on delete set null,
  message_type   text not null check (message_type in ('instruction', 'result', 'feedback', 'question', 'note')),
  body           text not null,
  attachments    jsonb not null default '[]'::jsonb,
  created_at     timestamptz not null default now()
);
create index task_messages_task_idx on public.task_messages (task_id, created_at);

-- ---------------------------------------------------------------------
-- 6. 작업 실행 기록
-- ---------------------------------------------------------------------
create table public.task_runs (
  id             uuid primary key default gen_random_uuid(),
  task_id        uuid references public.work_tasks (id) on delete cascade,
  agent_id       uuid references public.ai_agents (id) on delete set null,
  model_id       uuid references public.ai_models (id) on delete set null,
  attempt_no     smallint not null default 1,
  status         public.run_status not null default 'running',
  started_at     timestamptz not null default now(),
  finished_at    timestamptz,
  duration_ms    integer,
  error_code     text,
  error_message  text,
  log            jsonb not null default '[]'::jsonb,
  created_at     timestamptz not null default now()
);
create index task_runs_started_idx on public.task_runs (started_at desc);
create index task_runs_status_idx on public.task_runs (status, started_at desc);

-- ---------------------------------------------------------------------
-- 7. 콘텐츠 및 버전
-- ---------------------------------------------------------------------
create table public.contents (
  id                 uuid primary key default gen_random_uuid(),
  project_id         uuid references public.projects (id) on delete set null,
  content_type       text not null check (content_type in (
                       'column', 'card_news', 'image', 'short_video', 'long_video',
                       'blog', 'sns_post', 'ad_creative', 'character', 'other')),
  title              text not null,
  status             public.content_status not null default 'draft',
  target_channels    text[] not null default '{}',     -- 'instagram', 'youtube', 'naver_blog' ...
  -- 외부 시스템 출처 (예: 기존 전문칼럼 프로젝트). Phase 1에서는 인터페이스만 존재.
  source_system      text not null default 'internal' check (source_system in ('internal', 'white2-column', 'manual_import')),
  external_ref       text,
  current_version_id uuid,                              -- FK는 아래에서 추가
  created_by         uuid references auth.users (id) on delete set null,
  completed_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (source_system, external_ref)
);
create index contents_created_idx on public.contents (created_at desc);
create index contents_status_idx on public.contents (status);
create index contents_type_idx on public.contents (content_type, created_at desc);
create trigger contents_touch before update on public.contents
  for each row execute function private.touch_updated_at();

create table public.content_versions (
  id             uuid primary key default gen_random_uuid(),
  content_id     uuid not null references public.contents (id) on delete cascade,
  version_no     integer not null,
  body           jsonb not null default '{}'::jsonb,     -- 본문/스크립트/프롬프트 등 구조화 데이터
  change_note    text,
  created_by_actor public.actor_type not null default 'user',
  created_by_user  uuid references auth.users (id) on delete set null,
  created_by_agent uuid references public.ai_agents (id) on delete set null,
  task_id        uuid references public.work_tasks (id) on delete set null,
  created_at     timestamptz not null default now(),
  unique (content_id, version_no)
);

alter table public.contents
  add constraint contents_current_version_fk
  foreign key (current_version_id) references public.content_versions (id) on delete set null;

alter table public.work_tasks
  add constraint work_tasks_content_fk
  foreign key (content_id) references public.contents (id) on delete set null;

-- ---------------------------------------------------------------------
-- 8. 콘텐츠 제작 결과물 (이미지, 영상, 음성, 자막 등 파일)
-- ---------------------------------------------------------------------
create table public.content_assets (
  id            uuid primary key default gen_random_uuid(),
  content_id    uuid not null references public.contents (id) on delete cascade,
  version_id    uuid references public.content_versions (id) on delete set null,
  asset_type    text not null check (asset_type in ('image', 'video', 'audio', 'subtitle', 'document', 'thumbnail', 'model_3d', 'other')),
  storage_path  text,                 -- Supabase Storage 경로(비공개 버킷 권장)
  external_url  text,
  mime_type     text,
  file_size     bigint,
  width         integer,
  height        integer,
  duration_ms   integer,
  platform_id   uuid references public.ai_platforms (id) on delete set null,
  model_id      uuid references public.ai_models (id) on delete set null,
  task_run_id   uuid references public.task_runs (id) on delete set null,
  generation_meta jsonb not null default '{}'::jsonb,   -- 프롬프트, 시드, 파라미터
  created_at    timestamptz not null default now()
);
create index content_assets_content_idx on public.content_assets (content_id);

-- ---------------------------------------------------------------------
-- 9. 품질 검수 기록
-- ---------------------------------------------------------------------
create table public.quality_reviews (
  id               uuid primary key default gen_random_uuid(),
  content_id       uuid not null references public.contents (id) on delete cascade,
  version_id       uuid references public.content_versions (id) on delete set null,
  asset_id         uuid references public.content_assets (id) on delete set null,
  reviewer_type    public.actor_type not null,
  reviewer_user_id uuid references auth.users (id) on delete set null,
  reviewer_agent_id uuid references public.ai_agents (id) on delete set null,
  platform_id      uuid references public.ai_platforms (id) on delete set null, -- 결과물을 만든 플랫폼
  total_score      numeric(5,2) check (total_score between 0 and 100),
  passed           boolean,
  criteria_scores  jsonb not null default '{}'::jsonb,   -- {"medical_accuracy":90,"brand_tone":85,...}
  issues           jsonb not null default '[]'::jsonb,
  comment          text,
  reviewed_at      timestamptz not null default now()
);
create index quality_reviews_reviewed_idx on public.quality_reviews (reviewed_at desc);

-- ---------------------------------------------------------------------
-- 10. 관리자 승인 및 평가
-- ---------------------------------------------------------------------
create table public.approvals (
  id            uuid primary key default gen_random_uuid(),
  content_id    uuid not null references public.contents (id) on delete cascade,
  version_id    uuid references public.content_versions (id) on delete set null,
  task_id       uuid references public.work_tasks (id) on delete set null,
  status        public.approval_status not null default 'pending',
  requested_by_actor public.actor_type not null default 'system',
  requested_at  timestamptz not null default now(),
  decided_by    uuid references auth.users (id) on delete set null,
  decided_at    timestamptz,
  rating        smallint check (rating between 1 and 5),
  comment       text
);
create index approvals_status_idx on public.approvals (status, requested_at desc);

-- ---------------------------------------------------------------------
-- 11. API 비용 및 사용량
-- ---------------------------------------------------------------------
create table public.api_usage (
  id             uuid primary key default gen_random_uuid(),
  occurred_at    timestamptz not null default now(),
  platform_id    uuid not null references public.ai_platforms (id) on delete restrict,
  model_id       uuid references public.ai_models (id) on delete set null,
  agent_id       uuid references public.ai_agents (id) on delete set null,
  task_run_id    uuid references public.task_runs (id) on delete set null,
  request_count  integer not null default 1,
  input_units    numeric not null default 0,      -- 토큰/초/장 등
  output_units   numeric not null default 0,
  unit           text not null default 'tokens',
  cost_usd       numeric(12,6) not null default 0,
  cost_krw       numeric(14,2) not null default 0,
  is_estimated   boolean not null default true,    -- 공급사 청구서와 대사 전에는 추정치
  meta           jsonb not null default '{}'::jsonb
);
create index api_usage_occurred_idx on public.api_usage (occurred_at desc);
create index api_usage_platform_idx on public.api_usage (platform_id, occurred_at desc);

-- ---------------------------------------------------------------------
-- 12. 시장 모니터링 출처 및 발견 사항
-- ---------------------------------------------------------------------
create table public.market_sources (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  source_type     text not null check (source_type in (
                    'competitor_dental', 'ad_agency', 'other_industry', 'ai_technology',
                    'platform_trend', 'media', 'other')),
  region          text not null default 'domestic' check (region in ('domestic', 'overseas')),
  url             text,
  channels        text[] not null default '{}',
  monitoring_enabled boolean not null default false,
  check_frequency text not null default 'weekly' check (check_frequency in ('daily', 'weekly', 'monthly', 'manual')),
  last_checked_at timestamptz,
  notes           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create trigger market_sources_touch before update on public.market_sources
  for each row execute function private.touch_updated_at();

create table public.market_findings (
  id                  uuid primary key default gen_random_uuid(),
  source_id           uuid references public.market_sources (id) on delete set null,
  title               text not null,
  url                 text,                      -- 출처 원문 링크 (필수 기록 권장)
  category            text not null check (category in (
                        'content_format', 'creative', 'ad_strategy', 'seo_geo', 'ai_tool',
                        'video_technique', 'branding', 'other')),
  summary             text,
  analysis            text,                      -- 기획·제작 원리 분석 (복제 금지)
  applicability_score smallint check (applicability_score between 0 and 100),
  estimated_cost_krw  numeric(14,0),
  importance          public.severity_level not null default 'medium',
  status              public.finding_status not null default 'new',
  discovered_by_actor public.actor_type not null default 'user',
  discovered_by_agent uuid references public.ai_agents (id) on delete set null,
  discovered_at       timestamptz not null default now(),
  reviewed_by         uuid references auth.users (id) on delete set null,
  reviewed_at         timestamptz
);
create index market_findings_discovered_idx on public.market_findings (discovered_at desc);

-- ---------------------------------------------------------------------
-- 13. 알림
-- ---------------------------------------------------------------------
create table public.notifications (
  id                uuid primary key default gen_random_uuid(),
  severity          public.severity_level not null default 'info',
  category          text not null,               -- 'quality', 'cost', 'market', 'task', 'system' ...
  title             text not null,
  body              text,
  link_path         text,                         -- 앱 내부 경로 (예: /market-radar)
  related_table     text,
  related_id        uuid,
  recipient_user_id uuid references auth.users (id) on delete cascade,  -- null = 전체 관리자
  read_at           timestamptz,
  delivered_channels text[] not null default '{}', -- 향후 이메일/메신저 발송 기록
  created_at        timestamptz not null default now()
);
create index notifications_created_idx on public.notifications (created_at desc);

-- ---------------------------------------------------------------------
-- 14. 운영 설정 / 설정 변경 이력
-- ---------------------------------------------------------------------
create table public.system_settings (
  key             text primary key,               -- 'content.monthly_targets'
  category        text not null check (category in (
                    'content', 'platform', 'quality', 'budget', 'generation',
                    'monitoring', 'notification', 'automation', 'general')),
  label_ko        text not null,
  description     text,
  value           jsonb not null,
  value_schema    jsonb not null default '{}'::jsonb,  -- 향후 UI 폼 생성을 위한 간단한 스키마
  -- 이 설정을 실제로 읽어 동작하는 자동화가 연결되어 있는가? (false = 미연동)
  is_integrated   boolean not null default false,
  integration_note text,
  min_role        public.admin_role not null default 'admin',  -- 변경에 필요한 최소 역할
  version         integer not null default 1,
  updated_by      uuid references auth.users (id) on delete set null,
  updated_at      timestamptz not null default now(),
  created_at      timestamptz not null default now()
);

create table public.setting_history (
  id            bigint generated always as identity primary key,
  setting_key   text not null references public.system_settings (key) on delete cascade,
  version       integer not null,                -- 이 변경으로 생성된 버전
  old_value     jsonb,
  new_value     jsonb not null,
  change_type   text not null check (change_type in ('create', 'update', 'restore')),
  restored_from_version integer,
  change_reason text,
  changed_by    uuid references auth.users (id) on delete set null,
  changed_at    timestamptz not null default now(),
  unique (setting_key, version)
);

-- ---------------------------------------------------------------------
-- 15. 외부 시스템 연동 (예: 기존 전문칼럼 프로젝트) — 인터페이스 정의만
-- ---------------------------------------------------------------------
create table public.integration_connections (
  code            text primary key,               -- 'white2-column'
  name            text not null,
  kind            text not null check (kind in ('read_only_import', 'webhook', 'api', 'manual')),
  status          public.integration_status not null default 'not_connected',
  description     text,
  -- 비밀값 금지. 엔드포인트 이름/필드 매핑 등 공개 가능한 설정만.
  config          jsonb not null default '{}'::jsonb,
  last_sync_at    timestamptz,
  last_sync_result text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create trigger integration_connections_touch before update on public.integration_connections
  for each row execute function private.touch_updated_at();

-- ---------------------------------------------------------------------
-- 16. 감사 로그 (append-only)
-- ---------------------------------------------------------------------
create table public.audit_logs (
  id            bigint generated always as identity primary key,
  occurred_at   timestamptz not null default now(),
  actor_type    public.actor_type not null,
  actor_user_id uuid references auth.users (id) on delete set null,
  actor_agent_id uuid references public.ai_agents (id) on delete set null,
  action        text not null,                    -- 'setting.update', 'approval.decide', 'auth.login' ...
  entity_table  text,
  entity_id     text,
  details       jsonb not null default '{}'::jsonb
);
create index audit_logs_occurred_idx on public.audit_logs (occurred_at desc);
