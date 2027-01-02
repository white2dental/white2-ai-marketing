# AUTOMATION — GPT·Claude 자동 협업 엔진 (Phase 2-B · 2-C)

> **운영 상태(2026-12-11 10:40 KST, 운영 DB 읽기 전용 조회 기준)**
> - Phase 2-B·2-C 모두 main 병합·운영 DB 적용 완료(현재 main `cee86c6`). 기록된 마이그레이션: collab_engine · collab_automation · collab_scheduler · content_studio
> - 워커 설정: 모드 `live`, 실제 호출 스위치 **ON**(`enabled=true`, 관리자 설정), 비상 정지 OFF, 간격 15분, 정기 실행 `automation.schedule.enabled=true`
> - 최근 정기 실행 3회(09:45·10:00·10:15 KST) 모두 `completed`, 배포 ID `6b1a754f786dfdc83fb78410`
> - 2026-12-08 실측 이력: 모의 1회 성공(90점), 실제 1회 성공(19.4초, Claude 6.69원 · GPT 2.22원, 100점). 그 전 HTTP 401 실패 1건은 **과금 불확실 35원(추정액) 미대사** — 변경 금지
> - 기존 전문칼럼 저장소(white2-column)·예약 작업·키·예산, 카페24 홈페이지는 사용하지도 변경하지도 않는다.

## 1. 요약

| 항목 | 상태 |
|---|---|
| 수동 실행 (관리자가 GPT·Claude 세션에 지시, Phase 2-A) | 동작 (운영) |
| 에이전트 토큰 게이트웨이 `/api/agent` · 서버 신원 확인 | 운영 적용 (신원 강제 정책은 OFF 유지) |
| 서버 워커 1회 실행 `/api/collab-worker` (모의/실제) | 운영 적용 · 모의·실제 각 1회 성공(2026-12-08) |
| 모의 실행 (테스트 작업만, 비용 없음) | 운영 성공 |
| 실제 호출 (Anthropic Messages / OpenAI Responses) | 운영 성공 · 실제 호출 스위치 ON(관리자 설정) |
| 정기 자동 실행 (예약 트리거 → 백그라운드 워커, Phase 2-C) | **운영 적용 · 활성화(관리자)** (11절) |
| 예산 예약·정산·대사 | 운영 적용 · 불확실 1건(35원) 미대사 |
| 비상 정지 | 운영 적용 |

## 2. 공식 문서 조사 결과 (2026-12-07)

검증 수준: **[원문]** 공식 문서 페이지를 직접 열어 확인 / **[검색]** 공식 도메인 검색 결과 요약으로만 확인(세션 네트워크 정책상
`docs.netlify.com`, `platform.openai.com` 직접 접속 불가) — **[검색] 항목은 운영 적용 전 관리자가 원문으로 재확인**한다.

### 2-1. 채팅 세션은 외부에서 깨울 수 없다 → 영속 큐 + 워커 구조

- ChatGPT·claude.ai **채팅 대화를 서버에서 깨우는 공식 API 는 없다** [원문: Anthropic · 검색: OpenAI].
  ChatGPT 예약 작업은 ChatGPT 화면에서 만들며, 이벤트 트리거는 Gmail·Slack·GitHub PR 등 지정 앱에 한정 [검색: help.openai.com/en/articles/10291617].
- 따라서 구조는 **영속 큐(`work_tasks`) + 예약/트리거 워커(서버) + 공급사 어댑터(API 호출)** 로 한다.
  작업 등록 ≠ 실행이며, 실행 여부는 `task_runs.channel`(수동 `supabase_mcp` / 외부 에이전트 `agent_api` / `worker_mock` / `worker_live`)로 구분한다.

### 2-2. Anthropic (Claude) API [원문]

- 호출: `POST https://api.anthropic.com/v1/messages`, 헤더 `x-api-key`, `anthropic-version`, 본문 `model`·`max_tokens`·`messages`(+`system`).
  사용량 `usage.input_tokens / output_tokens / cache_*_input_tokens`, `stop_reason`(`max_tokens`, `refusal` 등)
  — https://platform.claude.com/docs/en/api/messages/create , https://platform.claude.com/docs/en/api/versioning
- 오류: 400·401·402·403·404·409·413·429(`rate_limit_error`)·500·504(`timeout_error`)·529(`overloaded_error`), 모든 응답에 `request-id`.
  지출 한도 도달 429 는 `retry-after` 없음(`enforced_spend_limit_reached`) — https://platform.claude.com/docs/en/api/errors , https://platform.claude.com/docs/en/api/rate-limits
- **멱등 키(Idempotency-Key)·시간 초과 요청의 과금 여부: 공식 문서에 명시 없음** → 워커는 시간 초과·5xx 를 "과금 불확실"로 처리(6절).
- 가격(100만 토큰당, 입력/출력): 등급별 약 $0.10/$0.50 ~ $8/$40, Batch 50% 할인 — https://platform.claude.com/docs/en/about-claude/pricing .
  **모델 ID·단가는 코드에 넣지 않는다.** 관리자가 위 페이지에서 확인해 화면(모델 지정)에 입력한다.
- 장시간 작업: 10분 초과 요청은 스트리밍 또는 Message Batches 권장. Batches 는 최대 24시간, 결과 29일 보관, 오류·취소·만료 요청은 과금 없음
  — https://platform.claude.com/docs/en/build-with-claude/batch-processing
- 한도: 조직 티어별 월 지출 상한, Console 에서 더 낮은 월 지출 한도 설정 가능 — https://platform.claude.com/docs/en/api/rate-limits

### 2-3. OpenAI (GPT) API [검색]

- 호출: `POST /v1/responses`, `Authorization: Bearer`, `max_output_tokens`(추론 토큰 포함), 사용량 `usage.input_tokens / output_tokens`,
  `status`: completed / incomplete / failed / cancelled / queued / in_progress — https://developers.openai.com/api/reference/resources/responses/methods/create
- 429 는 속도 제한 외에 잔액·지출 한도 초과일 수 있음(재시도 금지), 503 은 `Retry-After` 따름 — https://developers.openai.com/api/docs/guides/rate-limits
- Background 모드(장시간, 폴링/웹훅), Batch API(24시간, 50% 할인) — https://developers.openai.com/api/docs/guides/background , https://developers.openai.com/api/docs/guides/batch
- `/v1/responses` 의 일반 멱등 키 지원: **확인되지 않음.**
- 가격·최신 모델: 검색 결과가 서로 달라 **미확인** — 관리자가 https://developers.openai.com/api/docs/pricing 원문 확인 후 입력.
- 프로젝트·키 단위 월 지출 한도, 서비스 계정 키 권장 — https://developers.openai.com/api/docs/guides/spend-limits

### 2-4. 구독 vs API 과금

- ChatGPT Plus/Pro 구독과 API 과금은 **별도** [검색: help.openai.com/en/articles/9039756]. Claude Pro/Max/Team 구독과 API 도 **별도** [원문: support.claude.com/en/articles/9876003].
- 따라서 자동 워커는 **이 프로젝트 전용 신규 API 키·예산**으로 운영한다. 기존 전문칼럼 OpenAI 키·예산은 사용하지 않는다.

### 2-5. Claude Code 자동 실행 수단 [원문]

| 수단 | 특징 | 판단 |
|---|---|---|
| GitHub Actions `claude-code-action` | GitHub 이벤트·cron 으로 실행, API 키 또는 OAuth 토큰 — https://code.claude.com/docs/en/github-actions | 코드 개발 작업용 후보 (Phase 2-B 범위 밖) |
| Headless `claude -p` / Agent SDK | 자체 서버에서 비대화형 실행, API 키 필요 — https://code.claude.com/docs/en/headless | 장기 실행 서버 필요 |
| Routines fire API | 연구 프리뷰, 루틴별 토큰, **멱등성 없음**, 루틴당 30회/시간 — https://code.claude.com/docs/en/routines | 중복 실행 위험 → 비권장 |

### 2-6. Netlify 실행 제한 [검색]

- 동기 함수 60초, 백그라운드 함수 15분(오류 시 최대 2회 자동 재시도), 예약 함수 30초·운영(published) 배포에서만 실행
  — https://docs.netlify.com/build/functions/configuration/ , https://docs.netlify.com/build/functions/background-functions/ , https://docs.netlify.com/build/functions/scheduled-functions/
