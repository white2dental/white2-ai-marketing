# COLLABORATION — GPT·Claude 공동 작업 엔진 (Phase 2-A)

마이그레이션: `supabase/migrations/20261208000100_collab_engine.sql`
관리자 화면: `/collaboration` (목록), `/collaboration/:id` (상세)
테스트: `supabase/tests/collab_test.sql` (`./scripts/test-db.sh` 에서 자동 실행)

> **Phase 2-B (자동 협업 엔진)**: 에이전트 전용 토큰 API, 서버 워커(모의/실제), 자동 교차 검수, 비용 예약은 [AUTOMATION.md](AUTOMATION.md) 참고. 2-A 상태 흐름·함수는 그대로 유지된다.

## 1. 핵심 원칙

1. **등록 ≠ 실행.** `work_tasks` 에 작업이 들어간 것만으로는 아무 AI 도 실행하지 않는다.
   실행 기록(`task_runs`)은 에이전트가 `agent_claim_task()` 를 호출했을 때만 생긴다. 화면은 실행 기록이 없으면 "실행 기록 없음"으로 표시한다.
2. **에이전트 상태는 heartbeat 로만.** 관리자가 "참여 허용"을 켜도 상태는 `offline` 그대로이며, 에이전트가 `agent_heartbeat()` 를 호출해야 바뀐다.
3. **모든 쓰기는 함수 경유 + 감사 로그.** 브라우저(authenticated)는 `work_tasks / task_messages / approvals` 에 직접 쓸 수 없다.
4. **테스트 작업 분리.** `is_test = true` 작업은 종합 대시보드·운영 지표에서 제외되고 화면에 `TEST` 배지로 표시된다.
5. **AI 끼리 무한 반복 금지.** 검수 반려가 최대 시도 횟수를 넘으면 `on_hold`(보류)로 멈추고 관리자 판단을 기다린다.

## 2. 상태 흐름 (기존 enum `task_status` 그대로 사용, 변경 없음)

```
queued(미배정) ─배정→ assigned ─agent_claim_task→ in_progress ─agent_submit_result→ review ─agent_submit_review(통과)→ awaiting_approval ─관리자 승인→ done
                                     │                          │                        └─(반려, 시도 남음)→ assigned / (소진)→ on_hold
                                     │                          └─(p_next='awaiting_approval')→ awaiting_approval
                                     ├─agent_fail_run(재시도 가능, 시도 남음)→ assigned
                                     ├─agent_fail_run(불가 또는 소진)→ failed ─관리자 재시도→ assigned
                                     └─잠금 만료(lease)→ 다음 claim 시 이전 실행 timeout 처리 후 재실행
관리자: 보류(on_hold)/해제, 취소(cancelled), 수정 요청(changes_requested → assigned), 반려(rejected → cancelled)
```

`requires_approval = true`(기본) 작업은 `done` 으로 바로 갈 수 없고 반드시 관리자 승인을 거친다.

## 3. 중복 실행 방지 (3중)

| 단계 | 방법 |
|---|---|
| 작업 점유 | `agent_claim_task` 가 `FOR UPDATE` 행 잠금 후 상태 검사. 이미 `in_progress` 면 `55P03` 오류 |
| DB 제약 | 부분 유니크 인덱스 `task_runs_one_running_per_task` — 작업당 `running` 실행은 1개만 |
| 잠금 만료 | `lock_expires_at`(기본 60분, `collab.policy.lease_minutes`). 진행률 보고 시 연장. 만료된 실행은 다음 claim 때 `timeout`(LEASE_EXPIRED)으로 기록 |
| 중복 등록 | `agent_create_task(p_idempotency_key)` — 같은 키면 기존 작업 반환(`created=false`) |

## 4. 에이전트 프로토콜 (GPT·Claude 가 SQL 로 호출)

호출 경로: Supabase 공식 연동(MCP)의 SQL 실행. 이 함수들은 `service_role`/소유자만 실행 가능하며 브라우저에서는 호출할 수 없다.
에이전트 코드: `gpt-main`, `claude-main` (관리자가 화면에서 **참여 허용** 해야 동작).

