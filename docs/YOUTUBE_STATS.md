# YouTube 공식 채널 통계 (공개 정보, 읽기 전용)

**상태: 미연동.** 코드와 모의 시험만 있고 실제 YouTube 호출은 하지 않았습니다. 서버에 API 키를 등록하고 배포하면 쓸 수 있습니다.

- 화면: SNS 발행 관리(`/publishing/connections`) → "YouTube 채널 통계" → "통계 불러오기"(admin 이상)
- 내용: 구독자·전체 조회수·공개 영상 수, 최근 업로드 목록 최대 10개 중 공개 영상의 조회수·좋아요·댓글. 대상은 공식 채널 `UCb6Q3lR-8TW-d5q9PvKJ8Bw` 1개(코드 상수)
- 코드: `netlify/lib/youtube/stats.ts`, 시험: `tests/youtube-stats.test.ts`

## 로그인(OAuth) 대신 API 키를 쓰는 이유

채널·영상의 공개 숫자는 채널 ID 로 조회되어 로그인이 필요 없습니다. OAuth 는 동의 화면이 "시험(Testing)" 상태면 갱신 토큰이 7일 뒤 만료되어 매주 다시 로그인해야 합니다. 토큰을 저장하지 않으므로 유출될 로그인 정보도 없습니다.
시청 시간·유입 경로·수익 같은 비공개 통계는 이 방식으로 읽을 수 없고, 로그인이 필요한 별도 작업입니다.

## 등록 (관리자)

1. Google Cloud 프로젝트에서 **YouTube Data API v3** 사용 설정
2. API 키 생성 → API 제한: **YouTube Data API v3 만**. 애플리케이션 제한: **없음**(서버의 IP 가 고정되지 않음)
3. Netlify 환경변수 `YOUTUBE_DATA_API_KEY`(비밀 값, Functions 범위) 등록 → 배포. 다른 용도의 기존 키는 쓰지 않습니다. `VITE_` 접두사 금지

## 동작

- 1회 조회에 최대 3번 호출: `channels.list` → `playlistItems.list`(업로드 목록) → `videos.list`. 각 1단위, 프로젝트 기본 한도는 하루 10,000단위
- `videos.list` 에서 `status.privacyStatus=public` 이 명시된 공식 채널 영상만 표시합니다. 일부공개·비공개·상태 누락은 제외하므로 표시 영상은 10개 미만일 수 있습니다.
- 키는 `X-goog-api-key` 헤더로만 보냅니다. 주소·응답·로그에 남기지 않습니다
- 숨김·미제공 숫자는 0 이 아니라 "비공개·미제공"으로 표시합니다. 구독자 수는 YouTube 가 앞 세 자리까지만 내려서 줍니다
- 결과를 저장하지 않으므로 추이는 볼 수 없습니다. 매일 저장하려면 DB 표와 예약 작업이 필요하며 관리자 승인 사항입니다

근거: [channels.list](https://developers.google.com/youtube/v3/docs/channels/list), [할당량](https://developers.google.com/youtube/v3/determine_quota_cost), [API 키 사용](https://docs.cloud.google.com/docs/authentication/api-keys-use), [OAuth 토큰 만료](https://developers.google.com/identity/protocols/oauth2). 개발 세션에서는 검색 요약으로만 대조했습니다.
