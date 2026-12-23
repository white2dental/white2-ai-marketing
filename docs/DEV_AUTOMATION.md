# DEV_AUTOMATION — GPT·Claude Code 개발 협업 자동화 (dev loop)

> 상태(2026-12-11): **개발 브랜치 구현·로컬 검증 완료 · GPT 1차(72점)·2차(84점)·3차(89점) 지적 반영 · 운영 미적용**(작업 893067f3). 마이그레이션 `20261212000100_dev_loop.sql`,
> Netlify 함수 3개, 관리자 화면 패널. 운영 DB 적용·main 병합·배포·실행기 연결·실제 검수 호출은 GPT 검수 + 관리자 승인 후.

## 1. 목적

관리자가 GPT↔Claude 사이에서 메시지를 복사·전달하거나 매번 양쪽 세션을 깨우던 병목을 없앤다.

```
GPT(gpt-main)가 개발 작업 등록 (agent_create_task, task_type=development, input.devloop=true)
  → [Netlify 예약 함수 5분] 서버 판정 svc_devloop_poll
  → Claude Code 클라우드 예약 작업 /fire (작업 ID 만 전달) → 새 클라우드 세션이 저장소를 받아
       /api/devloop 로 사전 점검·점유 → claude/devloop-<작업8자리> 브랜치 개발·테스트·커밋·draft PR → 결과 제출(SHA·테스트 증거)
  → [다음 점검] 서명된 검수 트리거 → [백그라운드 함수] GitHub 에서 같은 SHA 의 diff 를 직접 받아 GPT 독립 검수
  → 불합격: 기존 규칙대로 재배정 → 다음 점검에서 자동 재발사 → 재작업(최대 2회, max_attempts=3)
  → 통과: 기존 관리자 승인 대기(awaiting_approval) — 병합·배포는 기존 승인 절차
```

사람이 하는 일: (처음 1회) 연결 설정, (작업마다) 최종 승인. 중간 중계·세션 재호출은 없다.

## 2. 실행 경로 비교와 선정

| 후보 | 근거(공식 문서) | 필요 조건·비용 | 판단 |
|---|---|---|---|
| **A. Claude Code 클라우드 예약 작업 + API 트리거** | code.claude.com/docs/en/routines: 예약 작업은 Anthropic 클라우드에서 실행, API 트리거는 작업별 `/fire` 주소 + bearer 토큰으로 새 세션 시작, `text` 는 `<routine-fire-payload>` 로 감싸 "신뢰하지 않는 데이터"로 전달, 저장소는 매 실행마다 복제·`claude/` 브랜치로 push, 실행은 구독 사용량 차감, 한도: 작업당 API 발사 시간당 30회·계정 100회. cloud-environments: "네트워크 비밀"은 프록시가 지정 호스트 요청에만 붙이며 세션 환경변수에 나타나지 않음 | 추가 API 키 없음(구독). 관리자 1회: 예약 작업·환경·네트워크 비밀 생성. 연구 미리보기(형식 변경 가능), Team/Enterprise 는 조직 설정 토글 필요 | **선정 (개발 실행기)** |
| B. GitHub Actions 실행기 + Claude Code 비대화형 + Codex 읽기 전용 검수 | GitHub `workflow_dispatch`/`repository_dispatch` 트리거, Codex SDK 검수 예제 | 별도 Anthropic API 키·OpenAI 키를 저장소 비밀로 추가, Actions 실행 분 과금, 워크플로 권한 관리 | 2순위(키·과금 추가). 이번 세션에서 Actions 문서는 다시 열람하지 않음 |
| C. 기존 대화 세션을 원격으로 깨우기 | 공식 경로 없음 | — | 제외(지시대로 가정하지 않음) |

검수는 **기존 인프라 재사용**: Netlify 예약·백그라운드 함수 패턴(Phase 2-C)과 기존 OpenAI 키·예산 원장(Phase 2-B)을 그대로 쓴다.
검수 모델은 개발 모델과 다른 회사(GPT)이고, 실행기가 보낸 diff 가 아니라 GitHub 에서 **같은 SHA** 를 직접 받아 본다.

## 3. 구성 요소

