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
| 대상 계정 | owner 가 확정한 open_id 와 정확히 같아야 저장(서버 함수와 DB 함수 양쪽에서 비교). 표시 이름 차이로는 거부·철회하지 않는다. 다른 계정이면 받은 권한을 철회하되, 저장된 연결이 쓰는 계정이면 철회하지 않는다 |
| 노출 | 코드·토큰·비밀·공급사 원문 오류를 응답·로그에 남기지 않음(정해진 결과 코드만) |

표시 이름은 고유하지 않고 바뀔 수 있어 화면 표시에만 쓴다.

### 연결할 계정 확인 (최초 1회 · 관리자 2026-12-24 허용)
open_id 는 앱마다 다르고 로그인해야만 알 수 있다. 그래서 확정된 계정이 없을 때의 로그인은 연결이 아니라 **계정 확인**으로 처리한다.
1. owner 가 "계정 확인 로그인" → 이름·open_id 만 읽어 후보로 저장. 토큰은 저장하지 않고, 성공·실패와 관계없이 바로 철회를 요청한다(철회가 확인되지 않으면 후보도 남기지 않고 화면에 알림). 요청하지 않은 권한이 붙어 오면 거부
2. owner 가 화면에서 "이 계정이 맞습니다 (확정)" → 화면에서 본 그 후보만 확정. 자동 확정 없음. 다른 창의 계정 확인이 처리 중이면 끝날 때까지(최대 2분) 확정을 거부하고, 확정 전에 시작한 늦은 콜백은 TikTok 호출 전에 거부한다. 새 계정 확인이 시작되면 이전 후보는 지워지고, 결과를 모르는 다른 확인이 있으면 후보를 남기지 않는다
3. 확정 뒤의 로그인부터 연결(토큰 암호화 저장)이며, 확정된 open_id 와 다르면 저장하지 않는다
확정된 계정은 화면에서 바꿀 수 없다(바꾸려면 별도 승인된 DB 작업).

## 실제 연결 순서 (관리자 승인 후)
1. 마이그레이션 `20261224000100_tiktok_oauth.sql` 적용. `auth.sessions` 를 읽을 수 있는 소유자(postgres)로 적용해야 한다
2. Netlify Functions 환경변수 3개 등록(`.env.example`) 후 배포. 하나라도 없으면 "미연동"이고 TikTok·연결 저장소를 호출하지 않는다
3. TikTok Sandbox 에 위 Redirect URI 와 Target user 등록 → 운영 설정 화면에서 계정 확인 → 확정 → 인증 시작

암호화 키를 바꾸면 저장된 토큰은 쓸 수 없으므로 다시 인증한다.

## 확인 한계
- 공식 문서([Login Kit Web](https://developers.tiktok.com/docs/en/login-kit-web), [Sandbox](https://developers.tiktok.com/docs/en/add-a-sandbox))는 개발 세션에서 직접 열리지 않아 검색 요약으로만 대조했다. 실제 응답 형식은 첫 인증에서 확인해야 한다.
- `video.upload`(초안 전송, 최종 게시는 사용자가 앱에서 동의)는 아래 2단계의 코어만 있고 연결은 별도 작업이다. Direct Post 는 제외한다. 내부 용도 앱이 심사에 맞는지는 TikTok 에 확인해야 한다.

## 2단계: 초안 영상 전송 코어 (미연동)
`netlify/lib/tiktok/draft-upload.ts` 는 소형 MP4 1개를 TikTok 받은편지함에 초안으로 보내는 서버 코어다. **부르는 함수·화면이 없고 모의 시험만 했으며 실제 전송은 0회다.**

- **전제(호출자 몫)**: `video.upload` 동의를 받은 토큰과, 그 **같은 토큰**으로 확인한 open_id 가 확정 계정과 같을 것. 1단계 토큰(`user.info.basic`)은 쓸 수 없다. 환자가 나오지 않는 영상인지는 사람이 확인해 `patientFree` 로 넘긴다(코드는 판별하지 못함)
- **요청**: `FILE_UPLOAD`, 1~10MB, 단일 청크(`video_size`=`chunk_size`=실제 바이트). 업로드 주소는 `https://open-upload.tiktokapis.com/video/` 만 허용하고 리디렉션은 따라가지 않는다. PUT 에는 토큰을 보내지 않는다. 업로드 주소는 권한이 있는 비밀이라 결과에 넣지 않는다
- **영상 검사(요청 전)**: MP4 상자 구조가 파일 끝까지 맞고, 영상 트랙(H.264·H.265·VP8·VP9)의 표본이 `mdat` 안의 데이터를 가리켜야 한다. 아니면 `NOT_MP4`·`NO_VIDEO_TRACK` 으로 막는다. 디코딩은 하지 않아 재생 가능 여부·길이·해상도·프레임은 TikTok 의 검사에 맡긴다. 조각 MP4 와 MOV 는 받지 않는다
- **생성 응답**: 3xx 는 본문에 오류 코드가 있어도 `uncertain` 이다

| `sendDraft` 결과 | 뜻과 다음 행동 |
|---|---|
| `blocked` / `rejected` | 요청 없음 / TikTok 이 생성을 거부함 |
| `not_sent` | 생성됐지만 파일은 보내지 않음 |
| `file_sent` | PUT 201. **파일 전송만 완료**, 초안 도착은 상태 조회로 확인 |
| `uncertain` | 성공 아님. **다시 보내지 않는다.** `publish_id` 가 있으면 상태 조회, 없으면 사람이 앱에서 확인 |

`fetchDraftStatus`(저장된 `publish_id`): `processing` → `in_inbox`(SEND_TO_USER_INBOX, 초안 도착) → `published_by_user`(PUBLISH_COMPLETE, 사용자가 앱에서 게시. 공개 범위는 알 수 없음). `failed` 는 TikTok 이 알린 실패, `unknown` 은 조회를 못 한 것이다.

**남은 일(각각 별도 승인)**: `video.upload` 추가 동의·앱 설정, 토큰 읽기·갱신, `publish_id` 저장과 동시 실행 방지, 서버 연결·화면, 실제 Sandbox 시험.

**공식 문서 대조(2026-12-26)**: `developers.tiktok.com` 이 막혀 원문과 2026-12-16 개정 여부는 **확인 실패**, 검색 요약만 봤다.
- 요약과 일치: [초안 생성](https://developers.tiktok.com/docs/en/content-posting-api-reference-upload-video/) 주소·필드·주소 256자, [전송](https://developers.tiktok.com/docs/en/content-posting-api-media-transfer-guide) 헤더와 201/206, 5MB 미만은 통째로·청크 5~64MB, [상태](https://developers.tiktok.com/docs/en/content-posting-api-reference-get-video-status/) 값의 뜻, 지원 코덱, 오류 코드 `invalid_param`(2차에서 표기를 바로잡음, 이전 표기도 계속 인식)
- 미검증: 실제 업로드 주소의 query 이름, `publish_id` 글자 종류, 실패 사유 목록. 전송 안내의 예시에는 `upload.us.tiktokapis.com` 도 있어, 실제로 그 호스트가 오면 전송 전에 `UPLOAD_URL_REJECTED` 로 멈춘다
