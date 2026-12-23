# DATABASE — 데이터베이스 설계

Supabase PostgreSQL (Seoul, ap-northeast-2). 마이그레이션: `supabase/migrations/`

| 파일 | 내용 |
|---|---|
| `20261207000100_core_schema.sql` | Enum, 22개 테이블, 인덱스, updated_at 트리거 |
| `20261207000200_security_rls.sql` | 권한 초기화, private 헬퍼, 감사 트리거, RLS 정책, GRANT |
| `20261207000300_rpc_and_reference_data.sql` | RPC 함수, 운영 설정 기본값, AI 플랫폼/에이전트/연동 기준 데이터(모두 미연동) |
| `20261208000100_collab_engine.sql` | Phase 2-A 공동 작업 엔진: 테이블 확장, `collab.policy` 설정, agent_*/collab_* 함수, 직접 쓰기 권한 회수, 보안 검토 반영, 대시보드 테스트 작업 제외 |

> 마이그레이션에는 운영 실적성 테스트 데이터가 없습니다. 기준 데이터(역할, 설정 기본값, "미연동" 플랫폼 2개, 에이전트 2개, 전문칼럼 연동 정의)만 포함합니다.

## 1. 관계 개요

```
auth.users ─┬─ admin_users ── roles
            │
projects ───┼─ work_tasks ──┬─ task_messages
            │     │  ▲      └─ task_runs ── api_usage
            │     │  └ parent_task_id
            │     └─ content_id
            └─ contents ──┬─ content_versions
                          ├─ content_assets
                          ├─ quality_reviews
                          └─ approvals

ai_platforms ─ ai_models ─ ai_agents      (agents/runs/usage/assets/reviews 가 참조)
market_sources ─ market_findings
notifications · system_settings ─ setting_history · integration_connections · audit_logs
```

## 2. 테이블 목록

| 영역 | 테이블 | 설명 | 브라우저 권한 (authenticated) |
|---|---|---|---|
| 관리자·역할 | `roles` | owner/admin/editor/viewer 와 rank | 조회 |
| | `admin_users` | 승인된 관리자 (auth.users 1:1), 역할, 활성 여부 | 본인 행 조회(admin 이상은 전체) |
| 프로젝트 | `projects` | 캠페인/프로젝트 단위 | editor 이상 작성·수정 |
| AI | `ai_platforms` | 공급사, 분류(llm/image/video/voice…), 연동 상태, 키 **환경변수 이름** | admin 이상 작성·수정 |
| | `ai_models` | 모델 ID, 모달리티, 단가(jsonb), 활성 여부 | admin 이상 |
| | `ai_agents` | 에이전트 역할·기본 모델·상태·heartbeat | admin 이상 |
| 공동 작업 큐 | `work_tasks` | 작업, 상태, 우선순위, 배정 에이전트, 입력/출력, 재시도, 잠금 | 조회만 (쓰기는 `collab_*` 함수, editor/admin) |
| | `task_messages` | 에이전트·관리자 간 지시/결과/피드백/질문/답변 | 조회만 (쓰기는 함수) |
| 실행 기록 | `task_runs` | 시도별 실행 상태·소요·오류·로그 | 조회만 (서버 기록) |
| 콘텐츠 | `contents` | 유형, 상태, 채널, 출처 시스템(internal/white2-column) | editor 이상 |
| | `content_versions` | 버전별 본문(jsonb)·작성 주체 | editor 이상 |
| 결과물 | `content_assets` | 이미지/영상/음성/자막 파일 경로, 생성 플랫폼·모델·파라미터 | editor 이상 |
| 품질 | `quality_reviews` | 총점(0~100), 통과 여부, 항목별 점수, 이슈 | editor 이상 |
| 승인·평가 | `approvals` | 승인 요청/결정, 평점(1~5), 코멘트 (콘텐츠 또는 작업 단위) | 조회만 (결정은 `collab_decide_approval`, admin) |
| 비용 | `api_usage` | 플랫폼·모델·에이전트별 요청 수, 단위, 비용(KRW/USD), 추정 여부 | 조회만 (서버 기록) |
| 시장 | `market_sources` | 경쟁 치과/대행사/타 업종/AI 기술 출처, 지역, 주기 | editor 이상 |
| | `market_findings` | 발견 사항, 출처 URL, 분석, 적용성 점수, 예상 비용, 중요도, 상태 | editor 이상 |
| 알림 | `notifications` | 중요도, 분류, 링크, 수신자(null=전체), 읽음 | 조회 + `read_at` 만 수정 |
| 설정 | `system_settings` | key/value(jsonb), 연동 여부, 변경 최소 역할, 버전 | 조회만 (변경은 RPC) |
| | `setting_history` | 버전별 이전/새 값, 변경/복원 구분, 사유, 변경자 | 조회만 |
| 연동 | `integration_connections` | 외부 시스템 연동 정의(비밀값 금지) | admin 이상 |
| 감사 | `audit_logs` | append-only 감사 기록 | admin 이상 조회만 |