| 위치 | 역할 |
|---|---|
| `supabase/migrations/20261212000100_dev_loop.sql` | 설정 `automation.devloop`(기본 OFF·모의), 전용 토큰 `w2d_`, 발사·검수·요청 기록 테이블 4개, `svc_devloop_*` 7개(service_role), 관리자 함수 4개 |
| `netlify/functions/devloop-api.ts` (`POST /api/devloop`) | 실행기 브리지. 허용 동작 7개(preflight·get_task·claim·progress·submit·fail·message). 서비스 키는 서버 밖으로 안 나감 |
| `netlify/functions/devloop-scheduler.ts` (5분 예약) | 회수·판정 → `/fire` 1회 → 검수 트리거 1회 |
| `netlify/functions/devloop-review-run.ts` (백그라운드) | 서명 검증 → `runDevloopReview` |
| `netlify/lib/devloop/*` | dispatcher(발사·서명), review(검수 실행기), github(읽기 전용), sensitive(비밀·개인정보 탐지) |
| `docs/devloop/ROUTINE_PROMPT.md` | 예약 작업에 붙일 실행기 프롬프트(사전 점검·금지 사항·검증·제출 절차) |
| `scripts/devloop.sh` | 세션이 브리지를 부르는 도구(인증 헤더는 프록시가 붙임) |
| 관리자 화면 `자동 실행 관리 → 개발 협업 자동화` | 상태·연결·토큰 발급/폐기·켜기/끄기·비상 정지·검수 모드·최근 발사/검수 |

### 3-1. 선택형 점유 요약 (`scripts/devloop-claim-summary.mjs`)

긴 응답이 잘려 `run_id` 를 잃을 수 있을 때만 `devloop.sh claim` 대신 쓴다.

1. `preflight`(task_id·dispatch_id)로 점유 가능 여부와 작업 지시를 확인한다.
2. `node scripts/devloop-claim-summary.mjs '{"task_id":"…","dispatch_id":"…","session":"…"}'` 를 한 번 실행한다.
3. 성공하면 `get_task`(task_id·dispatch_id·run_id)로 `result.task.snapshot.instruction`, `snapshot.messages`, `reviews` 를 **모두** 읽는다.
   - **화면 잘림**(응답에는 있음): `| jq -r '.result.task.snapshot.instruction'` 처럼 항목별로 다시 불러 끝까지 읽는다.
   - **서버 생략**(응답에 없음): `instruction_truncated`·`messages[].truncated`·`omitted_older_messages` 표시, 또는 표시 없이 잘리는 `reviews`(의견당 3,000자·최근 5건)가 한도에 닿은 경우. 다른 항목으로도 전체를 확인할 수 없으면 **개발을 시작하지 않고** `message`(question) 후 `fail`(retryable=false)로 끝낸다.

| 종료 코드(0 성공·2 인자 오류) | `claim` | 뜻과 조치 |
|---|---|---|
| 1 | `rejected` | 점유 전 거부. `NO_FIRED_DISPATCH` 만 프롬프트 규칙대로 30초 뒤 재시도, 그 밖은 종료 |
| 3 | `unknown` | 통신 단절·HTTP 5xx(본문 무관)·상태/형식/식별자 불일치·미등록 오류. **점유됐을 수 있으므로** 재claim·ID 추정 없이 종료 |

## 4. 요구사항 ↔ 구현