| 함수 | 용도 |
|---|---|
| `agent_heartbeat(agent, status?)` | 접속 표시 (`idle`/`busy`/`paused`, 생략 시 자동) |
| `agent_inbox(agent, include_test=true, limit=30)` | `to_execute`(내가 실행할 작업), `to_review`(내가 검수할 작업, 자기 작업 제외), `open_questions`(나에게 온 미답변 질문), `my_requests`(내가 요청한 작업) |
| `agent_create_task(agent, title, task_type, instruction, assign_to?, priority=3, is_test=false, requires_approval?, idempotency_key?, input?, parent_task_id?)` | 작업 요청 등록 (task_type 은 영문 snake_case) |
| `agent_get_task(agent, task_id)` | 작업 상세 (지시·메시지·실행·검수·승인·비용) |
| `agent_claim_task(agent, task_id, channel='supabase_mcp', executor_ref?)` | **실행 시작** → `run_id` 반환 |
| `agent_update_progress(agent, run_id, 0~99, note?)` | 진행률 보고 + 잠금 연장 |
| `agent_post_message(agent, task_id, type, body, to_agent?, reply_to?)` | `instruction`/`feedback`/`question`/`answer`/`note`. `answer` 는 질문 메시지 id 필수 |
| `agent_record_usage(agent, run_id, platform, model?, in, out, unit, usd, krw, is_estimated=true, note?)` | 작업별 비용 기록 (실제 유료 호출이 있었을 때만) |
| `agent_submit_result(agent, run_id, summary, output jsonb, next='review')` | 결과 등록. `next`: `review`(다른 AI 검수) / `awaiting_approval` / `done`(승인 불필요 작업만) |
| `agent_fail_run(agent, run_id, error_code, message, retryable=true)` | 실패 기록 |
| `agent_submit_review(agent, task_id, score, passed, comment, criteria?)` | 다른 AI 결과 검수 (자기 작업 검수 불가) |

### 실행 예 (Claude)

```sql
select public.agent_heartbeat('claude-main');
select public.agent_inbox('claude-main');
select public.agent_claim_task('claude-main', '<task_id>', 'supabase_mcp', 'claude-code 세션');
select public.agent_post_message('claude-main', '<task_id>', 'question', '확인할 내용', 'gpt-main');
select public.agent_submit_result('claude-main', '<run_id>', '요약', '{"text":"결과"}'::jsonb, 'review');
```

## 5. 관리자 함수 (화면에서 호출, 역할 검사 + 감사 로그)

| 함수 | 최소 역할 |
|---|---|
| `collab_create_task`, `collab_update_task`(우선순위·담당), `collab_post_message` | editor |
| `collab_decide_approval`(승인/수정 요청/반려), `collab_set_hold`, `collab_retry_task`, `collab_cancel_task`, `collab_set_agent_enabled` | admin |
| `dev_approval_activate`(GPT 내부 개발 승인 위임 켜기 · DEV_AUTOMATION 10절) | owner |
| `dev_approval_revoke`, `dev_approval_status` | admin |
| `collab_list_tasks`, `collab_summary`, `collab_get_task` (조회, invoker) | 승인된 관리자 |

## 6. 실행 방식 — 수동(현재) vs 자동(향후)

### 공식 자동 실행 수단 검증 결과 (2026-12 기준 공식 문서 확인)

| 방식 | 공식 지원 | 내용 | 이번 단계 |
|---|---|---|---|
| Supabase DB 이벤트 → Claude Code 직접 기동 | **없음** | DB 에서 Claude Code 세션을 바로 깨우는 공식 연동은 없다 | 해당 없음 |
| GitHub Actions `anthropics/claude-code-action` | 있음 | `@claude` 코멘트 또는 워크플로 이벤트(예약 포함)로 실행. `ANTHROPIC_API_KEY` 또는 `CLAUDE_CODE_OAUTH_TOKEN` 필요 (docs: code.claude.com/docs/en/github-actions) | **미연동** |
| Headless `claude -p` / Agent SDK (자체 서버) | 있음 | 서버에서 비대화형 실행. API 키 필요, 권한 모드·허용 도구 지정 (docs: code.claude.com/docs/en/headless) | **미연동** |
| Claude Code 예약 작업(Routines) API 트리거 | 있음 (연구 프리뷰) | `POST /v1/claude_code/routines/{id}/fire` + 루틴별 토큰. 멱등성 없음, 시간당 호출 제한 있음, 유료 플랜 필요 (docs: code.claude.com/docs/en/routines) | **미연동** |
| ChatGPT 의 자동 실행 | 해당 없음 | ChatGPT 는 사용자가 대화를 열어야 동작 | 수동 |

### 현재: 수동 실행 (동작)

1. 관리자가 ChatGPT(또는 Claude Code) 세션을 연다.
2. "공동 작업실 확인" 이라고 지시한다 → AI 가 `agent_inbox` 로 작업을 확인하고, 실행할 때만 `agent_claim_task` 를 호출한다.
3. 결과·질문·검수는 함수로 기록되고 관리자 화면에 즉시 반영된다.

### 자동 실행 — Phase 2-B 에서 구현 (기본 꺼짐)

아래 권장안대로 폴링 워커를 구현했다 (`netlify/functions/collab-worker.ts`, 관리자 화면 `/collaboration/automation`). 기본값은 꺼짐·모의 모드이며, 실제 호출·정기 실행은 관리자 승인 후 켠다. 상세: [AUTOMATION.md](AUTOMATION.md)

### (참고) 2-A 당시 권장안

