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
  raise notice 'ok: permissions + worker boundary';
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
  r := public.agent_studio_submit_review('gpt-main', v, s, 92, true, '[]', '가격·조건 원문 일치, 금지 표현 없음');
  if (r -> 'gate' ->> 'ok')::boolean or (r -> 'gate' ->> 'passing_reviewers')::int <> 1 then raise exception 'FAIL gate after 1 %', r; end if;
  begin perform public.agent_studio_submit_review('gpt-main', v, s, 92, true); raise exception 'FAIL duplicate';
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
  r := public.studio_submit_review(current_setting('w2test.v1')::uuid, current_setting('w2test.scores')::jsonb, 90, true, '[]', '최종 시각 검수 합격');
  if not (r -> 'gate' ->> 'ok')::boolean then raise exception 'FAIL gate should open %', r; end if;
  raise notice 'ok: cross review (gpt-main + editor) opens gate';
end $$;

-- 6) 승인 → 잠금, 발행 가능, 이후 변경 불가
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', false);
do $$
declare c uuid := current_setting('w2test.c1')::uuid; v uuid := current_setting('w2test.v1')::uuid; g jsonb;
begin
  perform public.studio_decide(v, 'approve', '승인', 5);
  g := public.studio_get(c);
  if g -> 'brief' ->> 'stage' <> 'approved' or g -> 'content' ->> 'status' <> 'completed'
     or not public.studio_is_publishable(c)
     or (select count(*) from public.approvals where version_id = v and status = 'approved') <> 1 then
    raise exception 'FAIL approve state %', g -> 'brief';
  end if;
  begin perform public.studio_save_version(c, pg_temp.body('x', 'y')); raise exception 'FAIL save after approve';
  exception when invalid_parameter_value then raise notice 'ok: closed content rejects new versions'; end;
  begin perform public.studio_set_stage(c, 'cancelled'); raise exception 'FAIL cancel approved';
  exception when invalid_parameter_value then raise notice 'ok: approved cannot be cancelled'; end;
  raise notice 'ok: approve locks version, publishable';
end $$;
reset role;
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
  perform public.agent_studio_submit_review('gpt-main', v, s, 70, false, '[{"code":"TYPO","detail":"2페이지 줄바꿈"}]', '불합격');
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
  values ('content-studio', p, '{"size":2048,"mimetype":"image/png"}');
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
do $$ begin
  if (select count(*) from public.audit_logs where action like 'studio.%') < 15 then raise exception 'FAIL studio audit count'; end if;
  if (select count(*) from public.studio_stage_events where content_id = current_setting('w2test.c1')::uuid) < 8 then
    raise exception 'FAIL stage history';
  end if;
  raise notice 'ok: audit + stage history';
end $$;

\echo ' ALL STUDIO TESTS PASSED'
