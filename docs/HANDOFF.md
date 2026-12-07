# HANDOFF — 에이전트 간 작업 상태 공유

> GPT·Claude 등 모든 개발 에이전트는 작업 시작 전 이 문서를 읽고, 종료 시 맨 위에 기록을 추가합니다.
> 형식: 날짜 · 에이전트 · 작업 · 상태(queued/in_progress/review/awaiting_approval/on_hold/done/failed) · 결과 · 다음 작업

## 현재 상태

- Phase 1: 실제 운영 환경 적용 완료 (Supabase 22개 테이블·RLS, 소유자 로그인, Netlify 배포)
- Phase 2-A 공동 협업 엔진: 실제 Supabase 에 적용되어 GPT↔Claude 공동 작업에 사용 중
- Phase 2-B 자동 협업 엔진: 브랜치 `claude/funny-fermi-952vxd`. GPT 1차 검수 불합격(75점) → 지적 5개 항목 수정 완료, **GPT 재검수 대기**. 마이그레이션 `20261209000100_collab_automation.sql` 은 **운영 DB 미적용**
- 실행 방식: 수동(관리자가 GPT/Claude 세션에서 확인 지시). 자동 실행 워커는 코드만 있고 꺼짐·미연동

## 관리자 대기 항목 (awaiting_approval)

1. GPT 검수(Phase 2-B 작업 424f1019) → 관리자 승인 후 main 병합
2. 승인 시 SQL Editor 에서 `supabase/migrations/20261209000100_collab_automation.sql` 1회 실행(기존 SQL 재실행 금지) → `supabase/snippets/check_collab_automation.sql` 14행 모두 true
3. Authentication 설정에서 Leaked Password Protection 활성화 (플랜에서 제공 시, SQL 로 불가)
4. (별도 승인) Netlify 환경변수 `SUPABASE_SERVICE_ROLE_KEY`, `AGENT_TOKEN_GPT_MAIN`/`AGENT_TOKEN_CLAUDE_MAIN`, 필요 시 신규 전용 AI 키 → 모의 실행 확인 → 한도·모델·가격 입력 → 실제 모드 → 정기 실행 (docs/AUTOMATION.md 9절)

## 작업 기록

### 2026-12-07 · Claude · Phase 2-B GPT 1차 검수(75점) 반영 · review (GPT 재검수 대기)
- (1) 검수 호출: tick 무관 서버 결정 키(`review:작업:run:<결과 실행>:순번`), 결과당 검수 호출 한도(`max_review_calls`, 기본 2), 과금 불확실이면 대사 전 재검수 금지
- (2) 실행 호출: 서버 결정 키(`execute:작업:attempt:N`), 호출 직전 원자적 기록 `svc_budget_dispatch`(1회만), 작업당 진행 중 호출 1개, 호출 중·불확실·결과 미기록(ack 없음) 작업은 대사 전 자동 호출 금지, 결과 기록과 ack 같은 트랜잭션, 만료: 미호출=해제·호출 후=불확실
- (3) 경과 시간 deadline(수동 50초), 호출 제한 기본 25초·최대 40초(설정 검증), 남은 시간에 맞춰 제한 시간 축소, 호출 직전 비상 정지·모드 재확인
- (4) 모든 HTTP 오류(429·503·529 포함) = 과금 불확실(공식 근거 미확인 → 무과금 단정 안 함), 예약 시점 가격·환율 스냅샷으로 정산, 실제>추정 기록, 가격·한도·모드 변경 경쟁은 호출 직전 거부
- (5) 실제 모드 회귀 E2E 8개(실제 어댑터 + 가짜 전송): 검수 불확실 다음 tick, 응답 후 중단, 결과 제출 실패, 예약·dispatch 중복, deadline, 무응답 시간 초과, 설정 변경 경쟁
- 검증: 로컬 DB 3종(collab_auto_test 예산 구간 재작성: dispatch·ack·미해결 차단·경쟁·만료), E2E 15개(모의 7 + 실제 모드 8), 단위 104개, typecheck·lint·build·민감정보, UI 32 + 34항목, 확인 SQL 14행
- 하지 않은 것: 운영 DB 적용, main 병합, 실제 유료 호출, 정기 실행 활성화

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
