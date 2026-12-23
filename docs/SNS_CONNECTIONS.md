# SNS 공식 API 연결 (Instagram → Facebook Pages → Threads)

화면 `/publishing`(admin 이상) · 서버 `GET·POST /api/sns-connections` · 코드 `netlify/lib/publishing/`.
**읽기 전용 확인만** 한다. 게시·초안 생성·토큰 갱신 기능은 없고, 결과는 화면과 함수 로그(채널·상태·코드만)에 남는다. DB 에는 저장하지 않는다.

## 1. 채널별 요건

2026-12-23 에 Meta 공식 문서를 **검색 요약으로** 확인했다. 개발 세션에서 `developers.facebook.com` 과 Graph API 호스트가 차단되어 원문과 실제 응답은 확인하지 못했다.

| 채널 | 계정·대상 | 필요한 권한 | 토큰 만료 | 이 화면의 확인 방법 |
|---|---|---|---|---|
| Instagram (Instagram 로그인) | 프로페셔널 계정. 토큰이 계정 1개에 묶임 | `instagram_business_basic`, `instagram_business_content_publish` | 장기 60일. 발급 24시간 뒤부터 만료 전까지 갱신 가능 | `/me` + `content_publishing_limit` 조회. 만료일은 확인 불가로 표시 |
| Facebook Pages | 콘텐츠 작성(`CREATE_CONTENT`) 작업이 있는 페이지. 페이지 ID 로 선택 | `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` | 장기 사용자 토큰 약 60일. 거기서 만든 페이지 토큰은 만료일 없음(비밀번호 변경·권한 철회 시 무효) | `/me/permissions` + `/me/accounts`. 만료일은 확인 불가로 표시 |
| Threads | 승인 전에는 앱의 Threads 테스터 계정만 | `threads_basic`, `threads_content_publish` | 장기 60일. 갱신 조건은 Instagram 과 같음 | `/me` + `debug_token`(권한·만료일) |

- 병원이 직접 소유·관리하는 Instagram 계정은 Standard Access 로 충분하다. 남의 계정까지 다루려면 앱 심사와 사업자 인증이 필요하다.
- `/me/permissions` 의 응답 형식과 Instagram `user_id` 필드는 검색 요약에 나오지 않아 첫 실제 확인에서 검증해야 한다. 형식이 다르면 연결로 표시하지 않고 `BAD_RESPONSE`·`PERMISSION_MISSING` 이 나온다.

출처: [Instagram 로그인](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/business-login) · [Instagram 게시](https://developers.facebook.com/documentation/instagram-platform/content-publishing) · [게시 한도](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit) · [Pages 게시물](https://developers.facebook.com/documentation/pages-api/posts) · [장기 토큰](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived) · [Threads 장기 토큰](https://developers.facebook.com/documentation/threads/get-started/long-lived-tokens) · [Threads debug_token](https://developers.facebook.com/documentation/threads/reference/debug)

## 2. 관리자 1회 연결 (Instagram 먼저)

이 PR 이 병합·배포된 뒤에 한다. 토큰을 채팅·공동 작업실·저장소에 붙여 넣지 않는다.

1. [Meta 앱 목록](https://developers.facebook.com/apps/)에서 병원 앱을 연다(없으면 생성) → Instagram → API setup with Instagram login.
2. 병원 Instagram 계정으로 위 표의 두 권한을 허용하고 장기 토큰을 발급한다.
3. [Netlify 환경변수](https://app.netlify.com/projects/white2-ai-marketing/configuration/env)에 `INSTAGRAM_ACCESS_TOKEN` 을 비밀 값으로 등록하고 재배포한다.
4. `/publishing` → Instagram → **연결 확인**. 계정 이름과 `OK` 가 나오면 연결이 확인된 것이다.

Facebook 은 `FACEBOOK_ACCESS_TOKEN`(사용자 또는 시스템 사용자 토큰)을 등록하고 확인하면 페이지 후보가 나온다. 그 ID 를 `FACEBOOK_PAGE_ID` 로 등록한다. Threads 는 `THREADS_ACCESS_TOKEN` 이다.

## 3. 게시 흐름 시험 (미구현, 관리자 명시 지시 후)

- Facebook: `published=false` 게시물로 공개하지 않고 시험할 수 있다.
- Instagram·Threads: 컨테이너 생성까지는 공개되지 않는다. 마지막 `media_publish`·`threads_publish` 는 바로 공개 게시이므로, 실행 전에 계정·콘텐츠를 특정해 관리자에게 확인한다.
