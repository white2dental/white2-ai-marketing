-- /publishing: publishingService.QUERIES 평면 SELECT 를 PostgREST 조건(role authenticated + jwt sub)으로 실행, joinQueue 규칙 분류
\set ON_ERROR_STOP 1
create function pg_temp.observed() returns table (id uuid, state text, title text) language sql as $$
  with p as (select id, content_id, manifest_id, channel, account_ref, scheduled_at, status, created_at from public.studio_publish_plans
               order by created_at desc, id desc limit 201),
       c as (select id, title from public.contents where id = any (array(select content_id from p))),
       m as (select id from public.studio_release_manifests where id = any (array(select manifest_id from p))),
       r as (select manifest_id from public.studio_release_revocations where manifest_id = any (array(select manifest_id from p)))
  select p.id, case when p.manifest_id in (select manifest_id from r) then 'withdrawn' when p.status = 'cancelled' then 'cancelled'
                    when p.manifest_id in (select id from m) then 'ready' else 'unverified' end, (select title from c where c.id = p.content_id)
    from p;
$$;
grant execute on function pg_temp.observed() to authenticated;
-- 가상 데이터: 준비 2·취소 1 (+ studio_test 의 철회 건)
do $$
declare c uuid; v uuid; m uuid;
begin
  insert into public.contents (content_type, title) values ('sns_post', '발행 관리 시험') returning id into c;
  insert into public.content_versions (content_id, version_no) values (c, 1) returning id into v;
  insert into public.studio_release_manifests (content_id, version_id, manifest, manifest_sha256) values (c, v, '{}', repeat('a', 64)) returning id into m;
  insert into public.studio_publish_plans (content_id, manifest_id, channel, page_order, snapshot, snapshot_sha256)
    select c, m, ch, '{1}', '{}', repeat('b', 64) from unnest(array['instagram_feed', 'threads', 'facebook_page']) ch;
  update public.studio_publish_plans set status = 'cancelled' where manifest_id = m and channel = 'facebook_page';
end $$;
-- 기준값: 같은 함수를 정책 우회(superuser)로 실행. 철회·취소·준비 3종, 확인 불가 0
create temp table expected as select * from pg_temp.observed();
do $$ begin if (select array_agg(distinct state order by state) from expected) <> '{cancelled,ready,withdrawn}' then raise exception 'FAIL fixture'; end if; end $$;
grant select on expected to authenticated;
set role authenticated;
do $$
declare u record;
begin
  for u in select * from (values ('owner', '1'), ('viewer', '2'), ('stranger', '3'), ('editor', '4'), ('disabled', '5')) v(r, n) loop
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000' || u.n, false);
    if u.r in ('stranger', 'disabled') then -- 미승인·비활성: 계획·매니페스트·철회 0건
      if exists (select 1 from pg_temp.observed()) or exists (select 1 from public.studio_release_manifests)
         or exists (select 1 from public.studio_release_revocations) then raise exception 'FAIL % sees data', u.r; end if;
    elsif exists (select 1 from pg_temp.observed() o full join expected e using (id) where (o.state, o.title) is distinct from (e.state, e.title))
      then raise exception 'FAIL % states', u.r; -- 전 건·제목·철회 가림 없음(확인 불가 0)
    end if;
  end loop;
  raise notice 'ok: owner/viewer/editor match withdrawn/cancelled/ready, stranger/disabled 0';
end $$;
reset role;
\echo ' ALL PUBLISHING READ TESTS PASSED'
