-- 지시 1개 자동 제작 흐름 (로컬 전용, 실제 AI 호출 없음). 사용자: ...001 owner, ...002 viewer, ...004 editor
\set ON_ERROR_STOP 1
update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'true') where key = 'automation.agent_api';

create or replace function pg_temp.camp(p uuid) returns public.studio_campaigns language sql as $$ select * from public.studio_campaigns where id = p $$;
-- 담당 AI 가 결과를 내고 상대 AI 가 검수한다 (실제 워커와 같은 함수)
create or replace function pg_temp.work(p_task uuid, p_text text, p_pass boolean default true) returns void language plpgsql as $$
declare v_me text; v_other text; r jsonb;
begin
  select a.code into v_me from public.work_tasks t join public.ai_agents a on a.id = t.assigned_agent_id where t.id = p_task;
  v_other := case v_me when 'gpt-main' then 'claude-main' else 'gpt-main' end;
  perform set_config('w2.verified_agent', v_me, false);
  r := public.agent_claim_task(v_me, p_task);
  perform public.agent_submit_result(v_me, (r ->> 'run_id')::uuid, '결과', jsonb_build_object('text', p_text), 'review');
  perform set_config('w2.verified_agent', v_other, false);
  perform public.agent_submit_review(v_other, p_task, case when p_pass then 95 else 40 end, p_pass, '검수 의견');
end $$;
create or replace function pg_temp.cards(p_head text default '잇몸이 자주 붓나요?', p_body text default '정기 검진으로 잇몸 상태를 확인해 보세요') returns text language sql as $$
  select '```json' || E'\n' || jsonb_build_object('pages', jsonb_build_array(
    jsonb_build_object('headline', p_head, 'eyebrow', '잇몸 건강'),
    jsonb_build_object('headline', '이럴 때 확인하세요', 'items', jsonb_build_array('양치할 때 피가 나요', '잇몸이 부어요')),
    jsonb_build_object('headline', '검진을 받아 보세요', 'body', p_body, 'cta', '예약 문의')))::text || E'\n```';
$$;
create or replace function pg_temp.post(p text default '잇몸이 붓거나 피가 나면 원인을 확인하는 것이 좋습니다. 검진 후 상태에 맞게 안내해 드립니다.') returns text language sql as $$
  select jsonb_build_object('caption', p, 'hashtags', jsonb_build_array('잇몸건강', '#치과검진'), 'cta', '예약 문의')::text;
$$;
create or replace function pg_temp.verdict(p_score int, p_pass boolean, p_concern text default '', p_issue text default '') returns text language sql as $$
  select jsonb_build_object('scores', (select jsonb_object_agg(k, p_score) from jsonb_array_elements_text(private.studio_review_policy() -> 'keys') k),
    'passed', p_pass, 'issues', jsonb_build_array(p_issue), 'owner_concern', p_concern, 'comment', '점검 의견')::text;
$$;
create or replace function pg_temp.start(p_sub text, p_auto boolean, p_extra jsonb default '{}') returns uuid language plpgsql as $$
declare r jsonb;
begin
  perform set_config('request.jwt.claim.sub', p_sub, false);
  set local role authenticated;
  r := public.studio_campaign_start(jsonb_build_object('directive', '잇몸 건강 정기검진을 알리는 카드뉴스를 만들어줘', 'page_count', 3,
         'auto_approve', p_auto) || p_extra);
  reset role;
  perform set_config('request.jwt.claim.sub', '', false);
  return (r ->> 'campaign_id')::uuid;
end $$;

-- 1) 권한
do $$ begin
  if has_function_privilege('anon', 'public.studio_campaign_start(jsonb)', 'execute')
     or has_function_privilege('authenticated', 'private.campaign_finish(uuid)', 'execute')
     or has_function_privilege('authenticated', 'private.studio_save_publish_plan_as(uuid,jsonb,uuid)', 'execute')
     or has_table_privilege('authenticated', 'public.studio_campaigns', 'insert') then raise exception 'FAIL privileges'; end if;
  begin perform pg_temp.start('00000000-0000-0000-0000-000000000002', false); raise exception 'FAIL viewer';
  exception when insufficient_privilege then null; end;
  begin perform pg_temp.start('00000000-0000-0000-0000-000000000004', true); raise exception 'FAIL editor delegated approval';
  exception when insufficient_privilege then null; end;
  begin perform pg_temp.start('00000000-0000-0000-0000-000000000001', true, '{"directive":"김환자 010-1234-5678 후기를 카드로 만들어줘"}'); raise exception 'FAIL personal data';
  exception when invalid_parameter_value then null; end;
  raise notice 'ok: campaign permissions + personal data blocked';
