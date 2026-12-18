-- Phase 3-A Content Studio 테스트 (로컬 PostgreSQL + local_supabase_stub.sql 전용, 다른 테스트 이후 실행)
-- 실제 API 호출·유료 비용·운영 DB 접속 없음. 사용자: ...001 owner, ...002 viewer, ...004 editor (rls_test)
\set ON_ERROR_STOP 1

update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'false') where key = 'automation.agent_api';

-- 테스트용 레이아웃 본문
create or replace function pg_temp.body(p_headline text, p_price text, p_extra jsonb default '{}'::jsonb,
                                        p_pages integer default 1, p_w integer default 1080, p_h integer default 1080,
                                        p_ratio text default '1:1')
returns jsonb language sql as $$
  select jsonb_build_object('schema', 'w2.layout.v1', 'format', jsonb_build_object('ratio', p_ratio, 'width', p_w, 'height', p_h),
    'brand', jsonb_build_object('primary', '#0B3B60', 'accent', '#2BB3A3'),
    'pages', (select jsonb_agg(jsonb_build_object('template', 'offer',
        'texts', jsonb_build_object('headline', p_headline, 'price', p_price, 'conditions', '1인 1회, 12월 31일까지',
                                    'body', '정기 검진으로 잇몸 건강을 지키세요', 'cta', '예약 문의 02-000-0000')) || p_extra)
              from generate_series(1, p_pages)));
$$;
grant execute on function pg_temp.body(text, text, jsonb, integer, integer, integer, text) to authenticated;

-- 0) 권한 구조·워커 경계
do $$ begin
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'agent\_studio\_%'
               and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute')
                    or not has_function_privilege('service_role', p.oid, 'execute'))) then
    raise exception 'FAIL agent_studio_* must be service_role only';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname in ('public', 'private') and p.proname like 'studio\_%' and has_function_privilege('anon', p.oid, 'execute')) then
    raise exception 'FAIL anon can execute studio function';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname like 'studio\_%' and p.prosecdef) then
    raise exception 'FAIL public studio_* must be security invoker (Advisor 0029)';
  end if;
  if private.auto_worker_task_type_ok('content_studio') or private.auto_worker_task_type_ok('image')
     or private.auto_worker_task_type_ok('development') then
    raise exception 'FAIL worker would consume studio/image/development tasks';
  end if;
  if not private.studio_ratio_ok('4:5', 1080, 1350) or not private.studio_ratio_ok('1.91:1', 1200, 628)
     or private.studio_ratio_ok('4:5', 1080, 1080) then
    raise exception 'FAIL 4:5 / 1.91:1 ratios';
  end if;
  raise notice 'ok: permissions + worker boundary + 4:5/1.91:1 ratios';
end $$;

set role authenticated;

-- 1) 등록: viewer 불가, 규격·유형 검증, editor 등록 → 작업 연결
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ begin
  begin perform public.studio_create('{"title":"x","deliverable":"ad_image"}'); raise exception 'FAIL viewer created';
  exception when insufficient_privilege then raise notice 'ok: viewer create blocked'; end;
  if jsonb_typeof(public.studio_list(10)) <> 'array' then raise exception 'FAIL viewer list'; end if;
end $$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare r jsonb; t public.work_tasks;
begin
  begin perform public.studio_create('{"title":"잘못된 규격","deliverable":"ad_image","brand":"화이트이치과","purpose":"p","channel":"instagram_feed","formats":[{"ratio":"1:1","width":1080,"height":1000}]}');
    raise exception 'FAIL bad ratio';
  exception when invalid_parameter_value then raise notice 'ok: ratio mismatch rejected'; end;
  begin perform public.studio_create('{"title":"유형","deliverable":"video","brand":"b","purpose":"p","channel":"other","formats":[]}');
    raise exception 'FAIL bad deliverable';
  exception when invalid_parameter_value then raise notice 'ok: deliverable rejected'; end;
  -- 범위 밖 채널(네이버·카카오·TikTok) 없음
  begin perform public.studio_create('{"title":"네이버","deliverable":"ad_image","brand":"b","purpose":"p","channel":"naver_blog","formats":[{"ratio":"1:1","width":1080,"height":1080}]}');
    raise exception 'FAIL naver channel';
  exception when check_violation then raise notice 'ok: naver channel rejected'; end;
  begin perform public.studio_create('{"title":"카카오","deliverable":"ad_image","brand":"b","purpose":"p","channel":"kakao_channel","formats":[{"ratio":"1:1","width":1080,"height":1080}]}');
    raise exception 'FAIL kakao channel';
  exception when check_violation then raise notice 'ok: kakao channel rejected'; end;

  r := public.studio_create(jsonb_build_object(
    'title', '12월 스케일링 이벤트', 'deliverable', 'ad_image', 'brand', '화이트이치과', 'branch', '본점',
    'purpose', '연말 스케일링 예약 유도', 'channel', 'instagram_feed',
    'formats', '[{"ratio":"1:1","width":1080,"height":1080},{"ratio":"4:3","width":1200,"height":900}]'::jsonb,
    'audience', '30~50대 직장인', 'required_copy', '["화이트이치과"]'::jsonb,
    'price_terms', '["스케일링 19,000원","1인 1회, 12월 31일까지"]'::jsonb, 'prohibitions', '["파격"]'::jsonb,
    'delivery_formats', '["png","svg"]'::jsonb));
  perform set_config('w2test.c1', r ->> 'content_id', false);
  select * into t from public.work_tasks where id = (r ->> 'task_id')::uuid;
  if t.task_type <> 'content_studio' or t.assigned_agent_id is not null or t.content_id <> (r ->> 'content_id')::uuid then
    raise exception 'FAIL task link %', to_jsonb(t);
  end if;
  raise notice 'ok: editor create + collab task link (unassigned, content_studio)';