| 요구 | 구현 |
|---|---|
| 기존 텍스트 워커의 development 제외 유지 | `WORKER_TASK_TYPES`·`auto_worker_task_type_ok`·`svc_budget_reserve` 무변경(테스트로 확인). dev loop 는 `input.devloop=true` 로 명시한 개발 작업만 |
| 격리 실행 환경·브랜치 | Anthropic 클라우드 세션(실행마다 새 VM·새 복제). 제출은 `claude/devloop-<작업8자리>[-설명]` 브랜치만 서버가 허용. main 보호 규칙은 관리자 1회 설정(7절) |
| 저장소·명령·네트워크 제한 | 예약 작업에 저장소 1개·커넥터 0개. 전용 환경 네트워크 Limited(패키지 관리자 + 운영 사이트 도메인). 브리지 허용 동작 7개, 토큰당 분당 30회 |
| 실행기로 나가는 내용(최소화·사전 차단) | 실행기는 전용 최소 payload 만 받는다: 작업 ID·제목·상태·시도, 작업 지시 + 최근 지시·피드백(실행기·시스템 제외, 최신 8개), 이전 dev loop 검수 의견(최근 5개), 저장소·브랜치 정보. 사용자 ID·실행 오류·출력·승인·전체 메시지는 보내지 않는다(기존 collab RPC 는 변경하지 않음). preflight·get_task·claim 응답은 **직렬화한 전체를 전송 직전에 검사** — 민감 형식이면 보내지 않고 보류, 발사 취소, 값은 응답·요청 기록·보류 사유 어디에도 다시 쓰지 않음, 점유·시도 소모 없음(같은 트랜잭션에서 검사 후 점유). 발사 전에도 같은 payload + 작업 입력을 검사. 진행·제출·실패·메시지 응답은 상태값만 |
| 브리지 동작 권한(fence) | **모든 동작**에 dispatch_id 필수 + 정지·꺼짐이면 사유만(작업 내용 없음). 점유 전(preflight·get_task·claim): 이 작업·현재 시도·점유 시한 이내 fired 발사. 점유 후(preflight·get_task·progress·submit·fail·message): devloop 채널·running 실행 + 그 실행과 결합된 claimed 발사 + 같은 dispatch_id. message 는 점유 후에만. 점유 전에는 작업이 assigned·잠금 없음·현재 모드, 점유 후에는 **작업 in_progress + 실행기 잠금 보유 + 임대 유효(lock_expires_at) + 현재 시도 = 이 실행 + 현재 모드**까지 매 호출 확인 → 보류·취소·임대 만료·모드 전환 뒤에는 poll 이 정리하기 전이라도 이전 세션의 조회·메시지·진행·제출이 모두 거부된다(`RUN_LEASE_INVALID`). 네트워크 비밀로 호스트에 요청할 수 있어도 이 조건 밖에서는 작업 내용을 읽거나 쓸 수 없다 |
| 보류 시 일관 종료 | dev loop 보류(민감 정보 차단·stale·CI 환경 실패 등)는 진행 중 실행을 취소(관리자 보류와 같은 방식)하고 진행 중 발사를 모두 취소, 잠금 해제, 재개 상태를 assigned 로 둔다 → 관리자가 내용을 정리(해당 작업 취소 후 새 작업 등록 또는 메시지 정리)하고 재개하면 새 발사·새 실행으로 진행되며 이전 run·dispatch 는 다시 쓰일 수 없다. 시도 소진 상태의 재개는 기존 관리자 재개 규칙(1회 추가)을 따른다 |
| 모델에게 서비스 키·운영 키 비노출 | 실행기는 `w2d_` 토큰만 필요하고 그마저 네트워크 비밀(프록시 주입). Supabase·Netlify·OpenAI 키는 서버 함수에만 |
| 비밀·환자 데이터 차단 | ① **입력 경계**: 작업 제목·입력에 민감 형식이 있으면 실행기로 보내지 않고 보류(환자 데이터는 작업 입력·저장소에 허용하지 않음, AGENTS.md 2절 4번). ② 결과·메시지·진행 메모(DB) 검사. ③ **외부 전송 전체 검사**: GPT 로 보낼 내용 전부(시스템 지시·제목·지시·최근 지시·요약·diff 의 추가·삭제·문맥 줄·파일 경로)를 검사 — 추가된 줄이면 0점 불합격(자동 재작업), 그 밖이면 보내지 않고 보류. 형식: API 키·JWT·토큰·개인키·DB URL·주민등록번호·휴대전화(하이픈·공백 없는 형식 포함) |
| 정규식 탐지의 한계 | 이름+진료 내용처럼 형식 없는 개인정보는 탐지할 수 없다 → 1차 방어는 "환자 데이터를 작업·저장소에 넣지 않는다"는 운영 경계, 탐지는 보조 |
| 이미 push 된 비밀 | 제거 커밋만으로는 유출이 해소되지 않는다(Git 기록·PR 에 남음). 탐지되면 작업은 재작업/보류되고, 관리자가 해당 키를 **즉시 폐기·교체**한 뒤(예: OpenAI·Supabase·GitHub 콘솔) 보류를 해제한다. 실행기는 값을 메시지에 다시 쓰지 않고 위치만 알린다 |
| 변경 승인 기준 | 서버가 판정: 통과 기준 점수(기본 90) 미만은 통과 요청이어도 불합격. 통과해도 기존 관리자 승인 대기 |
| 실행별 비용·시간 상한 | 검수: 입력·출력 토큰 상한 → 기존 예산 원장의 호출당·작업당·일·월·플랫폼 한도. 개발: 점유 임대 60분(진행 보고로 연장), 점유 시한 20분, 시도당 발사 2회, 시간당 발사 6회 |
| lock/lease/fence/멱등 | 작업당 진행 중 발사 1개·검수 1개(유일 인덱스). **점유는 발사 본문의 dispatch_id 와 정확히 일치**하는 이 작업·현재 시도·점유 시한(20분) 이내의 fired 발사만 → 늦게 도착한 이전 세션은 새 발사를 점유할 수 없음. progress·submit·fail 은 채널 `devloop` 실행 + 그 실행과 결합된 claimed 발사 + 같은 dispatch_id 일 때만(다른 채널로 점유한 실행·이전 세션 거부). 결과(run)당 검수 1건, 검수 기록 직전 작업 상태·SHA·run 재확인, 트리거 재전송은 무시 |
| 검수 범위 신뢰 | 실행기가 보낸 base 는 기록만. 서버가 GitHub 에서 **기준 브랜치(main)와 head 의 merge-base** 를 직접 확인해 merge-base...head 전체를 검수(중간 커밋을 base 로 제출해도 누락 없음). **PR 필수**: 열림·head SHA·head 브랜치·head 저장소·base 브랜치·base 저장소 일치 확인(불일치 재작업, head 불일치 stale). main 이 그 뒤 진행된 경우(behind)는 허용하고 진행 커밋 수를 검수 입력·근거에 기록 — 병합 시 충돌·재검증은 기존 관리자 병합 절차 |
| 테스트 증거 | 기본은 **자기보고**로 표시(검수 의견·근거에 `self_reported`). `ci_required=true` 면 같은 SHA 의 GitHub Actions `devloop-ci`(검사·빌드·DB 테스트) 성공이 있어야 검수 진행. 신뢰 조건: ① 워크플로 파일(`.github/workflows/devloop-ci.yml`)의 blob 이 기준 브랜치(승인된 main)와 같음 — PR 이 워크플로를 바꾸면 CI 결과를 믿지 않고 보류(관리자가 워크플로 변경을 별도 검토·병합) ② 이름·경로·`pull_request` 이벤트·head SHA·**이 PR 번호** 일치, 그중 **가장 최근 실행 하나만** 판단(같은 SHA 의 다른 PR·과거 성공 불인정) ③ 실행 성공이어도 `verify` job 이 같은 SHA 에서 실제로 성공해야 인정(조건으로 건너뛴 job → 보류). 실행은 merge ref, head_sha 는 PR head — 근거에 실행 ID·PR·job 과 함께 기록. 대기 → deferred(5분 간격, 60분 넘으면 보류), 실패 → 재작업, 취소·시간 초과·시작 실패 등 환경 사유 → 재작업 시도를 쓰지 않고 보류. 테스트 코드 자체의 변경은 diff 검수 대상 |
| 실제 검수 전환 정책 | 설정 검증이 강제: `review_mode=live` 는 `ci_required=true` 또는 owner 의 명시 허용 `allow_self_reported_tests=true` 가 있어야 저장된다. 첫 리허설은 모의 검수·CI OFF, 운영 작업 실제 검수 전에는 CI 실행 확인 후 CI 필수(권장) 또는 자기보고 명시 허용 |
| 검수 입력 스냅샷 | 해시는 잘린 본문이 아니라 원문 md5(지시·각 메시지)를 포함해 계산 → 잘린 부분만 고쳐도 다시 검수. 작업 지시(12,000자) + 최근 지시·피드백(실행기·시스템 제외, 최신 8개, 각 3,000자, 최신 우선)을 검수 시작 시 고정(해시 기록). 잘림은 `truncated`, 생략은 `omitted_older_messages` 로 표시해 검수 프롬프트에도 밝힌다. 작업 지시가 12,000자를 넘으면 검수 시작 전 보류. 판정 기록 직전에 **스냅샷을 다시 계산해 해시 비교** — 새 지시·피드백, 작업 지시 수정, 메시지 수정, 같은 시각 추가 모두 `superseded` → 최신 스냅샷으로 재검수(오류로 세지 않음) |
| 판정 직전 재확인 | 모의·실제 모두 판정 기록 전에 브랜치 머리·PR(열림·head SHA·base)·merge-base 를 다시 확인. 하나라도 바뀌면 판정하지 않고 보류 |
| stale SHA | 검수 전·검수 후(모의 검수 포함) 브랜치 머리 재확인. 다르면 판정하지 않고 보류 |
| 재검수 상한·무한 루프 방지 | 기존 `max_attempts=3`(재작업 2회) → 소진 시 on_hold. 검수 오류 2회 → 보류. 발사 실패·미점유 소진 → 보류 |
| 장애 시 fail closed | 호출 후 결과 불명 → 과금 불확실로 정산·판정 안 함·보류. 30분 넘은 검수 → REVIEW_LOST 보류. 연결 미설정이면 poll 도 하지 않음 |
| 감사 | `audit_logs`(devloop.dispatch·fired·submit·review_begin·review_finish·hold·settings·token), `devloop_requests`, 기존 `task_messages`·`quality_reviews` |
| 취소·비상 정지 | 기존 작업 취소·보류 그대로. 비상 정지 2종(개발 자동화 + 기존 워커) 중 하나라도 켜지거나 꺼짐·비운영 배포면 **점검(poll)은 어떤 쓰기도 하지 않는다**(회수·임대 만료·보류 포함, 지문 테스트로 확인). 정지 중 남은 fired 발사는 점유 시한 검사로 점유 불가, 미종료 검수는 재개 후 회수. 정지 중에도 이미 보낸 검수 호출의 정산·결과 기록은 허용. 점유·검수 시작·검수 호출은 거부. 끄기·정지는 admin, 켜기는 owner |
| 모의/실제 표시 | 모의 검수 판정은 검수 기록에 "모의 검수 — 실제 AI 검수 아님" 으로 표시, 실제 검수는 "개발 자동화 GPT 검수" |
| 모의/실제 경계 | 모의 검수 = 테스트 작업만, 실제 검수 = 운영 작업만(서로 처리 불가) |
| 시작 점검·최근 지시 우선 | 실행기 `preflight` 가 작업·최근 지시(최신순)·이전 검수·시스템 상태를 반환. 프롬프트가 HANDOFF·AGENTS 를 먼저 읽게 함. 원칙은 AGENTS.md 7절에 영속 반영 |

