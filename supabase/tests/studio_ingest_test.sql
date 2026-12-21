-- 검증 PNG 적재 경로(netlify/lib/studio/assetIngest.ts) 의 실제 DB 정책 시험 — 로컬 PostgreSQL + local_supabase_stub.sql
-- 모듈이 보내는 순서(단계 조회 → 기존 행 조회 → Storage insert → studio_register_asset → svc_studio_asset_verified)를
-- 실제 RLS·RPC 로 재현한다. Storage HTTP 서버는 없으므로 객체 insert 는 storage.objects 정책 단위(메타데이터는 가상).
-- 사용자: ...001 owner, ...002 viewer, ...003 비관리자, ...004 editor (rls_test). 이미지·해시는 가상 값(비환자).
\set ON_ERROR_STOP 1

set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare r jsonb; c uuid; p text := '/7a1b2c3d-4e5f-5a6b-8c7d-0e1f2a3b4c5d.png'; h text := repeat('a', 64); n int;
begin
  r := public.studio_create(jsonb_build_object('title', '적재 시험(fixture)', 'deliverable', 'ad_image', 'brand', '화이트이치과',
    'purpose', '적재 실증', 'channel', 'instagram_feed', 'formats', '[{"ratio":"1:1","width":1080,"height":1080}]'::jsonb));
  c := (r ->> 'content_id')::uuid;
  perform public.studio_set_stage(c, 'plan'); perform public.studio_update_plan(c, '{"s":1}', null);
  perform public.studio_set_stage(c, 'copy_concept'); perform public.studio_update_plan(c, null, '{"c":1}');
  perform public.studio_set_stage(c, 'production');
  p := c::text || p;
  perform set_config('w2ing.c', c::text, false);
  perform set_config('w2ing.p', p, false);
  -- 단계 조회(사용자 RLS)
  if (select stage from public.studio_briefs where content_id = c) <> 'production' then raise exception 'FAIL stage lookup'; end if;
  -- 최초 적재: 객체 insert(정책) → 등록 → client_declared
  insert into storage.objects (bucket_id, name, metadata) values ('content-studio', p, '{"size":2178,"mimetype":"image/png","eTag":"\"e1\""}');
  r := public.studio_register_asset(c, p, 'image/png', 2178, 64, 64, 'reference', false, 'none', null, h, 'ingest-fixture-aaaaaaaaaaaa.png');
  if r ->> 'sha256_source' <> 'client_declared' then raise exception 'FAIL register %', r; end if;
  perform set_config('w2ing.a', r ->> 'asset_id', false);
  -- 재시도: 조회로 같은 행 발견, 같은 경로 재업로드·재등록은 정책상 불가(덮어쓰기 없음)
  select count(*) into n from public.content_assets where content_id = c and storage_path = p and id = (r ->> 'asset_id')::uuid;
  if n <> 1 then raise exception 'FAIL retry lookup'; end if;
  begin insert into storage.objects (bucket_id, name, metadata) values ('content-studio', p, '{}'); raise exception 'FAIL re-upload';
  exception when insufficient_privilege or unique_violation then null; end;
  begin perform public.studio_register_asset(c, p, 'image/png', 2178, 64, 64, 'reference', false, 'none', null, h, 'x.png');
    raise exception 'FAIL double register';
  exception when unique_violation then null; end;
  raise notice 'ok: ingest first upload + register (client_declared), retry reuses same row';
end $$;

-- 읽기 전용·비관리자: 단계 조회·업로드·등록 불가
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$
declare c uuid := current_setting('w2ing.c')::uuid;
begin
  begin insert into storage.objects (bucket_id, name, metadata)
    values ('content-studio', c::text || '/8a1b2c3d-4e5f-5a6b-8c7d-0e1f2a3b4c5d.png', '{}'); raise exception 'FAIL viewer upload';
  exception when insufficient_privilege then null; end;
  begin perform public.studio_register_asset(c, current_setting('w2ing.p'), 'image/png', 2178, 64, 64, 'reference', false, 'none', null, repeat('a', 64), 'x.png');
    raise exception 'FAIL viewer register';
  exception when insufficient_privilege then null; end;
  raise notice 'ok: viewer cannot upload/register';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', false);
do $$ begin
  if exists (select 1 from public.studio_briefs where content_id = current_setting('w2ing.c')::uuid)
     or exists (select 1 from public.content_assets where content_id = current_setting('w2ing.c')::uuid) then
    raise exception 'FAIL non-admin sees content/asset (module → CONTENT_NOT_FOUND)';
  end if;
  raise notice 'ok: non-admin stage lookup empty';
end $$;
reset role;

