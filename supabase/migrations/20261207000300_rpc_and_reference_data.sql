-- =====================================================================
-- WHITE E AI MARKETING CENTER — Phase 1 RPC functions & reference data
-- Migration: 20261207000300_rpc_and_reference_data.sql
--
--  * get_my_admin_profile : 로그인 사용자의 관리자 승인 상태 확인
--  * get_dashboard_overview: 종합 대시보드 집계 (RLS 적용, security invoker)
--  * update_setting / restore_setting: 운영 설정 변경 + 이력 + 감사 로그
--  * 기준 데이터: 역할(이전 마이그레이션), 운영 설정 기본값, AI 플랫폼/에이전트 "미연동" 등록
--    ※ 운영 실적(콘텐츠/비용/검수 등) 테스트 데이터는 절대 넣지 않는다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. 내 관리자 프로필
-- ---------------------------------------------------------------------
create or replace function public.get_my_admin_profile()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'user_id', a.user_id,
    'email', a.email,
    'display_name', a.display_name,
    'role', a.role,
    'role_name_ko', r.name_ko,
    'role_rank', r.rank,
    'is_active', a.is_active
  )
  from public.admin_users a
  join public.roles r on r.code = a.role
  where a.user_id = (select auth.uid());
$$;

grant execute on function public.get_my_admin_profile() to authenticated;

