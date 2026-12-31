# 업로드 준비와 이미지 올리기

**상태: 공통 기반은 병합·운영 DB 적용됨(2026-12-31). Instagram·Facebook·Threads 이미지 올리기는 코드 완료, 실제 매체로 시험하지 않음(실제 게시 0건). Instagram·Facebook 릴스와 공개 확인은 코드 완료(PR 검수 대기, 운영 DB 미적용, 실제 호출 0회). Threads 영상과 YouTube·TikTok 은 미연동.**

완성된 이미지·영상과 글을 "꾸러미" 하나로 담아 관리자가 확정하고, 매체마다 한 번만 보내기 위한 공통 부분이다.

- 화면: `/publishing`(발행) · 계정 읽기 확인은 `/publishing/connections`
- DB: `supabase/migrations/20261231180000_publish_base.sql` (표 3개, 비공개 버킷 `publish-media`), `20261231190000_publish_reels.sql`(매체 번호·공개 확인·매체 승인 열, 새 표 없음)
- 서버: `netlify/functions/publish-media-check.ts`(파일 확인), `publish-send.ts`(올리기 시작), `publish-send-run.ts`(백그라운드 전송), `publish-recheck.ts`(공식 계정 재조회), `netlify/lib/publishing/`의 `mediaInfo.ts`·`mediaStore.ts`·`deliver.ts`·`meta.ts`·`send.ts`

## 1. 흐름

1. **담기**: 단톡방에서 "이대로 확정"하면 완성 이미지가 자동으로 담기고 확정까지 된다. 다른 곳에서 만든 이미지(PNG·JPG·WEBP 10장)나 MP4 영상 1개(50MB)는 발행 화면에서 직접 담는다.
2. **서버 확인**: 실제 바이트에서 형식·크기·길이·SHA-256 을 읽는다. 이미지는 브라우저에서 JPG(너비 1440px 이하)로 다시 그려 촬영 위치 같은 숨은 정보를 지운다. **영상은 원본 그대로라 숨은 정보가 남을 수 있다.**
3. **확정**(admin 이상): 환자 사진·정보가 없음을 확인해야 한다. 확정 뒤에는 고칠 수 없고, 보낸 매체가 없을 때만 확정을 풀 수 있다. 단톡방 초안이 그 뒤 바뀌면 확정·전송이 막힌다.
4. **올리기**(admin 이상): 확정한 이미지에서 매체를 골라 누른다. 운영 설정의 "발행"(`automation.switches.publishing`)이 켜져 있고, 운영 배포이며, 확정본이 매체 조건에 맞을 때만 시작한다. 시작한 뒤에는 브라우저를 닫아도 된다. 제목은 이미지·릴스에 쓰지 않고 게시글만 올린다.
5. **한 번에**: 스위치가 켜져 있으면 확정할 때 매체를 함께 고를 수 있다. 고른 매체는 확정본에 묶인 승인(`approved_channels`)으로 남고 바로 올라가며, 그 매체는 다시 시도할 때 또 묻지 않는다. 화면에서 본 뒤 내용이 바뀌었으면 거부하고, 확정을 풀면 승인도 사라진다.

## 2. 전송 상태

| 상태 | 뜻 | 다시 보내기 |
|---|---|---|
| `preparing` | 공개 요청 전. 15분 넘게 멈추면 다음 시도 때 `not_sent` | 불가(정리 뒤 가능) |
| `sending` | 공개 요청을 보냈거나 보내는 중. 15분 넘게 멈추면 `uncertain` | 불가 |
| `published` | 게시물 번호를 받음 | 불가 |
| `not_sent` / `rejected` | 보내지 않은 것이 확실 / 매체가 분명히 거부 | 가능 |
| `uncertain` | 올라갔을 수 있음. **성공도 실패도 아님** | 불가. 다시 읽어 확인하고, 화면의 "올라가 있음 / 올라가지 않음"으로 정리(`publish_resolve`, 아래 조건) |


같은 꾸러미·매체의 살아 있는 기록은 DB 고유 색인으로 1건뿐이라 동시에 눌러도 한 번만 나간다.

### 공개 확인(`public_state`)

게시물 번호를 받은 것과 공식 계정에서 보이는 것을 구분한다. 올린 직후 한 번, 그 뒤에는 "매체에서 다시 확인"을 누를 때 읽는다(읽기 전용).

| 값 | 뜻 |
|---|---|
| `public` | 공식 계정의 게시물로 읽힘. 결과 모름이었다면 `published` 로 정리 |
| `processing` | 매체가 아직 처리 중 |
| `not_public` | 매체가 실패·만료를 분명히 알려 줌, 또는 전에 올라간 게시물을 찾을 수 없음(지워졌거나 권한 문제) |
| `unknown` | 읽지 못했거나 게시물 번호를 몰라 공개 여부를 확인하지 못함 |