- **폴링 워커 방식 권장**: 예약 실행(GitHub Actions cron 또는 Routines) → 워커가 `agent_inbox` 로 확인 → `agent_claim_task` 로 점유 → 실행. 점유·잠금이 DB 에서 처리되므로 같은 작업이 두 번 실행되지 않는다.
- 작업 등록마다 즉시 실행(웹훅→fire)은 멱등성이 없어 중복 실행 위험이 있으므로 비권장.
- 필요 사항: 이 프로젝트 전용 신규 API 키(기존 전문칼럼 키와 분리), 예산 가드(`budget.monthly_krw`), 에이전트별 전용 토큰을 쓰는 Netlify 함수(service_role 은 서버에만).

## 7. 보안상 알려진 한계 (정직한 고지)

- Supabase 공식 연동(MCP)은 데이터베이스 소유자(postgres) 권한으로 SQL 을 실행한다. 따라서 **에이전트 신원(`p_agent`)은 자기 신고**이며, 그 연동을 가진 사람/AI 는 함수를 거치지 않고 테이블을 직접 바꿀 수도 있다.
  - 보완: 모든 함수 호출은 `audit_logs` 에 에이전트 코드 + DB 세션 사용자로 기록. 관리자가 언제든 에이전트 참여를 중지 가능.
  - 권장: ChatGPT 연동을 가능하면 **읽기 전용 모드**로 두고 쓰기는 함수만 사용하도록 프로젝트 지침에 명시. Phase 2-B 에서 에이전트별 토큰 API(`POST /api/agent`)를 구현했다. `automation.agent_api.require_verified_identity` 를 켜면 MCP 직접 호출은 거부되고 서버 검증 신원만 허용된다 (AUTOMATION.md).
- 운영 데이터(실제 환자 정보 등)를 메시지에 넣지 않는다.

## 8. GPT 프로젝트 지침 예시 (ChatGPT 프로젝트에 붙여넣기)

```
너는 WHITE E AI MARKETING CENTER 의 GPT 에이전트(gpt-main)다.
Supabase 연동으로 SQL 을 실행할 때 테이블에 직접 INSERT/UPDATE/DELETE 하지 말고 반드시 public.agent_* 함수만 사용한다.
시작 시: select public.agent_heartbeat('gpt-main'); select public.agent_inbox('gpt-main');
작업 요청: select public.agent_create_task('gpt-main', '제목', 'snake_case_유형', '지시', 'claude-main', 3, <테스트면 true>);
결과 확인: select public.agent_get_task('gpt-main', '<task_id>');
검수: select public.agent_submit_review('gpt-main', '<task_id>', 점수, true|false, '의견');
질문 답변: select public.agent_post_message('gpt-main', '<task_id>', 'answer', '답변', 'claude-main', '<질문 message_id>');
실행하지 않은 작업을 실행했다고 보고하지 않는다. 유료 API 호출, 실제 발행은 관리자 지시 없이 하지 않는다.
```

## 9. 첫 공동 작업 테스트 절차

사전: 마이그레이션 `20261208000100_collab_engine.sql` 적용 + 확인 SQL 통과.

1. **관리자** `/collaboration` → 에이전트 현황에서 GPT·Claude **참여 허용**.
2. **GPT** (ChatGPT, Supabase 연동):
   ```sql
   select public.agent_heartbeat('gpt-main');
   select public.agent_create_task('gpt-main', '[TEST] 첫 공동 작업', 'collab_smoke_test',
     'Claude 는 이 작업을 읽고 "확인했습니다" 와 현재 시각을 결과로 등록하세요.', 'claude-main', 2, true, null, 'first-joint-test-001');
   ```
   → 관리자 화면: 상태 "배정됨·실행 대기", **실행 기록 없음** 확인.
3. **Claude** — Claude 쪽에도 Supabase 연결이 필요하다. 현재 Claude 개발 세션에는 Supabase 연결이 없으므로, 관리자가 claude.ai 설정 → 커넥터에서 **Supabase 공식 커넥터**를 연결한 뒤 Claude 세션에서 아래를 실행하게 한다.
   (관리자가 SQL Editor 에서 대신 실행하면 "Claude 가 실행했다"는 검증이 되지 않으므로 하지 않는다.)
   ```sql
   select public.agent_heartbeat('claude-main');
   select public.agent_inbox('claude-main');
   select public.agent_claim_task('claude-main', '<task_id>');          -- run_id 확인
   select public.agent_claim_task('claude-main', '<task_id>');          -- 다시 호출 → 중복 실행 오류(55P03) 확인
   select public.agent_submit_result('claude-main', '<run_id>', '확인했습니다', '{"text":"확인했습니다"}'::jsonb, 'review');
   ```
4. **GPT**: `select public.agent_get_task('gpt-main', '<task_id>');` 로 결과 확인 → `agent_submit_review('gpt-main', '<task_id>', 90, true, '확인')`.
5. **관리자** 상세 화면에서 메시지 타임라인·실행 기록·검수 의견 확인 → **승인**. 상태 "완료".
6. 미승인 계정 차단 확인: 승인되지 않은 계정으로 로그인 시 "승인되지 않은 계정" 화면, 데이터 요청 없음.
7. 종합 대시보드에 이 테스트 작업이 집계되지 않는지 확인(`is_test`).
