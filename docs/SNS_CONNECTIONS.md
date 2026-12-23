# SNS 공식 API 연결 (Instagram → Facebook Pages → Threads)

화면 `/publishing`·`/publishing/connections`(같은 화면, admin 이상) · 서버 `GET·POST /api/sns-connections` · 코드 `netlify/lib/publishing/`.

- `GET /api/sns-connections`: 토큰 등록 여부만 돌려준다. Meta 를 호출하지 않는다.
- `POST /api/sns-connections`: “연결 확인” 버튼이 보내는 요청. 우리 서버에 확인 시작을 알리는 용도이며, 서버가 Meta 에 보내는 요청은 **모두 GET(읽기)** 이다.

 게시·초안 생성·토큰 갱신 기능은 없고, 결과는 화면과 함수 로그(채널·상태·코드만)에 남는다. DB 에는 저장하지 않는다.

## 1. 채널별 요건

2026-12-23 에 Meta 공식 문서를 **검색 요약으로** 확인했다. 개발 세션에서 `developers.facebook.com` 과 Graph API 호스트가 차단되어 원문과 실제 응답은 확인하지 못했다(2차 시도에서도 차단, **원문 대조: 확인 실패**).

| 채널 | 계정·대상 | 필요한 권한 | 토큰 만료 | 이 화면의 확인 방법 |
|---|---|---|---|---|
| Instagram (Instagram 로그인) | 프로페셔널 계정. 토큰이 계정 1개에 묶임 | `instagram_business_basic`, `instagram_business_content_publish` | 장기 60일. 발급 24시간 뒤부터 만료 전까지 갱신 가능 | `/me` + `content_publishing_limit` 조회. 만료일은 확인 불가로 표시 |
| Facebook Pages | 콘텐츠 작성(`CREATE_CONTENT`) 작업이 있는 페이지. 페이지 ID 로 선택 | `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` | 장기 사용자 토큰 약 60일. 거기서 만든 페이지 토큰은 만료일 없음(비밀번호 변경·권한 철회 시 무효) | `debug_token`(권한·페이지별 허용 범위·만료일) + `/me/accounts`(여러 쪽이면 이어서 조회) |
| Threads | 승인 전에는 앱의 Threads 테스터 계정만 | `threads_basic`, `threads_content_publish` | 장기 60일. 갱신 조건은 Instagram 과 같음 | `/me` + `debug_token`(권한·만료일) |

- 병원이 직접 소유·관리하는 Instagram 계정은 Standard Access 로 충분하다. 남의 계정까지 다루려면 앱 심사와 사업자 인증이 필요하다.
- Facebook 은 권한이 있어도 다른 페이지에만 허용됐을 수 있다. `granular_scopes` 에서 그 권한의 `target_ids` 에 대상 페이지가 없으면 `PAGE_PERMISSION_MISSING` 이다. `target_ids` 가 없으면 허용한 모든 대상으로 본다(검색 요약의 2차 자료 기준).
- 페이지 목록을 끝까지 읽지 못하면(최대 10쪽) 없다고 단정하지 않고 `PAGE_LIST_INCOMPLETE` 로 표시한다.
- 첫 실제 확인에서 검증할 것: Instagram `user_id` 필드, `granular_scopes` 형식, Threads 의 인증 헤더와 `graph.threads.net/debug_token` 지원, Facebook 사용자 토큰의 자기 검사 허용(앱 개발자 계정이 아니면 거부될 수 있음). 다르면 연결로 표시하지 않고 실패 코드가 나온다.

### 토큰과 URL

토큰은 `Authorization: Bearer` 헤더로 보낸다. 예외는 `debug_token` 의 `input_token` 으로, 쿼리로만 보낼 수 있어 Facebook·Threads 확인 때 URL 에 들어간다. Instagram 은 URL 에 토큰이 없다.
저장소에는 URL 을 기록하는 추적·HTTP 계측 도구가 없고(package.json·netlify·src 검색), 함수 로그에는 채널·상태·코드만 남는다. Netlify 계정 쪽 추적·로그 전송 설정은 **확인 실패**이므로, 켜져 있다면 `input_token` 마스킹을 확인한 뒤 Facebook·Threads 를 연결한다.

출처: [Instagram 로그인](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/business-login) · [Instagram 게시](https://developers.facebook.com/documentation/instagram-platform/content-publishing) · [게시 한도](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit) · [Pages 게시물](https://developers.facebook.com/documentation/pages-api/posts) · [장기 토큰](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived) · [Threads 장기 토큰](https://developers.facebook.com/documentation/threads/get-started/long-lived-tokens) · [Threads debug_token](https://developers.facebook.com/documentation/threads/reference/debug)

## 2. 관리자 1회 연결 (Instagram 먼저)

**별도 승인 사항**: 앱 생성·토큰 발급·환경변수 등록은 관리자가 승인하고 직접 한다. 이 PR 이 병합·배포된 뒤에 한다. 토큰을 채팅·공동 작업실·저장소에 붙여 넣지 않는다.

1. [Meta 앱 목록](https://developers.facebook.com/apps/)에서 병원 앱을 연다(없으면 생성) → Instagram → API setup with Instagram login.
2. 병원 Instagram 계정으로 위 표의 두 권한을 허용하고 장기 토큰을 발급한다.
3. [Netlify 환경변수](https://app.netlify.com/projects/white2-ai-marketing/configuration/env)에 `INSTAGRAM_ACCESS_TOKEN` 을 비밀 값으로 등록하고 재배포한다.
4. `/publishing` → Instagram → **연결 확인**. 계정 이름과 `OK` 가 나오면 연결이 확인된 것이다.

Facebook 은 `FACEBOOK_ACCESS_TOKEN`(사용자 또는 시스템 사용자 토큰)을 등록하고 확인하면 페이지 후보가 나온다. 그 ID 를 `FACEBOOK_PAGE_ID` 로 등록한다. Threads 는 `THREADS_ACCESS_TOKEN` 이다.

## 3. #13(발행 준비 목록)과 병합할 때

두 PR 모두 `src/App.tsx` 와 `registry.ts` 의 `publishing` 항목을 바꾸므로 git 충돌이 난다(시험 병합으로 확인, 조용히 덮어쓰지 않음). `/publishing` 은 #13 의 `PublishingPage` 로 두고 `/publishing/connections` 경로를 유지한 뒤, 그 화면에서 링크를 건다.

## 4. 게시 흐름 시험 (미구현, 관리자 명시 지시 후)

- Facebook: `published=false` 게시물로 공개하지 않고 시험할 수 있다.
- Instagram·Threads: 컨테이너 생성까지는 공개되지 않는다. 마지막 `media_publish`·`threads_publish` 는 바로 공개 게시이므로, 실행 전에 계정·콘텐츠를 특정해 관리자에게 확인한다.