- 공개 요청 **직전에** 매체 쪽 번호(`provider_ref`: 컨테이너·영상 번호)를 남겨, 답을 못 받아도 같은 번호로 결과를 다시 읽는다. Facebook 이미지 게시물은 미리 받는 번호가 없어 사람이 확인한다
- **"올라가지 않음"(재전송 허용)은 매체가 실패를 분명히 알려 준 뒤에만 된다**: 매체 번호가 있는 전송은 `public_state = not_public` 이어야 하고, 읽지 못함·처리 중은 시간이 지나도 근거가 되지 않는다. 화면과 DB(행 잠금 안에서 판정)가 같은 기준이다. Instagram·Threads 는 컨테이너가 24시간 뒤 `EXPIRED` 가 되므로 그때 풀린다. **Facebook 릴스는 오류가 최종이라는 공식 근거를 찾지 못해, 공개 요청 뒤에는 같은 꾸러미의 재전송이 풀리지 않는다**(게시됨이 확인되면 정리되고, 꼭 필요하면 사람이 페이지를 확인한 뒤 새로 담는다). 매체 번호가 없는 Facebook 이미지만 사람이 확인해 정리한다
- 릴스의 공개 요청에 매체가 거부 응답을 줘도 상태가 `ERROR`·`EXPIRED` 가 아니면 결과 모름이다(`FINISHED` 는 공개 준비 완료일 뿐이다). Instagram·Threads **이미지**는 #111 대로 거부 응답 뒤 상태가 `PUBLISHED` 가 아니면 재전송할 수 있다
- 상태 응답의 번호가 요청한 번호와 다르면 쓰지 않는다
- 재조회에 실패해도 앞서 확인한 상태(처리 중 등)를 지우지 않는다. 재조회만으로 재전송이 풀리는 경우는 없다
- Instagram·Threads 컨테이너는 게시물 번호를 알려주지 않는다. 답을 못 받았는데 컨테이너가 `PUBLISHED` 면 **올라간 사실만** 기록한다(`container:번호`, 공개 확인·주소 없음). 글이나 시각이 비슷한 게시물을 찾아 짐작하지 않는다

### 확정 번호(`confirm_id`)

확정할 때마다 새 번호가 나오고, 올리기 요청은 화면에서 본 번호를 함께 보낸다. 그사이 다른 사람이 확정을 풀고 다시 확정했으면(내용이 같아도) `CHANGED` 로 거부한다. 다시 묻지 않고 보내는 요청(`approved`)은 확정할 때 승인한 매체인지도 DB 가 확인한다. 승인하지 않은 매체는 화면에서 한 번 더 묻고 보낼 수 있다.

## 3. 매체를 붙이는 방법

`deliver.ts` 의 `Adapter` 를 구현하고 `send.ts` 의 매체 목록에 더한다. 화면은 `publishService.ts` 의 `SENDABLE`.

- `prepare`: 공개되지 않는 준비만 한다(임시 주소 만들기, 매체에 파일 전달). 여기서 실패하면 `not_sent`
- `publish`: 되돌릴 수 없는 공개 요청. 분명한 거부일 때만 `Rejected(코드)` 를 던진다. 시간 초과 등 나머지는 `uncertain`
- 매체가 가져갈 주소는 `mediaUrl()`(기본 1시간). 주소를 아는 사람은 그동안 볼 수 있으므로 저장·기록하지 않는다
- 영상 처리는 몇 분 걸릴 수 있어 background 함수가 필요하다. 15분 정리 시간 안에 끝나야 한다

## 4. Instagram·Facebook·Threads 이미지(`meta.ts`)

| 매체 | 공개 전 준비 | 공개 요청 |
|---|---|---|
| Instagram | 계정 확인 → `content_publishing_limit` 로 게시 권한·한도 확인 → `media` 컨테이너(여러 장이면 낱장 뒤 `CAROUSEL`) → `status_code` 가 `FINISHED` 될 때까지 최대 5분 | `media_publish` 1회 |
| Threads | 같은 방식. `threads_publishing_limit`, `threads`, `status` | `threads_publish` 1회 |
| Facebook | 페이지 확인 → `photos` 에 `published=false` 로 올림 | `feed` + `attached_media` 1회 |

