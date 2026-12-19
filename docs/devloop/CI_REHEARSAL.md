# devloop CI 강제 자동 검수 연동 실증 (시험 문서)

> 작업 ID: `f154b3ff-6044-42b9-b0cc-15180adb8f4c` · 작성: Claude Code 실행기(claude-main) · 2026-12-14
> 이 문서는 **무해한 시험 문서**입니다. 실행 코드·CI 워크플로·테스트·DB 스키마·운영 설정을 바꾸지 않습니다.

## 1. 검증 목적

개발 협업 자동화(docs/DEV_AUTOMATION.md)에서 `automation.devloop.ci_required=true`(CI 강제)이고
검수 모드가 **모의(mock)** 인 상태에서 다음 흐름이 사람의 중계 없이 이어지는지 확인합니다.

1. 실행기가 지정된 격리 브랜치(`claude/devloop-f154b3ff`)에서 최신 `origin/main` 기준으로 변경을 만들고 draft PR 을 연다.
2. PR 의 같은 커밋(head SHA)에서 GitHub Actions `devloop-ci` 워크플로의 `verify` job 이 실제로 실행된다.
3. 검수 실행기가 그 `verify` job 성공을 CI 증거로 인식한다(같은 PR 의 최신 실행, 같은 head SHA, 기준 브랜치 워크플로).
4. 모의 검수 판정 후 작업이 **관리자 승인 대기(awaiting_approval)** 로 이동한다.

## 2. 범위

| 포함 | 제외(금지) |
|---|---|
| 이 문서 1개 추가 | CI 워크플로·테스트 코드 수정 |
| `docs/HANDOFF.md` 작업 기록 1단락 추가(실행기 지침) | 기존 운영 기능 변경 |
| 로컬 `npm ci` / `npm run check` / `npm run build` | main 병합·main push, Netlify 배포·설정 |
| 커밋·push·draft PR·결과 제출 | 운영 DB 접근, 마이그레이션 추가·변경 |
| | 유료 AI API 호출, 실제 SNS 게시, 외부 계정 연결 |
| | 환자 데이터·비밀키·토큰 취급 |

## 3. 판정 기준

- **성공**: PR head SHA 의 `devloop-ci / verify` 가 성공하고, 검수 기록에 CI 증거가 인식되어 작업 상태가 `awaiting_approval` 로 바뀐다.
- **CI 대기**: `verify` 가 아직 끝나지 않았으면 검수는 보류(deferred)되어야 한다.
- **CI 실패**: 우회하지 않는다(재실행 조작·시험 생략·워크플로 변경 금지). 실패 원인(run/job ID, 실패 단계)을 기록하고 재작업 흐름으로 넘긴다.

## 4. 주의

- 이 시험의 검수는 **모의 검수 — 실제 AI 검수가 아닙니다.** 합격 판정이 코드 품질을 보증하지 않습니다.
- DB 테스트 단계는 CI `verify` job 안에서 기존 절차대로 실행됩니다. 이 변경은 마이그레이션을 건드리지 않으므로 실행기 자기보고의 DB 항목은 `not_needed` 입니다.
- 시험이 끝난 뒤 이 브랜치·PR 정리(닫기 또는 유지)는 관리자 결정에 따릅니다.
