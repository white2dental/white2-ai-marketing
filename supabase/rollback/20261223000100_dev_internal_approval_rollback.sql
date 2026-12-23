-- 롤백: 20261223000100_dev_internal_approval.sql (한 트랜잭션, 관리자 승인 후에만)
--   내부 승인 기록이 있으면 중단한다: scope 열을 지우면 사람 승인과 구분할 수 없게 되기 때문.
--   그때는 화면에서 위임만 철회하면 기능은 즉시 꺼진다(이 롤백은 필요 없음).
begin;
lock table public.approvals in share row exclusive mode;
do $$ begin
  if exists (select 1 from public.approvals where scope = 'dev_internal') then
    raise exception '내부 개발 승인 기록이 있어 롤백하지 않습니다. 위임 철회로 끄십시오.';
  end if;
end $$;
drop function public.svc_agent_dev_approve(text, jsonb), public.dev_approval_activate(integer, integer, text), public.dev_approval_revoke(text),
  public.dev_approval_status(), private.dev_approval_activate(integer, integer, text), private.dev_approval_revoke(text), private.dev_approval_status(),
  private.dev_approval_error(public.work_tasks, public.devloop_reviews, uuid, text);
alter table public.approvals drop constraint approvals_scope_chk, drop column scope, drop column decided_by_agent_id, drop column dev_grant_id,
  drop column dev_review_id;
drop table public.dev_approval_grants;
commit;
