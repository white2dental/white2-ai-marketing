-- scripts/test-postgrest.sh 전용 가상 데이터(rls_test·studio_test 뒤). 고정 id = md5(이름)::uuid
\set ON_ERROR_STOP 1
do $$
declare c uuid; m uuid; h uuid := md5('w2pg-hidden')::uuid;
begin
  insert into public.contents (content_type, title) values ('sns_post', '발행 관리 시험') returning id into c;
  with v as (insert into public.content_versions (content_id, version_no) values (c, 1), (c, 2) returning id, version_no)
  insert into public.studio_release_manifests (id, content_id, version_id, manifest, manifest_sha256)
    select case version_no when 2 then h else gen_random_uuid() end, c, id, '{}', repeat('a', 64) from v;
  select id into m from public.studio_release_manifests where content_id = c and id <> h;
  insert into public.studio_publish_plans (id, content_id, manifest_id, channel, status, page_order, snapshot, snapshot_sha256)
    values (md5('w2pg-ready')::uuid, c, m, 'instagram_feed', 'draft', '{1}', '{}', repeat('b', 64)),
           (md5('w2pg-cancelled')::uuid, c, m, 'facebook_page', 'draft', '{1}', '{}', repeat('b', 64)),
           (md5('w2pg-unverified')::uuid, c, h, 'threads', 'draft', '{1}', '{}', repeat('b', 64));
  update public.studio_publish_plans set status = 'cancelled' where id = md5('w2pg-cancelled')::uuid;
  -- 같은 작성 시각(가장 오래됨) 205건을 섞인 순서로 → 200번째 경계가 이 묶음 안
  insert into public.studio_publish_plans (id, content_id, manifest_id, channel, page_order, snapshot, snapshot_sha256, created_at)
    select md5('w2pg' || i)::uuid, c, m, 'threads', '{1}', '{}', repeat('b', 64), '2000-01-01Z'
      from generate_series(1, 205) i order by random();
end $$;
-- 시험 DB 한정: 매니페스트 1건을 응답에서 가림 → 계획만 보이는 "매니페스트 없는 응답"
create policy w2_test_hide on public.studio_release_manifests as restrictive for select to authenticated
  using (id <> md5('w2pg-hidden')::uuid);
