# HANDOFF — 에이전트 간 작업 상태 공유

> GPT·Claude 등 모든 개발 에이전트는 작업 시작 전 이 문서를 읽고, 종료 시 맨 위에 기록을 추가합니다.
> 형식: 날짜 · 에이전트 · 작업 · 상태(queued/in_progress/review/awaiting_approval/on_hold/done/failed) · 결과 · 다음 작업

## 현재 상태

- Phase 1: 실제 운영 환경 적용 완료 (Supabase 22개 테이블·RLS, 소유자 로그인, Netlify 배포)
- Phase 2-A 공동 협업 엔진: 코드·마이그레이션·테스트 완료. **신규 마이그레이션 `20261208000100_collab_engine.sql` 은 실제 Supabase 에 아직 적용되지 않음** (관리자 작업 대기)
- 실행 방식: 수동(관리자가 GPT/Claude 세션에서 확인 지시). 자동 실행은 미연동

## 관리자 대기 항목 (awaiting_approval)

1. SQL Editor 에서 `supabase/migrations/20261208000100_collab_engine.sql` 1회 실행 → `supabase/snippets/check_collab_engine.sql` 12행 모두 true 확인
2. Authentication 설정에서 Leaked Password Protection 활성화 (플랜에서 제공 시)
3. ChatGPT 프로젝트 지침에 docs/COLLABORATION.md 8절 붙여넣기
4. Claude 쪽 Supabase 연결(claude.ai 커넥터) 후 docs/COLLABORATION.md 9절 첫 공동 작업 테스트

## 작업 기록

### 2026-12-07 · Claude · Phase 2-A 공동 협업 엔진 · review (관리자 마이그레이션 적용 대기)
- 결과: agent_*(11)/collab_*(11) 함수, 중복 실행 방지(행 잠금·유니크 인덱스·잠금 만료), 질문/답변, 검수·승인, 실패/재시도/보류, 작업별 비용, 테스트 작업 분리, 공동 작업실 화면(목록/상세), 운영 설정 입력 화면, 보안 검토 반영
- 검증: typecheck, lint, 단위 테스트 58개, 로컬 DB rls_test + collab_test, 확인 SQL 12항목, 빌드, 민감정보 검사, Playwright UI 34항목(로컬 DB 실제 함수 결과를 목업 응답으로 사용)
- 다음 작업: 실제 DB 마이그레이션 적용 → 첫 GPT↔Claude 공동 작업 테스트 → (승인 시) 자동 실행 워커·에이전트 전용 토큰 API

### 2026-12-07 · Claude · Phase 1 기반 구축 · done
- 결과: React/Vite/TS 관리자 SPA, 인증 게이트, 종합 대시보드, 운영 설정(이력/복원), DB 스키마 22개 테이블 + RLS + RPC, Netlify 설정/함수, 문서
- 검증: typecheck, lint, 단위 테스트 29개, 로컬 PostgreSQL 마이그레이션 + RLS 테스트, 빌드, 민감정보 검사, Playwright UI 점검(목업 응답)
- 다음 작업(Phase 2 권장): 관리자 계정 관리 RPC/화면 → AI Collaboration Engine 작업 큐 UI + 서버 워커(예산 가드 포함) → Quality Control