end $$;

-- 2) 지시 1개 → 동시 작업 2개 → 교차 검수 → 최종 점검 → 게시 준비
do $$
declare cid uuid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c public.studio_campaigns; n int; chk jsonb;
begin
  c := pg_temp.camp(cid);
  select count(distinct assigned_agent_id) into n from public.work_tasks where work_tasks.id in (c.cards_task_id, c.caption_task_id)
     and status = 'assigned' and not is_test and private.auto_worker_task_type_ok(task_type);
  if n <> 2 then raise exception 'FAIL two agents in parallel %', n; end if;
  perform pg_temp.work(c.cards_task_id, pg_temp.cards());
  if (pg_temp.camp(cid)).check_task_id is not null then raise exception 'FAIL advanced before both done'; end if;
  perform pg_temp.work(c.caption_task_id, pg_temp.post());
  c := pg_temp.camp(cid);
  if c.status <> 'checking' or c.check_task_id is null then raise exception 'FAIL checking %', to_jsonb(c); end if;
  perform pg_temp.work(c.check_task_id, pg_temp.verdict(95, true));
  c := pg_temp.camp(cid);
  if c.status <> 'ready' or c.publish_plan_id is null then raise exception 'FAIL ready %', to_jsonb(c); end if;
  chk := private.studio_publish_check(c.content_id);
  if not (chk ->> 'ok')::boolean then raise exception 'FAIL publish check %', chk; end if;
  if exists (select 1 from public.approvals where content_id = c.content_id and (requested_by_actor <> 'agent' or decided_by is not null)) then
    raise exception 'FAIL approval must be recorded as AI, not as a person'; end if;
  if exists (select 1 from public.notifications where related_id = cid) then raise exception 'FAIL no report expected'; end if;
  raise notice 'ok: one directive → parallel → cross review → publish plan ready';
end $$;

-- 3) 위임하지 않은 건: 관리자 승인 앞에서 멈춘다
do $$
declare cid uuid := pg_temp.start('00000000-0000-0000-0000-000000000004', false); c public.studio_campaigns;
begin
  c := pg_temp.camp(cid);
  perform pg_temp.work(c.caption_task_id, pg_temp.post()); perform pg_temp.work(c.cards_task_id, pg_temp.cards());
  perform pg_temp.work((pg_temp.camp(cid)).check_task_id, pg_temp.verdict(95, true));
  c := pg_temp.camp(cid);
  if c.status <> 'awaiting_owner' or exists (select 1 from public.studio_release_manifests where content_id = c.content_id) then
    raise exception 'FAIL not delegated %', to_jsonb(c); end if;
  raise notice 'ok: without delegation stops before approval';
end $$;

-- 4) 미달 → AI 가 스스로 재제작(지어낸 가격·금지 표현·최종 점검 미달) → 회차 소진 시 보고 → 관리자 답변 후 재개
do $$
declare cid uuid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c public.studio_campaigns; v text;
begin
  c := pg_temp.camp(cid);
  perform pg_temp.work(c.cards_task_id, pg_temp.cards('잇몸 완치', '지금 9,900원에 검진하세요')); perform pg_temp.work(c.caption_task_id, 'JSON 아님');
  c := pg_temp.camp(cid);
  select input ->> 'instruction' into v from public.work_tasks where work_tasks.id = c.cards_task_id;
  if c.round <> 2 or c.status <> 'producing' or v not like '%금지 표현: 완치%' or v not like '%지시에 없는 금액·비율: 9900원%' or v not like '%게시글 형식 오류%' then
    raise exception 'FAIL self revision % %', to_jsonb(c), v; end if;
  perform pg_temp.work(c.cards_task_id, pg_temp.cards()); perform pg_temp.work(c.caption_task_id, pg_temp.post());
  perform pg_temp.work((pg_temp.camp(cid)).check_task_id, pg_temp.verdict(70, false, '', '표지가 약함'));
  c := pg_temp.camp(cid);
  select input ->> 'instruction' into v from public.work_tasks where work_tasks.id = c.caption_task_id;
  if c.round <> 3 or v not like '%표지가 약함%' then raise exception 'FAIL check feedback % %', to_jsonb(c), v; end if;
  perform pg_temp.work(c.cards_task_id, pg_temp.cards()); perform pg_temp.work(c.caption_task_id, pg_temp.post());
  -- 점수가 기준 미달이면 AI 가 합격이라고 해도 불합격
  perform pg_temp.work((pg_temp.camp(cid)).check_task_id, pg_temp.verdict(80, true));
  c := pg_temp.camp(cid);
  if c.status <> 'blocked' or (select count(*) from public.notifications where related_id = cid) <> 1 then raise exception 'FAIL report %', to_jsonb(c); end if;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
  perform public.studio_campaign_retry(cid, '표지를 질문형으로');
  perform set_config('request.jwt.claim.sub', '', true);
  c := pg_temp.camp(cid);
  perform pg_temp.work(c.cards_task_id, pg_temp.cards()); perform pg_temp.work(c.caption_task_id, pg_temp.post());
  if (select input ->> 'instruction' from public.work_tasks where work_tasks.id = (pg_temp.camp(cid)).check_task_id) not like '%[관리자 답변] 표지를 질문형으로%' then
    raise exception 'FAIL owner answer must reach final check'; end if;
  perform pg_temp.work((pg_temp.camp(cid)).check_task_id, pg_temp.verdict(95, true));
  if (pg_temp.camp(cid)).status <> 'ready' then raise exception 'FAIL retry %', to_jsonb(pg_temp.camp(cid)); end if;
  raise notice 'ok: self revision, report after rounds, resume with owner note';