-- ---------------------------------------------------------------------
-- 2. 종합 대시보드 집계
--    p_from / p_to : 조회 기간 (timestamptz, [from, to) 반개구간)
--    p_bucket      : 'day' | 'week' | 'month'  (Asia/Seoul 기준)
-- ---------------------------------------------------------------------
create or replace function public.get_dashboard_overview(
  p_from timestamptz,
  p_to timestamptz,
  p_bucket text default 'day'
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_tz constant text := 'Asia/Seoul';
  v_step interval;
  v_result jsonb;
begin
  if not (select private.is_admin()) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  if p_bucket not in ('day', 'week', 'month') then
    raise exception 'invalid bucket: %', p_bucket using errcode = '22023';
  end if;

  if p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid period' using errcode = '22023';
  end if;

  if p_to - p_from > interval '400 days' then
    raise exception 'period too long (max 400 days)' using errcode = '22023';
  end if;

  v_step := ('1 ' || p_bucket)::interval;

  with
  buckets as (
    select gs as bucket_start
    from generate_series(
      date_trunc(p_bucket, p_from at time zone v_tz),
      date_trunc(p_bucket, (p_to - interval '1 microsecond') at time zone v_tz),
      v_step
    ) gs
  ),
  c as (
    select * from public.contents
    where created_at >= p_from and created_at < p_to
  ),
  qr as (
    select * from public.quality_reviews
    where reviewed_at >= p_from and reviewed_at < p_to
  ),
  au as (
    select * from public.api_usage
    where occurred_at >= p_from and occurred_at < p_to
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to, 'bucket', p_bucket, 'timezone', v_tz),

    'content_totals', (
      select jsonb_build_object(
        'total',          count(*),
        'draft',          count(*) filter (where status = 'draft'),
        'in_production',  count(*) filter (where status = 'in_production'),
        'in_review',      count(*) filter (where status = 'in_review'),
        'completed',      count(*) filter (where status = 'completed'),
        'on_hold',        count(*) filter (where status = 'on_hold'),
        'failed',         count(*) filter (where status = 'failed'),
        'archived',       count(*) filter (where status = 'archived')
      ) from c
    ),

    'content_trend', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'bucket', to_char(b.bucket_start, 'YYYY-MM-DD'),
        'created', coalesce(x.created, 0),
        'completed', coalesce(x.completed, 0)
      ) order by b.bucket_start), '[]'::jsonb)
      from buckets b
      left join (
        select date_trunc(p_bucket, created_at at time zone v_tz) as bucket_start,
               count(*) as created,
               count(*) filter (where status = 'completed') as completed
        from c group by 1
      ) x using (bucket_start)
    ),

    'content_by_type', (
      select coalesce(jsonb_agg(jsonb_build_object('content_type', content_type, 'count', n) order by n desc), '[]'::jsonb)
      from (select content_type, count(*) as n from c group by content_type) t
    ),

    'usage_by_platform', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'platform_code', p.code,
        'platform_name', p.name,
        'integration_status', p.integration_status,
        'requests', coalesce(u.requests, 0),
        'cost_krw', coalesce(u.cost_krw, 0),
        'cost_usd', coalesce(u.cost_usd, 0)
      ) order by coalesce(u.cost_krw, 0) desc, p.name), '[]'::jsonb)
      from public.ai_platforms p
      left join (
        select platform_id,
               sum(request_count) as requests,
               sum(cost_krw) as cost_krw,
               sum(cost_usd) as cost_usd
        from au group by platform_id
      ) u on u.platform_id = p.id
    ),

    'cost_total_krw', (select coalesce(sum(cost_krw), 0) from au),

    'quality_trend', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'bucket', to_char(b.bucket_start, 'YYYY-MM-DD'),
        'avg_score', x.avg_score,
        'reviews', coalesce(x.reviews, 0)
      ) order by b.bucket_start), '[]'::jsonb)
      from buckets b
      left join (
        select date_trunc(p_bucket, reviewed_at at time zone v_tz) as bucket_start,
               round(avg(total_score), 1) as avg_score,
               count(*) as reviews
        from qr group by 1
      ) x using (bucket_start)
    ),

    'quality_by_platform', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'platform_name', coalesce(p.name, '미지정'),
        'reviews', t.reviews,
        'passed', t.passed,
        'pass_rate', case when t.decided > 0 then round(100.0 * t.passed / t.decided, 1) end
      ) order by t.reviews desc), '[]'::jsonb)
      from (
        select platform_id,
               count(*) as reviews,
               count(*) filter (where passed) as passed,
               count(*) filter (where passed is not null) as decided
        from qr group by platform_id
      ) t
      left join public.ai_platforms p on p.id = t.platform_id
    ),

    'quality_summary', (
      select jsonb_build_object(
        'reviews', count(*),
        'avg_score', round(avg(total_score), 1),
        'pass_rate', case when count(*) filter (where passed is not null) > 0
                          then round(100.0 * count(*) filter (where passed) / count(*) filter (where passed is not null), 1) end
      ) from qr
    ),

    -- 현재 시점 기준 (기간 무관)
    'pending_approvals', (select count(*) from public.approvals where status = 'pending'),

    'task_status', (
      select jsonb_build_object(
        'queued',            count(*) filter (where status in ('queued', 'assigned')),
        'in_progress',       count(*) filter (where status in ('in_progress', 'review')),
        'awaiting_approval', count(*) filter (where status = 'awaiting_approval'),
        'on_hold',           count(*) filter (where status = 'on_hold'),
        'failed_in_period',  count(*) filter (where status = 'failed' and updated_at >= p_from and updated_at < p_to),
        'done_in_period',    count(*) filter (where status = 'done' and completed_at >= p_from and completed_at < p_to)
      ) from public.work_tasks
    ),

    'agents', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'code', a.code,
        'name', a.name,
        'platform_name', p.name,
        'status', a.status,
        'is_enabled', a.is_enabled,
        'active_tasks', (select count(*) from public.work_tasks w
                          where w.assigned_agent_id = a.id
                            and w.status in ('assigned', 'in_progress', 'review')),
        'last_heartbeat_at', a.last_heartbeat_at
      ) order by a.name), '[]'::jsonb)
      from public.ai_agents a
      left join public.ai_platforms p on p.id = a.platform_id
    ),

    'recent_runs', (
      select coalesce(jsonb_agg(r order by r.started_at desc), '[]'::jsonb)
      from (
        select tr.id, tr.status, tr.started_at, tr.finished_at, tr.duration_ms,
               tr.error_code, tr.error_message,
               wt.title as task_title, ag.name as agent_name
        from public.task_runs tr
        left join public.work_tasks wt on wt.id = tr.task_id
        left join public.ai_agents ag on ag.id = tr.agent_id
        where tr.started_at >= p_from and tr.started_at < p_to
        order by tr.started_at desc
        limit 15
      ) r
    ),

    'run_summary', (
      select jsonb_build_object(
        'total', count(*),
        'succeeded', count(*) filter (where status = 'succeeded'),
        'failed', count(*) filter (where status in ('failed', 'timeout'))
      ) from public.task_runs
      where started_at >= p_from and started_at < p_to
    ),

    'market', (
      select jsonb_build_object(
        'new_in_period', (select count(*) from public.market_findings
                           where discovered_at >= p_from and discovered_at < p_to),
        'unreviewed', (select count(*) from public.market_findings where status = 'new'),
        'sources_active', (select count(*) from public.market_sources where monitoring_enabled),
        'recent', (
          select coalesce(jsonb_agg(f order by f.discovered_at desc), '[]'::jsonb)
          from (
            select mf.id, mf.title, mf.category, mf.importance, mf.status,
                   mf.applicability_score, mf.estimated_cost_krw, mf.discovered_at,
                   ms.name as source_name
            from public.market_findings mf
            left join public.market_sources ms on ms.id = mf.source_id
            where mf.discovered_at >= p_from and mf.discovered_at < p_to
            order by mf.discovered_at desc
            limit 8
          ) f
        )
      )
    ),

    'notifications', (
      select jsonb_build_object(
        'unread', (select count(*) from public.notifications where read_at is null),
        'recent', (
          select coalesce(jsonb_agg(n order by n.created_at desc), '[]'::jsonb)
          from (
            select id, severity, category, title, link_path, read_at, created_at
            from public.notifications
            order by created_at desc
            limit 10
          ) n
        )
      )
    )
  )
  into v_result;

  return v_result;