`anon` 역할에는 어떤 테이블·함수 권한도 없습니다.

## 3. 주요 Enum

- `task_status`: queued, assigned, in_progress, review, awaiting_approval, on_hold, done, failed, cancelled
- `content_status`: draft, in_production, in_review, completed, on_hold, failed, archived
- `run_status`: running, succeeded, failed, cancelled, timeout
- `approval_status`: pending, approved, rejected, changes_requested
- `integration_status`: not_connected, testing, connected, disabled, error
- `severity_level`: info, low, medium, high, critical
- `finding_status`: new, reviewing, adopted, rejected, archived
- `admin_role`: owner, admin, editor, viewer

## 4. 함수

| 함수 | 스키마/보안 | 용도 |
|---|---|---|
| `private.current_admin_rank()` / `has_min_role(role)` / `is_admin()` | private, definer | RLS 판정 헬퍼 |
| `private.write_audit(...)`, `private.audit_row_change()` | private, definer | 감사 로그 기록 (admin_users, ai_*, approvals, integration_connections, market_sources 변경 시 자동) |
| `public.get_my_admin_profile()` | **invoker**(Phase 2-A), 본인 행만 | 로그인 후 승인 상태 확인 |
| `public.get_dashboard_overview(from, to, bucket)` | **invoker** (RLS 적용) | 대시보드 집계. 기간 검증(역전/400일 초과/잘못된 단위 거부) |
| `public.update_setting(key, value, expected_version, reason)` | definer + 역할 검사 | 설정 변경. 타입 유지, 낙관적 잠금(버전 충돌 시 40001), 이력+감사 |
| `public.restore_setting(key, version, expected_version, reason)` | definer + 역할 검사 | 이력의 특정 버전 값으로 복원(새 버전으로 기록) |
| `public.mark_notifications_read(ids)` | invoker | 알림 읽음 처리 |

## 5. 운영 설정 기본값 (`collab.policy` 외 모두 `is_integrated = false`)

| key | 내용 | 변경 권한 |
|---|---|---|
| `content.monthly_targets` | 유형별 월 목표 (0 = 미설정) | admin |
| `platform.model_assignments` | 단계별 플랫폼/모델 | admin |
| `quality.criteria` | 통과 점수 85, 항목 가중치, 관리자 승인 필수 | admin |
| `budget.monthly_krw` | 총액·플랫폼별 한도(0 = 미설정), 경고 80%, 초과 시 중단 | owner |
| `generation.limits` | 건당 최대 생성 3, 재시도 2, 간격 60초 | admin |
| `monitoring.targets` | 출처 유형, 기본 주기, 키워드 | admin |
| `notification.policy` | 최소 중요도, 요약 주기, 채널 | admin |
| `automation.switches` | 모듈별 자동화 on/off (모두 off) | owner |

## 5-1. Phase 2-A 추가 사항

- `work_tasks` 추가 컬럼: `is_test`, `progress_pct`, `requires_approval`, `created_by_actor`, `idempotency_key`(부분 유니크), `lock_expires_at`, `hold_reason`, `status_before_hold`, `result_summary`
- `task_messages`: `reply_to_id`(질문-답변), `run_id`, `channel`; 유형에 `question`, `answer`, `system` 추가
- `task_runs`: `channel`, `executor_ref`, `output_summary`; 작업당 running 1개 유니크 인덱스
- `quality_reviews.task_id`, `approvals.task_id` 로 작업 단위 검수·승인 연결 (`content_id` 는 선택)
- 설정 `collab.policy`(공동 작업 정책, 실제 엔진이 읽으므로 `is_integrated = true`)
- 브라우저의 `work_tasks / task_messages / approvals` 직접 쓰기 권한 제거 (함수 경유)
- 함수 목록과 상태 흐름: docs/COLLABORATION.md

## 5-2. Phase 2-B 추가 사항 (`20261209000100_collab_automation.sql`)

- 신규 테이블(모두 RLS, 브라우저 직접 접근 권한 없음 — 함수 경유):
  `agent_credentials`(토큰 해시·만료·폐기), `agent_api_requests`(에이전트 API 요청 기록),
  `worker_ticks`(워커 실행 1회 단위·임대·비상 정지, running 1개 유니크 인덱스),
  `budget_reservations`(비용 예약 → 호출 직전 기록(dispatched) → 정산·불확실, 서버 결정 영속 키 `request_key` 유니크, 작업당 진행 중 1개, 결과 ack, 가격 스냅샷)
