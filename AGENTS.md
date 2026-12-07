# AGENTS.md — AI 개발 에이전트 공통 규칙

이 문서는 이 저장소에서 작업하는 **모든 AI 에이전트(GPT/Codex, Claude 등)** 가 따라야 하는 단일 규칙입니다.
`CLAUDE.md` 는 이 문서를 그대로 따르며, 두 문서가 충돌하면 **이 문서(AGENTS.md)가 우선**합니다.

## 1. 프로젝트 한 줄 요약

화이트이치과 AI 마케팅 운영센터(관리자 전용). React + Vite + TypeScript / Supabase(Auth + Postgres RLS) / Netlify.

## 2. 절대 금지 사항

1. **기존 전문칼럼 프로젝트 보호**: `white2dental/white2-column` 저장소, 그 예약 작업, 카페24 홈페이지, 기존 OpenAI API 키·예산 설정을 수정하거나 데이터를 무단 복제하지 않는다.
2. **비밀정보 커밋 금지**: API 키, 비밀번호, service_role 키, DB 접속 문자열을 커밋하지 않는다. `.env*` 파일은 `.env.example` 외에 커밋 금지.
3. **브라우저에 비밀 노출 금지**: `VITE_` 접두사 변수에는 공개 값(Supabase URL, anon/publishable 키)만 둔다. AI API 키와 service_role 키는 Netlify Functions 의 서버 환경변수로만 사용한다.
4. **환자 개인정보/CRM 데이터 수집 금지** (별도 보안 검토 전까지).
5. **가짜 운영 데이터 금지**: 테스트 데이터를 실제 운영 데이터처럼 표시하지 않는다. 데이터가 없으면 0 / "데이터 없음" / "미연동"으로 표시한다. 마이그레이션에 실적성 샘플 데이터를 넣지 않는다.
6. **작동하는 척 금지**: 연결되지 않은 자동화·설정·모듈은 "미연동 / 개발 예정"으로 표시한다.
7. **관리자 승인 없는 외부 행위 금지**: 유료 API 호출, 예약 작업 생성, 콘텐츠 실제 발행, 운영 DB 직접 변경은 관리자의 명시적 지시가 있을 때만.
8. **경쟁업체 콘텐츠 복제 금지**: 기획·제작 원리를 분석해 활용하고, 출처를 기록한다.
9. **보호 브랜치 우회 금지**: `main` 직접 반영 권한이 없으면 우회하지 말고 관리자에게 절차를 안내한다.

## 3. 작업 절차 (모든 에이전트 공통)

1. 시작 전 `docs/HANDOFF.md` 의 "현재 상태"와 "진행 중 작업"을 읽는다.
2. 작업 범위를 `docs/ROADMAP.md` 의 Phase 와 대조한다. 범위 밖이면 관리자에게 확인한다.
3. 코드 변경 후 반드시 실행:
   ```bash
   npm run check        # typecheck + lint + test + 민감정보 검사
   npm run build
   ./scripts/test-db.sh # DB 스키마를 바꿨다면 (로컬 PostgreSQL 필요)
   ```
4. 작업 종료 시 `docs/HANDOFF.md` 에 결과·미완료 사항·다음 작업을 기록한다.
5. 커밋 메시지는 한국어 또는 영어로, `영역: 요약` 형식 (예: `db: 설정 이력 복원 함수 추가`).

## 4. 코드 규칙

- **모듈 구조**: `src/modules/<module>/` 아래에 페이지·훅·변환 로직을 둔다. 새 모듈은 `src/modules/registry.ts` 에 등록하고 `status` 를 실제 상태와 일치시킨다.
- **데이터 접근**: 컴포넌트에서 Supabase 를 직접 호출하지 말고 `src/services/*Service.ts` 를 통한다. 오류는 `toDataError()` 로 변환한다.
- **집계는 DB에서**: 대시보드 집계는 `get_dashboard_overview()` 같은 `security invoker` RPC 로 처리해 RLS 가 적용되게 한다.
- **쓰기 권한이 민감한 변경**(설정, 승인, 역할)은 `security definer` RPC 안에서 역할을 직접 검사하고 `audit_logs` 를 남긴다.
- **UI**: 한국어, PC 중심, 숫자·표·그래프 우선, 장식·애니메이션 최소화. 상태 색상은 반드시 아이콘+텍스트와 함께.
- **차트**: `src/components/charts` 사용. 범주 색상은 고정 순서(엔티티 기준), 이중 축 금지, 그래프에는 표 보기 제공.
- **시간대**: 모든 기간 집계는 `Asia/Seoul` 기준, 기간은 `[from, to)` 반개구간.
- **테스트**: 순수 로직(`src/lib`, `transform.ts`)은 `tests/*.test.ts` 에 단위 테스트를 추가한다.

## 5. 데이터베이스 규칙

- 스키마 변경은 **새 마이그레이션 파일**로만 (`supabase/migrations/YYYYMMDDHHMMSS_<name>.sql`). 적용된 파일은 수정하지 않는다.
- 새 테이블은 반드시: RLS 활성화 → 필요한 권한만 `authenticated` 에 GRANT → 정책 작성 → `supabase/tests/rls_test.sql` 에 검증 추가.
- `anon` 에는 어떤 권한도 부여하지 않는다.
- 헬퍼 함수는 `private` 스키마(Data API 비노출)에 둔다.
- 실제 Supabase 프로젝트에 마이그레이션을 실행하는 것은 **관리자 승인 후**에만.

## 6. GPT ↔ Claude 협업 프로토콜

Phase 2-A 부터 DB 공동 작업 큐(`agent_*` 함수)로 협업한다. 사용법·제약은 **docs/COLLABORATION.md**. 테이블에 직접 쓰지 말고 함수만 사용하며, 실행하지 않은 작업을 실행했다고 기록하지 않는다. 개발 작업 기록은 계속 HANDOFF.md 에 남긴다.
Phase 2-B 부터는 에이전트 전용 토큰으로 `POST /api/agent` 를 호출하는 경로가 추가되었다(docs/AUTOMATION.md). 토큰 원문을 저장소·메시지·로그에 남기지 않는다.

| 구분 | Phase 1 (현재) | Phase 2 이후 |
|---|---|---|
| 작업 상태 공유 | `docs/HANDOFF.md` | `work_tasks.status` |
| 지시/결과 전달 | HANDOFF 의 "다음 작업" 항목 | `task_messages` (instruction / result / feedback) |
| 실행 기록 | 커밋 메시지 | `task_runs` |
| 품질 판단 | PR 리뷰 | `quality_reviews` + `approvals` |

작업 상태 값(공통 어휘): `queued` 대기 · `assigned` 배정 · `in_progress` 진행 · `review` 검토 · `awaiting_approval` 승인 대기 · `on_hold` 보류 · `done` 완료 · `failed` 실패 · `cancelled` 취소.

역할 기본값(운영 설정 `platform.model_assignments` 로 변경 가능): GPT = 기획·초안, Claude = 검수·개선·개발. 어느 한 모델에 종속되지 않도록 플랫폼 코드로만 참조한다.