end $$;

-- 2) 단계 전이·기획 필수·버전 저장 단계 제한
do $$
declare c uuid := current_setting('w2test.c1')::uuid;
begin
  begin perform public.studio_set_stage(c, 'production'); raise exception 'FAIL skip stage';
  exception when invalid_parameter_value then raise notice 'ok: stage skip blocked'; end;
  begin perform public.studio_save_version(c, pg_temp.body('h', 'p')); raise exception 'FAIL save in brief';
  exception when invalid_parameter_value then raise notice 'ok: save before production blocked'; end;
  perform public.studio_set_stage(c, 'plan', '기획 시작');
  begin perform public.studio_set_stage(c, 'copy_concept'); raise exception 'FAIL plan required';
  exception when invalid_parameter_value then raise notice 'ok: plan required'; end;
  perform public.studio_update_plan(c, '{"summary":"연말 검진 수요","key_message":"부담 없는 스케일링"}', null);
  perform public.studio_set_stage(c, 'copy_concept');
  perform public.studio_update_plan(c, null, '{"copy":["올해 잇몸 관리, 아직이라면"],"visual":"밝은 진료실, 단색 배경"}');
  perform public.studio_set_stage(c, 'production');
  begin perform public.studio_set_stage(c, 'cancelled'); raise exception 'FAIL editor cancel';
  exception when insufficient_privilege then raise notice 'ok: cancel requires admin'; end;
  raise notice 'ok: stage flow brief→plan→copy_concept→production';
end $$;
reset role;

-- 3) 에이전트 제작(claude-main) + 서버 검사
do $$
declare c uuid := current_setting('w2test.c1')::uuid; r jsonb; codes text[];
begin
  -- 가격 원문 불일치(쉼표 누락) + 금지 표현 + 의뢰서 금지어 + 규격 불일치
  r := public.agent_studio_save_version('claude-main', c,
         pg_temp.body('화이트이치과 완치 보장 파격 이벤트', '스케일링 19000원', '{}', 1, 1080, 1350, '4:5'), '초안');
  select array_agg(i ->> 'code') into codes from jsonb_array_elements(r -> 'lint' -> 'issues') i;
  if (r -> 'lint' ->> 'ok')::boolean or not codes @> array['PRICE_TERM_MISMATCH', 'BLOCKED_PHRASE', 'FORMAT_MISMATCH'] then
    raise exception 'FAIL lint %', r -> 'lint';
  end if;
  if (select count(*) from jsonb_array_elements(r -> 'lint' -> 'issues') i where i ->> 'code' = 'BLOCKED_PHRASE') < 3 then
    raise exception 'FAIL blocked phrases (완치·보장·파격) %', r -> 'lint';
  end if;
  begin perform public.agent_studio_save_version('claude-main', c, '{"schema":"other"}'); raise exception 'FAIL bad body';
  exception when invalid_parameter_value then raise notice 'ok: invalid body rejected'; end;
  r := public.agent_studio_save_version('claude-main', c, pg_temp.body('화이트이치과 연말 스케일링', '스케일링 19,000원'), '수정', 'A안');
  if not (r -> 'lint' ->> 'ok')::boolean or (r ->> 'version_no')::int <> 2 then raise exception 'FAIL good version %', r; end if;
  raise notice 'ok: server lint (verbatim price, blocked phrases, format) + agent version';
end $$;