## 5. 비용

- 개발(Claude Code 클라우드 세션): API 과금이 아니라 **구독 사용량** 차감(claude.ai/settings/usage). 사용량 한도 초과 시 조직 설정에 따라 실행 거부 또는 초과 과금. 시간당 발사 한도로 폭주 방지.
- 검수(GPT): 호출 1회당 `입력 토큰 × 입력 단가 + 출력 상한 × 출력 단가` 를 예약 → 실제 사용량으로 정산. 모델·단가는 기존 자동 실행 관리 화면의 gpt-main 모델 설정. 예: 입력 3,000 + 출력 200 토큰, 단가 1/5 USD·환율 1500 → 6원(E2E 실측값과 같은 계산).
- GitHub 읽기·Netlify 함수: 기존 플랜 범위.

## 6. 관리자 1회 연결 (운영 적용 승인 후, 한 번에 — 1~7 연결, 8 시험)

1. **DB**: Supabase SQL Editor(https://supabase.com/dashboard/project/tcsmdynzmkzfqujxnhgr/sql/new)에서 `20261212000100_dev_loop.sql` 1회 실행 → `supabase/snippets/check_dev_loop.sql` 12행 모두 true.
2. **배포**: 기존 절차(자동 게시 잠금 유지 → main 병합 → 수동 게시).
3. **GitHub 읽기 토큰**: https://github.com/settings/personal-access-tokens/new → 저장소 `white2dental/white2-ai-marketing` 만, 권한 Contents: Read · Metadata: Read · Pull requests: Read · Actions: Read(CI 결과 확인) → Netlify 사이트 Site configuration → Environment variables 에 `DEVLOOP_GITHUB_TOKEN`(Functions 범위, 비밀).
4. **main 보호**: https://github.com/white2dental/white2-ai-marketing/settings/rules 에서 main 대상 규칙(PR 필수, 강제 push 금지). 예약 작업은 관리자 GitHub 계정으로 push 하므로 우회 허용 목록이 없어야 실제로 막힌다.
5. **실행기 토큰**: 관리자 화면 → 자동 실행 관리 → 개발 협업 자동화 → "실행기 토큰 발급"(owner, 1회 표시).
6. **클라우드 환경**: https://claude.ai/code → 환경 선택 → New environment `w2-devloop` → Network access Limited + Allow package managers + Allowed domains `white2-ai-marketing.netlify.app` → Network secrets → Add secret: 호스트 `white2-ai-marketing.netlify.app`, 헤더 Authorization, 접두 Bearer, 값 = 5번 토큰.
7. **예약 작업**: https://claude.ai/code/routines → 새 예약 작업 — 저장소 `white2dental/white2-ai-marketing`, 환경 `w2-devloop`, **커넥터 모두 제거**, 프롬프트 = `docs/devloop/ROUTINE_PROMPT.md` 의 본문, 트리거 API → Generate token → Fire URL·토큰을 Netlify 환경변수 `DEVLOOP_ROUTINE_FIRE_URL`·`DEVLOOP_ROUTINE_TOKEN` 에 저장(비밀). Team/Enterprise 면 조직 설정의 Scheduled tasks 토글 필요.
8. **시험 → 운영**(CI 를 강제하려면 main 병합 후 PR 에서 `devloop-ci` 가 도는 것을 확인하고 `ci_required` 를 켠다 — GitHub Actions 실행 시간 사용): 관리자 화면에서 켜기(모의 검수) → GPT 가 테스트 개발 작업 1건 등록(`is_test`, `devloop:true`, `mock_review:"fail_once"`) → 자동 재작업 후 승인 대기까지 확인 → 실제 검수 전환(owner).

## 7. 검증 (로컬, 2026-12-11 — 2차 검수 반영 후 재실행)

| 범위 | 결과 |
|---|---|
| DB `supabase/tests/devloop_test.sql` | 통과 — 1·2차 항목 전부 + **최소 payload 키 목록·사용자 ID 미포함**, **dispatch 없는/모르는 dispatch·발사 전 preflight 거부(내용 없음)**, **정지 중 preflight 사유만**, **점유 전 message 거부·점유 후 message/get_task 허용**, **발사 뒤 추가된 피드백의 전화번호 → claim 전송 전 차단·값 미노출(응답·요청 기록·보류 사유)·보류·발사 취소·실행/시도 미소모**, **작업 지시 직접 수정 → 해시 재계산 superseded**, **지시 12,000자 초과 보류**, **live 는 CI 필수 또는 자기보고 명시 허용** |
| 기존 DB 테스트 5종 | 통과 |
| 단위(전체 211) | 통과 — CI 진행·실패·환경 종료(시간 초과) 보류·다른 이벤트/경로/SHA 성공 불인정·워크플로 변경 보류, 판정 직전 merge-base 변경 stale 등 |
| E2E(전체 57, devloop 14) | 통과 — 실제 호출 계약(dispatch_id·run_id) 반영, **발사 뒤 민감 피드백 → 세션에 내용 미전송·보류·실행 0건**, **PR 이 CI 워크플로 변경 → 보류**, **CI 취소 → 시도 미소모 보류**, 기존 11개 |
| Netlify 오프라인 빌드 manifest · `npm run check`/`build` | 통과 |
| 롤백 | 적용→전체 테스트→롤백 후 적용 전 지문 8종 일치, 재적용 가능 |
| CI 워크플로 | 문법만 확인. PR 이벤트 전용이라 이번 push 로 실행되지 않음 |

## 8. 미검증·잔여 위험

- 예약 작업 `/fire` 는 연구 미리보기(헤더 `experimental-cc-routine-2026-04-01`) — 형식 변경 시 발사 실패 → 2회 후 보류(안전). 실제 응답·한도는 연결 후 첫 시험에서 확인.
- 네트워크 비밀이 `curl` 요청에 실제로 붙는지, 클라우드 환경의 PostgreSQL·`gh` 사용 가능 여부는 첫 시험 실행에서 확인(실패 시 실행기가 fail 로 보고).
- 예약 작업은 관리자 계정 권한으로 push·PR 을 만든다 → main 보호 규칙(우회 없음)이 필수.
- 발사 응답 시간 초과 시 세션이 실제로 시작됐을 수 있음 → 그 세션의 점유는 발사 기록이 없어 거부되고 종료(이중 실행 없음, 사용량 1회 낭비 가능).
- 실행기는 프롬프트로 금지 사항을 지시받는다. 서버는 브랜치·SHA·테스트 증거·민감 정보만 강제하므로, 운영 경계 위반 여부는 GPT 검수와 관리자 승인이 최종 확인한다.
- 구독 사용량 한도는 서버가 미리 알 수 없다(초과 시 발사 실패 → 보류).
- GitHub Actions 러너에서 `sudo -u postgres ./scripts/test-db.sh` 가 체크아웃 경로를 읽을 수 있는지는 첫 실행에서 확인(실패하면 CI 실패 → 재작업이 아니라 워크플로 수정 필요).
- 민감 정보 탐지는 형식 기반이다(4절). 형식 없는 환자 정보는 운영 경계로 막는다.

## 9. 롤백

1. 관리자 화면에서 끄기(또는 비상 정지) → 2. Netlify 환경변수 `DEVLOOP_*` 삭제 또는 이전 배포 게시 → 3. 예약 작업 API 토큰 삭제(claude.ai/code/routines) →
4. SQL Editor 에서 롤백 SQL 1회(진행 중 검수 호출이 있으면 중단). 작업·메시지·검수·승인·감사·예산 원장은 남는다.

## 10. GPT 내부 개발 승인 위임 (기본 꺼짐, 운영 미적용)

실제 검수·CI 를 통과해 `awaiting_approval` 인 devloop 작업을 GPT 가 작업실에서 직접 완료 처리한다. **사람의 운영 승인이 아니다.**

| 구분 | GPT 내부 개발 승인 | 사람 승인 |
|---|---|---|
| 기록 | `approvals.scope='dev_internal'`, `decided_by_agent_id`(실제 에이전트), `decided_by` 비움 | `scope='human'`, `decided_by` |
| 가능한 결정 | 승인만 | 승인·수정 요청·반려·보류·재개·재시도 |
| 효과 | 작업 `done`, 메시지·감사 기록 | 같음 + 병합·배포·운영 DB 적용은 사람이 따로 결정 |

- 소비자 확인(저장소 코드 기준): `done`·`approvals` 를 읽는 곳은 대시보드 집계·작업 화면·콘텐츠 발행 판정뿐이고, 병합·배포를 부르는 코드는 없다.
  발행 판정은 `version_id` 가 있는 승인만 보며, 내부 승인은 제약(`approvals_scope_chk`)으로 콘텐츠·버전을 가질 수 없다. 운영 DB webhook 과 GitHub·Netlify 설정은 **확인 실패**(조회하지 않음).
  앞으로 `done` 이나 `approved` 를 운영 동작의 조건으로 쓰는 코드는 반드시 `scope='human'` 을 확인해야 한다.
- 호출: `POST /api/agent`, 기존 GPT 토큰, `{"action":"approve_dev_task","args":{"task_id":"…","head_sha":"<검수된 40자>","comment":"선택"}}`. 같은 요청을 다시 보내면 `idempotent:true`.
- 서버 확인: 위임 유효·건수, 토큰·에이전트, 비상 정지, 최신 live 검수 통과·점수, 작업·검수·실행의 SHA/PR/브랜치 일치, 저장된 같은 커밋 CI 성공, 검수 독립성·정산, 진행 중 실행 없음, 검수 뒤 변경·새 지시·사람 메시지 없음.
- 위임은 검수 에이전트(gpt-main) 단위다. 이 에이전트의 유효한 토큰이면 어느 것이든 쓸 수 있으므로 쓰지 않는 토큰은 폐기한다.

**owner 1회 활성화** (이 마이그레이션 적용·배포를 별도로 승인한 뒤): [자동화 화면](https://white2-ai-marketing.netlify.app/collaboration/automation) → 개발 협업 자동화 → `7일 위임 켜기` → 사유 입력. 최대 7일·20건 뒤 자동으로 꺼진다.
**철회**: 같은 자리의 `철회`(admin 이상, 즉시). 비상 정지로도 막힌다.

**재개(보류 해제)는 후속**: 발사 한도·`CI_TIMEOUT` 보류는 사람이 재개해도 `svc_devloop_poll` 의 누적 횟수·시각 조건에 다시 걸려 곧바로 보류된다. 보류 사유도 자유 문장이라 보안·예산 보류와 안전하게 구분할 수 없다.
사유 코드 열과 1회 한정 재시도 규칙을 먼저 추가해야 한다. 그때까지 재개·재시도는 관리자만 한다.
