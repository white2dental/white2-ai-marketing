# SNS 공식 API 읽기 확인

관리자 승인 국내 계정만 서버에서 읽기 확인한다. Facebook·Threads의 12/23 외부 API 실제 게시 기록은 센터 내부 게시 기능 구현과 별개다. 이 기능은 새 게시, 광고 집행, DM, 토큰 갱신을 하지 않는다.

| 채널 | 기존 Netlify Functions / Production 비밀변수 | 읽기 API |
|---|---|---|
| Instagram | META_UNIFIED_ACCESS_TOKEN | Graph v27 /me/assigned_instagram_accounts (공식 국내 ID·username 확인) |
| Facebook | FACEBOOK_PAGE_ACCESS_TOKEN | Graph v27 /me 및 기존 게시 ID |
| Threads | THREADS_ACCESS_TOKEN | Threads v1 /me 및 기존 게시 ID |
| 광고 | META_UNIFIED_ACCESS_TOKEN | Graph v27 /act_{승인된 ID} (name, account_status) |

모든 호출은 GET, 인증 헤더 사용, redirect 거부, 최대 8초/전체 24초. 응답의 다음 페이지 URL이나 커서는 사용하지 않으며 목록이 불완전하면 대상 미확인으로 표시한다. debug_token은 호출하지 않는다. 키 원문, 응답 오류 원문, URL은 기록하지 않는다. 기존 게시물 재조회와 계정 읽기는 구분한다. 읽기 성공은 현재 게시 권한·토큰 만료일·광고 집행 가능 여부를 입증하지 않는다. 현재 실제 운영 검증은 새 배포·정상 관리자 인증 후 수행. Preview 모의 응답은 실제 연결로 간주하지 않는다.

공식 문서:
- https://developers.facebook.com/docs/graph-api/reference/user/assigned_instagram_accounts/
- https://developers.facebook.com/docs/graph-api/reference/ad-account/
- https://www.postman.com/meta/threads/request/vw2hnji/get-threads-post-details
- https://docs.netlify.com/build/environment-variables/get-started/

기존 비밀변수 재발급·새 공개 게시 불필요. 운영 배포는 별도 승인.

## 게시 권한 확인(읽기 전용)

Instagram(`content_publishing_limit`)과 Threads(`threads_publishing_limit`)는 하루 게시 한도를 읽는다. 이 조회에는 게시 권한이 필요하므로 성공하면 게시 권한도 확인된다. 게시물은 만들지 않는다. 이미지 올리기는 [PUBLISHING.md](PUBLISHING.md) 참고.
