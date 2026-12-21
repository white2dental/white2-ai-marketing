# 개발 검수 승인 위임 — 설계 (작업 615eb67c)

> 2026-12-21: **설계 + 미연결 순수 판정기만**. 승인 경로·RPC·마이그레이션·토큰·설정 변경, 실제 승인 호출 없음.
> 결론: 서버가 3절 근거 2개를 신뢰할 수 있게 확인할 수 없으므로 지시대로 승인 경로는 구현하지 않는다.

## 1. 문제

검수 통과 개발 작업의 `awaiting_approval → done` 은 `collab_decide_approval`(`collab_require('admin')`, 브라우저 JWT)만 가능하고 예약 점검 환경에는 그 수단이 없다.
승인은 작업 상태만 바꾸며 병합·배포는 하지 않는다 — 그 안전성은 main 보호 규칙과 Netlify 자동 게시 잠금에 달려 있다.

## 2. 설계(활성화 시)

| 항목 | 내용 |
|---|---|
| 정책 | 새 설정, 기본 OFF. 켜기 owner 만, 끄기·철회 admin 가능. `scope=devloop.development_pr_approve`, `actor=devloop-approver`, 시작·만료(최대 7일)·철회 시각 |
| actor | 관리자 ID 미사용. 새 service_role 전용 `svc_devloop_delegated_approve` 가 `decided_by=null`·감사 actor `devloop-approver` 로 기록. 기존 admin RPC·RLS·역할·감사 무변경 |
| 결정 | `approved` 만. 불충족 시 상태 변경 없이 `denied` 감사만 |
| 대상 | 운영 development·`devloop=true`·awaiting_approval·대기 승인 1개·위임 결정 0건·부작용 표시 없음(유료·운영 DB·설정·키·배포·외부 게시) |
| 검수 | 최신·live·통과·90 이상·검수자 gpt-main |
| GitHub(서버 직접) | PR 열림·draft 아님·base main·PR head = 브랜치 head = 검수 SHA·diff 18k 이하·금지 경로 없음(`supabase/`·`.github/`·`netlify.toml`·`netlify/functions/`·`.env*`·`scripts/`·`package*.json`·실행기 프롬프트·AGENTS/CLAUDE.md) |
| CI | `review.ts` 신뢰 조건 재사용(같은 SHA·PR·최신 실행·verify 성공·워크플로 blob = main) |
| 잠금 | main PR 필수 + 우회 actor 없음, Netlify 자동 게시 잠금 — 판정 직전 서버 조회 |
| 감사 | `devloop.delegated_approval`: actor·scope·만료·검수/CI SHA·점수·결정·사유 코드(원문·토큰 없음) |

규칙은 `netlify/lib/devloop/approvalDelegation.ts` 순수 함수로 고정(근거 없음·`null` = 거부). 시험 `tests/approval-delegation.test.ts` 42건.

## 3. 서버가 지금 확인할 수 없는 근거

| 근거 | 현재 | owner 결정이 필요한 단독 조치 |
|---|---|---|
| main 우회 actor 없음 | 읽기 토큰은 Contents·Metadata·PR·Actions 만. 브랜치 규칙 조회는 적용 규칙만 보이고 bypass 목록은 Administration 권한 필요. 예약 작업은 관리자 계정으로 push | ruleset 우회 제거 + 서버 읽기 토큰에 Administration: Read 추가 여부 결정(싫으면 위임 OFF 유지) |
| Netlify 자동 게시 잠금 | 서버에 Netlify API 수단 없음(관리자 보고 기준) | 사이트 한정 읽기 수단 확보 여부 결정(계정 전체 개인 토큰 비권장) |

## 4. 단계(각각 별도 작업·승인)

1. (이 PR) 설계·판정기·시험
2. owner: 3절 확인 수단 결정(결정 전 이후 금지)
3. 읽기 전용 확인 클라이언트 + 시험
4. 새 마이그레이션: 정책(OFF)·`svc_devloop_delegated_approve`(트랜잭션 안에서 정책·상태·최신 검수·중복 재검사, 감사) + DB 시험
5. 예약 점검 연결(정책 ON 일 때만), OFF 로 배포
6. 사용자 별도 명시 승인 후 owner 가 기간 지정 활성화

## 5. 잔여 위험

검수·CI 는 운영 경계 위반을 완전히 막지 못함 → 금지 경로는 관리자 직접 승인. 부작용 표시는 입력 기반이라 누락 가능(금지 경로·diff 상한이 2차 방어). 만료·철회 경합은 4단계에서 시험
