# 개발 협업 자동화 — 최초 모의 리허설 기록

> 작업 ID: `56bc53d3-a574-4040-bdcc-469bfaf503f6` · 브랜치: `claude/devloop-56bc53d3` · 검수 모드: 모의(mock)
> 이 문서는 리허설 전용 기록이며 실제 기능·운영 데이터에는 아무 변경이 없습니다.

## 1. 검증 목적

GPT 가 공동 작업실에 등록한 개발 작업이 **사람의 중계 없이** 다음 경로를 끝까지 통과하는지 확인합니다.

1. 예약 작업 발사(fire) → Claude Code 클라우드 세션 시작
2. `/api/devloop` 의 `preflight` → `claim`(실행 임대·dispatch_id fence) → 개발 → `submit`
3. 서버가 PR 의 head/base 와 main 과의 merge-base 를 직접 확인해 브랜치 전체 변경을 검수
4. 모의 검수 불합격 → 새 세션 재호출 → 기존 브랜치 이어받기 → 검수 의견 반영·재제출(재검수 경로)
5. 합격 시 관리자 승인 대기(`awaiting_approval`)에서 종료

## 2. 범위

| 구분 | 내용 |
|---|---|
| 포함 | 이 문서(`docs/devloop/REHEARSAL.md`) 추가, `docs/HANDOFF.md` 작업 기록 1단락, `npm ci`·`npm run check`·`npm run build` 실행, draft PR 생성, 결과·SHA 제출 |
| 제외 | 실행 코드·마이그레이션 변경, main 병합, Netlify 배포·설정, 운영 DB 접근, 실제 SNS 게시, 유료 AI API 호출, 비밀키·토큰 생성 |
| 데이터 | 환자 정보·비밀 없음. 시험 데이터 사용 없음 |

## 3. 1차 실행 결과 (attempt 1)

- 세션 preflight·claim 정상(`NO_FIRED_DISPATCH` 재시도 불필요), 작업 스냅샷 잘림·생략 없음(`truncated=false`, `omitted_older_messages=0`), 이전 검수 의견 없음
- 원격에 지정 브랜치가 없어 `origin/main`(`773e832`)에서 새로 생성
- 검증: `npm ci`·`npm run check`·`npm run build` 통과, DB 변경 없음(`not_needed`)
- 테스트 결과는 실행기 자기보고이며, 이번 설정은 CI 필수가 아님(`ci_required=false`)

## 4. 재검수 확인

### 4-1. 1차 모의 검수 결과

- 판정: 불합격 40점(attempt 1, 커밋 `716a195`, 범위 `773e832...716a195`, 테스트 self_reported)
- 의견: "[모의 검수] 테스트 규칙에 따른 불합격 — 자동 재작업 흐름 확인용 (실제 AI 호출 없음)"
- 의견에 코드·문서 결함 지적은 없으며, 재작업 경로 확인 자체가 목적임

### 4-2. 재작업 실행 결과 (attempt 2)

- 새 세션에서 preflight·claim 정상(`NO_FIRED_DISPATCH` 재시도 불필요), 스냅샷 잘림·생략 없음(`truncated=false`, `omitted_older_messages=0`), 이전 검수 의견 1건 수신
- 원격 기존 브랜치 `claude/devloop-56bc53d3`(`716a195`)를 이어받아 작업, 기존 draft PR #1 유지(새 PR 생성 없음)
- 검수 의견 반영: 1차 판정·의견을 이 절에 기록하고 재검수 확인 문구를 추가
- 검증: `npm ci`·`npm run check`·`npm run build` 재실행 통과, DB 변경 없음(`not_needed`)

### 4-3. 재검수 확인

> **재검수 확인**: 1차 모의 불합격(40점) 이후 자동 재호출된 새 세션이 기존 브랜치를 이어받아 검수 의견을 반영했고, 같은 PR 에서 재검증·재제출했습니다. 실제 기능·운영 데이터·main·배포·유료 API 변경은 없습니다. 재검수 결과에 따라 관리자 승인 대기(`awaiting_approval`) 또는 추가 재작업으로 이어집니다.
