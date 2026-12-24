# TIKTOK — Sandbox Login Kit 연결 (1단계: 계정 확인)

상태: **코드·모의 시험만 완료, 실제 TikTok 미연동.** 운영 DB 마이그레이션·서버 설정·Redirect URI 등록·실제 인증은 하지 않았다.
이 단계는 `user.info.basic` 으로 지정 계정을 확인하고 토큰을 암호화해 보관하는 것까지다. 업로드·게시·토큰 자동 갱신·연결 해제 화면은 없다.

## 흐름
1. 운영 설정 화면 → `POST /api/tiktok-oauth` (admin 이상 로그인 토큰) → 1회용 state 와 HttpOnly 쿠키 발급 → TikTok 동의 화면
2. TikTok → `GET /api/tiktok-oauth/callback` → state 소비 → 서버에서 코드 교환 → open_id 가 승인 값과 같은지 확인 → 암호화 저장 → `/settings?tiktok=<결과 코드>`

**등록할 Redirect URI(배포 확인 뒤):** `https://white2-ai-marketing.netlify.app/api/tiktok-oauth/callback`

## 보호 장치
| 항목 | 방식 |
|---|---|
| state | 256비트 난수, DB 에는 SHA-256 만, 10분, 1회 소비, 사용자당 최신 1건 |
| 결합 | 시작한 브라우저의 `__Host-` 쿠키 + Supabase 로그인 세션(`auth.sessions`). 콜백·저장 때 관리자 활성·역할·세션을 다시 확인하므로 로그아웃하면 거부 |
| 토큰 | AES-256-GCM(키는 서버 환경변수, 계정·용도를 AAD 로 결합). 표는 `private`, 저장 함수는 service_role 전용, 읽기 함수는 아직 없음 |
| 대상 계정 | 최초 저장부터 open_id 가 `TIKTOK_SANDBOX_TARGET_OPEN_ID` 와 정확히 같아야 저장(서버 함수와 DB 함수 양쪽에서 비교). 다른 계정으로 바꾸려면 이 값을 바꾼다. 표시 이름 차이로는 거부·철회하지 않는다. 다른 계정이면 받은 권한을 철회하되, 저장된 연결이 쓰는 계정이면 철회하지 않는다 |
| 노출 | 코드·토큰·비밀·공급사 원문 오류를 응답·로그에 남기지 않음(정해진 결과 코드만) |

표시 이름은 고유하지 않고 바뀔 수 있어 화면 표시에만 쓴다.

### 승인할 open_id — 관리자 결정 대기
대상 계정이 확인되기 전에는 TikTok 을 호출하지 않는다. `TIKTOK_SANDBOX_TARGET_OPEN_ID` 가 비었거나 `unconfirmed` 같은 임시 값이면
설정 누락과 똑같이 "미연동"이고 시작·콜백이 모두 막힌다. **인증을 돌려 open_id 를 알아내는 절차는 이 코드에 없다.**
open_id 는 앱마다 다르고 보통 인증 응답으로만 알 수 있어, 최초 값을 어떻게 확인할지는 관리자가 따로 정해야 한다. 정해지기 전까지 연결하지 않는다.
서버는 값의 형태(20자 이상 영숫자·`_`·`-`, 숫자 포함)만 검사하므로, 실제로 확인된 값인지는 넣는 사람이 책임진다.

## 실제 연결 순서 (관리자 승인 후)
1. 마이그레이션 `20261224000100_tiktok_oauth.sql` 적용. `auth.sessions` 를 읽을 수 있는 소유자(postgres)로 적용해야 한다
2. 위 관리자 결정으로 확인된 open_id 를 포함해 Netlify Functions 환경변수 4개 등록(`.env.example`) 후 배포. 하나라도 없거나 유효하지 않으면 "미연동"이고 TikTok·연결 저장소를 호출하지 않는다
3. TikTok Sandbox 에 위 Redirect URI 와 Target user 등록 → 운영 설정 화면에서 인증 시작

암호화 키를 바꾸면 저장된 토큰은 쓸 수 없으므로 다시 인증한다.

## 확인 한계
- 공식 문서([Login Kit Web](https://developers.tiktok.com/docs/en/login-kit-web), [Sandbox](https://developers.tiktok.com/docs/en/add-a-sandbox))는 개발 세션에서 직접 열리지 않아 검색 요약으로만 대조했다. 실제 응답 형식은 첫 인증에서 확인해야 한다.
- 후속 `video.upload`(초안 전송, 최종 게시는 사용자가 앱에서 동의)는 별도 작업이다. Direct Post 는 제외한다. 내부 용도 앱이 심사에 맞는지는 TikTok 에 확인해야 한다.
