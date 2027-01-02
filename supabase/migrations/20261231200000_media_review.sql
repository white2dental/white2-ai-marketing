-- 실제 파일 검수: 업로드 꾸러미의 이미지·영상·소리를 다른 AI 가 직접 열어 보고 남기는 기록 (docs/PUBLISHING.md)
-- 결과는 검수한 그 내용(글 + 파일 SHA-256)에만 묶인다. 글이나 파일이 바뀌면 "지난 내용의 검수"가 된다.
-- 파일과 글이 Google 로 나가므로, 관리자가 환자 사진·정보가 없음을 확인해 확정한 꾸러미만 대상이다. 확정이 풀리거나 내용이 달라지면 보내지 않는다.
-- 파일을 실제로 읽었다는 근거(매체별 입력 토큰)가 없으면 완료로 남길 수 없다. 확정·발행과는 아직 연결하지 않았다.
-- 켜고 끄기: automation.switches.quality_review(기본 꺼짐). 비용은 기존 예산 원장·한도(budget.limits, 플랫폼 월 한도)를 그대로 쓴다.
create table public.media_reviews (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.publish_posts (id) on delete cascade,
  snapshot_sha256 text not null check (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  approved_at timestamptz not null,           -- 근거가 된 확정(환자 정보 없음 확인)의 시각
  files jsonb not null,                       -- 검수 대상 [{sha256, mime, duration_ms}] (순서대로)
  agent_id uuid not null references public.ai_agents (id),
  model_code text,
  reservation_id uuid references public.budget_reservations (id) on delete set null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  -- pass: 문제 없음 / fix: 고칠 점 있음 / human: 환자정보·의료광고 위험이라 사람이 판단
  verdict text check (verdict in ('pass', 'fix', 'human')),
  checks jsonb,                               -- [{key, result, at, note}]
  evidence jsonb,                             -- {scenes: [{at, to, seen}], heard, tokens: {IMAGE|VIDEO|AUDIO: n}}
  error_code text,
  requested_by uuid not null references public.admin_users (user_id),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  check ((status = 'done') = (verdict is not null and checks is not null and evidence is not null)),
  check ((status = 'failed') = (error_code is not null))
);
create unique index media_reviews_active_uq on public.media_reviews (post_id) where status in ('queued', 'running');
create index media_reviews_post_idx on public.media_reviews (post_id, created_at desc);
create index media_reviews_agent_idx on public.media_reviews (agent_id);
create index media_reviews_reservation_idx on public.media_reviews (reservation_id);
create index media_reviews_requested_by_idx on public.media_reviews (requested_by);
alter table public.media_reviews enable row level security;
revoke all on public.media_reviews from public, anon, authenticated, service_role;
grant select on public.media_reviews to authenticated;
create policy media_reviews_select on public.media_reviews for select to authenticated using ((select private.is_admin()));

-- 외부로 보내도 되는 꾸러미인지: 환자 정보 없음을 확인한 확정이 살아 있고, 내용이 확정한 그대로이며, 글에 개인정보 형태가 없다. 문제 없으면 null
create function private.media_review_block(p public.publish_posts) returns text
language sql stable security definer set search_path = '' as $$
  select case when p.status is distinct from 'confirmed' then 'NOT_CONFIRMED'
              when p.snapshot_sha256 is distinct from private.publish_snapshot(p.id) or not private.publish_source_ok(p) then 'CHANGED'
              when private.devloop_sensitive(p.title || ' ' || p.body) is not null then 'PERSONAL_DATA' end
$$;

-- 화면: 꾸러미의 가장 최근 검수. current = 지금 내용 그대로를 검수한 것인지
create function private.media_review_get(p_post_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v jsonb;
begin
  if not coalesce(private.is_admin(), false) then raise exception 'not authorized' using errcode = '42501'; end if;
  select jsonb_build_object('id', r.id, 'status', r.status, 'verdict', r.verdict, 'checks', r.checks, 'evidence', r.evidence, 'error', r.error_code, 'reviewer', a.name,
      'files', jsonb_array_length(r.files), 'at', coalesce(r.finished_at, r.created_at), 'current', r.snapshot_sha256 = private.publish_snapshot(p_post_id),
      'stalled', r.status in ('queued', 'running') and r.updated_at < now() - interval '15 minutes')
    into v from public.media_reviews r join public.ai_agents a on a.id = r.agent_id where r.post_id = p_post_id order by r.created_at desc limit 1;
  return v;
end;
$$;
create function public.media_review_get(p_post_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$ select private.media_review_get(p_post_id) $$;

-- 서버: 검수 요청을 만든다. 할 수 없으면 {error}
create function public.svc_media_review_begin(p_post_id uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p public.publish_posts; a public.ai_agents; v_block text; v_files jsonb; v_id uuid;
begin
  perform private.publish_require_user(p_user, 'editor');
  if (select value -> 'quality_review' from public.system_settings where key = 'automation.switches') is distinct from 'true'::jsonb then
    return jsonb_build_object('error', 'SWITCH_OFF');
  end if;
  select * into p from public.publish_posts where id = p_post_id for update;
  if not found or p.status = 'cancelled' then return jsonb_build_object('error', 'CHANGED'); end if;
  v_block := private.media_review_block(p);
  if v_block is not null then return jsonb_build_object('error', v_block); end if;
  -- 검수자: 파일을 볼 수 있는 Gemini. 이 콘텐츠를 만든 AI 면 거부한다
  select * into a from public.ai_agents where code = 'gemini-main';
  if not found then return jsonb_build_object('error', 'MODEL_NOT_CONFIGURED'); end if;
  if exists (select 1 from public.ai_room_productions r join public.studio_campaigns c on c.id = r.campaign_id
              join public.work_tasks t on t.id in (c.cards_task_id, c.caption_task_id)
             where r.room_id = p.source_room_id and r.round = p.source_round and t.assigned_agent_id = a.id) then
    return jsonb_build_object('error', 'SAME_AI');
  end if;
  update public.media_reviews set status = 'failed', error_code = 'STALLED', updated_at = now(), finished_at = now()
   where post_id = p.id and status in ('queued', 'running') and updated_at < now() - interval '15 minutes';
  if exists (select 1 from public.media_reviews where post_id = p.id and status in ('queued', 'running')) then return jsonb_build_object('error', 'IN_PROGRESS'); end if;
  -- 같은 내용을 두 번 검수해 비용을 쓰지 않는다
  if exists (select 1 from public.media_reviews where post_id = p.id and status = 'done' and snapshot_sha256 = p.snapshot_sha256) then return jsonb_build_object('error', 'ALREADY_REVIEWED'); end if;
  select jsonb_agg(jsonb_build_object('sha256', sha256, 'mime', mime_type, 'duration_ms', duration_ms) order by position) into v_files from public.publish_media where post_id = p.id;
  insert into public.media_reviews (post_id, snapshot_sha256, approved_at, files, agent_id, requested_by) values (p.id, p.snapshot_sha256, p.confirmed_at, v_files, a.id, p_user) returning id into v_id;
  insert into public.audit_logs (actor_type, actor_user_id, action, entity_table, entity_id, details)
  values ('user', p_user, 'media_review.request', 'media_reviews', v_id::text, jsonb_build_object('post_id', p.id, 'snapshot', p.snapshot_sha256));
  return jsonb_build_object('id', v_id);
end;
$$;

-- 서버: 한 번만 시작한다. 이미 시작했거나 그사이 확정이 풀렸거나 내용이 바뀌었으면 null.
-- 편집·확정과 같은 꾸러미 행 잠금을 먼저 잡아, 비교한 내용과 돌려주는 내용이 항상 같다
create function public.svc_media_review_take(p_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.media_reviews; p public.publish_posts;
begin
  select * into p from public.publish_posts where id = (select post_id from public.media_reviews where id = p_id) for update;
  update public.media_reviews set status = 'running', updated_at = now() where id = p_id and status = 'queued' returning * into r;
  if not found then return null; end if;
  if private.media_review_block(p) is not null or p.snapshot_sha256 <> r.snapshot_sha256 or p.confirmed_at <> r.approved_at then
    update public.media_reviews set status = 'failed', error_code = 'CHANGED', updated_at = now(), finished_at = now() where id = r.id;
    return null;
  end if;
  return jsonb_build_object('id', r.id, 'kind', p.kind, 'title', p.title, 'body', p.body, 'files',
    (select jsonb_agg(jsonb_build_object('path', m.storage_path, 'mime', m.mime_type, 'size', m.file_size, 'sha256', m.sha256, 'duration_ms', m.duration_ms) order by m.position)
       from public.publish_media m where m.post_id = p.id));
end;
$$;

-- 서버: 호출 직전 1회. 확정과 내용이 그대로인지 다시 보고, 예산을 잡고 곧바로 "보냄"으로 기록한다. 검수 1건에 호출은 1번뿐이다(request_key 고유)
create function public.svc_media_review_reserve(p_id uuid, p_input_tokens int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c_out constant int := 4000;
  v_rate numeric := coalesce((private.auto_setting('budget.limits') ->> 'usd_krw_rate')::numeric, 0);
  r public.media_reviews; p public.publish_posts; a public.ai_agents; m public.ai_models; v_platform text; v_usd numeric; v_krw numeric; v_deny text; v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('w2.budget'));
  perform private.auto_expire_reservations();
  select * into p from public.publish_posts where id = (select post_id from public.media_reviews where id = p_id) for update;
  select * into r from public.media_reviews where id = p_id for update;
  if not found or r.status <> 'running' or r.reservation_id is not null then return jsonb_build_object('ok', false, 'error', 'NOT_RUNNING'); end if;
  select * into a from public.ai_agents where id = r.agent_id;
  select * into m from public.ai_models where id = a.default_model_id and platform_id = a.platform_id and is_enabled;
  select code into v_platform from public.ai_platforms where id = a.platform_id;
  v_usd := round((p_input_tokens * (m.pricing ->> 'input_usd')::numeric + c_out * (m.pricing ->> 'output_usd')::numeric) / 1000000.0, 6);
  v_krw := ceil(v_usd * v_rate);
  v_deny := case
    when (select value -> 'quality_review' from public.system_settings where key = 'automation.switches') is distinct from 'true'::jsonb then 'SWITCH_OFF'
    when private.media_review_block(p) is not null then private.media_review_block(p)
    when p.snapshot_sha256 <> r.snapshot_sha256 or p.confirmed_at <> r.approved_at then 'CHANGED'
    when coalesce((private.auto_setting('automation.worker') ->> 'emergency_stop')::boolean, true) then 'EMERGENCY_STOP'
    when m.id is null or coalesce((m.pricing ->> 'input_usd')::numeric, 0) <= 0 or coalesce((m.pricing ->> 'output_usd')::numeric, 0) <= 0 then 'MODEL_NOT_CONFIGURED'
    when p_input_tokens is null or p_input_tokens < 1 then 'INPUT_TOO_LARGE'
    else private.auto_limit_violation(v_krw, v_krw, a.platform_id, v_platform, r.id) end;
  if v_deny is not null then
    perform private.collab_audit('media_review.call_denied', 'media_reviews', r.id::text, jsonb_build_object('reason', v_deny, 'estimated_krw', v_krw), a.id);
    return jsonb_build_object('ok', false, 'error', v_deny);
  end if;
  insert into public.budget_reservations (request_key, result_ref, agent_id, platform_id, model_id, purpose, max_input_tokens, max_output_tokens,
    estimated_usd, estimated_krw, pricing_snapshot, usd_krw_rate, status, dispatched_at, expires_at, note)
  values ('media:' || r.id, 'media:' || r.id, a.id, a.platform_id, m.id, 'review', p_input_tokens, c_out, v_usd, v_krw,
    jsonb_build_object('input_usd', (m.pricing ->> 'input_usd')::numeric, 'output_usd', (m.pricing ->> 'output_usd')::numeric),
    v_rate, 'dispatched', now(), now() + interval '6 minutes', '실제 파일 검수')
  returning id into v_id;
  update public.media_reviews set reservation_id = v_id, model_code = m.model_code, updated_at = now() where id = r.id;
  perform private.collab_audit('budget.dispatch', 'budget_reservations', v_id::text, jsonb_build_object('purpose', 'media_review', 'model', m.model_code, 'estimated_krw', v_krw), a.id);
  return jsonb_build_object('ok', true, 'platform', v_platform, 'model', m.model_code, 'max_output_tokens', c_out);
end;
$$;

-- 서버: 정산과 결과를 함께 남긴다. p_result = {verdict, checks, evidence, files:[실제로 보낸 파일의 sha256]}.
-- 정산되지 않았거나, 보낸 파일이 요청과 다르거나, 파일을 읽은 근거가 없으면 완료가 아니라 실패로 남는다
create function public.svc_media_review_finish(p_id uuid, p_outcome text, p_input_tokens int, p_output_tokens int, p_request_id text, p_error text, p_result jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare r public.media_reviews; v_settled text; v_err text := left(p_error, 60); t jsonb := p_result -> 'evidence' -> 'tokens';
begin
  select * into r from public.media_reviews where id = p_id for update;
  if not found then raise exception 'review not found' using errcode = 'P0002'; end if;
  if r.reservation_id is not null and p_outcome is not null then
    v_settled := public.svc_budget_settle(r.reservation_id, null, p_outcome, p_input_tokens, p_output_tokens, p_request_id, v_err) ->> 'status';
    update public.budget_reservations set acked_at = now(), ack_action = 'media_review' where id = r.reservation_id and status = 'committed' and acked_at is null;
  end if;
  if r.status <> 'running' then return r.status; end if;
  v_err := coalesce(v_err, case
    when v_settled is distinct from 'committed' then 'BILLING_UNCERTAIN'
    when p_result -> 'files' is distinct from (select jsonb_agg(f -> 'sha256' order by n) from jsonb_array_elements(r.files) with ordinality x(f, n)) then 'FILE_MISMATCH'
    when coalesce((t ->> case when r.files -> 0 ->> 'mime' = 'video/mp4' then 'VIDEO' else 'IMAGE' end)::numeric, 0) <= 0 then 'NOT_OPENED'
    when p_result ->> 'verdict' is null or jsonb_typeof(p_result -> 'checks') is distinct from 'array' then 'BAD_ANSWER' end);
  update public.media_reviews set status = case when v_err is null then 'done' else 'failed' end, error_code = v_err, updated_at = now(), finished_at = now(),
         verdict = case when v_err is null then p_result ->> 'verdict' end, checks = case when v_err is null then p_result -> 'checks' end,
         evidence = case when v_err is null then p_result -> 'evidence' end
   where id = r.id;
  perform private.collab_audit('media_review.finish', 'media_reviews', r.id::text,
    jsonb_build_object('post_id', r.post_id, 'snapshot', r.snapshot_sha256, 'verdict', case when v_err is null then p_result ->> 'verdict' end, 'error', v_err), r.agent_id);
  return case when v_err is null then 'done' else 'failed' end;
end;
$$;

revoke all on function private.media_review_block(public.publish_posts), private.media_review_get(uuid), public.media_review_get(uuid), public.svc_media_review_begin(uuid, uuid), public.svc_media_review_take(uuid),
  public.svc_media_review_reserve(uuid, int), public.svc_media_review_finish(uuid, text, int, int, text, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function private.media_review_get(uuid), public.media_review_get(uuid) to authenticated;
grant execute on function public.svc_media_review_begin(uuid, uuid), public.svc_media_review_take(uuid),
  public.svc_media_review_reserve(uuid, int), public.svc_media_review_finish(uuid, text, int, int, text, text, jsonb) to service_role;
