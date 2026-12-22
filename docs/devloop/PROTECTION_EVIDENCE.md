# 보호 규칙·배포 잠금 증거 조회 (작업 ce98839e)

`netlify/lib/devloop/protectionEvidence.ts` — GET 전용, **미연결**. 승인·병합·잠금·배포를 실행하지 않는다.

| 증거 | 조회 | 인정 조건(그 밖은 모두 거부) |
|---|---|---|
| 배포 잠금 | Netlify `GET /sites/{id}` → `GET /sites/{id}/deploys?production=true&latest-published=true` → `GET /sites/{id}` | 목록 1건, `id` = `published_deploy.id`, `site_id` 일치, `state=ready`, `locked===true`, 전후 게시본 동일 |
| main 보호 | GitHub `GET /repos/{repo}/rules/branches/main` → `GET /repos/{repo}/rulesets/{id}` | PR 필수 + `verify`(GitHub Actions 앱) 필수, 저장소 ruleset `active`, `bypass_actors` 가 **보이는 빈 배열** |
| 변경 | 기존 `GitHubReader` 재사용 | 같은 repo·PR·head SHA 의 전체 diff·최신 devloop-ci 성공, main 최신 반영, 전후 동일 |

- **승인 가능성과 병합 가능성은 별개**: `merge.evidenceComplete` 는 외부 조건만 뜻한다. `approval.possible` 은 인증된 제한 주체와 검수자 신원을 확인할 수단이 생길 때까지 항상 `false`.
- 검수 기록(점수·검수자)은 DB 문자열이라 신원 증거가 아니므로 묶지 않았다(#31 설계 2-2, #42 후속).

## 문서 확인 (2026-12-22)

- `open-api.netlify.com`·`docs.github.com` 은 실행 환경에서 차단되어 **직접 열람 실패**. 두 회사가 GitHub 에 공개한 OpenAPI 원본(`netlify/open-api` 의 `swagger.yml`, `github/rest-api-description`)으로 대신 확인했다.
- Netlify: `latest-published`·`production` 은 boolean 쿼리, `locked` 는 boolean, `published_deploy` 는 deploy 객체. 잠금 뒤의 배포는 빌드되어도 게시되지 않는다. `latest-published` 의 설명문은 없어 실제 응답 건수는 확인 실패(1건이 아니면 거부).
- GitHub: `bypass_actors` 는 ruleset **쓰기 권한자에게만** 반환된다. 확인한 원본에 `2026-03-10` 버전 전용 차이가 있는지는 확인하지 않았다.

## 현재 상태와 최소 owner 설정

main ruleset `Protect main`(29446129)을 개발 세션 자격으로 읽은 결과: PR 필수·삭제/강제 push 차단·우회 주체 0. **필수 상태 검사는 없음** → 지금은 `GITHUB_CI_NOT_REQUIRED` 로 거부된다. Netlify 잠금은 조회하지 않았다(미확인).

아래는 각각 따로 켜고 끌 수 있으며, 연결 작업이 승인되기 전에는 2·3 을 할 필요가 없다.

| | 켜기 | 철회 |
|---|---|---|
| 1. CI 필수 | https://github.com/white2dental/white2-ai-marketing/rules/29446129 의 편집 화면 → Require status checks to pass → `verify`(출처 GitHub Actions) 추가 | 같은 화면에서 해제. 주의: `claude/devloop-*` 가 아닌 PR 은 `verify` 가 건너뛰어지며 GitHub 은 건너뛴 job 을 통과로 본다 |
| 2. 우회 목록 열람 | 기존 읽기 토큰으로는 불가. ruleset 쓰기 권한(Administration: write)이 든 자격이 필요하므로 **권장하지 않음**. 대안(owner 가 화면에서 확인)은 실시간 증거가 아니라 자동 승인에 쓸 수 없다 | 자격 폐기 |
| 3. 배포 잠금 열람 | Netlify API 자격을 서버 환경변수로 등록. 공식 OpenAPI 에는 읽기 전용 범위가 정의되어 있지 않아 넓은 권한이 될 수 있다. owner 결정 필요 | 토큰 폐기 + 환경변수 삭제 |

2 가 충족되지 않으면 이 코어는 계속 거부하며, 승인은 지금처럼 관리자 화면에서만 한다.