- 환경변수는 Functions 범위로 설정, `netlify.toml` 의 변수는 함수에 전달되지 않음 — https://docs.netlify.com/build/environment-variables/overview/
- 설계 반영(GPT 1·2차 검수 후 수정): 수동 실행 함수는 **tick 진입 시점(첫 서버 RPC 전)부터 잰 경과 시간 기준 deadline 50초(목표)**(동기 60초 제한 안).
  호출 제한 시간 기본 25초·**최대 40초**(설정 검증). 남은 시간이 `호출 1회 + 기록 여유 8초`보다 짧으면 호출하지 않고 다음 실행으로 미룬다
  → 기본 설정에서 tick 당 실제 호출은 사실상 1회(실행 또는 검수).
  - **서버 RPC 제한 시간**: 모든 RPC 에 제한 시간(기본 8초, 호출 전 단계는 남은 시간으로 축소). 응답이 없으면 tick 을 중단한다.
  - **dispatch 후 재계산**: dispatch RPC 가 끝난 시점에서 남은 시간을 다시 계산해 공급사 호출 제한 시간으로 쓴다(dispatch 지연 반영).
    부족하면 호출하지 않고 예약을 해제(미호출 = 과금 없음, `DEADLINE_AFTER_DISPATCH`)하고 재시도 가능 실패로 남긴다.
  - **공급사 제한 시간 = 요청 시작~본문 수신·파싱 완료**: 하나의 AbortController·절대 deadline. 헤더만 빨리 오고 본문이 멈추면 `BODY_TIMEOUT`(과금 불확실, 재호출 차단).
  - 50초는 목표다. 호출 후 정산·결과 기록(각 RPC 최대 8초)이 늦어져 플랫폼이 함수를 강제 종료하면, 호출 기록(dispatch)이 남아 만료 시 과금 불확실로
    처리되고 다음 실행이 같은 작업을 다시 호출하지 않는다(5절).

## 3. 구조

```
 [관리자 화면] ──JWT──> /api/collab-worker (admin 확인) ─┐
 [예약 함수(미배포)] ───────────────────────────────────┤ runTick()
                                                         ▼
          svc_worker_begin_tick ── 비상 정지·스위치·모드 확인, 동시 실행 1개(tick = 펜싱 토큰)
                  │
   에이전트별 ── svc_agent_call(토큰) ──> agent_* (서버가 토큰으로 신원 결정)
                  │  inbox → (실제) 모델·키·예산 예약 → claim → dispatch(1회) → 공급사 호출 → 정산 → submit_result + ack
                  │  다른 AI 결과 → (실제) 예약 → dispatch → 검수 호출 → 정산 → submit_review + ack
                  │                → 통과: 승인 대기 / 불합격: 재작업·보류
                  │  (tick 진입부터 경과 시간 deadline · RPC 제한 시간 · dispatch 후 남은 시간 재계산 → 부족하면 미호출·해제)
                  │  (공급사 호출 모델·플랫폼·출력 상한 = 예약/dispatch 응답 값, 실제 송신 입력 추정 ≤ 예약 입력 상한)
                  ▼
          svc_worker_end_tick (요약·원인 기록)

 [외부 GPT·Claude] ──Bearer w2a_…──> /api/agent ──> svc_agent_call (같은 게이트웨이, 워커 채널 사칭 불가)
```

파일: `netlify/lib/worker/engine.ts`(엔진), `providers.ts`(어댑터·오류 분류), `server.ts`(서버 연결),
`netlify/functions/agent-api.ts`, `collab-worker.ts`, 마이그레이션 `supabase/migrations/20261209000100_collab_automation.sql`.

## 4. 보안

1. **에이전트별 독립 인증**: `auto_issue_agent_token`(owner) 이 `w2a_` + 난수 64자리 토큰을 발급, 평문은 응답에서 1회만 표시. DB 에는 SHA-256 해시만 저장.
   에이전트당 활성 토큰 최대 2개(무중단 교체: 새 토큰 발급 → 환경변수 교체 → 이전 토큰 폐기), 최대 유효 기간 설정(기본 90일), 폐기는 admin 이상 즉시.
2. **서버 확인 신원**: `svc_agent_call` 이 토큰 해시로 에이전트를 결정하고, 요청 본문의 에이전트 이름은 무시한다. 허용 동작 10개만 실행.
   `/api/agent` 는 외부 호출의 `via`·`tick_id` 를 제거해 워커 채널을 사칭할 수 없게 한다.
3. **자기 신고 신원 한계 해결**: `automation.agent_api.require_verified_identity` 를 켜면 모든 `agent_*` 는 게이트웨이가 같은 트랜잭션에서
   설정한 검증 신원(`w2.verified_agent`)과 이름이 같을 때만 실행된다 → MCP 수동 세션의 직접 호출 차단. 기본값은 OFF(2-A 수동 흐름 유지).
   두 AI 를 토큰 경로로 옮긴 뒤 켠다.
4. **최소 권한**: `svc_*` 는 service_role 만, `auto_*`·관리자 함수는 authenticated 래퍼 → 내부 역할 재검사, 신규 테이블 4개는 RLS + 브라우저 권한 없음.
5. **Security Advisor 0029 (authenticated SECURITY DEFINER 10건)**: `collab_create_task / update_task / post_message / decide_approval / set_hold /
   retry_task / cancel_task / set_agent_enabled`, `update_setting`, `restore_setting` 본체를 **비노출 `private` 스키마로 이동**하고 public 에는 같은 이름·인자의
   **SECURITY INVOKER 래퍼**만 둔다. 함수 내부 검사(로그인·승인 관리자·역할·낙관적 잠금·감사 로그)는 그대로이며, 인증을 우회해 경고를 없애지 않았다.
   DEFINER 가 필요한 이유: 브라우저에는 해당 테이블 쓰기 권한이 없고(직접 쓰기 회수), 변경은 감사 로그가 남는 함수로만 가능해야 하기 때문.
   테스트 `collab_auto_test.sql` 0번이 "authenticated 가 실행 가능한 public DEFINER 함수 0개"를 확인한다.
6. **Leaked password protection (1건)**: SQL 로 바꿀 수 없는 Auth 설정. 대시보드 → Authentication → 비밀번호 보안에서 켠다(플랜 제공 시).
   https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection — 관리자 작업.
7. **DB 소유자 MCP**: 소유자 권한은 RLS·함수를 우회할 수 있고 검증 신원 값도 직접 설정할 수 있다. 따라서 **운영 런타임 권한으로 쓰지 않고 수동 개발·읽기 점검에만** 쓴다.
8. **비밀 보관**: Supabase service role 키, 공급사 키, 에이전트 토큰은 Netlify 환경변수(Functions 범위, 비밀 값)에만. `VITE_` 금지.
   화면 번들에는 환경변수 이름조차 넣지 않는다(`check:secrets` 가 검사). 공급사 URL·키 변수 이름은 코드 고정(DB 값으로 임의 주소·변수 읽기 불가).
9. **입력 검증·호출 제한·감사**: 본문 64KB 제한, 동작 화이트리스트, 에이전트별 분당 호출 제한(기본 60), 모든 게이트웨이 요청을 `agent_api_requests` 에 기록
   (실패 포함), 토큰 발급·폐기·비상 정지·예산 예약/정산/대사·모델 지정은 `audit_logs` 기록.
10. 환자 정보 사용 금지: 실행 지시문에 "환자 개인정보 생성·추정 금지, 결과는 미발행 초안"을 고정 포함. 워커는 발행 기능이 없다.

## 5. 워커 동작

- **조회·원자적 점유**: 2-A `agent_claim_task`(행 잠금 + 작업당 실행 1개 유니크 인덱스) 그대로 사용. 중복 점유는 55P03.
- **임대·하트비트·펜싱**: tick 은 동시에 1개(`worker_ticks_one_running`), 각 단계 전 `svc_worker_heartbeat` 로 임대 연장 + 비상 정지 확인.
  워커의 모든 게이트웨이 호출에는 `tick_id` 가 들어가며, 끝났거나 만료·중단된 tick 의 호출은 거부된다. 작업 실행은 2-A 의 실행 임대(`lock_expires_at`)와
  `collab_active_run`(실행 중 + 잠금 보유 확인)으로 펜싱된다. 임대가 만료된 실행은 다음 점유 때 timeout 으로 회수된다.
- **재시도**: 호출 전 차단(예산·설정·deadline·호출 직전 재확인 실패)은 과금 없음 → 재시도 가능. **공급사에 보낸 호출이 실패하면(HTTP 오류 포함) 자동 재시도하지 않는다** → 관리자 대사 후 재시도.
- **중복 실행·중복 과금 방지** (GPT 1차 검수 반영, 아래 5-1)
- **일시정지·비상 정지**: `automation.worker.enabled=false` 면 정기 실행·실제 호출 없음. 비상 정지(admin 이 켜고 owner 만 해제)는 실행 중 tick 을 즉시 중단 처리.
- **자동 검수**: 다른 에이전트의 `review` 작업만(자기 검수 불가). 통과 → 승인 필요 작업은 `awaiting_approval`(관리자만 완료), 불필요 작업은 `done`.
  불합격 → 시도 횟수 내 재작업(`assigned`), 소진 시 `on_hold` (2-A 규칙). 실제 검수 응답이 JSON 형식이 아니면 검수 결과로 쓰지 않는다.