-- 4) 모의 배경 → 승인 차단, 변경 요청 → 이전 버전 복원
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare c uuid := current_setting('w2test.c1')::uuid; r jsonb; a uuid;
begin
  r := public.studio_add_mock_background(c, '밝은 진료실', 7);
  a := (r ->> 'asset_id')::uuid;
  r := public.studio_save_version(c, pg_temp.body('화이트이치과 연말 스케일링', '스케일링 19,000원',
         jsonb_build_object('background', jsonb_build_object('asset_id', a))), '모의 배경 적용', 'B안');
  if not (r -> 'lint' -> 'has_mock')::boolean or (r -> 'lint' ->> 'ok')::boolean then raise exception 'FAIL mock lint %', r; end if;
  perform public.studio_set_stage(c, 'review');
  r := public.studio_get(c) -> 'gate';
  if (r ->> 'ok')::boolean or not (r -> 'reasons') ? 'MOCK_OUTPUT' then raise exception 'FAIL gate mock %', r; end if;
  begin perform public.studio_decide((public.studio_get(c) -> 'content' ->> 'current_version_id')::uuid, 'approve');
    raise exception 'FAIL editor decided';
  exception when insufficient_privilege then raise notice 'ok: editor cannot decide'; end;
  raise notice 'ok: mock output flagged, gate closed';
end $$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare c uuid := current_setting('w2test.c1')::uuid; v uuid; r jsonb;
begin
  v := (public.studio_get(c) -> 'content' ->> 'current_version_id')::uuid;
  begin perform public.studio_decide(v, 'approve'); raise exception 'FAIL mock approved';
  exception when insufficient_privilege then raise notice 'ok: approve blocked (mock, no reviews)'; end;
  perform public.studio_decide(v, 'changes', '모의 배경 제거 필요');
  -- v2(A안)를 복원 → v4 (owner 가 작성자)
  r := public.studio_restore_version((select id from public.content_versions where content_id = c and version_no = 2), null);
  if (r ->> 'version_no')::int <> 4 or not (r -> 'lint' ->> 'ok')::boolean then raise exception 'FAIL restore %', r; end if;
  perform public.studio_set_stage(c, 'review', '재검수 요청');
  raise notice 'ok: changes requested → restore v2 as v4 → review';
end $$;
reset role;

-- 5) 검수: 작성자 본인 거부, 항목 누락 거부, 중복 거부, 교차 검수
do $$
declare c uuid := current_setting('w2test.c1')::uuid; v uuid; s jsonb; r jsonb;
begin
  v := (public.studio_get(c) -> 'content' ->> 'current_version_id')::uuid;
  s := '{"korean_text":95,"typography_layout":90,"brand_consistency":90,"format_spec":100,"anatomy_photo":90,
         "medical_ad_compliance":95,"channel_fit":90,"price_terms_match":100,"final_visual":88}';
  begin perform public.agent_studio_submit_review('gpt-main', v, '{"korean_text":90}', 90, true); raise exception 'FAIL partial criteria';
  exception when invalid_parameter_value then raise notice 'ok: all 9 criteria required'; end;
  -- 총점은 서버 계산(평균 93.1). 다른 총점·모순된 합격 거부
  begin perform public.agent_studio_submit_review('gpt-main', v, s, 99, true); raise exception 'FAIL total mismatch';
  exception when invalid_parameter_value then raise notice 'ok: declared total must match criteria average'; end;
  begin perform public.agent_studio_submit_review('gpt-main', v, s || '{"medical_ad_compliance":0}', null, true);
    raise exception 'FAIL critical 0 passed';
  exception when invalid_parameter_value then raise notice 'ok: contradictory pass (critical item 0) rejected'; end;
  begin perform public.agent_studio_submit_review('gpt-main', v, s || '{"price_terms_match":85}', null, true);
    raise exception 'FAIL critical below min passed';
  exception when invalid_parameter_value then raise notice 'ok: critical item below 90 cannot pass'; end;
  begin perform public.agent_studio_submit_review('gpt-main', v, s, null, true, '[{"code":"X","severity":"fatal"}]');
    raise exception 'FAIL fatal issue passed';
  exception when invalid_parameter_value then raise notice 'ok: fatal issue cannot pass'; end;
  -- 신원 강제 설정을 켜면 게이트웨이를 거치지 않은 에이전트 검수는 거부(기존 정책 우회 없음)
  update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'true') where key = 'automation.agent_api';
  begin perform public.agent_studio_submit_review('gpt-main', v, s, null, true); raise exception 'FAIL unverified agent';
  exception when insufficient_privilege then raise notice 'ok: verified identity enforced for agent_studio_*'; end;
  update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'false') where key = 'automation.agent_api';
  r := public.agent_studio_submit_review('gpt-main', v, s, 93, true, '[]', '가격·조건 원문 일치, 금지 표현 없음');
  if (select total_score from public.quality_reviews where id = (r ->> 'review_id')::uuid) <> 93.1 then
    raise exception 'FAIL stored total must be server average';
  end if;
  if (r -> 'gate' ->> 'ok')::boolean or (r -> 'gate' ->> 'passing_reviewers')::int <> 1
     or not (r -> 'gate' -> 'reasons') ? 'HUMAN_VISUAL_REVIEW_REQUIRED' then raise exception 'FAIL gate after 1 %', r; end if;
  begin perform public.agent_studio_submit_review('gpt-main', v, s, null, true); raise exception 'FAIL duplicate';
  exception when unique_violation then raise notice 'ok: duplicate review rejected'; end;
  perform set_config('w2test.v1', v::text, false);
  perform set_config('w2test.scores', s::text, false);
