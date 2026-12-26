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


## Facebook 초안 전송 코어 (미연동)

`netlify/lib/publishing/facebookDraft.ts` — 승인된 발행 준비의 **글만** 국내 페이지에 미게시(`published=false`)로 보내는 서버 코어. 어떤 함수·화면도 부르지 않으며 시험은 전부 모의 응답이다. 공개 게시·예약·카드 이미지 첨부는 없다(발행 준비의 예약 시각도 보내지 않음).

- 순서: 상태 조회·판정 → 페이지 ID 읽기 확인 → 선점 → 상태 재확인 → `POST /v27.0/1421533938069657/feed` 1회 → `is_published` 재조회 → 결과 저장
- 판정: 캠페인 `ready` 와 그 `publish_plan_id`, 최신 draft, 기존 `studio_publish_check`(승인·철회·현재 버전), 스냅샷 지문. 별도 승인 절차는 없다.
- 운영 전제: 이름·환자 서술 등 개인정보가 없다고 **사람이 확인하고 승인한 글만** 이 경로에 넣는다. 확인 책임은 기존 승인 단계의 승인자에게 있다. 휴대전화·주민번호 형식 차단은 보조 장치일 뿐 비식별을 보장하지 않는다(이름·진료 서술은 잡지 못함)
- 미게시 글 생성과 "초안 노출"은 다르다: `draft_created` 는 `published=false` 글 객체의 ID 를 받았다는 뜻이고, Business Suite "초안" 목록에 보이거나 거기서 편집·게시할 수 있다는 뜻이 아니다
- 재전송: Meta 가 명확히 거부했거나(본문이 거부 오류뿐인 4xx) 보내기 직전 판정에서 막힌 경우(`not_sent`)만 가능. 거부 코드와 `id` 등 다른 값이 섞인 응답, 응답 없음·5xx·형식 이상·결과 저장 실패는 `uncertain` 또는 진행 중으로 남아 같은 승인본은 다시 보내지 않으며 사람이 페이지에서 확인해야 한다

**연결 전 필요한 최소 작업** (`studio_publish_plans.status` 는 draft/cancelled 뿐이라 전송 기록을 둘 곳이 없다):
1. 새 마이그레이션: `manifest_id` 를 유일 키로 하는 전송 기록 테이블과 service_role 전용 함수 3개(`DraftStore` 의 load·claim·finish). load 는 `private.studio_publish_check`·`private.studio_sha256(snapshot)` 을 한 번에 읽고, claim 은 같은 판정을 트랜잭션 안에서 다시 한 뒤 선점한다. RLS·`supabase/tests` 검증 포함, 운영 적용은 관리자 승인
2. 그 함수를 부르는 `DraftStore` 구현과 admin 이상만 쓰는 함수·버튼 1개
3. 공식 문서 원문으로 아래 요청 인코딩(현재 JSON)·미게시 지원·응답 형식을 대조(원문 대조 전에는 연결하지 않음)
4. 관리자 승인 후 실제 초안 1건으로 아래 미확인 항목 확인

**문서 대조**: 개발 세션에서 developers.facebook.com 이 차단되어 원문은 열지 못했고(12-26 1·2차 모두) 검색 요약으로만 확인했다. 요약상 `message`·`published`(기본 true), 미게시 글은 `/feed` 에 안 보이고 `is_published` 로 구분, `pages_manage_posts` 권한 필요. 미확인: v27 원문의 정확한 매개변수·응답, 현재 토큰의 `pages_manage_posts` 보유, 미게시 글이 Business Suite "초안"에 보이는지. `unpublished_content_type=DRAFT` 는 사진·동영상 문서에서만 확인되어 보내지 않는다.
- https://developers.facebook.com/docs/graph-api/reference/page/feed/
- https://developers.facebook.com/docs/graph-api/reference/page-post