- **모의/실제 구분**: 모의 tick 은 테스트 작업(`is_test`)만, 실제 tick 은 운영 작업만 처리(DB 가 강제). 결과 `output.mock`, 실행 채널 `worker_mock/worker_live`.
- **실제 모드 순서**: 남은 시간 확인 → 작업 유형 확인 → 모델·키 확인 → 예산 예약(응답 = 권위 있는 모델·상한) → 점유 → 실제 프롬프트 입력 추정 ≤ 예약 상한 확인
  → 남은 시간 확인 → **dispatch(호출 직전 1회 기록, 송신 입력·출력 상한 대조)** → dispatch 응답 모델·상한 일치 확인 → 남은 시간 재계산
  → 호출(예약된 모델·출력 상한) → 정산 → 결과/실패 기록 + ack. 설정·예산·모델 변경 거절은 점유 전에 걸러져 시도 횟수를 소모하지 않는다.
- **허용 작업 유형(GPT 2차 검수 추가 안전장치)**: 텍스트 공급사 워커는 텍스트 응답 1회로 끝나는 문서형 작업만 수행·검수한다:
  `plan, write, draft, draft_review, review, summary, copywriting, collab_smoke_test, test_task`
  (엔진 `WORKER_TASK_TYPES` + DB `private.auto_worker_task_type_ok`, 서버 예약 단계에서도 `TASK_TYPE_NOT_SUPPORTED` 거부).
  `development`·`develop`·`image`·`video`·`publish`·`research` 등 코드 실행·저장소 변경·외부 도구·발행이 필요한 작업과 목록에 없는 유형은
  자동 워커가 "수행했다"고 기록하지 않는다 → 기존 2-A 수동 흐름(Claude Code 세션이 `agent_claim_task`·`agent_submit_result`)이나 전용 실행기로 처리.
  목록 변경은 새 마이그레이션으로만.

### 5-1. 호출 1회 보장 (중복 과금 방지)

| 장치 | 내용 |
|---|---|
| 영속 호출 키 | 서버가 작업 상태에서 만든다: `용도:작업:결과버전:순번`. 실행 결과버전 = `attempt:N`(시도당 실제 호출 1회), 검수 결과버전 = `run:<결과를 만든 실행>`(결과당 `max_review_calls` 회, 기본 2). tick·호출자와 무관 |
| 작업당 진행 중 호출 1개 | `budget_reservations_one_active`(reserved·dispatched) 유니크 인덱스. 같은 용도·결과버전·에이전트의 미호출 예약은 재사용, 그 외는 `CALL_IN_PROGRESS` |
| 예약 ≠ 호출 허가 | `svc_budget_dispatch` 가 호출 직전에 예약 1건당 **1회만** `dispatched` 로 전환. 동시 5건 중 1건만 성공(E2E). 직전 재확인: tick 펜싱·비상 정지, 실제 모드·스위치, **워커가 보낼 입력 추정 ≤ 예약 입력 상한·출력 상한 = 예약값**(`TOKEN_LIMITS_REQUIRED`·`INPUT_EXCEEDS_RESERVATION`·`OUTPUT_LIMIT_MISMATCH`), 모델·가격·환율이 예약 때와 같은지, 한도(설정이 낮아졌는지), 실행 run 일치. 실패 시 예약 해제(호출 없음) |
| 권위 있는 모델·상한 | 예약·dispatch 응답이 모델·플랫폼·입출력 상한을 돌려주고, 워커는 그 값으로만 호출한다. 예약 직전에 조회한 모델과 예약 응답이 다르면(그 사이 변경) `MODEL_CHANGED`, dispatch 응답이 예약과 다르면 `DISPATCH_MISMATCH` → 해제, 호출 없음. 모델은 작업마다 새로 조회(tick 안 캐시 없음) |
| 재사용 예약 상한 비교 | 같은 용도·결과버전·에이전트의 미호출 예약은 **모델이 같고 입력 상한 ≥ 요청·출력 상한 = 요청**일 때만 재사용. 아니면 기존 예약을 `RESERVATION_SUPERSEDED` 로 해제하고 새로 예약 |
| 프롬프트 증가 | 예약은 점유 후 프롬프트(시도 횟수 +1 반영)로 잡는다. 예약과 점유 사이에 지시가 늘어 실제 프롬프트 추정이 예약 상한을 넘으면 dispatch·호출 없이 해제(`PROMPT_EXCEEDS_RESERVATION`), 재시도 가능 실패 → 다음 실행에서 늘어난 상한으로 새로 예약 |
| 미해결 호출 차단 | 같은 작업에 `dispatched`(호출 중) / `uncertain`(과금 불확실, 미대사) / `committed` 인데 ack 없음(결과 미기록, 미대사)이 있으면 **그 작업의 모든 자동 호출 거부** (`CALL_IN_FLIGHT`·`BILLING_UNCERTAIN`·`RESULT_NOT_RECORDED`). owner 대사(`auto_reconcile_reservation`) 후 해제 |
| 원자적 ack | 실제 워커의 `submit_result`·`submit_review` 는 `reservation_id` 필수. 결과 기록과 예약 ack 가 같은 트랜잭션 → 결과 기록이 실패하면 ack 도 없음 → 재호출 차단 |
| 만료 처리 | `reserved` 상태 만료 = 호출 기록이 없으므로 호출하지 않음 → 해제(0원). `dispatched` 상태 만료(호출 제한 시간 + 60초) = 호출 후 워커 중단 → 추정액으로 불확실 기록 |
| 가격 스냅샷 | 예약 시 단가·환율을 저장하고 정산은 그 값으로 계산 → 정산 중 가격 변경 경쟁 없음 |

장애 시나리오별 동작(E2E `tests/e2e/worker-live.e2e.ts` 로 검증):

| 시나리오 | 결과 |
|---|---|
| 검수 호출 HTTP 500 | 불확실 기록 + 메모(ack). 다음 tick·그다음 tick 모두 재검수 호출 없음. 대사 후에만 재검수 |
| 공급사 응답 후 정산 전 워커 중단 | `dispatched` 로 남음 → 다음 tick `CALL_IN_FLIGHT`, 만료 후 불확실 → `BILLING_UNCERTAIN`. 재호출 없음 |
| 과금된 응답 후 결과 제출 실패 | `committed` + ack 없음 → `RESULT_NOT_RECORDED`. 대사 후 다음 시도(attempt:2)만 허용 |
| 예약 후 가격 변경 / 한도 하향 / 실제 모드 해제 | 호출 직전 `PRICING_CHANGED`·`*_LIMIT`·`MODE_CHANGED` → 해제, 호출 없음, 재시도 가능 실패 |
| 예약 후 비상 정지 | dispatch 가 거부(tick 중단) → 호출 없음, 예약은 만료 시 해제 |
| 남은 시간 부족 | 예약·점유·호출 없이 다음 실행으로 미룸(`deadline_hit`) |
| 공급사 무응답 | 설정한 제한 시간(최소 5초)에 중단 → 불확실, 재시도 금지 |
| 헤더 즉시·본문 정지 (2차 검수) | 같은 제한 시간 안에 `BODY_TIMEOUT` → 불확실, 다음 tick 재호출 없음 |
| 모델 조회와 예약 사이 모델 변경 (2차 검수) | `MODEL_CHANGED` → 해제, 점유·호출 없음(시도 횟수 그대로). 다음 tick 은 새 모델로 예약·호출(예약 모델 = 송신 모델) |
| 예약과 점유 사이 지시 증가 (2차 검수) | `PROMPT_EXCEEDS_RESERVATION` → dispatch·호출 없이 해제, 비용 0. 다음 tick 에 더 큰 상한으로 새로 예약해 호출 |
| dispatch 지연 / dispatch 후 시간 부족 (2차 검수, 단위) | 호출 제한 시간 = dispatch 후 남은 시간. 부족하면 `DEADLINE_AFTER_DISPATCH` 해제·재시도 가능 |
| 서버 RPC 무응답 (2차 검수, 단위) | dispatch 무응답 → 호출 없이 해제 시도 후 tick 중단. 정산 무응답 → `SETTLE_FAILED`(불확실, 재시도 금지) |
| 개발(development) 작업 (2차 검수) | 워커가 예약·점유·호출하지 않음(서버도 거부). 수동 흐름 유지 |

## 6. 비용 통제

- 한도: 월 총액·플랫폼별(`budget.monthly_krw`), 일·작업당·호출 1회(`budget.limits`), 환율. **0 = 미설정 → 실제 호출 거부(fail closed).**
- 예약: `svc_budget_reserve` 가 전역 advisory lock 으로 직렬화 → 동시 작업이 같은 한도를 함께 통과하지 못함(E2E: 10건 병렬 중 한도 내 4건만 성공).
  추정액 = (입력 상한 × 입력 단가 + 출력 상한 × 출력 단가) × 환율. 입력 상한은 문자 수 × 2 + 500 으로 보수적으로 잡는다.
- 정산: 정상 응답 → 응답 `usage` 와 **예약 시점 단가·환율**로 실제 비용(`api_usage.is_estimated=false`).
  실제 비용이 추정(예약)을 넘으면 `over_estimate` 로 기록·감사(`budget.over_estimate`)하고 이후 한도 계산은 실제 비용을 쓴다.
  **공급사 HTTP 오류(400·401·403·404·413·429·500·503·529 등 전부)·시간 초과·연결 끊김·손상 응답 → 과금 불확실**:
  추정액으로 기록·한도에 계산, 재시도 금지 실패(`BILLING_UNCERTAIN`), 관리자 대사 전 같은 작업 자동 호출 금지.
  오류 응답의 과금 여부를 공식 문서로 확인하지 못했으므로(이 세션에서는 공급사 문서 사이트 접속이 차단되어 원문 재확인 불가) "과금 없음"으로 단정하지 않는다.
  호출하지 않은 경우(예약만, 호출 직전 거부, deadline, 모델·상한 불일치)만 해제(0원).
