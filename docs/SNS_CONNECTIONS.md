# SNS 공식 API 읽기 확인

관리자 승인 국내 계정만 서버에서 읽기 확인한다. Facebook·Threads의 12/23 외부 API 실제 게시 기록은 센터 내부 게시 기능 구현과 별개다. 이 기능은 새 게시, 광고 집행, DM, 토큰 갱신을 하지 않는다.

| 채널 | 기존 Netlify Functions / Production 비밀변수 | 읽기 API |
|---|---|---|
| Instagram | META_UNIFIED_ACCESS_TOKEN | Graph v27 /me/assigned_instagram_accounts (공식 국내 ID·username 확인) |
| Facebook | FACEBOOK_PAGE_ACCESS_TOKEN | Graph v27 /me 및 기존 게시 ID |
| Threads | THREADS_ACCESS_TOKEN | Threads v1 /me 및 기존 게시 ID |
| 광고 | META_ADS_READ_ACCESS_TOKEN (선택, 신규). 없으면 기존 META_UNIFIED_ACCESS_TOKEN | Graph v27 /act_{승인된 ID} (name, account_status) |

모든 호출은 GET, 인증 헤더 사용, redirect 거부, 최대 8초/전체 24초. 응답의 다음 페이지 URL이나 커서는 사용하지 않으며 목록이 불완전하면 대상 미확인으로 표시한다. debug_token은 호출하지 않는다. 키 원문, 응답 오류 원문, URL은 기록하지 않는다. 기존 게시물 재조회와 계정 읽기는 구분한다. 읽기 성공은 현재 게시 권한·토큰 만료일·광고 집행 가능 여부를 입증하지 않는다. 현재 실제 운영 검증은 새 배포·정상 관리자 인증 후 수행. Preview 모의 응답은 실제 연결로 간주하지 않는다.

## 광고 읽기 전용 토큰 분리

- 배경: 작업 지시에 기록된 운영 실측에서 Instagram·Facebook·Threads는 READ_VERIFIED, 광고만 PERMISSION_DENIED(API 200)였다. 정상인 Instagram 연결의 통합 토큰을 건드리지 않도록 광고 토큰만 분리한다.
- META_ADS_READ_ACCESS_TOKEN이 있으면 광고 확인에만 사용한다. 거부·만료되어도 통합 토큰으로 재시도하지 않고 그 실패를 그대로 표시한다. 다른 세 채널은 이 변수를 읽지 않는다.
- 없거나 공백이면 기존처럼 META_UNIFIED_ACCESS_TOKEN을 사용한다.
- 고정 광고 계정 ID, 조회 필드, GET·헤더 인증·타임아웃, 관리자 검사는 그대로다.
- 현재 상태: **모의 시험만 완료, 실제 Meta 호출 0회**. 남은 일(관리자 승인 필요): ① ads_read 권한과 해당 광고 계정이 할당된 토큰 준비 ② Netlify Functions / Production 비밀변수로 등록 ③ 운영 배포 ④ 화면에서 광고 “연결 확인”으로 실제 ads_read 검증. 그 전까지 광고 읽기는 확인되지 않은 상태다.
- 확인 실패: 시스템 사용자·Insights 공식 문서는 작업 세션의 네트워크 차단으로 본문을 대조하지 못했다. 필요한 권한 구성은 토큰 준비 때 확인한다.

공식 문서:
- https://developers.facebook.com/docs/business-management-apis/system-users/
- https://developers.facebook.com/docs/marketing-api/insights/
- https://developers.facebook.com/docs/graph-api/reference/user/assigned_instagram_accounts/
- https://developers.facebook.com/docs/graph-api/reference/ad-account/
- https://www.postman.com/meta/threads/request/vw2hnji/get-threads-post-details
- https://docs.netlify.com/build/environment-variables/get-started/

기존 비밀변수 재발급·새 공개 게시 불필요(광고 전용 토큰만 선택적으로 새로 등록). 운영 배포는 별도 승인.