end $$;

set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$ begin
  begin perform public.studio_submit_review(current_setting('w2test.v1')::uuid, current_setting('w2test.scores')::jsonb, 95, true);
    raise exception 'FAIL self review (owner authored v4)';
  exception when insufficient_privilege then raise notice 'ok: author self review blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$ begin
  begin perform public.studio_submit_review(current_setting('w2test.v1')::uuid, current_setting('w2test.scores')::jsonb, 95, true);
    raise exception 'FAIL viewer review';
  exception when insufficient_privilege then raise notice 'ok: viewer review blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare r jsonb;
begin
  r := public.studio_submit_review(current_setting('w2test.v1')::uuid, current_setting('w2test.scores')::jsonb, null, true, '[]', '최종 시각 검수 합격');
  if not (r -> 'gate' ->> 'ok')::boolean then raise exception 'FAIL gate should open %', r; end if;
  raise notice 'ok: cross review (gpt-main + editor) opens gate';
end $$;

-- 6) 승인 → 잠금, 발행 가능, 이후 변경 불가
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare c uuid := current_setting('w2test.c1')::uuid; v uuid := current_setting('w2test.v1')::uuid; g jsonb;
begin
  begin perform public.studio_decide((select id from public.content_versions where content_id = c and version_no = 3), 'reject');
    raise exception 'FAIL decision on old version';
  exception when invalid_parameter_value then raise notice 'ok: decisions only for current version'; end;
  perform public.studio_decide(v, 'approve', '승인', 5);
  g := public.studio_get(c);
  if jsonb_array_length(g -> 'manifests') <> 1 or not (g -> 'publish_check' ->> 'ok')::boolean then
    raise exception 'FAIL manifest/publish check %', g -> 'publish_check';
  end if;
  if g -> 'brief' ->> 'stage' <> 'approved' or g -> 'content' ->> 'status' <> 'completed'
     or not public.studio_is_publishable(c)
     or (select count(*) from public.approvals where version_id = v and status = 'approved') <> 1 then
    raise exception 'FAIL approve state %', g -> 'brief';
  end if;
  begin perform public.studio_save_version(c, pg_temp.body('x', 'y')); raise exception 'FAIL save after approve';
  exception when invalid_parameter_value then raise notice 'ok: closed content rejects new versions'; end;
  begin perform public.studio_set_stage(c, 'cancelled'); raise exception 'FAIL cancel approved';
  exception when invalid_parameter_value then raise notice 'ok: approved cannot be cancelled'; end;
  raise notice 'ok: approve locks version, manifest, publishable';
end $$;

-- 6-1) 발행 준비(데이터만): 금지 표현·페이지 순서·채널 검증, 스냅샷 해시
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare c uuid := current_setting('w2test.c1')::uuid; r jsonb;
begin
  begin perform public.studio_save_publish_plan(c, '{"channel":"naver_blog","caption":"x"}'); raise exception 'FAIL naver plan';
  exception when invalid_parameter_value then raise notice 'ok: out-of-scope channel rejected'; end;
  begin perform public.studio_save_publish_plan(c, '{"channel":"instagram_feed","caption":"통증 없는 스케일링"}'); raise exception 'FAIL caption';
  exception when invalid_parameter_value then raise notice 'ok: blocked phrase in caption rejected'; end;
  begin perform public.studio_save_publish_plan(c, '{"channel":"instagram_feed","caption":"c","page_order":[1,1]}'); raise exception 'FAIL order';
  exception when invalid_parameter_value then raise notice 'ok: page order must be permutation'; end;
  begin perform public.studio_save_publish_plan(c, '{"channel":"threads","caption":"c","link_url":"http://x.test"}'); raise exception 'FAIL http';
  exception when check_violation then raise notice 'ok: https link only'; end;
  r := public.studio_save_publish_plan(c, '{"channel":"instagram_feed","caption":"연말 잇몸 관리, 정기 스케일링으로","hashtags":["#스케일링","잇몸관리"],"link_url":"https://example.com/r","account_ref":"본점 인스타그램"}');
  if jsonb_array_length(r -> 'warnings') <> 0 or length(r ->> 'snapshot_sha256') <> 64 then raise exception 'FAIL plan %', r; end if;
  r := public.studio_save_publish_plan(c, '{"channel":"google_business_profile","caption":"c"}');
  if not (r -> 'warnings') ? 'CHANNEL_PERMISSION_UNVERIFIED' then raise exception 'FAIL conditional channel warning %', r; end if;
  perform set_config('w2test.plan1', r ->> 'plan_id', false);
  raise notice 'ok: publish plan (data only) + snapshot hash + conditional channel warning';