- **추정과 실제의 차이**: 예약 추정액은 입력 문자 수 기반 상한과 출력 상한으로 잡은 값이다. 공급사가 보고하는 실제 사용량(`usage`)은 이와 다를 수 있다
  (토크나이저 차이, 캐시 토큰 등). 정산은 항상 공급사 보고값으로 하고 결과에 `usage_note: provider_reported` 를 남긴다. 실제가 추정을 넘으면 `over_estimate` 감사.
- 한도 재검사: 예약 시 + 호출 직전(dispatch). 호출 직전 검사는 예약 이후 한도가 낮아진 경우를 막는다.
- 대사: owner 가 공급사 사용량 화면과 비교해 실제 금액 확정(`auto_reconcile_reservation`).
- 모델: 에이전트 기본 모델(관리자가 등록한 `ai_models`, 단가 포함)만 사용. 모델 ID 를 코드가 만들지 않는다. 미설정 → "연결 미설정".
- 공급사 쪽 2중 안전장치(권장): Anthropic Console 월 지출 한도, OpenAI 프로젝트·키 지출 한도.

## 7. 화면

- 공동 작업실 상단: 실행 방식 안내(수동 동작 / 모의 / 자동 미활성), "자동 실행 관리" 버튼.
- `/collaboration/automation`: 실행 모드·자동 스위치·다음 점검 시각, 실제 호출 차단 사유 목록, 모의/실제 1회 실행(admin), 비상 정지,
  이번 달·오늘 사용액과 한도, 과금 불확실 건 대사(owner), 에이전트 연결(모델·API 키·워커 토큰 설정 여부, 24시간 호출/실패), 토큰 발급(1회 표시)·폐기,
  워커 실행 기록(처리·검수·건너뜀·실패 건수와 원인).
- 작업 상세: 실행 채널 "워커 — 모의 / 실제 AI 호출", 실행별 비용, 검수(재작업) 기록.
- 운영 설정: "자동 협업 워커", "에이전트 API 인증 정책", "실제 AI 호출 예산 한도" 입력 화면(숫자·선택·스위치), 변경 이력·복원.

## 8. 테스트 (유료 호출·운영 DB 변경 없음)

| 구분 | 명령 | 내용 |
|---|---|---|
| 로컬 DB | `sudo -u postgres ./scripts/test-db.sh` | rls_test, collab_test, **collab_auto_test** (2차 검수: 작업 유형 허용 목록·헬퍼 비노출, 예약 응답 권위 값, 재사용 예약 상한 비교·교체, dispatch 송신 토큰 검증 / 권한 구조, 토큰 위조·폐기·만료·비활성, 호출 제한, 신원 강제, tick 스위치·중복·펜싱, 모의/실제 경계, 비상 정지, 모델·예산 fail closed, 서버 결정 영속 키·재사용·배정·자기 검수 금지, dispatch 1회·run 일치, 호출 중/불확실/결과 미기록 차단과 대사 후 해제, 원자적 ack, 결과당 검수 호출 한도, 가격·한도·모드 변경 경쟁, 호출 직전 비상 정지, 만료(미호출=해제·호출 후=불확실), 호출/작업/일 한도, 대사, 권한별 조회, 설정 검증(호출 제한 40초), 감사) |
| 모의 E2E | `./scripts/test-worker-e2e.sh` | 실제 엔진 + 로컬 DB: 등록→자동 점유→모의 결과→다른 AI 모의 검수→승인 대기→승인 / 불합격→재작업→보류 / 운영 작업 미처리 / 만료 실행 회수 / 위조·미승인·직접 호출 차단 / 실제 모드 키 없음 fail closed / 동시 예산 예약 / 비상 정지 |
| 실제 모드 회귀 E2E | 같은 명령 | 실제 엔진 + **실제 어댑터(Anthropic·OpenAI 형식) + 가짜 전송** + 로컬 DB (네트워크·비용 없음): 정상 실행·검수·ack / 검수 HTTP 500 후 다음 tick 재호출 없음·대사 후 재검수 / 응답 후 워커 중단 / 결과 제출 실패 / 동시 예약·dispatch 중복 / deadline / 무응답 시간 초과 / 가격 변경·비상 정지 경쟁 / **본문 정지 BODY_TIMEOUT / 예약 전 모델 변경 / 점유 사이 프롬프트 증가 / 개발 작업 제외** (5-1 표) |
| 단위 | `npm test` | 2차 검수: 헤더 즉시·본문 정지/지연 ReadableStream(signal 전달 여부 모두)·헤더+본문 합산 deadline·오류 상태 본문 정지·본문 끊김, tick 진입 기준 deadline·dispatch 지연 반영·dispatch 후 시간 부족·RPC 무응답(dispatch·예약·정산)·RPC 제한 시간 전달, 권위 모델·상한 호출·예약 전 모델 변경·tick 안 모델 변경·dispatch 불일치·재사용 상한 부족·구버전 응답 fail closed·프롬프트 증가·시도 횟수 반영, 허용 작업 유형(실제·모의·검수) / 어댑터 응답 파싱·비정상 응답·오류 분류(모든 HTTP 오류 = 불확실)·시간 초과, 엔진 순서(예약→점유→dispatch→호출→정산→ack), 서버 키(엔진은 키 미전송), 호출 직전 거부·비상 정지, 미해결 호출 건너뜀, 결과 제출 실패, deadline(가짜 시계: 호출 생략·제한 시간 축소·점유 후 부족·실행 후 검수 미룸), 검수 불확실·형식 오류 ack, 화면 로직, 설정 검증 |
| 확인 SQL | `supabase/snippets/check_collab_automation.sql` | 운영 적용 후 읽기 전용 확인 (16행) |

## 9. 운영 적용 절차 (GPT 검수 + 관리자 승인 후)

1. Supabase SQL Editor 에서 `20261209000100_collab_automation.sql` 1회 실행(기존 SQL 재실행 금지) → `check_collab_automation.sql` 모든 행 true. Security Advisor 재확인.
2. Netlify 환경변수(Functions 범위, 비밀 값): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`.
3. 화면 → 자동 실행 관리 → 토큰 발급(gpt-main, claude-main) → `AGENT_TOKEN_GPT_MAIN`, `AGENT_TOKEN_CLAUDE_MAIN` 로 저장 → 재배포.
4. 테스트 작업 등록 → "모의 1회 실행" → 실행 기록·검수·승인 대기 확인 (비용 0).
5. (실제 호출 승인 시) 이 프로젝트 전용 신규 키 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` 등록, 공급사 콘솔 지출 한도 설정,
   화면에서 모델 ID·단가 지정(공식 가격 페이지 확인), 운영 설정에서 예산 한도·월 예산·환율 입력, 워커 모드 `실제 호출` + 자동 실행 스위치 ON → "실제 1회 실행".
6. (정기 실행) **Phase 2-C 의 11절 절차를 따른다.** 예전 초안(예약 함수에서 `runTick` 을 25초 예산으로 직접 실행)은 폐기했다:
   예약 함수 30초 제한 안에서는 호출 1회 + 기록 여유 8초가 빠듯해 시간 초과·과금 불확실 위험이 있기 때문이다(11-1).
7. 두 AI 모두 토큰 경로 사용이 확인되면 "검증된 신원 강제" ON.

### 필요한 키·설정·비용

| 항목 | 필요 시점 | 비용 |
|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` (Netlify, 비밀) | 모의 실행부터 | 없음 |
| `AGENT_TOKEN_GPT_MAIN`, `AGENT_TOKEN_CLAUDE_MAIN` (화면 발급, Netlify 비밀) | 모의 실행부터 | 없음 |
| `AGENT_TOKEN_GEMINI_MAIN` (화면 발급, Netlify 비밀) | Gemini 에게 글·검수를 맡길 때만(선택, docs/AI_ROOM.md) | 없음 |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` (**신규 전용 키**) | 실제 호출 | 사용량 과금(API 별도 청구) |
| 모델 ID·단가, 예산 한도, 환율 | 실제 호출 | — |
| 정기 실행 함수 | 자동 실행 | Netlify 함수 실행량 |

## 10. 알려진 한계