- 설정 3종: `automation.worker`(꺼짐·모의 기본), `automation.agent_api`, `budget.limits`(0 = 미설정 → 실제 호출 차단)
- 관리자 함수 10개 본체를 `private` 로 이동, `public` 은 invoker 래퍼 (docs/SECURITY.md 6절)
- 서버 전용 `svc_*` 8개(`svc_budget_dispatch` 포함), 관리자 `auto_*` 6개 — 상세: docs/AUTOMATION.md 5-1절
- 확인 SQL: `supabase/snippets/check_collab_automation.sql` (14행 모두 true)

## 5-3. Phase 3-A 추가 사항 (`20261211000100_content_studio.sql`, 운영 미적용)

- 신규 테이블: `studio_briefs`(의뢰서·기획안·콘셉트·단계·협업 작업 id), `studio_stage_events`(단계 이력), `studio_release_manifests`(승인 매니페스트, 수정·삭제 불가), `studio_release_revocations`(승인 철회, 추가만), `studio_publish_plans`(발행 준비, draft/cancelled 만). RLS 조회만, 쓰기는 함수 경유
- 기존 테이블 열 추가: `content_versions`(변형안 이름·검사 결과·모의 포함·잠금), `content_assets`(역할·잠금·민감도·동의 기록·외부 전송 불가 CHECK·모의·SHA-256·`sha256_source`·`storage_object_id`·`storage_etag`·`detected_mime`·`verified_at`·원본 이름·업로더, 저장 경로·객체 유니크)
- `contents / content_versions / content_assets / quality_reviews` 의 authenticated 직접 INSERT/UPDATE/DELETE 권한·정책 회수 → `studio_*` RPC 로만 쓰기
- 트리거: 잠긴 버전 수정·삭제 차단, 잠긴 자산 파일 열 변경 차단
- 비공개 버킷 `content-studio`(15MB, png/jpeg/webp) + storage.objects 정책 3개(조회·업로드·삭제, 수정 정책 없음. 등록 경로 재생성 불가, 진행·승인 건 등록 자산 삭제 불가)
- 서버 전용 `svc_studio_asset_target`·`svc_studio_asset_verified`(Netlify `studio-asset-verify` 함수만 사용)
- 확인 SQL: `supabase/snippets/check_content_studio.sql` (12행 모두 true)
- 함수·게이트·저장소 상세: docs/CONTENT_STUDIO.md

## 5-4. 내부 개발 승인 위임 (`20261223000100_dev_internal_approval.sql`, 운영 미적용)

- 신규 테이블 `dev_approval_grants`(기간·건수 한정 위임, 열린 행 1개, RLS·직접 권한 없음). `approvals` 에 `scope`(기존 행은 `human`)·`decided_by_agent_id`·`dev_grant_id`·`dev_review_id` 추가
- 함수: `svc_agent_dev_approve`(service_role), `dev_approval_activate`(owner)·`dev_approval_revoke`·`dev_approval_status`(admin). 상세: docs/DEV_AUTOMATION.md 10절

## 6. 테스트

`./scripts/test-db.sh` — 로컬 PostgreSQL 에 Supabase 최소 스텁(`supabase/tests/local_supabase_stub.sql`)을 만들고 마이그레이션 적용 후 `supabase/tests/rls_test.sql` 실행:
그리고 `supabase/tests/collab_test.sql`(GPT 등록 → Claude 실행 → 결과 → GPT 검수 → 관리자 승인, 중복 실행·자기 검수·미승인·anon 차단, 잠금 만료, 실패/재시도, 반려 반복 보류, 설정 값 검증) 실행:
그리고 `supabase/tests/collab_auto_test.sql`(토큰 검증·위조·만료·폐기, 분당 제한, 워커 실행 1개·비상 정지, 예산 예약·한도·정산·불확실, 래퍼 권한 유지) 실행. 워커 전체 흐름은 `./scripts/test-worker-e2e.sh`(모의 E2E). 그리고 `supabase/tests/studio_test.sql`(Content Studio 권한·단계·검사·게이트·잠금·저장소, 로컬은 storage 스텁) 실행.
anon 차단, 미승인/비활성 계정 0건, viewer 읽기 전용, editor 범위, owner 설정 변경·충돌·타입·복원·이력·감사, 대시보드 버킷/기간 검증, 전 테이블 RLS 및 anon 무권한 확인.