end $$;
reset role;
do $$ begin
  begin update public.studio_release_manifests set manifest = manifest || '{"x":1}'; raise exception 'FAIL manifest updated';
  exception when insufficient_privilege then raise notice 'ok: manifest immutable'; end;
  begin delete from public.studio_release_manifests; raise exception 'FAIL manifest deleted';
  exception when insufficient_privilege then raise notice 'ok: manifest undeletable'; end;
  begin update public.studio_publish_plans set caption = 'tamper' where id = current_setting('w2test.plan1')::uuid;
    raise exception 'FAIL plan edited';
  exception when insufficient_privilege then raise notice 'ok: publish plan snapshot immutable'; end;
end $$;
do $$ begin
  begin update public.content_versions set change_note = 'tamper' where id = current_setting('w2test.v1')::uuid;
    raise exception 'FAIL locked version updated';
  exception when insufficient_privilege then raise notice 'ok: locked version immutable (even as owner role)'; end;
  begin delete from public.content_versions where id = current_setting('w2test.v1')::uuid; raise exception 'FAIL locked deleted';
  exception when insufficient_privilege then raise notice 'ok: locked version undeletable'; end;
end $$;

-- 7) 불합격 검수가 있으면 승인 불가 (카드뉴스 3페이지)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare r jsonb; c uuid;
begin
  r := public.studio_create(jsonb_build_object('title', '잇몸 관리 카드뉴스', 'deliverable', 'card_news', 'brand', '화이트이치과',
    'purpose', '정보 제공', 'channel', 'instagram_feed', 'page_count', 3,
    'formats', '[{"ratio":"1:1","width":1080,"height":1080}]'::jsonb));
  c := (r ->> 'content_id')::uuid;
  perform set_config('w2test.c2', c::text, false);
  perform public.studio_set_stage(c, 'plan');
  perform public.studio_update_plan(c, '{"summary":"s"}', null);
  perform public.studio_set_stage(c, 'copy_concept');
  perform public.studio_update_plan(c, null, '{"copy":["c"]}');
  perform public.studio_set_stage(c, 'production');
end $$;
reset role;
do $$
declare c uuid := current_setting('w2test.c2')::uuid; r jsonb; v uuid; s jsonb := current_setting('w2test.scores')::jsonb;
begin
  r := public.agent_studio_save_version('claude-main', c, pg_temp.body('잇몸 관리 3단계', '', '{}', 2), '2페이지');
  if (r -> 'lint' ->> 'ok')::boolean then raise exception 'FAIL page count lint'; end if;
  r := public.agent_studio_save_version('claude-main', c, pg_temp.body('잇몸 관리 3단계', '', '{}', 3), '3페이지');
  v := (r ->> 'version_id')::uuid;
  if not (r -> 'lint' ->> 'ok')::boolean then raise exception 'FAIL card news lint %', r; end if;
  update public.studio_briefs set stage = 'review' where content_id = c;  -- (단계 이동은 위에서 검증함)
  perform public.agent_studio_submit_review('gpt-main', v, s, null, false, '[{"code":"TYPO","detail":"2페이지 줄바꿈"}]', '불합격');
  begin perform public.agent_studio_submit_review('claude-main', v, s, 99, true); raise exception 'FAIL author agent review';
  exception when insufficient_privilege then raise notice 'ok: author agent cannot review'; end;
  r := private.studio_gate(v);
  if (r ->> 'ok')::boolean or not (r -> 'reasons') ? 'FAILED_REVIEW_EXISTS' then raise exception 'FAIL failed review gate %', r; end if;
  raise notice 'ok: failed review blocks approval';
end $$;

