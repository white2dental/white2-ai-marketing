# 보호 규칙·배포 잠금 증거 조회 (작업 ce98839e)

`netlify/lib/devloop/protectionEvidence.ts` — GET 전용, **미연결**. 승인·병합·잠금·배포를 실행하지 않는다.

| 증거 | 조회 순서 | 인정 조건(그 밖은 모두 거부) |
|---|---|---|
| 배포 잠금 | Netlify `GET /sites/{id}` → `GET /sites/{id}/deploys?production=true&latest-published=true`, 같은 순서로 1회 더 | 두 번 모두 목록 1건, 게시본 ID·`site_id` 일치, `state=ready`, `locked===true`, 같은 배포 |
| main 보호 | GitHub `rules/branches/main` → `rulesets/{id}`(→ 조건이 `~DEFAULT_BRANCH` 뿐이면 `repos/{repo}`) → `rules/branches/main` | PR 필수 + `verify`(GitHub Actions 앱) 필수가 목록과 상세 양쪽에 있음, 모든 목록 항목·`include` 원소가 올바른 형식, 상세 조건이 main 포함·제외 없음(`~DEFAULT_BRANCH` 단독은 실제 기본 브랜치가 main 임을 확인), `active`, `bypass_actors` 가 **보이는 빈 배열**, 최종 목록 동일 |

- **양성 결과는 조회 시점의 관측 증거**다. 여러 API 조회는 원자적이지 않아 조회 사이·직후의 변경을 배제하지 못한다.
- PR·전체 diff·CI 를 같은 head SHA 에 묶는 조회(`readChange`, 기존 `GitHubReader` 재사용)와 회귀는 커밋 `4809179` 에 보존한 **후속 분할**이다. 그 전까지 `merge.evidenceComplete` 는 항상 `false`(`CHANGE_NOT_COLLECTED`).
- 병합 증거와 별개로 `approval.possible` 은 인증된 주체·검수자 신원을 확인할 수단이 생길 때까지 항상 `false`.

- `protection.ok` 는 규칙이 **등록**돼 있다는 뜻이다. `verify` 가 실제로 실행돼 통과했다는 증거가 아니다(아래 한계).

## API 계약·버전 (5차 확인)

웹 문서 호스트(`docs.github.com`, `open-api.netlify.com`)는 실행 환경에서 차단되어 **페이지 자체는 확인하지 못했다**. 대신 두 회사가 공개한 OpenAPI 원본을 읽었다.

- GitHub `github/rest-api-description@71ca417c` 의 `api.github.com.2026-03-10.json`: 규칙 목록은 규칙 객체 배열, `ref_name.include` 는 문자열 배열(`~DEFAULT_BRANCH`·`~ALL` 허용), `integration_id` 는 선택 정수, 저장소의 `default_branch` 는 필수, `bypass_actors` 는 ruleset 쓰기 권한자에게만 반환. 모든 GitHub 요청에 `X-GitHub-Api-Version: 2026-03-10` 을 고정하고 시험한다. 이 저장소의 규칙 목록 GET 에서 서버가 같은 버전을 선택함(`X-GitHub-Api-Version-Selected`)도 확인했다.
- Netlify `netlify/open-api@d9d0dcda` 의 `swagger.yml`(3.2.0): `latest-published` 쿼리, 배포의 `locked`(boolean), 사이트의 `published_deploy`. 버전 헤더는 정의돼 있지 않다. 실제 Netlify 응답은 미확인.

## owner 설정 (이 PR 은 어떤 권한도 바꾸지 않음)

`Protect main`(29446129)에는 5차 조회 기준으로 필수 상태 검사가 없어 지금은 `GITHUB_CI_NOT_REQUIRED` 로 거부된다. 메뉴 이름은 화면에서 확인하지 못했으므로 다르면 멈추고 알린다.

**CI 필수 등록**

1. 먼저 한계를 확인한다: 현재 `devloop-ci` 의 `verify` 는 `claude/devloop-*` 가 아닌 PR 에서 **건너뛰어지고, GitHub 은 건너뛴 job 을 통과로 본다**. 따라서 **필수 검사 등록만으로는 실제 검증이 보장되지 않는다**. 병합 전에 같은 head SHA 의 `verify` 가 skipped 가 아니라 실제로 실행돼 success 인지 따로 확인한다(자동 확인은 후속 `readChange`).
2. 켜기: 저장소 Settings → Rules → Rulesets → `Protect main` → Require status checks to pass → Add checks → `verify`(GitHub Actions) → Save changes
3. 철회: 같은 화면에서 `verify` 제거 → Save changes

**설정하지 않는 것**: 우회 목록은 ruleset 쓰기 권한이 있어야 보이고, Netlify 토큰은 읽기 전용 범위를 확인하지 못했다. 더 넓은 자격은 읽기 전용 조회의 해결책이 아니므로 **발급하지 않는다**. 이 상태에서는 `GITHUB_BYPASS_NOT_VISIBLE` 등으로 계속 거부하고, 승인은 지금처럼 관리자 화면에서만 한다.
