# OPERATIONS — 운영 절차

## 1. 일상 운영 (Phase 1 기준)

| 주기 | 작업 | 위치 |
|---|---|---|
| 수시 | 종합 운영 현황 확인 (기간 필터: 오늘/7일/30일/90일/이번 달/지난 달/올해/직접 지정, 일·주·월 집계) | 종합 운영 현황 |
| 수시 | 운영 설정 조정 (사유 필수, 이력 자동 기록) | 운영 설정·권한 |
| 문제 발생 시 | 이전 설정 복원 (변경 이력 → 이 버전으로 복원) | 운영 설정·권한 |
| 월 1회 | 관리자 계정 점검 (`admin_users` 비활성화 대상 확인) | Supabase SQL Editor |
| 월 1회 | Supabase Security Advisor, Netlify 배포 로그 확인 | 각 콘솔 |

## 2. 표시 규칙 (관리자가 알아야 할 점)

- 모든 수치는 DB 에 실제 기록된 데이터만 집계합니다. 데이터가 없으면 0 또는 "데이터 없음".
- **미연동** 배지: 해당 기능/설정을 실제로 사용하는 자동화가 아직 연결되지 않았다는 의미입니다. 값을 바꿔도 동작에 영향이 없습니다.
- 비용은 공급사 청구서와 대사 전 **추정치**일 수 있습니다(`api_usage.is_estimated`).
- 승인 대기·작업 큐·알림 건수는 기간 필터와 무관한 현재 시점 값입니다.

## 3. 관리자 계정 관리

- 추가: Supabase → Authentication → Users → Add user → SQL Editor 에서 `admin_users` 에 등록 (`supabase/snippets/bootstrap_owner.sql` 참고, role 지정)
- 비활성화(퇴사 등): `update public.admin_users set is_active = false where lower(email) = lower('...');` → 즉시 데이터 접근 차단. 필요 시 Auth 사용자도 삭제
- 역할 변경 내역은 `audit_logs` 에 자동 기록됩니다

## 4. 장애 대응

| 증상 | 원인/조치 |
|---|---|
| "환경 설정 미완료" 화면 | Netlify 에 `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY` 미등록 → 등록 후 재배포 |
| "보안 설정 오류" 화면 | 브라우저 변수에 service_role/secret 키 입력됨 → **키 즉시 교체(rotate)** 후 anon 키로 수정, 재배포 |
| "데이터베이스 설정 미완료" | 마이그레이션 미적용 → docs/SETUP.md 2-1 |
| "승인되지 않은 계정" | `admin_users` 미등록 → bootstrap SQL 실행 |
| 설정 저장 시 "다른 관리자가 먼저 변경" | 새로고침 후 다시 수정 (낙관적 잠금) |
| Netlify 빌드 실패 | Deploy log 확인 → 로컬에서 `npm ci && npm run build` 재현 |

## 5. 변경 관리

- 코드 변경은 GitHub PR 또는 `main` 커밋 → Netlify 자동 배포
- DB 스키마 변경은 새 마이그레이션 파일로만, 관리자 승인 후 적용
- 배포 롤백: Netlify → Deploys → 이전 배포 선택 → **Publish deploy**
- 설정 롤백: 운영 설정 → 변경 이력 → 복원

## 6. 기존 전문칼럼 시스템과의 관계

- 이 운영센터는 기존 전문칼럼 자동화(`white2-column`, 카페24 홈페이지, 예약 작업, 기존 OpenAI 키/예산)와 **완전히 분리**되어 있습니다.
- 향후 연동은 읽기 전용(칼럼 목록·상태 조회)이며, 기존 시스템의 설정·데이터를 변경하지 않습니다.