-- 8) 저장소·자산: 경로·MIME·크기·메타데이터·잠금·민감 자산·외부 전송 금지
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare c uuid := current_setting('w2test.c2')::uuid; p text := c::text || '/11111111-2222-4333-8444-555555555555.png';
begin
  insert into storage.objects (bucket_id, name, metadata)
  values ('content-studio', p, '{"size":2048,"mimetype":"image/png","eTag":"\"e1\""}');
  begin insert into storage.objects (bucket_id, name, metadata)
    values ('content-studio', gen_random_uuid()::text || '/11111111-2222-4333-8444-555555555555.png', '{}');
    raise exception 'FAIL upload to unknown content';
  exception when insufficient_privilege then raise notice 'ok: upload to unknown content blocked'; end;
  begin insert into storage.objects (bucket_id, name, metadata) values ('content-studio', c::text || '/x.svg', '{}');
    raise exception 'FAIL svg upload';
  exception when insufficient_privilege then raise notice 'ok: non-image extension blocked'; end;
  begin insert into storage.objects (bucket_id, name, metadata)
    values ('content-studio', current_setting('w2test.c1') || '/21111111-2222-4333-8444-555555555555.png', '{}');
    raise exception 'FAIL upload to approved content';
  exception when insufficient_privilege then raise notice 'ok: upload to closed content blocked'; end;
  begin perform public.studio_register_asset(c, p, 'image/png', 9999, 100, 100, 'logo', false, 'none', null, repeat('a', 64));
    raise exception 'FAIL size mismatch';
  exception when invalid_parameter_value then raise notice 'ok: storage metadata mismatch rejected'; end;
  begin perform public.studio_register_asset(c, p, 'image/svg+xml', 2048, 100, 100, 'logo', false, 'none', null, repeat('a', 64));
    raise exception 'FAIL mime';
  exception when invalid_parameter_value then raise notice 'ok: mime allowlist'; end;
  begin perform public.studio_register_asset(c, current_setting('w2test.c1') || '/11111111-2222-4333-8444-555555555555.png',
      'image/png', 2048, 100, 100, 'logo', false, 'none', null, repeat('a', 64));
    raise exception 'FAIL cross-content path';
  exception when invalid_parameter_value then raise notice 'ok: closed/cross content asset rejected'; end;
  perform set_config('w2test.a1', public.studio_register_asset(c, p, 'image/png', 2048, 800, 600, 'clinical_photo', false,
                                    'none', null, repeat('b', 64), 'case.png') ->> 'asset_id', false);
  begin perform public.studio_register_asset(c, p, 'image/png', 2048, 800, 600, 'reference', false, 'none', null, repeat('b', 64));
    raise exception 'FAIL double register';
  exception when unique_violation then raise notice 'ok: same object cannot be registered twice'; end;
  begin insert into storage.objects (bucket_id, name, metadata) values ('content-studio', p, '{}');
    raise exception 'FAIL re-create registered path';
  exception when insufficient_privilege or unique_violation then raise notice 'ok: registered path cannot be re-created'; end;
end $$;
reset role;
do $$
declare a public.content_assets;
begin
  select * into a from public.content_assets where id = current_setting('w2test.a1')::uuid;
  if not a.locked or a.sensitivity <> 'clinical' or a.external_transfer_allowed then raise exception 'FAIL clinical defaults %', to_jsonb(a); end if;
  begin update public.content_assets set sha256 = repeat('c', 64) where id = a.id; raise exception 'FAIL locked asset changed';
  exception when insufficient_privilege then raise notice 'ok: locked asset immutable'; end;
  begin update public.content_assets set external_transfer_allowed = true where id = a.id; raise exception 'FAIL external transfer';
  exception when check_violation then raise notice 'ok: external transfer forbidden (3-A)'; end;
  update public.studio_briefs set stage = 'revision' where content_id = current_setting('w2test.c2')::uuid;
  if not exists (select 1 from jsonb_array_elements(
       (public.agent_studio_save_version('claude-main', current_setting('w2test.c2')::uuid,
          pg_temp.body('잇몸 관리 3단계', '', jsonb_build_object('photo', jsonb_build_object('asset_id', a.id)), 3)) -> 'lint' -> 'issues')) i
       where i ->> 'code' = 'SENSITIVE_NO_CONSENT') then
    raise exception 'FAIL sensitive asset without consent';
  end if;
  if (public.agent_studio_get('gpt-main', current_setting('w2test.c2')::uuid) -> 'assets' -> 0) ? 'storage_path' then
    raise exception 'FAIL agent sees storage path';
  end if;
  raise notice 'ok: clinical photo locked, consent required, no external transfer, agent view hides path';
end $$;

-- 9) 직접 쓰기 차단·감사 로그
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$ begin
  begin update public.content_versions set body = '{}' where content_id = current_setting('w2test.c2')::uuid; raise exception 'FAIL direct version update';
  exception when insufficient_privilege then raise notice 'ok: direct version write blocked (owner)'; end;
  begin insert into public.content_assets (content_id, asset_type) values (current_setting('w2test.c2')::uuid, 'image');
    raise exception 'FAIL direct asset insert';
  exception when insufficient_privilege then raise notice 'ok: direct asset write blocked'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  if (select count(*) from storage.objects) <> 0 then raise exception 'FAIL stranger sees storage objects'; end if;
  begin perform public.studio_list(10); raise exception 'FAIL stranger list';
  exception when insufficient_privilege then raise notice 'ok: stranger blocked (storage rows 0, rpc denied)'; end;
end $$;
reset role;

