# YouTube 공식 채널 OAuth (읽기 전용) — 연결 코어

**상태: 미연동.** 서버 코어와 모의 시험만 있습니다. 실제 Google 호출·동의·채널 확인은 한 번도 하지 않았습니다.
운영 state 저장소도 연결하지 않았습니다. 환경변수를 모두 넣고 배포해도 시작·콜백은 `STATE_STORE_NOT_CONFIGURED` 로 거부됩니다(의도된 동작).
시작 버튼과 마무리(POST)를 부르는 화면도 아직 없습니다.

- 대상: 공식 `@white_e` 채널 `UCb6Q3lR-8TW-d5q9PvKJ8Bw` 1개(코드 상수)
- 권한: `https://www.googleapis.com/auth/youtube.readonly` 만. 더 넓은 권한이 돌아와도 거부
- 코드: `netlify/lib/youtube/oauth.ts`, 시험: `tests/youtube-oauth.test.ts`

## 1. 승인된 리디렉션 URI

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

**콜백 GET** `/api/youtube-oauth/callback` — Google 이 돌려보내는 주소. `/?youtube_oauth=<결과 코드>` 로 303 이동(주소창에 코드가 남지 않음).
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
| `CHANNEL_LOOKUP_FAILED` / `CHANNEL_NOT_APPROVED` | 조회 실패 / 공식 채널이 아님(0개·2개 이상·다음 페이지 있음 포함) |

주소(`?youtube_oauth=`)의 결과 코드는 누구나 써넣을 수 있으므로 화면은 안내 문구로만 쓰고 연결 상태의 근거로 쓰면 안 됩니다.

## 4. 보호 방식

- **1회·10분**: 시작할 때 state 의 SHA-256 을 저장소에 등록하고, 소모에 성공한 한 요청만 계속합니다. 두 함수는 같은 주입 지점(`netlify/lib/youtube/state-store.ts`)에서 저장소를 받으며, 구현이 지킬 계약도 그 파일에 있습니다. 시험은 이 지점에 모의 저장소를 넣고 두 함수를 직접 호출합니다. 거부·실패도 소모합니다.
- **현재 세션 결합**: 시작한 사용자 ID·로그인 세션 번호(`session_id`)·PKCE 값을 AES-256-GCM 으로 암호화해 HttpOnly·Secure·SameSite=Lax 쿠키에 둡니다(로그인 토큰은 넣지 않음). Google 이 보내는 GET 에는 지금 누가 로그인했는지가 없으므로, 교환은 POST 에서만 합니다. Supabase Auth `/auth/v1/user` 로 세션이 살아 있는지 확인하고 세션 번호·사용자·admin 권한을 대조합니다. 토큰 자동 갱신은 세션 번호가 같아 통과합니다.
- **계정 전환**: 서버는 브라우저에 지금 누가 로그인했는지 직접 볼 수 없습니다. 그래서 앱 로그인(`src/auth/signInFresh.ts`)이 새 계정으로 바꾸기 전에 이전 세션을 Supabase 서버에서 폐기하고, 폐기하지 못하면 로그인을 중단합니다. 전환 뒤 이전 토큰이 와도 `ADMIN_SESSION_INVALID` 입니다. 폐기 범위는 기존 로그아웃 버튼과 같아 이전 계정의 다른 기기도 로그아웃됩니다. 이 앱의 로그인·로그아웃을 거치지 않고 세션을 바꾸는 경로를 새로 만들면 같은 폐기를 넣어야 합니다.
- **비노출**: Google 토큰은 함수 메모리에서만 씁니다. 코드는 GET→POST 사이에만 암호화 쿠키(남은 유효시간까지)로 옮기고, 둘 다 DB·응답 본문·로그에 남기지 않습니다. `access_type=online` 으로 갱신 토큰을 요청하지 않습니다.

## 5. 남은 일 (별도 작업)

1. 운영 state 저장소 연결(별도 승인·별도 PR). 새 스키마가 필요하면 그 PR에서 다룹니다. 2차 시도의 DB 초안은 커밋 `bfa97b2` 에 있습니다(이 PR에서는 제거, 운영 미적용)
2. 화면: 연결 버튼(시작 POST), `CONFIRM_REQUIRED` 일 때 콜백 POST 1회 호출, 결과 안내
3. 토큰 암호화 저장·갱신·해제, 그 뒤 채널 통계 읽기. 업로드 권한은 별도 검토
4. 실제 동의 1회로 운영 확인(PKCE 포함)

근거 문서(작업 지시 지정): [웹 서버 OAuth](https://developers.google.com/identity/protocols/oauth2/web-server), [YouTube 인증](https://developers.google.com/youtube/data/guides/authentication).
두 문서와의 대조는 **확인 실패**입니다. 3차 세션(2026-12-24)에서도 `developers.google.com` 이 네트워크 설정에 막혀 열리지 않았습니다. 아래는 코드가 쓰는 값이며, 클라이언트 등록 전에 문서와 대조해야 합니다.

| 대조할 항목 | 코드 값 |
|---|---|
| 동의 주소 | `https://accounts.google.com/o/oauth2/v2/auth` |
| 동의 매개변수 | `client_id` `redirect_uri` `response_type=code` `scope` `state` `code_challenge` `code_challenge_method=S256` `access_type=online` `prompt=select_account consent` |
| 교환 | `POST https://oauth2.googleapis.com/token` — `grant_type=authorization_code` `code` `redirect_uri` `client_id` `client_secret` `code_verifier` |
| 채널 조회 | `GET https://www.googleapis.com/youtube/v3/channels?part=id&mine=true&maxResults=50` |
