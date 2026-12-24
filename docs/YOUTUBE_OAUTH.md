# YouTube 공식 채널 OAuth (읽기 전용) — 연결 코어

**상태: 미연동.** 서버 코어와 모의 시험만 있습니다. 실제 Google 호출·동의·채널 확인은 한 번도 하지 않았습니다.
state 1회 사용 저장소가 아직 없어 배포해도 시작·콜백이 모두 거부됩니다(`STATE_STORE_NOT_CONFIGURED`).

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

`VITE_` 접두사 금지. 기존 `SUPABASE_URL`·`SUPABASE_ANON_KEY` 는 관리자 확인에 그대로 씁니다. 기존 API 키·다른 채널 설정은 쓰지 않습니다.

## 3. 계약

**시작** `POST /api/youtube-oauth/start` — `Authorization: Bearer <관리자 로그인 토큰>`, admin 이상
- 성공 200 `{ ok: true, authorize_url }` + 쿠키. 화면은 `authorize_url` 로 이동만 합니다.
- 실패 `{ ok: false, error }`: 401 `unauthorized` · 403 `forbidden` · 502 `upstream_unreachable` · 503 `NOT_CONFIGURED`/`STATE_STORE_NOT_CONFIGURED` · 409 `WRONG_HOST`(운영 주소가 아님)/`SESSION_TOO_LARGE`

**콜백** `GET /api/youtube-oauth/callback` — Google 이 돌려보내는 주소. 항상 쿠키를 지우고 `/?youtube_oauth=<결과 코드>` 로 303 이동(주소창에 코드가 남지 않음)

| 결과 코드 | 뜻 |
|---|---|
| `CHANNEL_VERIFIED_NOT_CONNECTED` | 공식 채널 계정임을 확인. **토큰은 버렸으므로 연동된 것이 아님** |
| `NOT_CONFIGURED` / `STATE_STORE_NOT_CONFIGURED` / `STATE_STORE_UNREACHABLE` | 설정·저장소 없음 또는 오류 |
| `STATE_INVALID` / `STATE_EXPIRED` / `STATE_ALREADY_USED` | 위조·다른 브라우저 / 10분 초과 / 재사용 |
| `ADMIN_SESSION_INVALID` / `ADMIN_CHECK_UNREACHABLE` | 시작한 관리자의 세션·권한이 유효하지 않음 / 확인 불가 |
| `CONSENT_DENIED` / `CODE_INVALID` / `TOKEN_EXCHANGE_FAILED` / `SCOPE_MISMATCH` | 동의 거부·교환 실패·권한 불일치 |
| `CHANNEL_LOOKUP_FAILED` / `CHANNEL_NOT_APPROVED` | 조회 실패 / 공식 채널이 아님(0개·2개 이상 포함) |

이 주소의 결과 코드는 누구나 써넣을 수 있으므로 화면은 안내 문구로만 쓰고 연결 상태의 근거로 쓰면 안 됩니다.

## 4. 보호 방식

- **1회·10분**: 콜백은 검증 직후 state 의 SHA-256 을 저장소에 원자적으로 등록하고, 처음일 때만 계속합니다. 거부·실패도 소모합니다.
- **관리자 세션 결합**: 시작한 관리자의 로그인 토큰·사용자 ID·PKCE 값을 AES-256-GCM 으로 암호화해 HttpOnly·Secure·SameSite=Lax 쿠키에 넣고 state 와 묶습니다. 콜백에서 같은 사용자·활성·admin 이상인지 다시 확인합니다.
- **비노출**: 코드·Google 토큰은 함수 메모리에서만 쓰고 저장·응답·로그에 남기지 않습니다. `access_type=online` 으로 갱신 토큰을 요청하지 않습니다.

## 5. 남은 일 (별도 작업)

1. state 저장소: `StateStore.claimOnce(해시, 만료)` 를 구현하는 DB 테이블·함수(기본 키 충돌로 1회 보장). 운영 DB 적용은 관리자 승인 필요
2. 화면의 연결 버튼과 결과 안내
3. 토큰 암호화 저장·갱신·해제, 그 뒤 채널 통계 읽기. 업로드 권한은 별도 검토
4. 실제 동의 1회로 운영 확인(PKCE 포함)

근거 문서(작업 지시 지정): [웹 서버 OAuth](https://developers.google.com/identity/protocols/oauth2/web-server), [YouTube 인증](https://developers.google.com/youtube/data/guides/authentication).
작성 세션에서는 네트워크 제한으로 두 문서를 열지 못했습니다(**확인 실패**). 엔드포인트·매개변수는 실제 연결 전에 대조하십시오.