end $$;

-- 5) 병원 판단이 필요한 문제는 점수가 좋아도 멈춘다 · 검수 3회 불합격(보류)도 보고 · 취소
do $$
declare cid uuid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c public.studio_campaigns;
begin
  c := pg_temp.camp(cid);
  perform pg_temp.work(c.cards_task_id, pg_temp.cards()); perform pg_temp.work(c.caption_task_id, pg_temp.post());
  perform pg_temp.work((pg_temp.camp(cid)).check_task_id, pg_temp.verdict(95, true, '검진 항목이 실제와 같은지 확인 필요'));
  c := pg_temp.camp(cid);
  if c.status <> 'blocked' or c.blocked_reason not like '%검진 항목%' then raise exception 'FAIL concern %', to_jsonb(c); end if;

  cid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c := pg_temp.camp(cid);
  for i in 1..3 loop perform pg_temp.work(c.cards_task_id, pg_temp.cards(), false); end loop;
  if (pg_temp.camp(cid)).status <> 'blocked' then raise exception 'FAIL on_hold'; end if;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
  perform public.studio_campaign_cancel(cid);
  if exists (select 1 from public.work_tasks where work_tasks.id in (c.cards_task_id, c.caption_task_id) and status <> 'cancelled') then raise exception 'FAIL cancel tasks'; end if;
  if jsonb_array_length(public.studio_campaign_list()) < 5 then raise exception 'FAIL list'; end if;
  raise notice 'ok: owner concern stops, held task reports, cancel';
end $$;

-- 6) 검사: 글자 수·장수·표지 items·지시에 있는 가격 허용
do $$
declare b public.studio_briefs; x text[]; v jsonb;
begin
  select sb.* into b from public.studio_briefs sb join public.studio_campaigns c using (content_id) limit 1;
  v := private.campaign_body(b, jsonb_build_object('pages', jsonb_build_array(jsonb_build_object('headline', repeat('가', 27), 'items', '["a"]'::jsonb))));
  x := private.campaign_cards_issues(b, '지시', v);
  if array_to_string(x, '|') not like '%장수가 다름%' or array_to_string(x, '|') not like '%26자 초과%' or array_to_string(x, '|') not like '%items 를 쓸 수 없음%' then raise exception 'FAIL %', x; end if;
  if cardinality(private.campaign_text_issues(b, '스케일링 19,000원', '19,000원 스케일링')) <> 0
     or cardinality(private.campaign_text_issues(b, '스케일링 19,000원', '9,000원')) <> 1 then raise exception 'FAIL price'; end if;
  v := private.campaign_body(b, jsonb_build_object('pages', jsonb_build_array(jsonb_build_object('headline', '표지', 'price', '19,000원'), jsonb_build_object('headline', '끝', 'body', repeat('가', 40)))));
  x := private.campaign_cards_issues(b, '19,000원', v);
  if array_to_string(x, '|') not like '%1장: price 는 가운데 장에만%' or array_to_string(x, '|') not like '%2장 body: 36자 초과%' then raise exception 'FAIL page rules %', x; end if;
  raise notice 'ok: card limits + invented price';