- 공개 요청의 답이 없거나 오류여도 다시 보내지 않는다. Instagram·Threads 는 컨테이너 상태를 읽어 `PUBLISHED` 면 올라간 것으로 기록하고(게시물 주소는 없음), 판단할 수 없으면 `uncertain`
- 토큰은 기존 환경변수 3개를 그대로 쓴다(`SNS_CONNECTIONS.md`). Instagram·Threads 의 게시 권한은 "계정 연결 확인" 화면에서 게시 없이 확인할 수 있다. Facebook 은 미리 확인하는 조회를 찾지 못해 첫 사진을 비공개로 올릴 때 드러난다
- Facebook 준비 도중 멈추면 공개되지 않은 사진이 페이지에 남을 수 있다
- 올라간 게시물을 지우거나 고치는 기능은 없다. 매체에서 직접 한다

## 5. Instagram·Facebook 릴스(`meta.ts`)

| 매체 | 공개 전 준비 | 공개 요청 |
|---|---|---|
| Instagram | `media` 컨테이너(`media_type=REELS`, `video_url`, `share_to_feed=true`) → `FINISHED` 대기 | `media_publish` 1회 |
| Facebook | `video_reels` `upload_phase=start` → `rupload.facebook.com/video-upload` 에 `file_url` 전달 → 업로드 완료 대기 | `video_reels` `upload_phase=finish`, `video_state=PUBLISHED` 1회 → `publish_status=published` 까지 상태만 읽음(최대 4분). 확인되지 않으면 거부·오류·대기 표시가 있어도 결과 모름 |

- 규격 검사(DB): Instagram 3초~15분·너비 1920 이하, Facebook 3~90초·세로 9:16·540x960 이상. 프레임 수·음원 규격·비트레이트는 검사하지 않는다
- 표지(썸네일) 지정, 음원 검수는 없다

- Facebook 영상의 주인(`from`)은 상태와 따로 읽는다. 없으면 올라간 사실만 기록하고 공개 확인은 하지 않으며, 다른 계정이면 결과 모름이다. 게시됨과 오류가 함께 오면 게시됨으로 보지 않는다

## 6. 다음 단계(작업 735e70a3 후속)
1. **교체본 정리**: 같은 캠페인의 새 판이 `public` 으로 확인된 뒤에만 이전 판을 정리. 공식 문서의 검색 요약상 Instagram 은 `DELETE /{media-id}`(새 권한 `instagram_manage_contents`)뿐이라 **되돌릴 수 없다**. Facebook 은 게시물의 `is_published` 수정이 있으나 게시된 글을 숨기는 데 쓸 수 있는지 확인되지 않았다. 권한 추가와 영구 삭제는 관리자 경계이므로 이번에는 넣지 않았다
2. **실제 영상·이미지·음원 제작 연결**: ComfyUI 는 관리자 PC 에 있어 서버에서 부를 수 없다. PC 실행기 또는 공급사(비용 한도) 선택이 필요
3. **실제 파일 교차 검수**: 파일 해시에 묶인 검수 기록(제작한 AI 와 다른 AI 가 장면·음원을 직접 봄)과, 통과해야 확정할 수 있는 조건
4. **지시문 승인 범위 재사용**: 작업별 실행 계약(목적·매체·건수·예산·기한)을 기록하고 그 안에서는 사람이 누르지 않아도 진행. 지금은 관리자가 확정하며 고른 매체까지만 기록한다

## 7. 확인하지 못한 것
- **실제 Meta 호출은 한 번도 하지 않았다.** 첫 게시는 관리자 확인 뒤 1곳에서 한다
- Meta 가 Supabase 임시 주소에서 이미지를 가져가는지는 첫 게시 때 확인된다(2026-12-31 확인: 저장소 주소에 robots.txt 차단 규칙이 없고, Meta 수집기 이름의 요청도 막지 않음). 실패하면 공개 전에 `MEDIA_FETCH_FAILED` 로 멈춘다

- Instagram 이미지 조건(JPEG, 8MB, 4:5~1.91:1, 2,200자, 해시태그 30개)과 Threads 500자는 공식 문서의 **검색 요약**과 맞다(원문은 이 환경에서 막혀 있음). Instagram 하루 한도는 문서마다 50건·100건으로 달라 계정이 돌려주는 값을 쓴다. 릴스 조건·요청 순서도 2026-12-31 공식 문서의 검색 요약으로만 대조했다(원문 차단). `publish_status` 값과 Facebook 영상 상태 응답의 실제 모양은 첫 게시 때 확인해야 한다. YouTube·TikTok 조건은 아직 대조하지 않았다. 위치: `private.publish_issues`
- 50MB 영상을 운영 Netlify 함수가 제한 시간 안에 확인하는지는 실제로 시험하지 않았다
