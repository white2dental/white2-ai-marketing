-- =====================================================================
-- 롤백: 20261212000100_dev_loop.sql (개발 협업 자동화)
--
-- 이 마이그레이션은 기존 함수·정책을 교체하지 않고 추가만 하므로, 추가한 객체만 지우면 적용 전과 같아진다.
-- 로컬 검증: 전체 마이그레이션 DB → dev loop 적용 → 테스트 데이터 → 이 롤백 → 적용 전 지문(함수·정책·권한·열·트리거·제약·설정 키) 일치.
--
-- 주의
--   - 한 트랜잭션으로 실행(SQL Editor 에 파일 전체를 붙여 1회 실행). 중간 실패 시 전체가 취소된다.
--   - 먼저 관리자 화면에서 개발 자동화를 끄고, Netlify 환경변수(DEVLOOP_*)를 지우거나 이전 배포로 되돌린다.
--   - 진행 중 검수 호출(dispatched)이 있으면 중단한다(과금 정산 전 기록 삭제 방지).
--   - 작업(work_tasks)·메시지·검수(quality_reviews)·승인·감사 로그·예산 원장(budget_reservations·api_usage)은 지우지 않는다.
--     dev loop 검수 비용 기록은 원장에 남는다(note 'devloop review …', api_usage.meta.channel = 'devloop_review').
-- =====================================================================
begin;

do $$
begin
  if exists (select 1 from public.devloop_reviews where status in ('reserved', 'dispatched')) then
    raise exception '진행 중인 검수 호출이 있습니다. 끝난 뒤(또는 30분 회수 뒤) 다시 실행하십시오.';
  end if;
end $$;

drop trigger if exists system_settings_devloop_validate on public.system_settings;

drop function if exists public.devloop_get_status();
drop function if exists public.devloop_update(jsonb, text);
drop function if exists public.devloop_issue_token(text, integer);
drop function if exists public.devloop_revoke_token(uuid, text);
drop function if exists public.svc_devloop_call(text, text, jsonb);
drop function if exists public.svc_devloop_poll(text, boolean);
drop function if exists public.svc_devloop_fired(uuid, boolean, integer, text, text);
drop function if exists public.svc_devloop_review_begin(uuid, uuid);
drop function if exists public.svc_devloop_review_reserve(uuid, integer);
drop function if exists public.svc_devloop_review_dispatch(uuid);
drop function if exists public.svc_devloop_review_finish(uuid, text, numeric, text, jsonb, text, integer, integer, text, text, integer, text, text, jsonb);
drop function if exists private.devloop_get_status();
drop function if exists private.devloop_update(jsonb, text);
drop function if exists private.devloop_issue_token(text, integer);
drop function if exists private.devloop_revoke_token(uuid, text);
drop function if exists private.devloop_review_errors(uuid, uuid);
drop function if exists private.devloop_executor_payload(public.work_tasks);
drop function if exists private.devloop_instruction_snapshot(uuid);
drop function if exists private.devloop_output_error(public.work_tasks, jsonb);
drop function if exists private.devloop_hold(uuid, text, public.task_status);
drop function if exists private.devloop_eligible(public.work_tasks);
drop function if exists private.devloop_sensitive(text);
drop function if exists private.devloop_block_reason();
drop function if exists private.devloop_cfg();
drop function if exists private.devloop_validate_settings();

drop table if exists public.devloop_reviews;
drop table if exists public.devloop_dispatches;
drop table if exists public.devloop_requests;
drop table if exists public.devloop_credentials;

delete from public.setting_history where setting_key = 'automation.devloop';
delete from public.system_settings where key = 'automation.devloop';

commit;
