# HANDOFF — 에이전트 간 작업 상태 공유

> GPT·Claude 등 모든 개발 에이전트는 작업 시작 전 이 문서를 읽고, 종료 시 맨 위에 기록을 추가합니다.
> 형식: 날짜 · 에이전트 · 작업 · 상태(queued/in_progress/review/awaiting_approval/on_hold/done/failed) · 결과 · 다음 작업

## 현재 상태

- Phase 1: 실제 운영 환경 적용 완료 (Supabase 22개 테이블·RLS, 소유자 로그인, Netlify 배포)
- Phase 2-A 공동 협업 엔진: 실제 Supabase 에 적용되어 GPT↔Claude 공동 작업에 사용 중
- Phase 2-B 자동 협업 엔진: 브랜치 `claude/funny-fermi-952vxd` 에 개발 완료, **GPT 검수 대기**. 마이그레이션 `20261209000100_collab_automation.sql` 은 **운영 DB 미적용**
- 실행 방식: 수동(관리자가 GPT/Claude 세션에서 확인 지시). 자동 실행 워커는 코드만 있고 꺼짐·미연동

## 관리자 대기 항목 (awaiting_approval)

1. GPT 검수(Phase 2-B 작업 424f1019) → 관리자 승인 후 main 병합
2. 승인 시 SQL Editor 에서 `supabase/migrations/20261209000100_collab_automation.sql` 1회 실행(기존 SQL 재실행 금지) → `supabase/snippets/check_collab_automation.sql` 12행 모두 true
3. Authentication 설정에서 Leaked Password Protection 활성화 (플랜에서 제공 시, SQL 로 불가)
4. (별도 승인) Netlify 환경변수 `SUPABASE_SERVICE_ROLE_KEY`, `AGENT_TOKEN_GPT_MAIN`/`AGENT_TOKEN_CLAUDE_MAIN`, 필요 시 신규 전용 AI 키 → 모의 실행 확인 → 한도·모델·가격 입력 → 실제 모드 → 정기 실행 (docs/AUTOMATION.md 9절)

## 작업 기록

### 2026-12-07 · Claude · Phase 2-B 자동 협업 엔진 · review (GPT 검수·관리자 승인 대기)
- 결과: 에이전트 전용 토큰 API(`/api/agent`), Advisor 경고 10건 해소(private 본체 + invoker 래퍼), 서버 워커(실행 1개·임대·펜싱·재시도·비상 정지·자동 교차 검수·제한 재작업), 비용 사전 예약(작업당·일·월 한도, 미설정 시 차단, 과금 불확실), 자동 실행 관리 화면, 설계 문서 docs/AUTOMATION.md
- 검증: 로컬 DB rls_test·collab_test·collab_auto_test, 모의 E2E 7개, 단위 테스트 94개, typecheck·lint·build·민감정보 검사, Playwright UI(신규 30항목 + 기존 34항목), 확인 SQL 12항목
- 하지 않은 것: 운영 DB 적용, main 병합, 실제 API 키 등록·유료 호출, 정기 실행 활성화, 기존 전문칼럼 변경
- 다음 작업: GPT 검수 → 관리자 승인 → 마이그레이션 적용 → 모의 실행 확인

### 2026-12-07 · Claude · Phase 2-A 공동 협업 엔진 · review (관리자 마이그레이션 적용 대기)
- 결과: agent_*(11)/collab_*(11) 함수, 중복 실행 방지(행 잠금·유니크 인덱스·잠금 만료), 질문/답변, 검수·승인, 실패/재시도/보류, 작업별 비용, 테스트 작업 분리, 공동 작업실 화면(목록/상세), 운영 설정 입력 화면, 보안 검토 반영
- 검증: typecheck, lint, 단위 테스트 58개, 로컬 DB rls_test + collab_test, 확인 SQL 12항목, 빌드, 민감정보 검사, Playwright UI 34항목(로컬 DB 실제 함수 결과를 목업 응답으로 사용)
- 다음 작업: 실제 DB 마이그레이션 적용 → 첫 GPT↔Claude 공동 작업 테스트 → (승인 시) 자동 실행 워커·에이전트 전용 토큰 API

### 2026-12-07 · Claude · Phase 1 기반 구축 · done
- 결과: React/Vite/TS 관리자 SPA, 인증 게이트, 종합 대시보드, 운영 설정(이력/복원), DB 스키마 22개 테이블 + RLS + RPC, Netlify 설정/함수, 문서
- 검증: typecheck, lint, 단위 테스트 29개, 로컬 PostgreSQL 마이그레이션 + RLS 테스트, 빌드, 민감정보 검사, Playwright UI 점검(목업 응답)
- 다음 작업(Phase 2 권장): 관리자 계정 관리 RPC/화면 → AI Collaboration Engine 작업 큐 UI + 서버 워커(예산 가드 포함) → Quality Control