-- 10) 자산 무결성·서버 SHA-256 검증·승인 매니페스트·철회·삭제 순서 (실패 시 닫힘)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare r jsonb; c uuid; p text;
begin
  r := public.studio_create(jsonb_build_object('title', '시설 사진 광고', 'deliverable', 'ad_image', 'brand', '화이트이치과',
    'purpose', '시설 소개', 'channel', 'facebook_page', 'formats', '[{"ratio":"4:5","width":1080,"height":1350}]'::jsonb));
  c := (r ->> 'content_id')::uuid;
  perform set_config('w2test.c3', c::text, false);
  perform public.studio_set_stage(c, 'plan'); perform public.studio_update_plan(c, '{"s":1}', null);
  perform public.studio_set_stage(c, 'copy_concept'); perform public.studio_update_plan(c, null, '{"c":1}');
  perform public.studio_set_stage(c, 'production');
  p := c::text || '/31111111-2222-4333-8444-555555555555.png';
  insert into storage.objects (bucket_id, name, metadata) values ('content-studio', p, '{"size":4096,"mimetype":"image/png","eTag":"\"f1\""}');
  r := public.studio_register_asset(c, p, 'image/png', 4096, 1080, 1350, 'facility_photo', false, 'none', null, repeat('d', 64), 'lobby.png');
  perform set_config('w2test.a3', r ->> 'asset_id', false);
  perform set_config('w2test.p3', p, false);
  -- 같은 콘텐츠·같은 작업(파일 이름) 결과를 다른 확장자로 재등록 → 유니크 위반(원자적 중복 방지)
  insert into storage.objects (bucket_id, name, metadata)
  values ('content-studio', replace(p, '.png', '.jpg'), '{"size":4096,"mimetype":"image/jpeg","eTag":"\"f9\""}');
  begin perform public.studio_register_asset(c, replace(p, '.png', '.jpg'), 'image/jpeg', 4096, 1080, 1350, 'other', false, 'none', null, repeat('d', 64));
    raise exception 'FAIL same stem other extension';
  exception when unique_violation then raise notice 'ok: same content/file stem blocked regardless of extension'; end;
  begin perform public.svc_studio_asset_verified((r ->> 'asset_id')::uuid, auth.uid(), null, null, 4096, repeat('d', 64), 'image/png');
    raise exception 'FAIL editor called svc';
  exception when insufficient_privilege then raise notice 'ok: svc_studio_* not callable by users'; end;
end $$;
reset role;
do $$
declare c uuid := current_setting('w2test.c3')::uuid; a uuid := current_setting('w2test.a3')::uuid; r jsonb; v uuid;
        s jsonb := current_setting('w2test.scores')::jsonb; oid uuid;
begin
  r := public.agent_studio_save_version('claude-main', c,
         pg_temp.body('화이트이치과 진료실', '', jsonb_build_object('photo', jsonb_build_object('asset_id', a)), 1, 1080, 1350, '4:5'), '시설');
  v := (r ->> 'version_id')::uuid;
  perform set_config('w2test.v3', v::text, false);
  update public.studio_briefs set stage = 'review' where content_id = c;
  perform public.agent_studio_submit_review('gpt-main', v, s, null, true);
  r := private.studio_gate(v);
  if not (r -> 'reasons') ? 'ASSET_INTEGRITY:ASSET_NOT_VERIFIED' then raise exception 'FAIL unverified asset gate %', r; end if;
  -- 서버 검증: 다른 객체 지문이면 거부, 해시 불일치면 mismatch
  select storage_object_id into oid from public.content_assets where id = a;
  begin perform public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000004', gen_random_uuid(), '"f1"', 4096, repeat('d', 64), 'image/png');
    raise exception 'FAIL changed object verified';
  exception when invalid_parameter_value then raise notice 'ok: verify rejects different object'; end;
  begin perform public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000002', oid, '"f1"', 4096, repeat('d', 64), 'image/png');
    raise exception 'FAIL viewer verify';
  exception when insufficient_privilege then raise notice 'ok: verify requires editor user'; end;
  r := public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000004', oid, '"f1"', 4096, repeat('e', 64), 'image/png');
  if r ->> 'sha256_source' <> 'mismatch' or not (private.studio_gate(v) -> 'reasons') ? 'ASSET_INTEGRITY:ASSET_HASH_MISMATCH' then
    raise exception 'FAIL hash mismatch %', r;
  end if;
  raise notice 'ok: verification-failed (mismatch) asset excluded from final gate';
  r := public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000004', oid, '"f1"', 4096, repeat('d', 64), 'image/jpeg');
  if r ->> 'sha256_source' <> 'mismatch' then raise exception 'FAIL sniffed mime mismatch %', r; end if;
  r := public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000004', oid, '"f1"', 4096, repeat('d', 64), 'image/png');
  if r ->> 'sha256_source' <> 'server_verified' then raise exception 'FAIL verify %', r; end if;
  -- 저장 객체 교체(같은 경로, 다른 내용) → 무결성 실패
  update storage.objects set metadata = metadata || '{"eTag":"\"f2\""}' where name = current_setting('w2test.p3');
  if not (private.studio_gate(v) -> 'reasons') ? 'ASSET_INTEGRITY:ASSET_CHANGED' then raise exception 'FAIL replaced object gate'; end if;
  update storage.objects set metadata = metadata || '{"eTag":"\"f1\""}' where name = current_setting('w2test.p3');
  raise notice 'ok: server SHA-256 verification + replaced object detected';
