# DEV_AUTOMATION — GPT·Claude Code 개발 협업 자동화 (dev loop)

> 상태(2026-12-11): **개발 브랜치 구현·로컬 검증 완료 · 운영 미적용**(작업 893067f3). 마이그레이션 `20261212000100_dev_loop.sql`,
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

## 4. 요구사항 ↔ 구현

| 요구 | 구현 |
|---|---|
| 기존 텍스트 워커의 development 제외 유지 | `WORKER_TASK_TYPES`·`auto_worker_task_type_ok`·`svc_budget_reserve` 무변경(테스트로 확인). dev loop 는 `input.devloop=true` 로 명시한 개발 작업만 |
| 격리 실행 환경·브랜치 | Anthropic 클라우드 세션(실행마다 새 VM·새 복제). 제출은 `claude/devloop-<작업8자리>[-설명]` 브랜치만 서버가 허용. main 보호 규칙은 관리자 1회 설정(7절) |
| 저장소·명령·네트워크 제한 | 예약 작업에 저장소 1개·커넥터 0개. 전용 환경 네트워크 Limited(패키지 관리자 + 운영 사이트 도메인). 브리지 허용 동작 7개, 토큰당 분당 30회 |
| 모델에게 서비스 키·운영 키 비노출 | 실행기는 `w2d_` 토큰만 필요하고 그마저 네트워크 비밀(프록시 주입). Supabase·Netlify·OpenAI 키는 서버 함수에만 |
| 비밀·환자 데이터 차단 | 결과·메시지·진행 메모(DB), diff 추가 줄(서버) 검사: API 키·JWT·토큰·개인키·DB URL·주민등록번호·휴대전화. diff 에 있으면 GPT 로 보내지 않고 0점 불합격 → 자동 재작업 |
| 변경 승인 기준 | 서버가 판정: 통과 기준 점수(기본 90) 미만은 통과 요청이어도 불합격. 통과해도 기존 관리자 승인 대기 |
| 실행별 비용·시간 상한 | 검수: 입력·출력 토큰 상한 → 기존 예산 원장의 호출당·작업당·일·월·플랫폼 한도. 개발: 점유 임대 60분(진행 보고로 연장), 점유 시한 20분, 시도당 발사 2회, 시간당 발사 6회 |
| lock/lease/fence/멱등 | 작업당 진행 중 발사 1개·검수 1개(유일 인덱스), 발사 기록이 있어야 점유, 결과(run)당 검수 1건, 검수 기록 직전 작업 상태·SHA·run 재확인(fence), 트리거 재전송은 무시 |
| stale SHA | 검수 전·검수 후 브랜치 머리 재확인. 다르면 검수하지 않고 보류 |
| 재검수 상한·무한 루프 방지 | 기존 `max_attempts=3`(재작업 2회) → 소진 시 on_hold. 검수 오류 2회 → 보류. 발사 실패·미점유 소진 → 보류 |
| 장애 시 fail closed | 호출 후 결과 불명 → 과금 불확실로 정산·판정 안 함·보류. 30분 넘은 검수 → REVIEW_LOST 보류. 연결 미설정이면 poll 도 하지 않음 |
| 감사 | `audit_logs`(devloop.dispatch·fired·submit·review_begin·review_finish·hold·settings·token), `devloop_requests`, 기존 `task_messages`·`quality_reviews` |
| 취소·비상 정지 | 기존 작업 취소·보류 그대로. 비상 정지 2종(개발 자동화 + 기존 워커) 중 하나라도 켜지면 발사·점유·검수·검수 호출 거부. 끄기·정지는 admin, 켜기는 owner |
| 모의/실제 경계 | 모의 검수 = 테스트 작업만, 실제 검수 = 운영 작업만(서로 처리 불가) |
| 시작 점검·최근 지시 우선 | 실행기 `preflight` 가 작업·최근 지시(최신순)·이전 검수·시스템 상태를 반환. 프롬프트가 HANDOFF·AGENTS 를 먼저 읽게 함. 원칙은 AGENTS.md 7절에 영속 반영 |

## 5. 비용

- 개발(Claude Code 클라우드 세션): API 과금이 아니라 **구독 사용량** 차감(claude.ai/settings/usage). 사용량 한도 초과 시 조직 설정에 따라 실행 거부 또는 초과 과금. 시간당 발사 한도로 폭주 방지.
- 검수(GPT): 호출 1회당 `입력 토큰 × 입력 단가 + 출력 상한 × 출력 단가` 를 예약 → 실제 사용량으로 정산. 모델·단가는 기존 자동 실행 관리 화면의 gpt-main 모델 설정. 예: 입력 3,000 + 출력 200 토큰, 단가 1/5 USD·환율 1500 → 6원(E2E 실측값과 같은 계산).
- GitHub 읽기·Netlify 함수: 기존 플랜 범위.

## 6. 관리자 1회 연결 (운영 적용 승인 후, 한 번에)

