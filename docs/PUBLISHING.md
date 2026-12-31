# 업로드 준비와 이미지 올리기

**상태: 공통 기반은 병합·운영 DB 적용됨(2026-12-31). Instagram·Facebook·Threads 이미지 올리기는 코드 완료, 실제 매체로 시험하지 않음(실제 게시 0건). 영상과 YouTube·TikTok 은 미연동.**

완성된 이미지·영상과 글을 "꾸러미" 하나로 담아 관리자가 확정하고, 매체마다 한 번만 보내기 위한 공통 부분이다.

- 화면: `/publishing`(발행) · 계정 읽기 확인은 `/publishing/connections`
- DB: `supabase/migrations/20261231180000_publish_base.sql` (표 3개, 비공개 버킷 `publish-media`)
- 서버: `netlify/functions/publish-media-check.ts`(파일 확인), `publish-send.ts`(올리기 시작), `publish-send-run.ts`(백그라운드 전송), `netlify/lib/publishing/`의 `mediaInfo.ts`·`mediaStore.ts`·`deliver.ts`·`meta.ts`·`send.ts`

## 1. 흐름

1. **담기**: 단톡방에서 "이대로 확정"하면 완성 이미지가 자동으로 담기고 확정까지 된다. 다른 곳에서 만든 이미지(PNG·JPG·WEBP 10장)나 MP4 영상 1개(50MB)는 발행 화면에서 직접 담는다.
2. **서버 확인**: 실제 바이트에서 형식·크기·길이·SHA-256 을 읽는다. 이미지는 브라우저에서 JPG(너비 1440px 이하)로 다시 그려 촬영 위치 같은 숨은 정보를 지운다. **영상은 원본 그대로라 숨은 정보가 남을 수 있다.**
3. **확정**(admin 이상): 환자 사진·정보가 없음을 확인해야 한다. 확정 뒤에는 고칠 수 없고, 보낸 매체가 없을 때만 확정을 풀 수 있다. 단톡방 초안이 그 뒤 바뀌면 확정·전송이 막힌다.
4. **올리기**(admin 이상): 확정한 이미지에서 매체를 골라 누른다. 운영 설정의 "발행"(`automation.switches.publishing`)이 켜져 있고, 운영 배포이며, 확정본이 매체 조건에 맞을 때만 시작한다. 시작한 뒤에는 브라우저를 닫아도 된다. 제목은 이미지 게시물에 쓰지 않고 게시글만 올린다.

## 2. 전송 상태

| 상태 | 뜻 | 다시 보내기 |
|---|---|---|
| `preparing` | 공개 요청 전. 15분 넘게 멈추면 다음 시도 때 `not_sent` | 불가(정리 뒤 가능) |
| `sending` | 공개 요청을 보냈거나 보내는 중. 15분 넘게 멈추면 `uncertain` | 불가 |
| `published` | 게시물 번호를 받음 | 불가 |
| `not_sent` / `rejected` | 보내지 않은 것이 확실 / 매체가 분명히 거부 | 가능 |
| `uncertain` | 올라갔을 수 있음. **성공도 실패도 아님** | 불가. 매체에서 직접 보고 화면의 "올라가 있음 / 올라가지 않음"으로 정리(`publish_resolve`) |

같은 꾸러미·매체의 살아 있는 기록은 DB 고유 색인으로 1건뿐이라 동시에 눌러도 한 번만 나간다.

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

## 5. 확인하지 못한 것
- **실제 Meta 호출은 한 번도 하지 않았다.** 첫 게시는 관리자 확인 뒤 1곳에서 한다
- Meta 가 Supabase 임시 주소에서 이미지를 가져가는지는 첫 게시 때 확인된다(2026-12-31 확인: 저장소 주소에 robots.txt 차단 규칙이 없고, Meta 수집기 이름의 요청도 막지 않음). 실패하면 공개 전에 `MEDIA_FETCH_FAILED` 로 멈춘다

- Instagram 이미지 조건(JPEG, 8MB, 4:5~1.91:1, 2,200자, 해시태그 30개)과 Threads 500자는 공식 문서의 **검색 요약**과 맞다(원문은 이 환경에서 막혀 있음). Instagram 하루 한도는 문서마다 50건·100건으로 달라 계정이 돌려주는 값을 쓴다. 영상과 YouTube·TikTok 조건은 아직 대조하지 않았다. 위치: `private.publish_issues`
- 50MB 영상을 운영 Netlify 함수가 제한 시간 안에 확인하는지는 실제로 시험하지 않았다
