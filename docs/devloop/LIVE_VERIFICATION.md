# LIVE_VERIFICATION — 개발 협업 자동화 실제 운영 실증 기준

> 작성 2026-12-14 · Claude(실행기 claude-main) · 작업 91322076 · 시도 1, 시도 2에서 최신 main 반영·정정
> 근거: docs/DEV_AUTOMATION.md(설계·구현), AGENTS.md(공통 규칙), docs/devloop/ROUTINE_PROMPT.md(실행기 절차), docs/AUTOMATION.md(예산 원장).
> 이 문서는 **원칙과 판정 기준**만 정리한다. 실행 코드·CI 정의·테스트·마이그레이션은 바꾸지 않았다. 두 문서가 다르면 DEV_AUTOMATION.md·AGENTS.md 가 우선한다.

## 0. 이 실증 시점의 상태 (사실만)

| 항목 | 값 | 확인 방법 |
|---|---|---|
| 검수 모드 | `live` (실제 GPT 검수) | 이 작업의 `/api/devloop` preflight 응답 `system.review_mode` |
| CI 필수 | `ci_required=true` | 같은 응답 `system.ci_required` |
| 개발 자동화 정지 사유 | 없음(`devloop_block_reason=null`) | 같은 응답 |
| main | `a094960`(dev loop 3차 반영 + devloop-ci DB 단계 PostgreSQL 권한 수정 PR #2 병합) | `git ls-remote origin refs/heads/main` 와 명시 refspec fetch 후 `git rev-parse origin/main` 일치 확인 |
| CI 워크플로 | 작업 브랜치 HEAD 의 `.github/workflows/devloop-ci.yml` blob = main blob (이 작업은 CI 정의 무변경) | `git rev-parse origin/main:<경로>` / `HEAD:<경로>` |
| 시도 1 결과 | 오래된 main 기준이라 CI blob 불일치 → `CI_WORKFLOW_CHANGED` 사전 게이트 차단(점수 없음, 실제 API 호출·비용·판정 없음) | 작업 검수 기록 |
| 실제 GPT 검수 결과 | **아직 없음 — 미검증** | 이 문서 제출 후 시스템이 수행 |
| 이번 시도의 GitHub Actions `devloop-ci` 결과 | **아직 없음 — 미검증** (CI DB 단계 권한 수정은 작업 40f6d59f 로 이미 병합됨; 이 작업의 같은 SHA 결과는 제출 후 시스템이 확인) | PR 갱신 후 시스템이 확인 |
| 이번 검수 비용 | **미발생 — 기록하지 않음** | 정산 후 예산 원장에만 기록 |

- HANDOFF.md "현재 상태"의 "운영 미적용" 표기는 2026-12-11 기준이다. DB 적용·배포·연결 완료 시점의 기록은 저장소에서 **확인 실패**(preflight 응답이 실제 모드로 동작한다는 사실만 확인).

## 1. 실제 운영 흐름

```
GPT(gpt-main) 개발 작업 등록 (task_type=development, input.devloop=true)
 → 예약 점검(5분) 서버 판정 → Claude Code 예약 작업 /fire (task_id·dispatch_id 만)
 → 실행기 세션: preflight → claim(run_id·branch) → claude/devloop-<작업8자리> 개발·테스트
    → 커밋·push → draft PR → submit(branch·base_sha·head_sha·pr_url·테스트 자기보고)
 → 서버: PR·merge-base 직접 확인 → 같은 SHA 의 devloop-ci verify job 성공 확인(CI 필수)
 → GPT 독립 검수(GitHub 에서 같은 SHA 의 diff 를 직접 받음)
 → 불합격: 자동 재배정·재발사 → 재작업(최대 2회, max_attempts=3) / 소진 시 on_hold
 → 통과(기준 90점 이상): awaiting_approval(관리자 승인 대기) — 병합·배포는 기존 관리자 절차
```

- 실행기는 제출 후 push 하지 않는다(검수 SHA 고정, 이후 push 는 stale 로 보류).
- 사람(관리자)은 방향 결정·권한·비용·운영 승인·최종 확인만 한다(AGENTS.md 7절 5번).

## 2. CI 필수 게이트 (`ci_required=true`)

| 조건 | 판정 |
|---|---|
| `.github/workflows/devloop-ci.yml` blob 이 main 과 같음 | 다르면 CI 결과 불신 → 보류(워크플로 변경은 관리자 별도 검토) |
| 이름 `devloop-ci`·경로·`pull_request` 이벤트·head SHA·**이 PR 번호** 일치, 가장 최근 실행 1개만 | 다른 PR·과거 성공 불인정 |
| `verify` job 이 같은 SHA 에서 실제 성공 | 건너뜀·조건 미충족 → 보류 |
| 대기 중 | deferred(5분 간격), 60분 초과 → 보류 |
| 실패 | 재작업(시도 소모) |
| 취소·시간 초과·시작 실패(환경 사유) | 보류(시도 미소모) |

- 실행기의 `tests` 값은 **자기보고**로만 표시되며 CI 성공을 대신하지 않는다.

## 3. 승인 게이트

1. 서버 판정: 통과 기준 점수(기본 90) 미만이면 GPT 가 통과를 요청해도 불합격.
2. 통과해도 자동 병합하지 않는다 → `awaiting_approval` 에서 관리자 승인.
3. main 은 보호 규칙(PR 필수·강제 push 금지·우회 없음)으로만 반영. 실행기는 main 병합·push 금지(AGENTS.md 2절 9번).
4. 운영 DB 마이그레이션 실행·Netlify 배포는 관리자 승인 후 기존 절차로만.

## 4. 비상 정지·끄기

- 비상 정지 2종(개발 자동화 + 기존 워커) 중 하나라도 켜지거나 자동화가 꺼짐·비운영 배포면 **점검(poll)은 어떤 쓰기도 하지 않는다**.
- 정지 중: 점유·검수 시작·검수 호출 거부. 남은 fired 발사는 점유 시한(20분)으로 점유 불가. 이미 보낸 검수 호출의 정산·결과 기록만 허용.
- 실행기: 어느 호출에서든 `RUN_LEASE_INVALID`·`RUN_NOT_BOUND_TO_DISPATCH`·`SENSITIVE_PAYLOAD_BLOCKED` 면 push·제출 없이 즉시 종료.
- 권한: 끄기·정지 = admin, 켜기·실제 검수 전환 = owner.
- 롤백: DEV_AUTOMATION.md 9절(끄기 → `DEVLOOP_*` 환경변수 삭제 → 예약 작업 토큰 삭제 → 롤백 SQL).

## 5. 기존 예산 한도 (변경하지 않음)

- 검수(GPT) 비용은 **기존 예산 원장**만 사용: 호출당·작업당·일·월·플랫폼 한도(`budget.limits`·`budget.monthly_krw`). 한도 0 = 미설정 → 실제 호출 거부(fail closed).
- 호출 전 예약(입력·출력 토큰 상한) → 실제 사용량으로 정산. 실제가 추정을 넘으면 `over_estimate` 기록.
- 개발(Claude Code 세션)은 API 과금이 아니라 구독 사용량 차감. 폭주 방지: 시도당 발사 2회·시간당 발사 6회, 점유 임대 60분(진행 보고로 연장).
- 기존 전문칼럼(white2-column) 키·예산, 기존 과금 불확실 35원 건은 손대지 않는다.
- 실행기는 유료 AI API 를 직접 호출하지 않는다. 키·예산·스케줄·칼럼·카페24 변경 금지.

## 6. 미검증·실패 처리 원칙

1. **실행하지 않은 것을 성공으로 쓰지 않는다**: 실제 GPT 검수 점수, CI 결과, 비용은 시스템이 기록한 뒤에만 인용한다. 그 전에는 "미검증".
2. **확인 실패는 밝힌다**: 기록을 읽지 못하면 추측하지 않고 "확인 실패"로 남긴다(AGENTS.md 7절 3번).
3. **결과 불명은 fail closed**: 검수 호출 후 결과 불명 → 과금 불확실로 정산·판정 안 함·보류. 30분 넘은 검수 → REVIEW_LOST 보류. 발사 실패·미점유 소진 → 보류.
4. **판정 직전 재확인**: 브랜치 머리·PR(열림·head·base)·merge-base·지시 스냅샷 해시가 바뀌면 판정하지 않고 보류 또는 superseded(재검수).
5. **실행기 실패 보고**: 검증 미통과 → `fail(retryable=true, 원인)`. 관리자 결정 필요·환자 정보/비밀 발견 → `message`(위치만, 값 미기재) 후 `fail(retryable=false)`.
6. **민감 정보**: 형식 탐지는 보조 수단. 1차 방어는 환자 데이터·비밀을 작업·저장소에 넣지 않는 운영 경계. push 된 비밀은 제거 커밋과 별도로 즉시 폐기·교체.

## 7. 이번 실증의 완료 조건

| 단계 | 담당 | 상태 |
|---|---|---|
| 문서 작성·`npm ci`/`check`/`build` 통과·draft PR·제출 | 실행기 | 제출 시 결과 요약에 기록 |
| `devloop-ci` verify 같은 SHA 성공 | 시스템(GitHub Actions) | 미검증 |
| 실제 GPT 독립 검수 통과(90점 이상) | 시스템(GPT) | 미검증 — 불합격이면 자동 재작업 |
| 관리자 승인 | 관리자 | 대기 |