end;
$$;

grant execute on function public.get_dashboard_overview(timestamptz, timestamptz, text) to authenticated;

-- ---------------------------------------------------------------------
-- 3. 운영 설정 변경 / 복원
-- ---------------------------------------------------------------------
create or replace function public.update_setting(
  p_key text,
  p_value jsonb,
  p_expected_version integer,
  p_reason text default null
)
returns public.system_settings
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.system_settings;
  v_old jsonb;
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_row from public.system_settings where key = p_key for update;
  if not found then
    raise exception 'setting not found: %', p_key using errcode = 'P0002';
  end if;

  if not (select private.has_min_role(v_row.min_role)) then
    raise exception 'insufficient role for setting %', p_key using errcode = '42501';
  end if;

  if p_value is null then
    raise exception 'value is required' using errcode = '22004';
  end if;

  if jsonb_typeof(p_value) <> jsonb_typeof(v_row.value) then
    raise exception 'value type mismatch (expected %)', jsonb_typeof(v_row.value) using errcode = '22023';
  end if;

  -- 낙관적 잠금: 다른 관리자가 먼저 변경했으면 거부
  if p_expected_version is distinct from v_row.version then
    raise exception 'version conflict (current %, expected %)', v_row.version, p_expected_version
      using errcode = '40001';
  end if;

  if p_value = v_row.value then
    return v_row;
  end if;

  v_old := v_row.value;

  update public.system_settings
     set value = p_value,
         version = v_row.version + 1,
         updated_by = v_uid,
         updated_at = now()
   where key = p_key
  returning * into v_row;

  insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason, changed_by)
  values (p_key, v_row.version, v_old, p_value, 'update', nullif(trim(p_reason), ''), v_uid);

  perform private.write_audit('setting.update', 'system_settings', p_key,
    jsonb_build_object('version', v_row.version, 'reason', p_reason));

  return v_row;
end;
$$;

