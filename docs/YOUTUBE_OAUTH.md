# YouTube 공식 채널 OAuth — 연결 코어

**상태: 미연동.** 2026-12-29 운영 사이트에서 실제 Google 동의 및 콜백 POST까지 진행했으나 `CHANNEL_NOT_APPROVED`를 반환했습니다. 공식 YouTube Studio 접근과 공식 채널 ID 확인은 별도로 성공했으나 API의 정확한 실패 유형은 미확인입니다(#85). 이 PR에서는 실패 유형을 분리하며 실제 재인증은 배포 이후에만 가능합니다.
확인에 성공해도 Google 토큰을 저장하지 않으므로 "연동"이 아니라 "공식 채널 계정이 맞는지 확인"입니다. 이 문서는 채널 확인(읽기 전용)을 다룹니다. 비공개 시험 업로드의 동의·실행은 [YOUTUBE_UPLOAD.md](YOUTUBE_UPLOAD.md) 입니다(기본 잠김).
마이그레이션 `20261224000200_youtube_oauth_state.sql` 은 2026-12-26 운영에 적용했습니다. 공개 통계 조회는 이 로그인과 무관합니다([YOUTUBE_STATS.md](YOUTUBE_STATS.md)).

- 대상: 공식 `@white_e` 채널 `UCb6Q3lR-8TW-d5q9PvKJ8Bw` 1개(코드 상수)
- 권한: 채널 확인은 `https://www.googleapis.com/auth/youtube.readonly` 만. 더 넓은 권한이 돌아와도 거부. 업로드 동의(`{"purpose":"upload"}`)만 `youtube.upload` 를 함께 요청
- 코드: `netlify/lib/youtube/oauth.ts`, 시험: `tests/youtube-oauth.test.ts`

## 1. 코드상 리디렉션 URI (등록 미승인)

```
https://white2-ai-marketing.netlify.app/api/youtube-oauth/callback
```

Google 콘솔의 "웹 애플리케이션" 클라이언트에 이 값 1개만 글자 그대로 등록합니다(코드 상수 `REDIRECT_URI`).
**등록 시점은 이 PR 검수 통과 후 GPT 안내에 따릅니다.** 운영 도메인을 바꾸면 코드와 콘솔을 함께 바꿔야 합니다.

## 2. 서버 환경변수 (Netlify, Functions 범위만)

| 이름 | 값 | 비고 |
|---|---|---|
| `YOUTUBE_OAUTH_CLIENT_ID` | 새 웹 클라이언트 ID(`….apps.googleusercontent.com`) | 형식이 다르면 미설정으로 처리 |
| `YOUTUBE_OAUTH_CLIENT_SECRET` | 같은 클라이언트의 보안 비밀 | 쿠키 암호화 키도 여기서 파생. 교체하면 진행 중이던 연결만 무효 |

`VITE_` 접두사 금지. 기존 `SUPABASE_URL`·`SUPABASE_ANON_KEY`(로그인 확인)는 그대로 씁니다. 기존 API 키·다른 채널 설정은 쓰지 않습니다.

## 3. 계약

**시작** `POST /api/youtube-oauth/start` — `Authorization: Bearer <관리자 로그인 토큰>`, admin 이상
- 성공 200 `{ ok: true, authorize_url }` + 쿠키. 화면은 `authorize_url` 로 이동만 합니다.
- 실패 `{ ok: false, error }`: 401 `unauthorized` · 403 `forbidden` · 502 `upstream_unreachable` · 503 `NOT_CONFIGURED`/`STATE_STORE_NOT_CONFIGURED`/`STATE_STORE_UNREACHABLE` · 409 `WRONG_HOST`(운영 주소가 아님)

**콜백 GET** `/api/youtube-oauth/callback` — Google 이 돌려보내는 주소. `/settings?youtube_oauth=<결과 코드>` 로 303 이동(주소창에 코드가 남지 않음).
정상이면 `CONFIRM_REQUIRED` 이고 코드는 암호화 쿠키로 옮깁니다. 이 단계에서는 Google 을 호출하지 않습니다.

**콜백 POST** 같은 주소 — `Authorization: Bearer <지금 로그인 토큰>`. 화면이 `CONFIRM_REQUIRED` 를 받으면 바로 1회 호출합니다.
현재 세션이 시작 세션과 같을 때만 코드를 교환합니다. 응답 `{ ok, result }`(성공 200, 거부 409), 항상 쿠키 삭제.

| 결과 코드 | 뜻 |
|---|---|
| `CONFIRM_REQUIRED` | (GET) 동의 완료, 아직 확인 전. POST 로 마무리해야 함 |
| `CHANNEL_VERIFIED_NOT_CONNECTED` | 공식 채널 계정임을 확인. **토큰은 버렸으므로 연동된 것이 아님** |
| `NOT_CONFIGURED` / `STATE_STORE_NOT_CONFIGURED` / `STATE_STORE_UNREACHABLE` | 설정·저장소 없음 또는 오류 |
| `STATE_INVALID` / `STATE_EXPIRED` / `STATE_ALREADY_USED` | 위조·다른 브라우저 / 10분 초과 / 재사용 |
| `ADMIN_SESSION_INVALID` / `ADMIN_CHECK_UNREACHABLE` | 로그아웃·계정 전환·재로그인·권한 변경 / 확인 불가 |
| `CONSENT_DENIED` / `CODE_INVALID` / `TOKEN_EXCHANGE_FAILED` / `SCOPE_MISMATCH` | 동의 거부·교환 실패·권한 불일치 |
| `UPLOAD_GRANT_SAVED` / `UPLOAD_GRANT_NOT_SAVED` / `UPLOAD_LOCKED` | 업로드 동의에서만: 공식 채널 토큰을 암호화해 저장 / 저장 실패 / 잠김 |
| `CHANNEL_LOOKUP_FAILED` / `CHANNEL_NOT_APPROVED` | 조회 실패 / 단일 채널 ID 불일치 |
| `CHANNEL_EMPTY` / `CHANNEL_MULTIPLE` / `CHANNEL_PAGINATED` / `CHANNEL_RESPONSE_INVALID` | 조회된 채널 0개 / 복수 / 추가 페이지 / 형식 오류. 전부 409 거부; 채널 ID나 응답 원문은 반환하지 않음 |

주소(`?youtube_oauth=`)의 결과 코드는 누구나 써넣을 수 있으므로 화면은 안내 문구로만 씁니다. 성공 코드는 콜백 POST 응답으로만 인정하고 주소에 있으면 무시합니다.

## 4. 보호 방식

- **1회·10분**: 시작할 때 state 의 SHA-256 을 저장소에 등록하고, 소모에 성공한 한 요청만 계속합니다. 두 함수는 같은 주입 지점(`netlify/lib/youtube/state-store.ts`)에서 저장소를 받으며, 운영 구현은 DB 함수 `svc_youtube_oauth_state_issue`·`svc_youtube_oauth_state_consume`(service_role 전용, 표는 private)입니다. 시험은 이 지점에 모의 저장소를 넣고 두 함수를 직접 호출합니다. 거부·실패도 소모합니다.
- **현재 세션 결합**: 시작한 사용자 ID·로그인 세션 번호(`session_id`)·PKCE 값을 AES-256-GCM 으로 암호화해 HttpOnly·Secure·SameSite=Lax 쿠키에 둡니다(로그인 토큰은 넣지 않음). Google 이 보내는 GET 에는 지금 누가 로그인했는지가 없으므로, 교환은 POST 에서만 합니다. Supabase Auth `/auth/v1/user` 로 세션이 살아 있는지 확인하고 세션 번호·사용자·admin 권한을 대조합니다. 토큰 자동 갱신은 세션 번호가 같아 통과합니다.
- **계정 전환**: 전환·재로그인·로그아웃 뒤 브라우저가 보내는 현재 토큰은 시작 세션과 달라 거부됩니다. 화면은 마무리 직전에 현재 로그인 토큰을 읽어 보냅니다. 서버는 브라우저 저장소를 볼 수 없으므로, 아직 살아 있는 시작 세션의 토큰을 따로 보관했다가 보내는 경우는 구분하지 못합니다(그 토큰 자체가 유효한 관리자 로그인이고, 암호화 쿠키도 함께 있어야 합니다). 이를 막으려고 공통 로그인을 바꾸지는 않습니다.
- **비노출**: 채널 확인의 Google 토큰은 함수 메모리에서만 씁니다(업로드 동의의 토큰은 암호화해 DB 에 두고 최대 1시간만 사용 가능. 삭제 시점은 YOUTUBE_UPLOAD.md 3절). 코드는 GET→POST 사이에만 암호화 쿠키(남은 유효시간까지)로 옮기고, 둘 다 DB·응답 본문·로그에 남기지 않습니다. `access_type=online` 으로 갱신 토큰을 요청하지 않습니다.

## 5. 남은 일 (별도 작업)

1. Google Cloud 웹 클라이언트 생성(1절 URI 등록, YouTube Data API v3 사용 설정, 동의 화면 시험 사용자 등록), 서버 환경변수 2개, 배포
2. 실제 확인 1회(PKCE·쿠키 왕복 포함)
3. 비공개 시험 업로드: [YOUTUBE_UPLOAD.md](YOUTUBE_UPLOAD.md) 5절. 갱신 토큰(장기 연동)은 아직 없습니다

근거 문서(작업 지시 지정): [웹 서버 OAuth](https://developers.google.com/identity/protocols/oauth2/web-server), [YouTube 인증](https://developers.google.com/youtube/data/guides/authentication).
이 세션에서는 `developers.google.com` 이 네트워크 설정에 막혀 직접 대조하지 못했습니다. GPT 가 2026-12-24 웹 서버 OAuth 문서와 channels.list 문서를 대조해 방향이 일치하고 REST 호스트는 `youtube.googleapis.com` 이라고 보고했습니다(아래 값에 반영). 실제 호출로는 확인하지 않았습니다.

| 대조할 항목 | 코드 값 |
|---|---|
| 동의 주소 | `https://accounts.google.com/o/oauth2/v2/auth` |
| 동의 매개변수 | `client_id` `redirect_uri` `response_type=code` `scope` `state` `code_challenge` `code_challenge_method=S256` `access_type=online` `prompt=select_account consent` |
| 교환 | `POST https://oauth2.googleapis.com/token` — `grant_type=authorization_code` `code` `redirect_uri` `client_id` `client_secret` `code_verifier` |
| 채널 조회 | `GET https://youtube.googleapis.com/youtube/v3/channels?part=id&mine=true&maxResults=50` |

## 6. 비공개 영상 업로드 코어

> 이 절은 코어를 승인할 때의 기록입니다. 지금은 `netlify/lib/youtube/upload.ts` 가 코어를 바꾸지 않고 부르며, 아래 "남은 일" 중 실제 업로드 1회만 남았습니다([YOUTUBE_UPLOAD.md](YOUTUBE_UPLOAD.md)).

`netlify/lib/youtube/private-upload.ts` 는 소형 MP4(32MiB 이하) 1개를 비공개로 보내는 서버 코어입니다. **실연동이 아닙니다**: 호출하는 함수·화면이 없고 모의 시험만 했으며, 실제 업로드는 0회입니다.

- **전제(호출자가 지킬 계약)**: 관리자가 별도로 승인한 `youtube.upload` 동의와, 그 **같은 토큰**으로 한 공식 채널 확인(`youtube.readonly`). 1~4절의 읽기 전용 토큰은 쓸 수 없습니다. 콘텐츠 승인 확인도 호출자 몫입니다.
- **세션 주소**: 업로드 권한이 있는 비밀이므로 저장 구현(`saveSession`)은 암호화해야 합니다. 허용 규칙과 다르면 파일을 보내기 전에 `SESSION_URL_REJECTED` 로 멈춥니다.
- **결과**: `blocked`(요청 없음), `not_sent`(파일을 보내지 않음), `uploaded_private`(공식 채널·비공개 확인, 처리 완료는 아님), `uncertain`(**성공 아님** — 새로 업로드하지 말고 저장한 같은 세션의 상태부터 확인, `video_id` 가 있으면 사람이 그 영상도 확인).
- **남은 일(별도 작업)**: 업로드 동의·토큰 암호화 저장, 세션 저장과 중복 실행 방지, 같은 세션 상태 확인, 화면, 실제 비공개 업로드 1회.

공식 문서 대조(2026-12-26): `developers.google.com` 이 막혀 **원문은 모두 미검증**이고, 그 문서를 색인한 검색 요약만 봤습니다.

- 요약과 일치: [변경 이력](https://developers.google.com/youtube/data/revision_history) 2026-11-02(비심사 프로젝트의 비공개 제한 폐지, `privacyStatus` 생략 시 public), [videos.insert](https://developers.google.com/youtube/data/reference/rest/v3/videos/insert) 기본값 public, [재개 가능한 업로드](https://developers.google.com/youtube/data/guides/using_resumable_upload_protocol)의 시작 200 + `Location`, 308 미완료
- **미검증**: 문서의 세션 `Location` 예시와 코드의 허용 규칙(호스트·경로·query 이름)이 맞는지(예시를 찾지 못함)