1. **DB**: Supabase SQL Editor(https://supabase.com/dashboard/project/tcsmdynzmkzfqujxnhgr/sql/new)에서 `20261212000100_dev_loop.sql` 1회 실행 → `supabase/snippets/check_dev_loop.sql` 12행 모두 true.
2. **배포**: 기존 절차(자동 게시 잠금 유지 → main 병합 → 수동 게시).
3. **GitHub 읽기 토큰**: https://github.com/settings/personal-access-tokens/new → 저장소 `white2dental/white2-ai-marketing` 만, 권한 Contents: Read · Metadata: Read → Netlify 사이트 Site configuration → Environment variables 에 `DEVLOOP_GITHUB_TOKEN`(Functions 범위, 비밀).
4. **main 보호**: https://github.com/white2dental/white2-ai-marketing/settings/rules 에서 main 대상 규칙(PR 필수, 강제 push 금지). 예약 작업은 관리자 GitHub 계정으로 push 하므로 우회 허용 목록이 없어야 실제로 막힌다.
5. **실행기 토큰**: 관리자 화면 → 자동 실행 관리 → 개발 협업 자동화 → "실행기 토큰 발급"(owner, 1회 표시).
6. **클라우드 환경**: https://claude.ai/code → 환경 선택 → New environment `w2-devloop` → Network access Limited + Allow package managers + Allowed domains `white2-ai-marketing.netlify.app` → Network secrets → Add secret: 호스트 `white2-ai-marketing.netlify.app`, 헤더 Authorization, 접두 Bearer, 값 = 5번 토큰.
7. **예약 작업**: https://claude.ai/code/routines → 새 예약 작업 — 저장소 `white2dental/white2-ai-marketing`, 환경 `w2-devloop`, **커넥터 모두 제거**, 프롬프트 = `docs/devloop/ROUTINE_PROMPT.md` 의 본문, 트리거 API → Generate token → Fire URL·토큰을 Netlify 환경변수 `DEVLOOP_ROUTINE_FIRE_URL`·`DEVLOOP_ROUTINE_TOKEN` 에 저장(비밀). Team/Enterprise 면 조직 설정의 Scheduled tasks 토글 필요.
8. **시험 → 운영**: 관리자 화면에서 켜기(모의 검수) → GPT 가 테스트 개발 작업 1건 등록(`is_test`, `devloop:true`, `mock_review:"fail_once"`) → 자동 재작업 후 승인 대기까지 확인 → 실제 검수 전환(owner).

## 7. 검증 (로컬, 2026-12-11)

| 범위 | 결과 |
|---|---|
| DB `supabase/tests/devloop_test.sql` | 통과 — 권한 구조, 기본값, 텍스트 워커 경계 유지, 민감 정보 탐지(오탐 없음), 설정 권한·검증, 토큰 2개 상한·폐기, 꺼짐/정지/비운영 무발사, 모의=테스트 작업만, 브리지 토큰·동작·대상·미발사 점유 거부, 단일 점유, 제출 검증(브랜치·SHA·테스트·PR 주소·비밀), 불합격→재배정, 서버 통과 기준, 3회차 통과→승인 대기, stale 보류, 미점유 회수·발사 소진 보류, 실제 검수 원장 공유·입력 상한·과금 불확실 보류·관리자 해제 후 재검수·reserve↔dispatch 사이 비상 정지·정산(33.75원), 감사 기록 |
| 기존 DB 테스트 5종 | 통과(rls_test 설정 수 13→14만 갱신) |
| 단위 `tests/devloop.test.ts` + 기존 | 207 통과 — SQL↔TS 민감 정보 목록 일치, cron 리터럴, 발사 주소 형식, 미설정 시 무호출, 서명 검증, 검수 실행기 실패 경로 |
| E2E `tests/e2e/devloop.e2e.ts` + 기존 | 51 통과 — 실제 로컬 git 저장소로 GPT 등록→발사→세션 개발·커밋→독립 검수 불합격→자동 재작업→통과→승인 대기(**사람 개입 0회**), 비밀키 커밋 자동 반려, 테스트 실패 제출 거부→시도 소진, 제출 뒤 push 보류, 비상 정지·발사 실패 보류, 실제 검수(가짜 GPT) 같은 SHA·비용 12원 정산·재전송 무시 |
| Netlify 오프라인 빌드 manifest | devloop-scheduler 예약 등록·경로 없음, devloop-review-run background·POST·rate limit, devloop-api POST·rate limit |
| 롤백 | `supabase/rollback/20261212000100_dev_loop_rollback.sql` — 적용→전체 테스트→롤백 후 적용 전 지문 8종(함수·정책·열·트리거·제약·인덱스·테이블 권한·설정 키) 일치, 감사 기록 보존, 재적용 가능 |

## 8. 미검증·잔여 위험

- 예약 작업 `/fire` 는 연구 미리보기(헤더 `experimental-cc-routine-2026-04-01`) — 형식 변경 시 발사 실패 → 2회 후 보류(안전). 실제 응답·한도는 연결 후 첫 시험에서 확인.
- 네트워크 비밀이 `curl` 요청에 실제로 붙는지, 클라우드 환경의 PostgreSQL·`gh` 사용 가능 여부는 첫 시험 실행에서 확인(실패 시 실행기가 fail 로 보고).
- 예약 작업은 관리자 계정 권한으로 push·PR 을 만든다 → main 보호 규칙(우회 없음)이 필수.
- 발사 응답 시간 초과 시 세션이 실제로 시작됐을 수 있음 → 그 세션의 점유는 발사 기록이 없어 거부되고 종료(이중 실행 없음, 사용량 1회 낭비 가능).
- 실행기는 프롬프트로 금지 사항을 지시받는다. 서버는 브랜치·SHA·테스트 증거·민감 정보만 강제하므로, 운영 경계 위반 여부는 GPT 검수와 관리자 승인이 최종 확인한다.
- 구독 사용량 한도는 서버가 미리 알 수 없다(초과 시 발사 실패 → 보류).

## 9. 롤백

1. 관리자 화면에서 끄기(또는 비상 정지) → 2. Netlify 환경변수 `DEVLOOP_*` 삭제 또는 이전 배포 게시 → 3. 예약 작업 API 토큰 삭제(claude.ai/code/routines) →
4. SQL Editor 에서 롤백 SQL 1회(진행 중 검수 호출이 있으면 중단). 작업·메시지·검수·승인·감사·예산 원장은 남는다.
