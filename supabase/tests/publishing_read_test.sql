-- /publishing 역할별 조회 검증(로컬 전용, studio_test 이후). 서비스 임베드와 같은 조인을 역할별 RLS 로 실행
-- PUBLISH_PLAN_SELECT: id, content_id, channel, account_ref, branch, scheduled_at, status, created_at, content:contents(title), manifest:studio_release_manifests(revocation:studio_release_revocations(revoked_at))
\set ON_ERROR_STOP 1
-- 관측 상태: queueState 와 같은 규칙(manifest·revocation 누락=확인 불가)
create function pg_temp.observed() returns table (id uuid, state text, title text) language sql as $$
  select pp.id, case when man is null or not man ? 'revocation' then case pp.status when 'cancelled' then 'cancelled' else 'unverified' end
                     when jsonb_typeof(man -> 'revocation') = 'object' then 'withdrawn'
                     when pp.status = 'cancelled' then 'cancelled' else 'ready' end,
         (select c.title from public.contents c where c.id = pp.content_id)
    from public.studio_publish_plans pp left join lateral (
      select jsonb_build_object('revocation', (select to_jsonb(r) from (select rv.revoked_at from public.studio_release_revocations rv
                                                                       where rv.manifest_id = m.id) r))
        from public.studio_release_manifests m where m.id = pp.manifest_id) x(man) on true;
$$;
grant execute on function pg_temp.observed() to authenticated;
-- 가상 데이터(superuser): 미철회 매니페스트 + 준비 2·단순 취소 1 (studio_test 의 철회 건과 함께)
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
-- 기준값(정책 우회): 철회 > 취소 > 준비
create temp table expected as select pp.id,
  case when exists (select 1 from public.studio_release_revocations r where r.manifest_id = pp.manifest_id) then 'withdrawn'
       when pp.status = 'cancelled' then 'cancelled' else 'ready' end as state from public.studio_publish_plans pp;
grant select on expected to authenticated;
set role authenticated;
do $$
declare u record;
begin
  -- viewer·editor·owner: 전 건, 철회 임베드 가림 없음, 상태 3종 모두 기준값과 일치, 직접 쓰기 불가
  for u in select * from (values ('viewer', '2'), ('editor', '4'), ('owner', '1')) v(r, n) loop
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000' || u.n, false);
    if exists (select 1 from pg_temp.observed() o full join expected e using (id) where o.state is distinct from e.state or o.title is null)
       or (select count(distinct state) from pg_temp.observed()) <> 3 then raise exception 'FAIL % states', u.r; end if;
    begin insert into public.studio_publish_plans (content_id) values (gen_random_uuid()); raise exception 'FAIL % insert', u.r;
    exception when insufficient_privilege then null; end;
  end loop;
  -- 미승인 사용자·비활성 관리자: 계획·매니페스트·철회 0건
  for u in select * from (values ('stranger', '3'), ('disabled', '5')) v(r, n) loop
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000' || u.n, false);
    if exists (select 1 from pg_temp.observed()) or exists (select 1 from public.studio_release_manifests)
       or exists (select 1 from public.studio_release_revocations) then raise exception 'FAIL % sees publish data', u.r; end if;
  end loop;
  raise notice 'ok: viewer/editor/owner full + revocation visible, stranger/disabled 0, no direct write';
end $$;
reset role;
\echo ' ALL PUBLISHING READ TESTS PASSED'