- 외부 GPT(ChatGPT 대화)는 여전히 스스로 깨어나지 않는다. 자동화는 서버 워커가 각 에이전트 이름으로 API 를 호출하는 방식이다.
- 과금 불확실 판정은 보수적이다(모든 HTTP 오류·시간 초과 = 추정액 계상, 대사 전 해당 작업 자동 호출 중지). 429·과부하가 잦으면 대사 작업이 늘어난다 — 공급사 공식 문서로 무과금이 확인되는 오류는 근거 URL 과 함께 별도 변경으로 완화할 수 있다.
- 공급사 응답이 시간 안에 왔더라도 서버 함수가 플랫폼에 의해 강제 종료되면 정산 전 상태(`dispatched`)로 남아 불확실 처리된다(재호출 없음, 대사 필요).
- 입력 토큰 상한은 추정치다. 실제 사용량이 추정을 넘을 수 있으나 정산은 실제 값으로 기록되며 다음 예약부터 한도에 반영된다.
- 프롬프트 증가로 점유 후 호출을 생략하면 그 시도는 호출 없이 재시도 가능 실패로 끝나 시도 횟수 1회를 쓴다(드문 경쟁 상황, 비용 0).
- 서버 RPC 제한 시간은 클라이언트 쪽 중단이다. 무응답 RPC 가 서버에서 나중에 처리될 수 있으므로, dispatch 무응답은 호출하지 않고 해제를 시도한 뒤
  tick 을 중단한다(해제가 늦게 도착한 dispatch 보다 먼저면 그 dispatch 는 `NOT_RESERVED` 로 거부되고, 늦으면 dispatch 가 해제로 덮인다 — 어느 쪽이든 공급사 호출은 없다).
- 텍스트 워커 허용 작업 유형은 고정 목록이다. 새 문서형 유형은 새 마이그레이션과 엔진 목록을 함께 바꿔야 한다.
- DB 소유자 권한(MCP·SQL Editor)은 모든 통제를 우회할 수 있으므로 사람·AI 모두 수동 개발·점검에만 사용한다.

---

## 11. Phase 2-C — 정기 자동 실행 (예약 트리거 → 인증된 백그라운드 워커)

> 개발 브랜치 `phase2c-scheduler`(main `d906af2` 기준) · **운영 미적용** · 정기 실행 스위치 기본 OFF.
> 기존 예산 예약·dispatch·ack·대사·작업 유형 허용 목록·비상 정지·모의/실제 경계·관리자 수동 실행·수동 MCP 흐름은 그대로이며,
> 신원 강제 정책(`require_verified_identity`)은 바꾸지 않았다(OFF 유지).

### 11-1. Netlify 공식 문서 확인(2026-12-08 조회)과 설계 비교

| 사실 (공식 문서) | 근거 | 설계 반영 |
|---|---|---|
| 동기 함수 60초, 예약 함수 30초, 백그라운드 함수 15분 — 모두 변경 불가 | https://docs.netlify.com/build/functions/configuration/ | 예약 함수에서는 AI 호출을 하지 않는다. 실행은 백그라운드 함수(예산 240초) |
| 예약 함수는 **게시된(published) 운영 배포에서만** 예약대로 실행, 미리보기·브랜치 배포는 실행 안 함 | https://docs.netlify.com/build/functions/scheduled-functions/ | 서버도 `context=production`·`published=true` 가 아니면 판정 거부(`NOT_PRODUCTION_DEPLOY`) |
| 예약 함수는 URL 로 직접 호출할 수 없음, cron 은 UTC, POST 본문 사용 불가 | 같은 문서 | 예약 함수 = 점검·트리거 전용. cron `*/5 * * * *`(UTC) |
| 예약 함수 실패 시 재시도 규칙은 문서에 없음 | 같은 문서 | 재시도에 의존하지 않음. 놓친 점검은 다음 5분 점검이 같은 슬롯을 처리 |
| 백그라운드 함수: 호출자는 즉시 빈 202, 오류 시 **1분 뒤, 다시 실패하면 2분 뒤 재시도** | https://docs.netlify.com/build/functions/background-functions/ | 트리거는 202 가 아니면 실행을 닫음. 워커는 예외를 던지지 않고, 재시도는 1회용 nonce 로 거부 |
| 백그라운드 함수 인증 방법은 문서에 없음(경로로 호출) | 같은 문서 | 공개 주소로 간주 → HMAC 서명 + 5분 창 + DB 1회용 nonce |
| 백그라운드 요청·응답 256KB | configuration 문서 | 트리거 본문 2KB 이하(초과 거부) |
| 함수 런타임 문맥: `context.deploy.{id, context, published}`, `context.site.url` | https://docs.netlify.com/build/functions/api/ | 배포 근거(신호) 기록, 트리거 주소 = 사이트 주 주소(https 만) |
| 함수 런타임 환경변수 `URL` 제공 | https://docs.netlify.com/build/functions/environment-variables/ | `context.site.url` 없을 때만 사용 |
| 함수 `config.method` 로 호출 가능한 HTTP 메서드 제한, `config.rateLimit`(windowLimit·windowSize·aggregateBy ip/domain·action) | https://docs.netlify.com/build/functions/api/ | 백그라운드 워커: `method: 'POST'`, 방문자 IP·도메인별 60초에 10회 |
| 요청 집계 "도메인+IP" 는 모든 고객, "도메인 전체" 는 엔터프라이즈 전용 | https://docs.netlify.com/manage/security/secure-access-to-sites/rate-limiting/ | `aggregateBy: ['ip', 'domain']` 사용. 전체 합산 상한은 아님(11-8) |
| 배포 잠금(Lock)으로 자동 게시 중지 — 새 배포는 빌드되지만 게시되지 않음, 원할 때 수동 게시 | https://docs.netlify.com/deploy/manage-deploys/manage-deploys-overview/ | 배포 절차(11-5): 병합 전 잠금 → DB·비밀 → 확인 후 수동 게시 → 잠금 해제 |
| 과금: 함수 실행 시간 × 메모리(GB-Hour), 1 GB-Hour = 10 크레딧(크레딧 요금제) | https://docs.netlify.com/build/functions/usage-and-billing/ , https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/how-credits-work/ | 아래 비용 추정 |

**이전 초안(예약 함수에서 runTick 25초 직접 실행)을 버린 이유**: 실측 수동 실행 19.4초(호출 2회)는 30초 안에 들어오지만, 호출 1회 최대 40초 + 기록 여유 8초를
보장할 수 없다. 남은 시간이 부족하면 엔진이 호출을 미루므로 실제 호출이 거의 일어나지 않거나, 늦은 응답이 잘려 과금 불확실이 쌓인다.

**비용 추정(Netlify, 크레딧 요금제·기본 1GB)**: 점검 함수 하루 288회 × 약 0.5초 ≈ 2.4분/일 ≈ 0.04 GB-Hour/일 → 월 약 12 크레딧.
워커는 실행한 주기만(15분 주기면 최대 96회/일, 회당 약 20초 실측) ≈ 32분/일 ≈ 0.53 GB-Hour/일 → 월 약 160 크레딧(최대치, 할 일이 없으면 수 초).
AI 비용은 기존 예산 한도(작업당·일·월)가 그대로 막는다. 실제 청구는 Netlify 사용량 화면으로 확인(추정치).

### 11-2. 구조

```
 [Netlify 예약 함수 collab-scheduler]  5분마다(UTC), 운영 게시 배포에서만
   └─ svc_sched_poll(deploy id·context·published)
        · 신호 기록(scheduler_beats) ← 화면의 "배포 확인" 근거
        · 오래된 실행 회수: 시작 안 됨 10분 / 종료 안 됨 30분 → lost
        · 차단 판정: 비운영 배포 / 정기 실행 OFF / 비상 정지 / 실제 호출 스위치 OFF / 간격 5분 단위 아님
                    / 진행 중 정기 실행 있음 / 이번 슬롯 이미 실행 / 다른 tick(수동 등) 진행 중
        · 차례면 슬롯(UTC epoch ÷ 간격) 기록 1건 + 1회용 nonce(DB 에는 SHA-256 만)
   └─ 차례면 POST {site}/api/collab-worker-run  (x-w2-trigger-signature: v1=HMAC-SHA256(본문), 본문 {run_id, nonce, ts})
        · 202 가 아니거나 전송 실패·8초 초과 → svc_sched_abandon(실행 닫음, 늦게 도착한 요청도 거부)

 [Netlify 백그라운드 함수 collab-worker-run]  최대 15분
   └─ 서명·형식·5분 창 검증 → svc_sched_start(nonce 1회 소모 + 스위치·비상 정지·모드 재확인)
   └─ runTick({trigger: 'scheduled', scheduleRunId, budgetMs: 240초})
        · tick 시작 = svc_sched_begin_tick: 설정 행 잠금(FOR SHARE) 상태에서 기록(running·미연결)·고정 모드·스위치 확인
          → 같은 트랜잭션에서 svc_worker_begin_tick('scheduled') → 기록에 tick 1회 연결 (검사와 시작 사이 경쟁 없음)
        · 진행 중: heartbeat·예약·dispatch 가 private.sched_tick_guard 로 정기 실행 OFF·모드 변경·실제 호출 OFF 를 매번 재확인
   └─ svc_sched_finish(kind) → 결과는 서버가 저장된 tick·예약으로 판정(아래)
```