end $$;

set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
select public.studio_submit_review(current_setting('w2test.v3')::uuid, current_setting('w2test.scores')::jsonb, null, true) is not null as human_review;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare c uuid := current_setting('w2test.c3')::uuid; v uuid := current_setting('w2test.v3')::uuid; n integer; chk jsonb;
begin
  perform public.studio_decide(v, 'approve', '승인');
  if not public.studio_is_publishable(c) then raise exception 'FAIL c3 publishable %', public.studio_publish_check(c); end if;
  if (select jsonb_array_length(manifest -> 'assets') from public.studio_release_manifests where version_id = v) <> 1 then
    raise exception 'FAIL manifest assets';
  end if;
  -- 승인된 건의 등록 자산은 admin 도 저장소에서 삭제 불가(0행)
  delete from storage.objects where name = current_setting('w2test.p3');
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL approved asset deleted'; end if;
  perform public.studio_save_publish_plan(c, '{"channel":"instagram_story","caption":"시설 안내"}');
  chk := public.studio_get(c) -> 'publish_plans' -> 0;
  if not (chk -> 'warnings') ? 'RATIO_NOT_RECOMMENDED:4:5' then raise exception 'FAIL ratio warning %', chk; end if;
  raise notice 'ok: approved asset protected from deletion, ratio warning';
end $$;
reset role;
-- 서비스 키 등으로 정책을 우회해 객체가 사라져도 발행 판정은 닫힌다
do $$
declare c uuid := current_setting('w2test.c3')::uuid; chk jsonb;
begin
  delete from storage.objects where name = current_setting('w2test.p3');
  chk := private.studio_publish_check(c);
  if (chk ->> 'ok')::boolean or not exists (select 1 from jsonb_array_elements_text(chk -> 'reasons') x where x like 'ASSET_INTEGRITY:ASSET_MISSING%') then
    raise exception 'FAIL missing object still publishable %', chk;
  end if;
  -- 같은 경로 재생성(다른 객체 id)도 닫힘
  insert into storage.objects (bucket_id, name, metadata) values ('content-studio', current_setting('w2test.p3'), '{"size":4096,"mimetype":"image/png","eTag":"\"f1\""}');
  if private.studio_is_publishable(c) then raise exception 'FAIL re-created object publishable'; end if;
  raise notice 'ok: fail closed on missing / re-created object';
end $$;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$ begin
  begin perform public.studio_withdraw(current_setting('w2test.c3')::uuid, '테스트'); raise exception 'FAIL editor withdraw';
  exception when insufficient_privilege then raise notice 'ok: withdraw requires admin'; end;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare c uuid := current_setting('w2test.c1')::uuid; r jsonb; n integer;
begin
  r := public.studio_withdraw(c, '가격 변경으로 철회');
  if (r ->> 'cancelled_plans')::int <> 2 or public.studio_is_publishable(c)
     or not (public.studio_publish_check(c) -> 'reasons') ? 'MANIFEST_REVOKED' then
    raise exception 'FAIL withdraw %', r;
  end if;
  begin perform public.studio_save_publish_plan(c, '{"channel":"threads","caption":"c"}'); raise exception 'FAIL plan after withdraw';
  exception when insufficient_privilege then raise notice 'ok: withdrawn content cannot get publish plans'; end;
  perform public.studio_set_stage(c, 'revision', '재작업');
  -- c3: 철회 후에는 자산 삭제 가능
  perform public.studio_withdraw(current_setting('w2test.c3')::uuid, '사진 교체');
  delete from storage.objects where name = current_setting('w2test.p3');
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'FAIL delete after withdraw'; end if;
  raise notice 'ok: withdraw revokes publishability, cancels plans, then allows asset deletion / rework';
end $$;
reset role;
do $$ begin
  if (select count(*) from public.audit_logs where action like 'studio.%') < 15 then raise exception 'FAIL studio audit count'; end if;
  if (select count(*) from public.studio_stage_events where content_id = current_setting('w2test.c1')::uuid) < 8 then
    raise exception 'FAIL stage history';
  end if;
  raise notice 'ok: audit + stage history';
end $$;

\echo ' ALL STUDIO TESTS PASSED'
