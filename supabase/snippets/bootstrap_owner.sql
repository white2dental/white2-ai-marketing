-- =====================================================================
-- 최초 소유자(owner) 관리자 등록 — Supabase SQL Editor 에서 1회 실행
-- (마이그레이션이 아닙니다. 자동 실행되지 않습니다.)
--
-- 사전 작업: Dashboard → Authentication → Users → Add user → Create new user
--            (이메일/비밀번호 입력, Auto Confirm User 체크)
-- 아래 이메일을 실제 관리자 이메일로 바꾼 뒤 실행하십시오.
-- =====================================================================
insert into public.admin_users (user_id, email, display_name, role, is_active, approved_at)
select u.id, u.email, '대표 관리자', 'owner', true, now()
from auth.users u
where lower(u.email) = lower('ADMIN_EMAIL@example.com')
on conflict (user_id) do update
  set role = excluded.role, is_active = true, approved_at = now();

-- 확인
select user_id, email, role, is_active from public.admin_users;

-- (참고) 추가 관리자: role 을 'admin' | 'editor' | 'viewer' 로 지정
-- (참고) 비활성화: update public.admin_users set is_active = false where lower(email) = lower('...');