- **주기 = 서버 설정**: `automation.worker.tick_interval_minutes`(기본 15). 5분 점검과 실제 주기가 어긋나지 않도록 **5의 배수만 허용**
  (DB 트리거 + 설정 화면 검증, 서버 판정도 `INTERVAL_NOT_ALIGNED` 로 차단). 슬롯은 UTC epoch 정렬 → 15분이면 :00/:15/:30/:45 이후 첫 점검.
- **멱등성**: 슬롯당 실행 기록 1건(유니크) + 진행 중 정기 실행 1개(유니크 인덱스) + tick 동시 1개(2-B `worker_ticks_one_running`).
- **재전송·재시도 방지**: HMAC 서명(서버 전용 비밀) + 발급 5분 창 + DB 1회용 nonce. 플랫폼 재시도·가로챈 요청 재전송은 `ALREADY_STARTED_OR_CLOSED`.
- **강제 종료 안전**: 워커가 죽으면 정기 실행은 30분 뒤 `lost`, tick 은 임대 만료로 회수, 공급사 호출 중이던 예약은 2-B 규칙대로 만료 시 과금 불확실
  → 대사 전 같은 작업 자동 재호출 없음. 다음 슬롯은 정상 실행.
- **이월**: 한 번에 실행 1건·검수 1건(설정값). 남은 일은 다음 슬롯에서. 시간 부족 시 엔진이 호출 없이 다음으로 미룸(2-B deadline 규칙).
- **수동 실행과 경쟁**: 수동 tick 진행 중이면 슬롯을 쓰지 않고 다음 점검에서 다시 판정(`TICK_RUNNING`). 트리거 후 수동이 먼저 시작하면 정기 실행은 `skipped`.
- **실패 작업 자동 재호출 금지**: 정기 실행은 `assigned/queued` 작업만 점유(2-A·2-B 규칙). 과금 불확실·결과 미기록 작업은 대사 전 차단(E2E 확인).
- **권한**: 정기 실행 켜기 = owner, 끄기 = admin 이상(비상 정지와 같은 원칙). 모든 변경은 설정 이력·감사 로그. `svc_sched_*` = service_role 전용.
- **정기 실행 OFF·모드 변경 시 이미 시작한 실행의 처리 정책(GPT 1차 검수 반영)**
  - tick 시작 전(트리거~시작 사이) 변경 → tick 을 만들지 않음(`skipped`, 사유 `SCHEDULE_DISABLED`·`MODE_CHANGED`).
  - 진행 중 변경 → **새 예약·새 공급사 호출(dispatch)·다음 단계(heartbeat)를 거부**. 예약이 있던 작업은 호출 없이 해제(`released`, 사유 기록)되고
    재시도 가능 실패로 남음. tick 은 다음 단계에서 중단 → 실행 기록 `skipped`·결과 "설정 변경으로 중지"(`STOPPED_<사유>`).
  - **이미 공급사로 보낸 호출은 끝까지 받아 정산·결과(ack) 기록을 마친다**(정산·게이트웨이에는 이 검사를 넣지 않음). 교차 검수 등 다음 호출은 하지 않음.
  - 비상 정지는 2-B 규칙 그대로(모든 워커 호출 즉시 거부, 호출 중이던 예약은 만료 시 과금 불확실).
- **결과 판정(GPT 1차 검수 반영)**: 백그라운드 워커는 "끝났다/시작 못 함/오류"만 보고하고, 성공·실패는 서버가 정한다.
  연결된 tick 이 아직 running(종료 기록 실패) → 실패 `TICK_NOT_CLOSED` · tick failed/aborted/expired → 실패 · 미정산 호출 → 실패 `CALL_UNSETTLED` ·
  과금 불확실 → 실패 `BILLING_UNCERTAIN` · 작업 실패·오류 → 실패(`PARTIAL_FAILURE`/`TASK_FAILED`) · 처리 있음 → 완료 "처리 완료" ·
  건너뜀만 → 완료 "건너뜀만" · 없음 → 완료 "할 일 없음". **화면의 "최근 성공"은 "처리 완료"만** 센다.
- **신호 분리(GPT 1차 검수 반영)**: 운영 게시 배포 신호(`prod_*`)와 비운영 신호(`other_*`)를 따로 기록 → 미리보기·브랜치 배포 점검이 운영 배포 표시를 덮어쓰지 않음.
  트리거 준비(서명 비밀·https 주소) 여부도 신호로 남기고, 준비 안 됐으면 슬롯을 쓰지 않고 차단 사유 `TRIGGER_NOT_CONFIGURED` 로 표시.

### 11-3. 추가·변경 파일

| 파일 | 내용 |
|---|---|
| `supabase/migrations/20261210000100_collab_scheduler.sql` | **신규(추가만)**: 설정 `automation.schedule`(기본 OFF, owner), 값 검증 트리거, `schedule_runs`·`scheduler_beats`(RLS·브라우저 접근 없음), `svc_sched_poll/start/begin_tick/finish/abandon`, `private.sched_tick_guard`, `auto_set_schedule`. 2-B 함수 4개 교체: `private.auto_get_status`(근거 있는 정기 실행 값), `svc_worker_heartbeat`·`svc_budget_reserve`·`svc_budget_dispatch`(정기 tick 차단 검사 1곳씩만 추가, 본문은 운영 정의와 해시 일치 확인) |
| `netlify/lib/worker/scheduler.ts` | 서명·검증, 예약 점검·백그라운드 워커 처리(테스트 가능한 순수 함수) |
| `netlify/functions/collab-scheduler.ts` | 예약 함수(`*/5 * * * *`) |
| `netlify/functions/collab-worker-run.ts` | 백그라운드 함수(`/api/collab-worker-run`, POST 만, IP·도메인별 호출 제한) |
| `netlify/lib/worker/engine.ts` | `scheduleRunId` 옵션 → 정기 tick 은 `svc_sched_begin_tick` 으로만 시작(수동 실행은 기존 그대로) |
| `netlify/functions/system-status.ts` | 트리거 서명 비밀 설정 여부(boolean, 32자 이상) |
| 화면 `AutomationPage`·`automationLogic` | "정기 자동 실행" 패널: 상태(미연동/미배포/차단/동작), 스위치(owner 켜기·admin 끄기), 주기, 최근 신호, 다음 예정, 최근 성공·실패, 비밀 설정 여부, 실행 기록 |
| 설정 화면 검증 | 정기 실행 간격 5분 단위 |
| `supabase/snippets/check_collab_scheduler.sql` | 신규 읽기 전용 확인(16행) |
| `supabase/snippets/check_collab_automation.sql` | 2-C 적용 후에도 맞도록 개수 검사를 2-B 함수 이름으로 고정, 설정 행은 존재만 확인(운영 값이 바뀌었으므로) |
| `supabase/tests/rls_test.sql` | 설정 개수 12 → 13 |

운영 DB 의 교체 대상 4개(`private.auto_get_status`·`svc_worker_heartbeat`·`svc_budget_reserve`·`svc_budget_dispatch`)를 포함한 함수 정의 해시가
저장소(main)와 같음을 읽기 전용으로 확인(2026-12-08) → 교체 시 운영에만 있던 변경이 사라질 위험 없음.

### 11-4. 테스트 결과 (로컬 DB·가짜 공급사, 유료 호출·운영 DB 변경 없음) — GPT 1차 검수 반영본

| 구분 | 결과 |
|---|---|
| 로컬 DB `./scripts/test-db.sh` | rls_test · collab_test · collab_auto_test(2-B 그대로) · **collab_sched_test(15단계)** 모두 PASSED. 1차 검수 추가분: 트리거 준비 안 됨(슬롯 미사용), **원자적 시작**(시작 전 불가·시작 후 모드 전환·정기 OFF → tick 미생성, 정상 연결, 두 번째 불가), **진행 중 차단 검사**(정기 OFF·모드·실제 호출 OFF → heartbeat 거부, 복구 후 재개), **서버 결과 판정 9종**(성공·할 일 없음·건너뜀만·부분 실패 2종·작업 실패·tick 실패·비상 정지 중단·설정 변경 중지) + tick 미종료·미연결, 최근 성공 = 처리 완료만, 비운영 신호가 운영 신호를 덮지 않음 |
| E2E `./scripts/test-worker-e2e.sh` | **36/36**: 모의 7 + 실제 모드 12(2-B 그대로) + **정기 실행 17**(1차 12 + 신규 5): 시작 후 모의→실제 전환(tick 미생성·호출 0) / 예약 후 호출 직전 정기 OFF(dispatch 거부·예약 해제·호출 0·중지) / **호출 중 정기 OFF(그 호출 정산·결과 ack 완료, 검수 호출 없음, 중지)** / tick 종료 기록 실패 → `TICK_NOT_CLOSED` 실패·최근 성공 미갱신 / 트리거 비밀 없음 → 슬롯 미사용·차단 표시, 비운영 점검이 운영 신호 유지, 진행 중 표시. 기존 시나리오 보강: HTTP 500 → 실행 기록 실패(`BILLING_UNCERTAIN`, 엔진 tick 은 completed), 예산 차단 → "건너뜀만"(성공 아님), 실행 중 비상 정지 → 서버 판정 `TICK_ABORTED` |
| 단위 `npm test` | 159 PASS(1차 154): 트리거 준비 신호(값 미전송), 원자적 시작 함수 사용·일반 begin 미사용, 서버 판정 상태 그대로 반영(엔진 완료여도 서버 실패면 실패), 종료 기록 실패·거부 → 상태 없음(성공 표시 금지), POST·호출 제한 설정, `scheduleRunId` 는 scheduled 에서만, 화면 문구 |
| 정적 | typecheck·lint(경고 0)·build·민감정보(dist 번들 포함) PASS |
| 화면 | Chrome + 빌드 + 가짜 Supabase 응답: 4상태(동작·실행 중 / 비밀 미설정 / 꺼짐·미배포 / 구버전 서버) × owner·admin, 콘솔 오류 0. 결과(서버 판정)·처리 수·사유 문구·최근 성공/완료 구분·비운영 신호 참고 표시 확인 |
| 확인 SQL | 새 DB 전체 적용 후 `check_collab_scheduler.sql` 16행·`check_collab_automation.sql` 16행 모두 true |
| 롤백 | 로컬에서 3단계 실행 → 복원한 4개 함수 해시 = 운영 2-B, 2-B 확인 16행 true |
| **미검증** | 실제 Netlify 예약·백그라운드 실행과 재시도, `method`·`rateLimit` 가 백그라운드 함수에 실제 적용되는지(문서에 조합 언급 없음), 실제 Supabase PostgREST 경유 호출(로컬은 psql 로 service_role 흉내), 실제 공급사 호출, Netlify 실제 청구액 |