create or replace function public.restore_setting(
  p_key text,
  p_version integer,
  p_expected_version integer,
  p_reason text default null
)
returns public.system_settings
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.system_settings;
  v_target jsonb;
  v_old jsonb;
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select * into v_row from public.system_settings where key = p_key for update;
  if not found then
    raise exception 'setting not found: %', p_key using errcode = 'P0002';
  end if;

  if not (select private.has_min_role(v_row.min_role)) then
    raise exception 'insufficient role for setting %', p_key using errcode = '42501';
  end if;

  if p_expected_version is distinct from v_row.version then
    raise exception 'version conflict (current %, expected %)', v_row.version, p_expected_version
      using errcode = '40001';
  end if;

  select new_value into v_target
  from public.setting_history
  where setting_key = p_key and version = p_version;

  if v_target is null then
    raise exception 'history version % not found for %', p_version, p_key using errcode = 'P0002';
  end if;

  v_old := v_row.value;

  update public.system_settings
     set value = v_target,
         version = v_row.version + 1,
         updated_by = v_uid,
         updated_at = now()
   where key = p_key
  returning * into v_row;

  insert into public.setting_history (setting_key, version, old_value, new_value, change_type, restored_from_version, change_reason, changed_by)
  values (p_key, v_row.version, v_old, v_target, 'restore', p_version, nullif(trim(p_reason), ''), v_uid);

  perform private.write_audit('setting.restore', 'system_settings', p_key,
    jsonb_build_object('version', v_row.version, 'restored_from_version', p_version, 'reason', p_reason));

  return v_row;
end;
$$;

revoke all on function public.update_setting(text, jsonb, integer, text) from public, anon;
revoke all on function public.restore_setting(text, integer, integer, text) from public, anon;
grant execute on function public.update_setting(text, jsonb, integer, text) to authenticated;
grant execute on function public.restore_setting(text, integer, integer, text) to authenticated;

-- 알림 읽음 처리 (본인/전체 대상 알림만)
create or replace function public.mark_notifications_read(p_ids uuid[])
returns integer
language sql
security invoker
set search_path = ''
as $$
  with u as (
    update public.notifications
       set read_at = now()
     where id = any (p_ids) and read_at is null
    returning 1
  )
  select count(*)::integer from u;
$$;

revoke all on function public.mark_notifications_read(uuid[]) from public, anon;
grant execute on function public.mark_notifications_read(uuid[]) to authenticated;

revoke all on function public.get_my_admin_profile() from public, anon;
revoke all on function public.get_dashboard_overview(timestamptz, timestamptz, text) from public, anon;