-- 서버 검증(service_role 경로): 발행 차단 → server_verified, 재시도·다른 편집자 재검증 같은 자산, 읽기 전용 거부
do $$
declare a uuid := current_setting('w2ing.a')::uuid; oid uuid; r jsonb; body jsonb;
begin
  body := jsonb_build_object('pages', jsonb_build_array(jsonb_build_object('photo', jsonb_build_object('asset_id', a))));
  if private.studio_asset_integrity(body) -> 0 ->> 'code' <> 'ASSET_NOT_VERIFIED' then raise exception 'FAIL unverified not blocked'; end if;
  select storage_object_id into oid from public.content_assets where id = a;
  r := public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000004', oid, '"e1"', 2178, repeat('b', 64), 'image/png');
  if r ->> 'sha256_source' <> 'mismatch' or private.studio_asset_integrity(body) -> 0 ->> 'code' <> 'ASSET_HASH_MISMATCH' then
    raise exception 'FAIL mismatch not blocked %', r;
  end if;
  r := public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000004', oid, '"e1"', 2178, repeat('a', 64), 'image/png');
  if r ->> 'sha256_source' <> 'server_verified' or (r ->> 'asset_id')::uuid <> a or private.studio_asset_integrity(body) <> '[]' then
    raise exception 'FAIL verify %', r;
  end if;
  -- 재사용 재검증: 다른 편집자(owner)는 허용(건 소유자 개념 없음), 읽기 전용·비관리자는 42501
  r := public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000001', oid, '"e1"', 2178, repeat('a', 64), 'image/png');
  if (r ->> 'asset_id')::uuid <> a or r ->> 'sha256_source' <> 'server_verified' then raise exception 'FAIL reuse other editor'; end if;
  begin perform public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000002', oid, '"e1"', 2178, repeat('a', 64), 'image/png');
    raise exception 'FAIL viewer reverify';
  exception when insufficient_privilege then null; end;
  begin perform public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000003', oid, '"e1"', 2178, repeat('a', 64), 'image/png');
    raise exception 'FAIL stranger reverify';
  exception when insufficient_privilege then null; end;
  -- 객체 교체 후 재사용 검증 거부 + 발행 차단
  update storage.objects set metadata = metadata || '{"eTag":"\"e2\""}' where name = current_setting('w2ing.p');
  begin perform public.svc_studio_asset_verified(a, '00000000-0000-0000-0000-000000000004', oid, '"e2"', 2178, repeat('a', 64), 'image/png');
    raise exception 'FAIL changed object reverified';
  exception when invalid_parameter_value then null; end;
  if private.studio_asset_integrity(body) -> 0 ->> 'code' <> 'ASSET_CHANGED' then raise exception 'FAIL changed not blocked'; end if;
  update storage.objects set metadata = metadata || '{"eTag":"\"e1\""}' where name = current_setting('w2ing.p');
  raise notice 'ok: verify gate (not_verified/mismatch/changed blocked), same asset id on re-verify, viewer/stranger rejected';
end $$;

-- 미리보기·내보내기 근거: studio_get 자산 목록(viewer 조회) + 객체 select 정책
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', false);
do $$
declare x jsonb;
begin
  select e into x from jsonb_array_elements(public.studio_get(current_setting('w2ing.c')::uuid) -> 'assets') e
   where e ->> 'id' = current_setting('w2ing.a');
  if x is null or x ->> 'storage_path' <> current_setting('w2ing.p') or x ->> 'sha256_source' <> 'server_verified' then
    raise exception 'FAIL studio_get asset %', x;
  end if;
  if not exists (select 1 from storage.objects where bucket_id = 'content-studio' and name = current_setting('w2ing.p')) then
    raise exception 'FAIL viewer cannot read object for preview';
  end if;
  raise notice 'ok: ingested asset listed in studio_get with storage_path (preview/export)';
end $$;

-- 허용되지 않는 건 상태: 종료 건이면 새 업로드·등록 불가(모듈은 단계 조회에서 CONTENT_CLOSED)
reset role;
update public.studio_briefs set stage = 'cancelled' where content_id = current_setting('w2ing.c')::uuid;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', false);
do $$
declare c uuid := current_setting('w2ing.c')::uuid; p text := c::text || '/9a1b2c3d-4e5f-5a6b-8c7d-0e1f2a3b4c5d.png';
begin
  begin insert into storage.objects (bucket_id, name, metadata) values ('content-studio', p, '{"size":1,"mimetype":"image/png"}');
    raise exception 'FAIL upload to closed content';
  exception when insufficient_privilege then null; end;
  begin perform public.studio_register_asset(c, current_setting('w2ing.p'), 'image/png', 2178, 64, 64, 'reference', false, 'none', null, repeat('a', 64), 'x.png');
    raise exception 'FAIL register to closed content';
  exception when invalid_parameter_value then null; end;
  raise notice 'ok: closed content rejects upload/register';
end $$;
reset role;
select 'studio_ingest_test PASSED' as result;