### 11-5. 배포 절차 (관리자 승인 후, 순서대로) — GPT 1차 검수 반영

main 병합만으로 Netlify 가 자동 빌드·게시하므로, **DB·비밀이 준비되기 전에 새 함수가 게시되지 않도록 먼저 자동 게시를 잠근다.**

1. **Netlify 자동 게시 잠금**: Deploys 목록에서 현재 게시 배포를 Lock(자동 게시 중지). 이후 배포는 빌드만 되고 게시되지 않는다.
2. GPT 검수 통과 + 관리자 승인 → `phase2c-scheduler` 를 main 에 병합(새 배포가 빌드되지만 게시 안 됨).
3. Supabase SQL Editor 에서 `supabase/migrations/20261210000100_collab_scheduler.sql` **1회 실행**(기존 SQL 재실행 금지).
4. 확인: `check_collab_scheduler.sql` 16행 + **`check_collab_automation.sql` 16행(2-B 호환)** 모두 true → Security Advisor 재확인.
   현재 게시된(2-B) 화면에서 "자동 실행 관리"가 그대로 열리고 관리자 1회 실행(모의)이 되는지 확인 — 새 DB 는 2-B 화면과 호환(새 항목만 추가).
5. Netlify 환경변수(Functions 범위, 비밀 값) `SCHEDULER_TRIGGER_SECRET` 등록: 관리자가 직접 32자 이상 무작위 값 생성
   (예: 터미널 `openssl rand -hex 32`). **채팅·문서에 값을 남기지 않는다.** 환경변수 변경은 새 배포부터 적용되므로 필요하면 2번 배포를 다시 빌드.
6. 빌드된 새 배포를 **수동 게시**(Publish deploy). 이때부터 예약 함수가 5분마다 신호만 남긴다(정기 실행 OFF → `SCHEDULE_DISABLED`).
7. 자동 실행 관리 화면: "정기 자동 실행" 상태 **미배포 → 배포됨 · 실행 차단(정기 실행 스위치 꺼짐)**, 신호 시각 5분마다 갱신, "트리거 서명 비밀: 설정됨" 확인.
8. **자동 게시 잠금 해제**(Unlock) — 이후 main 병합은 다시 자동 게시.
9. (모의 먼저) 워커 모드 `모의` + 실제 호출 스위치 ON + 테스트 작업 1건 → owner "정기 실행 켜기" → 다음 슬롯 실행 기록 "완료 · 처리 완료", 작업 승인 대기 확인 → "정기 실행 끄기".
10. (실제, 별도 승인) 예산 한도·모델·키 확인 → 모드 `실제 호출` → owner "정기 실행 켜기" → 첫 실행 기록·비용 확인.

문제가 생기면 어느 단계에서든 11-6(정기 실행 끄기 → 이전 배포 게시 → 필요 시 DB 롤백)으로 되돌린다. 3번 이후 4번이 실패하면 6번(게시)으로 가지 않는다.

### 11-6. 롤백

- **즉시 중지(코드·DB 변경 없음)**: 화면 "정기 실행 끄기"(admin 이상) 또는 "비상 정지". 다음 점검부터 실행 없음, 실행 중 tick 은 비상 정지로 즉시 중단.
- **함수 중지**: Netlify 에서 이전 배포 게시(예약·백그라운드 함수가 빠진 배포, 필요하면 Lock 으로 자동 게시 중지) 또는 `SCHEDULER_TRIGGER_SECRET` 삭제 후 재배포
  (예약 함수가 슬롯을 쓰지 않음 — `TRIGGER_NOT_CONFIGURED`).
- **DB 되돌리기(필요할 때만, owner, SQL Editor)**: 기록 보존을 원하면 하지 않는다. 2-C 가 교체한 2-B 함수 4개
  (`private.auto_get_status`, `public.svc_worker_heartbeat`, `public.svc_budget_reserve`, `public.svc_budget_dispatch`)는
  `20261209000100_collab_automation.sql` 에서 **그 함수의 정의 블록만** 다시 실행해 복원한다(파일 전체 재실행 금지). 순서:

```sql
-- 2-C 롤백 1단계: 정기 실행 끄기·진입점 제거 (정기 실행 기록·신호는 3단계에서 삭제 — 필요하면 먼저 내보내기)
update public.system_settings set value = '{"enabled":false}' where key = 'automation.schedule';
drop function if exists public.auto_set_schedule(boolean, text);
drop function if exists private.auto_set_schedule(boolean, text);
drop function if exists public.svc_sched_poll(text, text, boolean, boolean);
drop function if exists public.svc_sched_start(uuid, text);
drop function if exists public.svc_sched_begin_tick(uuid, integer);
drop function if exists public.svc_sched_finish(uuid, text, text, jsonb);
drop function if exists public.svc_sched_abandon(uuid, text);
```

```sql
-- 2-C 롤백 2단계: 20261209000100_collab_automation.sql 에서 아래 4개 함수의 정의 블록(create or replace … $$;)만 복사해 실행
--   private.auto_get_status / public.svc_worker_heartbeat / public.svc_budget_reserve / public.svc_budget_dispatch
--   (권한은 같은 시그니처라 유지됨)
```

```sql
-- 2-C 롤백 3단계: 2-C 전용 객체 제거
drop function if exists private.sched_status();
drop function if exists private.sched_tick_guard(uuid);
drop function if exists private.sched_block_reason(text, boolean);
drop function if exists private.sched_slot(timestamptz, integer);
drop function if exists private.sched_reap();
drop trigger if exists system_settings_sched_validate on public.system_settings;
drop function if exists private.sched_validate_settings();
drop table if exists public.schedule_runs;
drop table if exists public.scheduler_beats;
delete from public.system_settings where key = 'automation.schedule';
-- setting_history·audit_logs 의 2-C 기록은 감사 목적상 삭제하지 않는다
```

롤백 검증(로컬, 2026-12-08, 1차 검수 반영본): 전체 마이그레이션 적용 → 1·2·3단계 실행 → 오류 없음, `check_collab_automation.sql` 16행 true,
복원한 4개 함수의 정의 해시가 운영(2-B)과 동일, 2-C 함수 0개, 설정 12개.

### 11-7. 필요한 설정·비용 (추가분)

| 항목 | 필요 시점 | 비용 |
|---|---|---|
| `SCHEDULER_TRIGGER_SECRET` (Netlify, 비밀, 32자 이상, 관리자 생성) | 정기 실행 배포 | 없음 |
| 정기 실행 스위치(owner) | 활성화 | — |
| Netlify 함수 실행량 | 배포 후 | 11-1 추정(점검 월 약 12 크레딧 + 워커 최대 월 약 160 크레딧) |
| AI 호출 | 실제 모드 | 기존 예산 한도 안 |

### 11-8. 알려진 한계

- 실제 실행 시각은 슬롯 시작 후 **첫 5분 점검 + 함수 기동 지연**(대개 수 초)이다. 점검 1회가 플랫폼 사정으로 빠지면 같은 슬롯 안 다음 점검(5분 뒤)이 처리한다.
  간격이 5분이면 빠진 점검의 슬롯은 건너뛴다.
