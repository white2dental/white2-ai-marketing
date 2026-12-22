# 보호 규칙·배포 잠금 증거 조회 (작업 ce98839e)

`netlify/lib/devloop/protectionEvidence.ts` — GET 전용, **미연결**. 승인·병합·잠금·배포를 실행하지 않는다.

| 증거 | 조회 순서 | 인정 조건(그 밖은 모두 거부) |
|---|---|---|
| 배포 잠금 | Netlify `GET /sites/{id}` → `GET /sites/{id}/deploys?production=true&latest-published=true`, 같은 순서로 1회 더 | 두 번 모두 목록 1건, 게시본 ID·`site_id` 일치, `state=ready`, `locked===true`, 같은 배포 |
| main 보호 | GitHub `rules/branches/main` → `rulesets/{id}` → `rules/branches/main` | PR 필수 + `verify`(GitHub Actions 앱) 필수가 목록과 상세 양쪽에 있음, 상세 조건이 main 포함·제외 없음, `active`, `bypass_actors` 가 **보이는 빈 배열**, 최종 목록 동일 |

- **양성 결과는 조회 시점의 관측 증거**다. 여러 API 조회는 원자적이지 않아 조회 사이·직후의 변경을 배제하지 못한다.
- PR·전체 diff·CI 를 같은 head SHA 에 묶는 조회(`readChange`, 기존 `GitHubReader` 재사용)와 회귀는 커밋 `4809179` 에 보존한 **후속 분할**이다. 그 전까지 `merge.evidenceComplete` 는 항상 `false`(`CHANGE_NOT_COLLECTED`).
- 병합 증거와 별개로 `approval.possible` 은 인증된 주체·검수자 신원을 확인할 수단이 생길 때까지 항상 `false`.

## 문서 확인 상태

지정 문서(`open-api.netlify.com`, `docs.github.com` 의 `2026-03-10` 버전)는 실행 환경에서 차단되어 **직접 확인 미완료**(4차에도 403). 2차 시도 때 두 회사의 공개 OpenAPI 원본으로 `locked`(boolean)·`published_deploy`·`latest-published` 와 `bypass_actors` 의 쓰기 권한자 한정 반환을 대신 확인했다. 실제 Netlify 응답 건수와 GitHub 버전별 차이는 미확인.

## 최소 owner 설정 (이 PR 은 어떤 권한도 바꾸지 않음)

`Protect main`(29446129)에는 4차 시도 조회 기준으로 필수 상태 검사가 없어 지금은 `GITHUB_CI_NOT_REQUIRED` 로 거부된다. 각 항목은 따로 켜고 끌 수 있고, 2·3 은 연결 작업 승인 전에는 불필요하다. GitHub·환경변수 메뉴 이름은 화면에서 확인하지 못했으므로 다르면 멈추고 알린다.

| | 켜기 | 철회 |
|---|---|---|
| 1. CI 필수 | 저장소 Settings → Rules → Rulesets → `Protect main` → Require status checks to pass → Add checks → `verify`(GitHub Actions) → Save changes | 같은 화면에서 `verify` 제거 → Save changes |
| 2. 우회 목록 열람 | **권장하지 않음**: ruleset 쓰기 권한(Administration: write) 자격이 필요. 켜지 않으면 `GITHUB_BYPASS_NOT_VISIBLE` 로 계속 거부 | GitHub 프로필 Settings → Developer settings → Personal access tokens → Fine-grained tokens → 해당 토큰 Delete |
| 3. 배포 잠금 열람 | Netlify User settings → Applications → Personal access tokens → New access token(만료일 지정) → 프로젝트 Project configuration → Environment variables 에 서버용으로 등록. 읽기 전용 범위를 확인하지 못해 넓은 권한일 수 있음 | 같은 토큰 목록 Options → Delete personal token, 환경변수 삭제 |

주의: `claude/devloop-*` 가 아닌 PR 은 `verify` 가 건너뛰어지며 GitHub 은 건너뛴 job 을 통과로 본다. 2 가 충족되지 않으면 승인은 지금처럼 관리자 화면에서만 한다.