-- ---------------------------------------------------------------------
-- 4. 운영 설정 기본값 (모두 is_integrated = false : 실제 자동화 미연동)
--    기본 목표/예산은 0 = "미설정". 관리자가 직접 입력한다.
-- ---------------------------------------------------------------------
insert into public.system_settings (key, category, label_ko, description, value, min_role, integration_note) values
(
  'content.monthly_targets', 'content', '월간 콘텐츠 제작 목표 수량',
  '콘텐츠 유형별 월간 목표 수량. 0은 목표 미설정을 의미합니다.',
  '{"column":0,"card_news":0,"image":0,"short_video":0,"long_video":0,"blog":0,"sns_post":0,"ad_creative":0}'::jsonb,
  'admin', '대시보드 목표 대비 실적 표시는 Phase 2 이후 연결'
),
(
  'platform.model_assignments', 'platform', '작업별 AI 플랫폼 및 모델 선택',
  '작업 단계별로 사용할 플랫폼 코드와 모델 ID. null은 미지정입니다.',
  '{"planning":{"platform":"openai","model":null},"writing":{"platform":"openai","model":null},"review":{"platform":"anthropic","model":null},"image":{"platform":null,"model":null},"video":{"platform":null,"model":null},"voice":{"platform":null,"model":null}}'::jsonb,
  'admin', 'AI Collaboration Engine(Phase 2)에서 읽어 사용 예정'
),
(
  'quality.criteria', 'quality', '품질 검수 기준',
  '통과 점수와 항목별 가중치(합계 100). 관리자 최종 승인 필수 여부.',
  '{"pass_score":85,"weights":{"medical_accuracy":30,"legal_compliance":20,"brand_tone":15,"readability":15,"visual_quality":20},"require_admin_approval":true}'::jsonb,
  'admin', 'Quality Control 모듈(Phase 2~3)에서 적용 예정'
),
(
  'budget.monthly_krw', 'budget', '플랫폼별 월 예산 (원)',
  '월 예산 총액과 플랫폼별 한도, 경고 임계치(%) 및 초과 시 자동 중단 여부. 0은 미설정입니다.',
  '{"total":0,"by_platform":{"openai":0,"anthropic":0},"alert_threshold_pct":80,"hard_stop_on_exceed":true}'::jsonb,
  'owner', 'Cost Management 모듈 및 서버 비용 가드 연결 전까지 미적용'
),
(
  'generation.limits', 'generation', '생성 및 재시도 횟수',
  '콘텐츠 1건당 최대 생성 횟수, 실패 시 재시도 횟수와 간격(초).',
  '{"max_generations_per_item":3,"max_retries":2,"retry_backoff_sec":60}'::jsonb,
  'admin', '작업 큐 워커(Phase 2)에서 적용 예정'
),
(
  'monitoring.targets', 'monitoring', '시장 모니터링 대상',
  '모니터링할 출처 유형, 기본 확인 주기, 관심 키워드.',
  '{"source_types":["competitor_dental","ad_agency","other_industry","ai_technology"],"default_frequency":"weekly","keywords":[]}'::jsonb,
  'admin', 'Market Radar 수집기 미연동'
),
(
  'notification.policy', 'notification', '알림 중요도 및 발송 주기',
  '알림 최소 중요도, 요약 발송 주기, 발송 채널.',
  '{"min_severity":"medium","digest":"daily","channels":["dashboard"]}'::jsonb,
  'admin', '대시보드 내 표시만 가능. 외부 채널 발송 미연동'
),
(
  'automation.switches', 'automation', '자동화 활성화 여부',
  '모듈별 자동화 실행 스위치. 연결된 자동화가 없으면 켜도 동작하지 않습니다.',
  '{"content_generation":false,"quality_review":false,"market_monitoring":false,"publishing":false,"cost_guard":false}'::jsonb,
  'owner', '현재 연결된 자동화 없음 (Phase 1)'
);

insert into public.setting_history (setting_key, version, old_value, new_value, change_type, change_reason)
select key, 1, null, value, 'create', '초기 기본값 (마이그레이션)'
from public.system_settings;

-- ---------------------------------------------------------------------
-- 5. 기준 데이터: AI 플랫폼 / 에이전트 / 외부 연동 — 모두 "미연동" 상태로 등록
--    (API 키는 DB에 저장하지 않으며, 서버 환경변수 이름만 기록)
-- ---------------------------------------------------------------------
insert into public.ai_platforms (code, name, category, vendor, website_url, integration_status, credential_env_var, notes) values
  ('openai',    'OpenAI (GPT)',      'llm', 'OpenAI',    'https://platform.openai.com', 'not_connected', 'OPENAI_API_KEY',
   '기존 전문칼럼 프로젝트와 별도의 키/예산을 사용해야 함'),
  ('anthropic', 'Anthropic (Claude)', 'llm', 'Anthropic', 'https://console.anthropic.com', 'not_connected', 'ANTHROPIC_API_KEY', null);

insert into public.ai_agents (code, name, platform_id, role_description, capabilities, status, is_enabled)
select 'gpt-main', 'GPT 에이전트', id, '기획·초안 작성 담당 (예정)', array['plan', 'write'], 'offline', false
from public.ai_platforms where code = 'openai'
union all
select 'claude-main', 'Claude 에이전트', id, '검수·개선·개발 담당 (예정)', array['review', 'write', 'develop'], 'offline', false
from public.ai_platforms where code = 'anthropic';

insert into public.integration_connections (code, name, kind, status, description, config) values
  ('white2-column', '화이트이치과 전문칼럼 자동화', 'read_only_import', 'not_connected',
   '기존 white2dental/white2-column 운영 데이터(발행 칼럼 목록·상태)를 읽기 전용으로 가져오기 위한 인터페이스. 기존 시스템은 수정하지 않는다.',
   '{"direction":"inbound_read_only","target_table":"contents","source_system":"white2-column","fields":["external_ref","title","published_at","status","url"]}'::jsonb);