end $$;
-- 7) 독립 검토 회귀: 편집자 재지시는 위임 해제 · 검수 없는 완료/담당 변경 차단 · 승인 대기 알림·재지시 · 정체 보고 · 복합 금액
do $$
declare cid uuid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c public.studio_campaigns; r jsonb; t uuid;
begin
  c := pg_temp.camp(cid);
  perform pg_temp.work(c.cards_task_id, pg_temp.cards()); perform pg_temp.work(c.caption_task_id, pg_temp.post());
  perform pg_temp.work((pg_temp.camp(cid)).check_task_id, pg_temp.verdict(95, true, '확인 필요'));
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', true);
  perform public.studio_campaign_retry(cid, '확인됨');
  perform set_config('request.jwt.claim.sub', '', true);
  c := pg_temp.camp(cid);
  perform pg_temp.work(c.cards_task_id, pg_temp.cards()); perform pg_temp.work(c.caption_task_id, pg_temp.post());
  perform pg_temp.work((pg_temp.camp(cid)).check_task_id, pg_temp.verdict(95, true));
  if (pg_temp.camp(cid)).status <> 'awaiting_owner' or (select count(*) from public.notifications where related_id = cid) <> 2 then
    raise exception 'FAIL editor retry keeps delegation / no notice %', to_jsonb(pg_temp.camp(cid)); end if;
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
  perform public.studio_decide((select current_version_id from public.contents where id = c.content_id), 'changes', '수정');
  perform public.studio_campaign_retry(cid, '제목을 짧게');
  perform set_config('request.jwt.claim.sub', '', true);
  if (pg_temp.camp(cid)).status <> 'producing' then raise exception 'FAIL retry after changes'; end if;

  -- 검수를 건너뛴 완료
  cid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c := pg_temp.camp(cid);
  perform pg_temp.work(c.cards_task_id, pg_temp.cards());
  perform set_config('w2.verified_agent', 'claude-main', false);
  r := public.agent_claim_task('claude-main', c.caption_task_id);
  perform public.agent_submit_result('claude-main', (r ->> 'run_id')::uuid, '결과', jsonb_build_object('text', pg_temp.post()), 'done');
  if (pg_temp.camp(cid)).status <> 'blocked' or (pg_temp.camp(cid)).check_task_id is not null then raise exception 'FAIL unreviewed task passed'; end if;

  -- 자기 카드를 자기가 최종 점검
  cid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c := pg_temp.camp(cid);
  perform pg_temp.work(c.cards_task_id, pg_temp.cards()); perform pg_temp.work(c.caption_task_id, pg_temp.post());
  t := (pg_temp.camp(cid)).check_task_id;
  update public.work_tasks set assigned_agent_id = (select id from public.ai_agents where code = 'gpt-main') where work_tasks.id = t;
  perform pg_temp.work(t, pg_temp.verdict(95, true));
  if (pg_temp.camp(cid)).status <> 'blocked' then raise exception 'FAIL author checked own cards'; end if;

  -- 정체
  cid := pg_temp.start('00000000-0000-0000-0000-000000000001', true); c := pg_temp.camp(cid);
  alter table public.work_tasks disable trigger work_tasks_touch;
  update public.work_tasks set updated_at = now() - interval '4 hours' where work_tasks.id = c.cards_task_id;
  alter table public.work_tasks enable trigger work_tasks_touch;
  insert into public.worker_ticks (trigger, mode, lease_expires_at) values ('test', 'mock', now()) returning worker_ticks.id into t;
  update public.worker_ticks set status = 'completed', finished_at = now() where worker_ticks.id = t;
  if (pg_temp.camp(cid)).status <> 'blocked' then raise exception 'FAIL stall not reported'; end if;

  if private.campaign_amounts('임플란트 19만9천원') = private.campaign_amounts('임플란트 39만9천원')
     or private.campaign_amounts('₩9,900 / 50프로') <> array['50%', '9900원'] or private.campaign_amounts('1인 1회 19,000 원') <> array['19000원'] then
    raise exception 'FAIL amounts %', private.campaign_amounts('₩9,900 / 50프로'); end if;
  raise notice 'ok: independent review regressions';
end $$;
select 'STUDIO CAMPAIGN TESTS PASSED' as result;