- 배포 확인은 "최근 12분 안의 운영 게시 배포 신호"로 판단한다. 함수가 배포됐어도 아직 첫 점검 전이면 최대 5분간 "미배포"로 보인다.
- 백그라운드 함수 주소는 공개 경로다(Netlify 문서에 인증 방식 없음). 서명·5분 창·1회용 nonce 로 **실행·AI 호출(공급사 과금)은 막지만**, 위조 요청도
  함수 기동·서명 확인 비용(수 ms)은 발생한다. `method: 'POST'` 로 다른 메서드는 함수가 실행되지 않고, `rateLimit`(IP·도메인별 60초 10회)으로 줄인다.
  **남은 위험**: 여러 IP 에서 오는 분산 요청은 IP 별 제한을 넘지 않으므로 전체 합산 상한이 없다(도메인 전체 제한은 엔터프라이즈 전용).
  백그라운드 함수에 `rateLimit` 이 적용되는지는 문서에 명시가 없어 배포 후 확인 필요. 이상 징후 시 Netlify 사용량 화면 확인 → 비밀 교체·정기 실행 끄기.
- 정기 실행 OFF 가 공급사 호출 중에 일어나면 그 호출은 끝까지 받는다(정산·결과 기록 보장). 그 결과의 교차 검수는 다음 수동/정기 실행에서 처리된다.
- 백그라운드 워커 예산 240초 안에서 실행 1 + 검수 1 을 처리한다. 작업량이 늘면 주기·1회 처리량 설정으로 조정한다(호출 제한 40초 상한은 그대로).
- 401 등 공급사 오류의 과금 판정은 바꾸지 않았다(공식 근거 없음). 기존 불확실 35원은 그대로 남아 있으며 대사는 관리자 작업이다.

### 11-9. 핫픽스 — 예약 함수 미등록 (2026-12-09, 작업 060950a3)

**증상(운영, GPT 확인)**: 12/9 09:34 KST `scheduler_beats` 0행·`schedule_runs` 0행. Netlify Functions 화면에서 `collab-scheduler` 가
일반 Endpoint 로 표시되고 Scheduled 배지·next execution·Run now 가 없음.

**원인(실제 빌드로 재현·확인)**: `export const config = { schedule: SCHEDULER_CRON }` — 다른 파일에서 import 한 상수.
Netlify 빌드는 `config` 를 **정적 분석**하므로(Frameworks API: static values only) 리터럴이 아니면 `schedule` 이 함수 manifest 에
실리지 않는다. 빌드는 경고 없이 성공하고 함수는 일반 함수로 배포된다.

| 빌드(netlify-cli 27.23.1 `netlify build --offline --context production`) | `collab-scheduler` manifest |
|---|---|
| main `95effd1` (수정 전) | `schedule` **없음**, routes 없음 → 일반 함수 |
| 핫픽스(수정 후) | `schedule: "*/5 * * * *"`, routes 없음 → 예약 함수 |

`collab-worker-run`(수정 전후 동일): `invocationMode: background`, routes `/api/collab-worker-run` methods `["POST"]`,
trafficRules `rate_limit` 10회/60초(sliding_window), 집계 `ip`·`domain`. 다른 함수는 `schedule` 없음.

**수정**: `config = { schedule: '*/5 * * * *' }` 문자열 리터럴(단일 정의, netlify.toml 에는 정의하지 않음 — 이중 정의 방지).
`SCHEDULER_CRON` 상수는 서버 주기 계산·테스트 기준으로 유지하고, 둘이 같은지 테스트한다.

**회귀 방지**
- `scripts/verify-netlify-functions.mjs` (`npm run verify:functions`): **실제 Netlify 빌드가 만든** `.netlify/functions/manifest.json` 검증
  (예약 schedule = `SCHEDULER_CRON`, 예약 함수 경로 없음, 워커 background·경로·POST·rate limit, 그 외 함수 schedule 없음).
  수정 전 manifest 로 실행하면 실패(exit 1), 수정 후 통과 — 둘 다 확인함.
  실행: `npx netlify-cli build --offline --context production && npm run verify:functions` (계정·게시 불필요)
- `tests/worker-scheduler.test.ts`: 소스의 config 가 리터럴이고 `SCHEDULER_CRON` 을 참조하지 않으며 `path` 가 없음(보조. 되돌리면 실패 확인)

**오등록 기간의 공개 접근 위험 평가**
- 일반 함수로 배포되면 `/.netlify/functions/collab-scheduler` 가 인증·메서드 제한·호출 제한 없이 공개된다.
- 누가 호출하면: `svc_sched_poll` 이 실행되어 (1) 운영(production·published) 신호가 기록된다 → 외부 호출이 "예약 함수 동작"처럼 보이는
  **신호 위조**가 가능하고, (2) 정기 실행 스위치 ON·트리거 준비 상태라면 현재 슬롯을 실행시킬 수 있다. 단 슬롯당 1회·진행 중 1개·
  비상 정지·실제 호출 스위치·모드·예산 예약은 서버가 그대로 적용하므로 **정상 주기보다 더 자주 실행시킬 수는 없다**.
  (3) 응답 본문이 없고 nonce·서명 비밀은 반환·기록되지 않으므로 비밀 유출·워커 직접 실행·AI 호출 우회는 없다.
  (4) 남는 영향: 함수 실행량·DB 쓰기(advisory lock 직렬화) 증가.
- 운영 실측(읽기 전용, 2026-12-09 00:43 UTC): `scheduler_beats` 0행, `schedule_runs` 0행 → 외부 호출 흔적 없음, 정기 실행 기록 없음.
  한계: `SUPABASE_SERVICE_ROLE_KEY` 가 없으면 함수가 DB 호출 전에 끝나므로 0행만으로는 "호출 없음"을 확정할 수 없다 → Netlify 함수 로그 확인 권장.
- 수정 후: 예약 함수는 경로가 없고(manifest 확인), Netlify 문서상 게시 배포에서 URL 로 호출할 수 없다. 이는 플랫폼 동작이므로
  아래 절차 6번에서 실제로 확인한다. 가짜 신호를 만들지 않으며, 신호는 플랫폼 예약 실행으로만 생긴다.

**운영 확인 절차 (관리자 승인 후, 배포 잠금 유지 · 모의만)**
1. Netlify **자동 게시 잠금 유지**(Lock). 잠금 해제는 8번 이후.
2. GPT 검수 + 관리자 승인 → 핫픽스 브랜치 main 병합(빌드만, 게시 안 됨). DB 변경 없음(마이그레이션 없음).
3. 빌드된 배포의 Functions 화면에서 `collab-scheduler` 에 **Scheduled 배지·next execution** 표시 확인. 없으면 게시하지 않는다.
4. 게시 전 상태 확인(화면): 정기 실행 스위치 **OFF**, 비상 정지 OFF, 워커 모드는 아직 바꾸지 않음.
5. 새 배포 **수동 게시**(Publish deploy). 5~10분 뒤 읽기 전용 SQL
   `select prod_seen_at, prod_beats, prod_reason, other_beats from public.scheduler_beats;` → `prod_seen_at` 가 5분마다 갱신,
   `prod_reason = 'SCHEDULE_DISABLED'`, `select count(*) from public.schedule_runs;` = 0 (실행 없음).
6. URL 직접 호출 차단 확인: `prod_beats`·`other_beats` 값을 적고 `curl -i https://<사이트>/.netlify/functions/collab-scheduler` 실행 →
   즉시 다시 조회해 두 값이 **증가하지 않았는지** 확인(증가하면 즉시 이전 배포 게시 후 보고).
7. 모의 1회: 워커 모드 **모의**로 변경(확인) → 실제 호출 스위치 ON → 기존 모의 작업 `17b22b80-…`(assigned) 대상 → owner "정기 실행 켜기" →
   다음 슬롯 `schedule_runs` 1건 `done`·작업 승인 대기 확인 → **즉시 "정기 실행 끄기"** → 실제 호출 스위치 원래대로(OFF).
   `budget_reservations` 에 live 예약이 없고 비용 0원인지 확인. 실제 모드 정기 실행은 별도 승인.
8. 이상 없으면 자동 게시 잠금 해제. 문제 시 11-6(정기 실행 끄기 → 이전 배포 게시).

## 12. 자동 제작 즉시 실행 (마이그레이션 `20261231130000_studio_kick.sql`)

- 관리자가 단톡방에서 OK 하거나 "지시 하나로 만들기"를 시작·재시도하면 화면이 `POST /api/studio-kick`(editor 이상)을 부릅니다. 서버는 `svc_sched_kick` 으로 차례를 1건 만들고 정기 실행과 같은 서명 요청을 `collab-worker-run` 에 보냅니다.
- `svc_sched_kick` 은 진행 중인 자동 제작에 지금 처리할 작업이 있을 때만 차례를 만듭니다. 정기 실행 스위치, 비상 정지, 운영 배포 확인, 동시 실행 1개, 1회용 nonce 는 정기 실행과 같습니다. 정기 차례(5분 정각)는 쓰지 않습니다.
- 워커는 1회를 문제없이 마치고 처리한 것이 있으면 같은 확인을 거쳐 이어서 실행합니다(`netlify/lib/worker/kick.ts`, 최대 8회, 시작 후 10분까지). 실패가 있으면 멈추고 다음 정기 실행에 맡깁니다.
- 예산 예약·한도는 그대로입니다. 단톡방의 완전 자동 시작(`automation.room_production` 켬)은 화면을 거치지 않으므로 다음 정기 실행에서 시작합니다.
