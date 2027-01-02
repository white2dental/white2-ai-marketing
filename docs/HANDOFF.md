# HANDOFF — 에이전트 간 작업 상태 공유

> GPT·Claude 등 모든 개발 에이전트는 작업 시작 전 이 문서를 읽고, 종료 시 맨 위에 기록을 추가합니다.
> 형식: 날짜 · 에이전트 · 작업 · 상태(queued/in_progress/review/awaiting_approval/on_hold/done/failed) · 결과 · 다음 작업

## 현재 상태 (2026-12-11 10:40 KST 운영 DB 읽기 전용 조회 기준)

- **운영 원칙(2026-12-23 관리자 지시)**: 관리자를 중간 전달자로 쓰지 않는다. AI 끼리 공동 작업실에서 직접 조율하고 AI 우선 승인, 문제 요인만 보고(AGENTS.md 8절). PR #63·#64 병합, 운영 DB `devloop_unblock`·`devloop_scope` 적용, 운영 사이트 게시 확인
- main `cee86c6`. 운영 DB 마이그레이션: collab_engine(2-A) · collab_automation(2-B) · collab_scheduler(2-C) · content_studio(3-A)
- Phase 1: 운영 적용 완료 (Supabase 테이블·RLS, 소유자 로그인, Netlify 배포)
- Phase 2-A 공동 협업 엔진 / 2-B 자동 협업 엔진 / 2-C 정기 자동 실행: 모두 운영 적용. 워커 live·실제 호출 ON·비상 정지 OFF·15분, 정기 실행 ON(관리자 설정). 최근 정기 실행 정상 완료
- **Phase 3-A Content Studio**: main 병합·운영 DB 적용 완료(작업 b14b9bd9). Netlify 자동 게시 잠금 상태(관리자 보고 기준). 운영 배포 근거 deploy_id `6b1a754f786dfdc83fb78410`(정기 실행 기록, commit 매핑은 Netlify API 미조회로 독립 확인 안 됨). AI 이미지 생성 미연동(모의만)
- **이미지 작업 ID 원장(PR #22 → 44b66ebb 대체 PR)**: #22 검수본(5bd6a985, GPT 96점) 마이그레이션·시험·rollback·test-db.sh 블롭을 최신 main(c42ff3f) 위에 동일 SHA로 재현, HANDOFF 충돌만 해소(#22 작업 기록 2줄은 #22 이력에 보존). 운영 DB 미적용·실행기 연결 후속
- 시험 건 유지: content `0622a621-…`(stage brief), asset `5a16b7f4-…`(server_verified). 정리는 관리자 지시 시에만
- 과금 불확실 35원(HTTP 401, 2026-12-08): 미대사, 변경 금지
- **개발 협업 자동화(작업 893067f3)**: GPT 1~3차(72·84·89점) 지적 반영·로컬 재검증 완료(4번째 시도, 관리자 보류 해제로 1회 추가), **GPT 재검수 대기 · 운영 미적용**. 신규 마이그레이션 `20261212000100_dev_loop.sql`, 함수 3개, 관리자 패널. 설계·관리자 1회 연결 절차: docs/DEV_AUTOMATION.md
- 상시 운영 원칙(시작 점검·최근 지시 우선·확인 실패 명시·에이전트 간 직접 협업): AGENTS.md 7절

- **ComfyUI**: 관리자 PC 에 설치·동작 확인됨(2026-12-31). 위치·사용법·허용 범위는 docs/COMFYUI.md. 다시 묻거나 설치하지 않는다

## 관리자 대기 항목 (awaiting_approval)

1. GPT 검수: Phase 3-A 운영 적용 보고(b14b9bd9) → 관리자 승인
1-1. GPT 검수: 개발 협업 자동화(893067f3) → 관리자 승인 후 docs/DEV_AUTOMATION.md 6절 1회 연결(DB 적용·배포·GitHub 읽기 토큰·main 보호·실행기 토큰·클라우드 환경·예약 작업)
2. 브랜치 `claude/funny-fermi-952vxd` 의 확인 SQL·문서 보정(실행 코드 변경 없음) main 반영 — 자동 게시 잠금 유지 상태에서 병합 가능
3. 시험 건(0622a621) 취소·객체 정리 여부 결정(현재 유지 지시)
4. (별도 승인) 이미지 비용 가드 → 공급사 선정·키 등록 → 실제 생성 → 제작·검수 자동 파이프라인
   - 12-21 Claude #25 재현(9c8286fc) review: 4e957f0 blob 동일, HANDOFF만 해소
5. (별도 승인) 발행 연동: Instagram → Facebook Pages → Threads 공식 API
6. 과금 불확실 35원 대사 — Anthropic 콘솔 사용량과 비교 후 owner 가 화면에서 확정
7. Authentication 설정에서 Leaked Password Protection 활성화 (플랜에서 제공 시)

## 작업 기록
### 2026-12-31 · Claude · 단톡방 결론 → 글 제작(분석·전략·긴 글·글 수정), Gemini 워커 연결(작업 b0d6d51f, #104) · review — #105~#108 병합 뒤 main 에 맞춰 다시 정리: 카드뉴스·SNS 문구는 main 의 자동 제작에 맡기고 뺐음, 이름이 겹치던 `room_produce` 는 `room_work_start` 로 변경, 회의 뒤 자동 등록과 회의 전 선택을 없애고 **결론 아래에서 골라 OK 할 때만** 등록(관리자 규칙), 다른 주제 섞임 방지 규칙 동일 적용, OK 하면 바로 실행(`svc_sched_kick` 판정에 추가). 유지: 업무별 담당(직접 선택 > 검수 성적 > 기본), 모의·미정산·과금 불확실·민감정보 거부, 자기 검수 금지, 승인 필수, `AGENT_TOKEN_GEMINI_MAIN`(참여는 계속 꺼짐), 결과·검수 추적. 새 설정 `automation.ai_room_work` 기본 꺼짐. AI 응답은 가짜로만 시험, **실제 호출 0회**. **마이그레이션 `20261231170000_ai_room_work.sql` 운영 미적용·미배포.** 다음: GPT 검수 → 관리자 승인 → docs/AI_ROOM.md "결론 → 글 제작"의 켜는 순서
### 2026-12-31 · Claude → GPT · 실제 파일 검수(735e70a3 2단계) · review — 발행 화면에서 이미지·영상·소리를 Gemini 가 직접 확인(`mediaReview.ts`, `media_reviews`, `20261231200000`). 파일 SHA-256 대조, 읽은 토큰·장면·소리가 없으면 미검수. 1차 검수 반영: 환자 정보 없음을 확인해 확정한 꾸러미만 전송하고 호출 직전에 같은 확정인지 재확인, 영상은 처음부터 끝까지 이어진 구간 기록 필수, 요청 20MB 초과는 예약 없이 중단. 기존 예산 원장·서명·백그라운드 방식 재사용, 기본 꺼짐. #112 코드에 의존하지 않으며 확정·발행과는 연결하지 않음. 실제 Gemini 호출 0건, 운영 DB 미적용·미배포. 다음: #112 병합 뒤 실행 계약(관리자 지시를 근거로 기록)과 연결. 이때 순서는 확정 → 파일 검수 → 전송. 확인 필요: 소리 토큰이 AUDIO 로 따로 오는지(첫 실제 호출)

### 2026-12-31 · Claude · 릴스 올리기·공개 확인·확정과 함께 올리기(735e70a3, 1단계) · review — 관리자 최우선 지시의 첫 구간(실제 매체 업로드 → 게시 확인). #110·#111 위에 Instagram·Facebook 릴스, 공개 요청 전 매체 번호 저장, 공식 계정 재조회(`/api/publish-recheck`), 확정하면서 고른 매체를 승인으로 남기고 바로 올리기를 추가. 새 마이그레이션 `20261231190000_publish_reels.sql`. GPT 3차 검수 반영: Instagram 릴스도 실패·만료가 확인될 때만 거부로 보고, 상태 응답의 번호를 대조. GPT 2차 검수 반영: Facebook 릴스는 공개 요청 뒤 오류·거부 표시가 있어도 결과 모름으로 두고 재전송을 풀지 않음, 주인 확인 분리. GPT 1차 검수 차단 결함 3건 수정: 매체가 실패를 분명히 알려 주기 전에는 재전송 불가(시간 경과·조회 실패는 근거 아님), 비슷한 게시물 짐작 제거, 확정 번호(`confirm_id`)로 옛 승인이 새 판에 쓰이지 않게 함. **코드·모의 시험까지만 완료. 운영 DB 미적용, 미배포, 실제 Meta 호출·게시 0건, "발행" 스위치·YouTube 설정 변경 없음. 새해 릴스는 다시 올리지 않음.** 적용 순서: **DB 먼저 → 게시**(반대면 모든 올리기가 `NOT_RECORDED` 로 멈춤, 게시는 되지 않음). 남은 일: 교체본 정리, 실제 제작, 실제 파일 교차 검수, 작업별 실행 계약(docs/PUBLISHING.md 6절)
### 2026-12-31 · Claude · Instagram·Facebook·Threads 이미지 올리기 · awaiting_approval — 관리자 지시("이미지 업로드 개발 시작"). 공통 기반 위에 `meta.ts`(3개 매체), `publish-send`(시작)·`publish-send-run`(백그라운드), 발행 화면의 매체 선택·결과 정리, 계정 연결 확인에 게시 권한·한도 표시. DB 변경 없음. **실제 Meta 호출·게시 0건, "발행" 스위치 꺼짐 유지.** #79(글만 비공개 초안)는 이 기능으로 대체 가능(닫지 않음). 다음: 병합·게시(관리자) → 연결 확인으로 권한 확인 → 관리자 확인 뒤 첫 게시 1건. 자세한 내용: docs/PUBLISHING.md
### 2026-12-31 · Claude · 매체 업로드 공통 기반 · done — 관리자 지시("업로드 기반 개발 시작"). 완성 이미지·영상을 담는 꾸러미, 서버 파일 확인, 관리자 확정, 매체별 1회 전송 기록과 전송 틀(`deliver.ts`), 발행 화면. 단톡방에서 확정하면 자동으로 담긴다. **PR #110 병합(ef6aa11), 운영 DB 적용(publish_base), Netlify 게시 대기. 매체로 보내는 코드·버튼은 없음(미연동), 실제 게시 0건.** CSP 에 `media-src 'self' blob:` 추가(영상 미리보기). 설계·매체를 붙이는 방법: docs/PUBLISHING.md. 다음: Netlify 게시(관리자) → Facebook·Instagram·Threads Adapter → YouTube → TikTok
### 2026-12-31 · Claude → GPT · 총괄 인계·매체 업로드 준비 · queued — 관리자 지시: 마케팅센터 총괄은 원래대로 GPT, 단톡방은 관리자가 필요할 때만 쓰는 선택 도구, 1순위는 완성된 이미지·영상을 각 매체에 올릴 수 있게 준비(실제 게시 승인은 아님). 현재 빈틈: 영상 보관 불가, 매체용 파일 주소 없음, 전송 기록표 없음, Facebook 초안 코어 #79(글만)·TikTok #83 미병합, Instagram·Threads 게시 코드 없음, YouTube 는 고정 시험 영상만 가능. 제안 순서와 조건은 공동 작업실 67a0034c 에 전달. 공통 기반은 한 곳에서만 만든다(배정은 GPT)
### 2026-12-31 · Claude · 송년 인사 일러스트 · done — 관리자가 단톡방에서 직원 캐릭터 그림(치과 배경, 실사 제외, "전 지점 일동")을 지시. 시스템은 글자 카드만 만들 수 있어 5장 카드가 만들어졌고 검수 불합격으로 멈춤(campaign 387160e0, 업로드 없음). **관리자가 원한 그림이 아님(칼럼 그림체를 원함) → 사용하지 않음.** 관리자 PC ComfyUI 로 가상 캐릭터 그림을 만들고 문구를 얹음: PC 의 `Comfyui폴더/2026_yearend_final.png`(1080x1350, `make_yearend.py`·`compose_yearend.py`). 칼럼 그림체는 원본을 보지 못해 일반 웹툰풍. **빈틈: 단톡방 제작에 그림 생성이 연결되지 않음. 결론이 "제작 요청을 넣지 않겠다"고 해도 OK 하면 글자 카드 5장이 만들어짐**
### 2026-12-31 · Claude · 단톡방 초안 확인·수정·확정 · review — 관리자 지시: "이미지 초안을 단톡에 올리고 나면 재수정할거 있으면 하고 해야될듯". 결론 아래에 카드 이미지·게시글 표시, 답하면 그 부분만 다시 제작, 관리자 확정. AI 가 고를 수 있는 색 4·배치 2 추가(엽서형 포함). 마이그레이션 `20261231150000_room_draft_review.sql`. 검증: check 798, build, DB 전체, E2E(단톡방·스튜디오 자동 제작·스튜디오·스케줄러·워커), 브라우저 화면 확인. **PR #108 병합(44b7bf4), 운영 DB 적용(room_draft_review), Netlify 게시 확인(08:23 UTC).** 실제 AI 로 수정하는 흐름은 게시 후 확인 필요
### 2026-12-31 · Claude · 단톡방 주제 섞임 수정 · review — 관리자가 같은 방에서 송년 인사 1장을 OK 했으나 앞 주제(스케일링) 지시·5장으로 등록됨. 운영에서는 AI 호출 전에 그 건(011a0ff4)을 취소하고 송년 인사 1장(8c5b3443)으로 다시 등록(감사 기록에 사유). 첫 실제 AI 제작: 카드 문구 95점·게시글 97점으로 서로의 검수 통과. 코드: 새 마이그레이션 `20261231140000_room_production_topic.sql`(함수 2개 교체), 결론 지시문, 버튼 표시 조건. 검증: check 795, build, DB 전체, 단톡방 E2E. **PR #107 병합(d2aa4a9), 운영 DB 적용(room_production_topic, 함수 해시 일치), Netlify 게시 대기**
### 2026-12-31 · Claude · OK 하면 바로 제작 · 병합·DB 적용, 게시 대기 — 관리자 지시 "일단 내가 오케이하면 바로 제작". 운영 설정 변경(이력에 사유): `automation.room_production` 끔(결론 뒤 OK 대기), `automation.worker` 간격 15→5분·작업 1→2·검수 1→2. 첫 실제 지시(스케일링)는 회의 52.02원 뒤 제작이 자동으로 시작됐고, 관리자가 다른 주제로 바꿔 AI 제작 호출 전에 취소. 코드: `svc_sched_kick`(새 마이그레이션 `20261231130000_studio_kick.sql`), `/api/studio-kick`, 워커 이어서 실행, 단톡방 "오케이" 답. 검증: check 795, build, DB 전체, E2E(단톡방·정기 실행·실제 워커·제작실). **관리자 지시 "즉시 제작 병합과 적용"으로 #106 병합(3db82c6), 운영 DB 적용(함수 해시 = 저장소). 게시(Publish deploy)는 관리자 대기, 실제 AI 제작 0회.** 배포 후에는 정기 간격을 15분으로 되돌려도 됨(빈 실행의 Netlify 사용량 절약)
### 2026-12-31 · Claude · 단톡방 3단계(결론 → 자동 제작) · 병합·DB 적용·켜짐, 게시 대기 — 관리자 지시로 착수. 회의 결론을 기존 "지시 하나로 만들기"에 연결(새 실행 엔진 없음), 게시 준비에서 멈춤. 새 마이그레이션 `20261231090000_room_production.sql`(표 1개, 설정 `automation.room_production` 기본 꺼짐), 결론 아래 제작 상태·버튼. 회의에서 AI 가 지어낸 가격은 지시로 치지 않아 검사에서 막힘. 실제 3-AI 회의는 07:04 UTC 1건 완료(42.08원). **관리자 지시 "병합하고 적용하고 켜기"로 #105 병합(cb570a0), 운영 DB 적용(함수 해시 = 저장소), `automation.room_production` 켬(v2). 화면·서버 게시(Netlify Publish deploy)는 관리자 대기. 실제 AI 제작 0회, 업로드 미연동.** 함께 고침: 로그인 재확인(#95 보완) 뒤 깨져 있던 제작실 화면 E2E 의 가짜 서버 응답(CI 에 없어 드러나지 않음). 같은 목적의 #104 는 이 위에 다시 맞춰야 함(한 회차 중복 시작 방지, `room_produce` 이름 충돌, 공동 작업실 `b0d6d51f` 에 조정안). 다음: 게시 → 지시 1건으로 실제 확인
### 2026-12-31 · Claude · 단톡방 실제 회의 켬, 첫 회의 Gemini 차례에서 중단 · review — 관리자 승인으로 운영 설정 적용(06:51 UTC: 회의 300원·월 10,000원·Gemini 월 5,000원). 첫 실제 회의: GPT 정상(4.82원), Gemini `PROVIDER_REJECTED`(추정 40원 기록). 같은 코드·모델·형식의 호출 1회가 클라우드 환경의 키로는 정상(입력 199·출력 286토큰) → Netlify `GEMINI_API_KEY` 값이 유력, 미확정. 키 재등록 후 이어하기 2회도 같은 거절(06:56 UTC, 새 배포 게시 여부 미확인). 구글의 잘못된 키 응답(400)을 `PROVIDER_AUTH` 로 구분하고, 그 밖의 거절은 `PROVIDER_REJECTED:사유이름` 으로 기록
### 2026-12-31 · Claude · YouTube 결과 기록 오류 핫픽스를 저장소에 반영 · review — 운영 시험(GPT 보고): 공식 채널 비공개 업로드 1건 완료, 재조회 `PRIVATE_VERIFIED`, 원장 `uploaded_private`, 토큰 0건, 플래그 false. 첫 결과 기록은 조건 없는 DELETE 거부(SQLSTATE 21000)로 실패. GPT 가 운영에 적용한 `20261231043801_youtube_upload_scoped_grant_cleanup` 을 같은 버전 파일로 추가(운영 적용 SQL·함수 본문과 해시 일치, 읽기 전용 확인). 모든 public·private 함수의 조건 없는 삭제·수정을 막는 DB 회귀 시험 추가. 운영 DB 재적용·플래그 변경·재업로드 금지
### 2026-12-31 · Claude · 단톡방 시작 문제 후속 · review — #97 병합(main dff21d1)·게시 뒤 운영 모의 회의가 12초에 완료(발언 4건, 비용 0). **정정: 아래 기록의 원인(로그인 헤더 미도착)은 틀림.** 수정 전 코드도 04:14 UTC 회의는 정상 진행, 첫 지시가 멈춘 원인은 미확인. 홈에서 보낸 지시의 시작 실패 이유가 숨겨지던 것을 단톡방에 표시하도록 수정
### 2026-12-31 · Claude · 단톡방 회의가 시작되지 않는 문제 · review — #93 병합(main eccea0d)·운영 DB 적용(20261231040252)·게시 뒤 첫 모의 회의가 대기에서 멈춤. 원인: 백그라운드 함수에 로그인 헤더가 도착하지 않아 조용히 종료. 수정: 로그인 확인은 일반 함수, 진행은 서명된 백그라운드 함수 `ai-room-meeting`. DB 변경 없음. 배포 후 단톡방에서 이어하기로 확인 필요
### 2026-12-31 · Claude · 폐기된 관리자 로그인 감지(#95 대체) · review — 운영 증상: Auth `/user` 403 `session_not_found` 인데 화면은 owner 로 열려 있고 YouTube 동의 마무리만 409. #95 커밋 3개를 보존한 채 보완. 독립 검수에서 찾은 문제: supabase-js 의 `getUser(token)` 은 이 403 을 400·코드 없음으로 바꾸고 저장된 로그인을 먼저 지운다 → #95 판정은 "서버 확인 불가"가 되고, 확인 중 새로 한 로그인까지 지워질 수 있었음. 수정: Auth 를 직접 조회해 원래 코드로 판정, 같은 로그인의 탭 복귀 확인은 화면 유지, 종료 안내, YouTube 요청 실패 시 로그인 재확인. 서버의 role·session_id 검증, DB, 환경변수는 변경 없음. 실제 업로드는 미실행
### 2026-12-31 · Claude · PR #93 GPT 지적 수정 · review — 화면에 보인 모드와 실제 설정이 다르면 비용 안내 없이 유료 회의가 시작될 수 있던 문제. `room_send` 에 `p_live` 추가(불일치 거부), 홈·단톡방에 모드 표시·확인 실패 시 전송 차단, 실제 회의 이어하기 비용 안내
### 2026-12-31 · Claude · 새 디자인 적용 · review — 관리자 지시("컴퓨로 만든 디자인도 반영"). 이름 "AI 마케팅 운영센터", 메뉴 5개(홈·AI 단톡방·콘텐츠 제작·발행·성과)+작업 기록·준비 중인 기능·설정, 휴대폰 아래 메뉴, 새 첫 화면(지시 → 단톡방 회의, 확인할 일, 진행 중인 일: 실제 작업 기록만), 단톡방 결론 카드. 배경 `src/assets/hero.webp` 는 관리자 PC ComfyUI(Z-Image Turbo, Apache-2.0)로 제작. 기존 종합 운영 현황은 `/performance`(성과)로 이동. 새 의존성 `pretendard`(글꼴, OFL-1.1). AI 구분용 실제 로고 `src/assets/ai-*.svg`(@lobehub/icons-static-svg, MIT)를 단톡방·첫 화면에 표시. PR #93 에 포함, DB·서버 변경 없음
### 2026-12-31 · Claude · AI 단톡방 2단계(실제 회의·Gemini 연결) · review — 관리자 지시: 순서를 GPT 기획·제안·개선안 → Gemini 비판·제안·수정안 → Claude 보완·제안 → GPT 결론으로 하고 Gemini 연결 진행. PR #93 에 포함(최신 main 578f866 통합). `GoogleProvider`, 발언마다 예약→호출 1회→정산(공통 예산 원장 공유), 새 설정 `automation.ai_room`(기본 꺼짐, 한도 0=차단), 참여자 `gemini-main`(작업 배정 대상 아님), 회의 중 끼어들기, 방 화면 새 디자인. 미적용 마이그레이션 `20261231000100` 을 직접 수정함. Gemini 키·모델·요청 형식은 무료 호출로 확인, **실제 답변 생성 0회·운영 DB 미적용·미배포**. 다음: GPT 검수 → 관리자 승인(한도 금액, 병합·DB 적용) → Netlify `GEMINI_API_KEY` 등록 → 실제 회의 1회 확인. Gemini 가격은 공식 요금표 대조 필요. docs/AI_ROOM.md
### 2026-12-31 · Claude · 디자인 개편 시안·ComfyUI 확인 · awaiting_approval — 관리자 지시: 화면이 올드하니 최신 디자인으로 개편, 시스템 이름은 "화이트이"를 빼고 "AI 마케팅 운영센터". 첫 화면 시안(지시 입력창 → 확인할 일 → 진행 중인 일, 메뉴 5개+설정, 개발 예정 메뉴는 접음)을 만들었고 관리자 선택 대기, 화면 코드는 아직 안 바꿈. 보류 작업 2d49038a 의 "ComfyUI 연동 여부"는 확인 완료(docs/COMFYUI.md). DB·배포·유료 호출 없음
### 2026-12-31 · Claude · AI 단톡방 1단계(모의) · review — 관리자가 착수를 지시함. `/collaboration/room` 대화방 화면, 지시 1건 → GPT 기획 → Gemini 비판 → Claude 보완 → GPT 결론(4회로 끝). 새 마이그레이션 `20261231000100_ai_rooms.sql`(표 2개·함수 5개), 백그라운드 함수 `ai-room-run`. **실제 AI 3개 미연동**: 모의 문장만, 비용 0, DB 가 실제 AI 발언 기록을 막음. 운영 DB 미적용. 다음: GPT 검수 → 관리자 승인 후 병합·DB 적용·배포 → 2단계(예산 예약·정산에 연결해 실제 호출). 설계: docs/AI_ROOM.md
### 2026-12-31 · Claude · PR #94 GPT 1차 검수 반영 · review — ① 세션 저장 뒤에는 308·불완전 Range 여도 `uncertain` 유지, `not_sent` 복귀를 DB 제약으로 차단 ② 저장 토큰 삭제 경로(`forget`, 관리자·잠금 중에도 가능)와 만료/물리 삭제 구분, 종료 절차 문서화. 승인 코어 무변경, 실제 Google 호출·운영 DB·배포 변경 없음
### 2026-12-31 · Claude · YouTube 비공개 시험 업로드 구현(#82·#92 통합 포함) · review — 관리자 긴급 지시. #92 승인 커밋(2a8d3c3, #82 89db200 포함)을 최신 main(941db66)에 병합 커밋으로 통합(코어·시험 blob 동일, 충돌은 문서 2개뿐이며 양쪽 기록 보존). 그 위에 업로드 동의(`youtube.upload`+`youtube.readonly`, 공식 채널 ID 정확 일치만), 토큰·세션 주소 암호화 저장, 업로드 원장(중복 거부·uncertain·같은 세션 재조회), 서버 고정 합성 MP4 1개, 운영 설정 화면 패널을 추가. 새 마이그레이션 `20261231000200_youtube_upload.sql`, 새 서버 설정 `YOUTUBE_PRIVATE_UPLOAD_ENABLED`(기본 잠김). 비공개만, 공개·예약·알림 없음. #84 통계·#88 진단 유지. **실제 Google 호출·업로드 0회, 운영 DB·배포 변경 없음.** #82·#92 를 따로 병합하지 말 것. 다음: 독립 검수 → docs/YOUTUBE_UPLOAD.md 5절 순서
### 2026-12-31 · Claude · PR #84 최신 main 통합 · review — 관리자가 병합을 승인했으나 #88 이 먼저 병합되어 이 기록 파일이 충돌함. 양쪽 기록을 모두 보존하고 코드는 두 쪽 그대로 합침. 97005e9 는 Claude 검수·CI 통과. 새 SHA 의 CI 통과 후 병합. 실제 YouTube 통계 호출 0회(미연동)
### 2026-12-31 · GPT · PR #84 API 키 제한 안내 보완 · review — Google 공식 키 제한 및 Netlify 송신 IP 문서 대조 후, 기존 정책상 허용되지 않은 무조건적인 제한 해제 안내를 문서·UI에서 제거. KEY_RESTRICTED 화면 회귀 추가. 실제 키·권한·네트워크·DB·배포·API 호출 변경 없음. 새 SHA 정식 CI 및 독립 검수 필요(로컬 전체 check/build 미실행). 기존 작업/검수 이력 보존.
### 2026-12-29 · GPT · PR #84 공개 영상 범위 최소 수정 · review — 기존 수동 PR의 보완 지적에 따라 영상 조회에 status를 요청하고 public만 표시, 일부공개·비공개·알 수 없는 상태·누락 제외 회귀 추가. 기존 자동화 작업 보류 상태와 DB는 변경하지 않음. 실제 API 호출·운영 배포 없음. 새 SHA CI 및 독립 Claude 검수 필요(현재 로컬 전체 check/build 미실행).
### 2026-12-28 · Claude · YouTube 공식 채널 공개 통계(8bbf2521 후속) · review — 관리자가 착수를 지시함. SNS 발행 관리 화면에 "YouTube 채널 통계" 추가(구독자·전체 조회수·영상 수, 최근 영상 10개의 조회수·좋아요·댓글). `GET /api/youtube-stats`, 서버 설정 `YOUTUBE_DATA_API_KEY` 1개. **방식 변경**: 로그인 토큰 저장 대신 API 키 — 공개 정보라 로그인이 필요 없고, 동의 화면이 시험 상태면 갱신 토큰이 7일마다 만료됨. 토큰 저장은 업로드 단계에서 설계. DB 변경·예약 작업 없음, 숫자는 저장하지 않아 추이 없음. 실제 YouTube 호출 0회(미연동). 다음: GPT 검수 → 병합 → 키 등록·배포 → 1회 확인
### 2026-12-26 · Claude · YouTube state 저장소 운영 DB 적용 · done — 관리자 승인으로 #78 병합(57247cc) 후 `youtube_oauth_state` 적용(기록 버전 20261226011053). 함수 2개 본문이 병합본과 일치, service_role 전용, 데이터 0건
### 2026-12-31 · Claude · YouTube 비공개 업로드 코어 #82 최신 main 충돌 정리(b0295e24, 1차, #82 통합 후보) · review — 최신 main(dbed92c, #88 포함)에 #82 의 승인 커밋(89db200)을 병합 커밋으로 통합. 업로드 모듈·시험 두 파일은 #82 와 blob 동일, 충돌은 문서 2개에서만 해소(YOUTUBE_OAUTH.md 는 #88 의 진단 상태 문장과 #82 의 6절·업로드 안내를 함께 유지, HANDOFF 는 양쪽 기록 보존). 새 코드·OAuth·DB 변경 없음. 별도 후보인 이유: #82 브랜치에 push 하면 완료된 작업의 승인 SHA 가 바뀜. **#82 를 따로 병합하지 말 것**(원본 브랜치·PR 은 그대로 둠). check·build 통과, 이 작업에서 실제 Google 호출 0회, **미연동** 유지. 남은 위험은 da5c61ad 기록과 같음(공식 문서 원문·실제 세션 주소 형식 미확인, 중복 실행 방지 없음). 다음: 실제 병합된 뒤에만 별도 승인 범위로 암호화 토큰·세션 저장과 중복 방지 검토
### 2026-12-29 · Claude · YouTube 공식 채널 오류 진단 정식 CI(d2e141ea, 1차, #87 대체) · review — #87(8378015)을 최신 main(57247cc)에 그대로 체리픽. 코드·시험·YOUTUBE_OAUTH.md 는 #87 과 동일하고 추가 변경은 이 기록뿐. 대체 이유: `verify` 가 `claude/*` 브랜치만 실행하며 CI 규칙은 바꾸지 않음. **#87 과 둘 다 병합하지 말 것**(원본은 이력 보존). 로컬 check(601건)·build 통과, DB 변경 없음, 실제 Google 호출 0회. 공식 채널 ID·읽기 권한·세션 대조·비노출 무변경. 정책 PR #86 도 이 자리에 기록을 추가하므로 병합 충돌 시 양쪽 모두 보존. 남은 위험: 운영 실패 유형은 배포 뒤 재인증(별도 단계)해야 확인됨. YOUTUBE_OAUTH.md 의 "마이그레이션 운영 미적용" 문장은 운영에서 콜백 POST 까지 갔다는 기록과 맞지 않아 보이나 운영 DB 를 조회하지 않아 확인 실패로 남김
### 2026-12-29 · GPT · #85 YouTube 공식 채널 확인 오류 진단 · review — 채널 0개/복수/추가 페이지/응답 형식/ID 불일치 구분, 모두 기존처럼 거부; 토큰/다른 채널 ID 미노출. 공식 문서 channels.list mine=true는 인증된 사용자가 소유한 채널 반환, Studio 위임 권한만으로 API를 사용할 수 없을 수 있음. 실제 Google OAuth 왕복은 성공했으나 공식 채널 검증 실패, 원인 분리 후 운영 재검증 필요. 토큰 저장/업로드/DB/배포 잠금 변경 없음. 실제 OAuth 함수 코어·화면 안내 매핑으로 Node 모의 왕복 11/11 통과(재사용·비노출 포함). 로컬 Git 접근 실패로 전체 npm check/build 불가, PR/CI 및 운영 검증 필요. 정책 #86 Preview 3페이지 실제 열림·링크 확인; 운영 공개 전 개인정보 세부 검토 유지.
### 2026-12-26 · Claude · YouTube 비공개 영상 업로드 코어(da5c61ad, 2차) · review — 서버 전용 독립 모듈 `netlify/lib/youtube/private-upload.ts`: 세션 시작 1회 → 세션 주소 저장(주입) → PUT 1회 → 응답의 공식 채널·비공개 확인. 비공개·알림 없음 고정, PUT 이후의 실패는 모두 불확실로 두고 재전송하지 않음. 1차 검수(89점) 반영: 내 컴퓨터 안 서버로 접속하던 시험을 주입한 모의 fetch 시험으로 교체(308 에서 PUT 1회·따라가지 않음), 중복 시험 정리, 공식 문서 대조표 추가. 모듈 코드는 1차와 같고 기존 OAuth·화면·DB 변경 없음. check·build 통과. **미연동**: 부르는 함수·토큰 저장·세션 저장 구현이 없고 실제 Google 호출 0회. 확인 실패: 공식 문서 원문(네트워크 차단). 2026-11-02 변경과 공개 기본값은 검색 요약으로만 일치, 세션 주소 예시는 미검증. 위험: 실제 세션 주소의 query 가 다르면 전송 전에 멈춤, 중복 실행 방지는 후속 저장소 몫. 다음: docs/YOUTUBE_OAUTH.md 6절
### 2026-12-24 · Claude · YouTube 공식 채널 확인 화면·state 저장소(8bbf2521 후속) · review — 관리자가 착수를 지시함. 운영 설정에 "YouTube 공식 채널 확인" 패널(시작 → 동의 → 현재 로그인 토큰으로 마무리 1회 → 결과 안내) 추가, 새 마이그레이션 `20261224000200_youtube_oauth_state.sql`(state 해시만, service_role 전용)로 저장소 연결, 콜백은 `/settings` 로 복귀, 조회 호스트를 `youtube.googleapis.com` 으로 변경(GPT 공식 문서 대조). #77 병합 완료. **미연동**: 토큰을 저장하지 않아 확인만 됨, 실제 Google 호출 0회, 운영 DB 미적용. 다음: GPT 검수 → 관리자 승인 후 병합·운영 DB 적용 → Google 웹 클라이언트·서버 설정 2개·배포 → 확인 1회 → 업로드 권한과 함께 토큰 저장 설계
### 2026-12-24 · Claude · YouTube 공통 로그인 변경 제거(#75 이어받음) · review — GPT 3차 검수(87점) 반영: `signInFresh` 삭제, `AuthProvider` 는 main 과 같음. 잘못된 비밀번호로 기존 세션·다른 기기가 끊기지 않음. 세션 결합은 OAuth 흐름 안에서만(현재 토큰의 세션 번호 대조). 아직 살아 있는 시작 세션의 토큰을 따로 보관했다가 보내는 경우는 서버가 구분하지 못함(docs/YOUTUBE_OAUTH.md 4절). DB 변경 없음, 실제 Google 호출 0회(미연동)
### 2026-12-24 · Claude · TikTok 운영 DB 적용 · done — 관리자 승인으로 #76 병합(4412943) 후 `tiktok_oauth` 적용(기록 버전 20261224082007). 함수 10개 본문이 병합본과 일치, 새 표 3개는 RLS 켜짐·anon/authenticated/service_role 직접 접근 없음, 저장된 계정·연결 0건. 남은 일: 서버 설정 3개, Redirect URI·Target user 등록, 배포, 관리자 TikTok 로그인 복구. **미연동**
### 2026-12-24 · Claude · 자동 시험 대상 확대(#76) · review — 관리자가 허용함: devloop-ci 의 `verify` 를 `claude/*` 브랜치 PR 전체에서 실행(직접 세션 포함). 시험 내용·권한·병합 조건은 그대로. 실수로 빠졌던 TikTok 확정 권한 시험도 복원
### 2026-12-24 · Claude · TikTok 계정 확인 GPT 3차 검수 반영(#76) · review — 새 계정 확인이 시작되면 이전 미확정 후보를 지우고, 결과를 모르는 다른 확인이 있으면 후보를 남기지 않음. 회귀: 후보 A → 재확인 철회 미확인 → 2분 경과 → 확정 거부, 동시 확인. 관리자 승인(12-24): GPT 검수 통과 시 #76 병합과 운영 DB 적용. 실제 TikTok 호출 0회(미연동)
### 2026-12-24 · Claude · TikTok 계정 확인 GPT 재검수 반영(#76) · review — 철회가 확인되지 않으면 후보를 남기지 않음(`revoke_unconfirmed`), 요청하지 않은 권한이 붙은 토큰 거부(`scope_excess`). 앞 항목의 devloop-ci 조건 확대는 관리자 권한 범위(DEV_AUTOMATION 3-2)라 되돌림 — main 과 같음. 실제 TikTok 호출 0회(미연동), 운영 DB 미적용
### 2026-12-24 · Claude · TikTok 계정 확인 GPT 검수 반영(#76) · review — GPT 지적: 늦은 계정 확인의 철회가 새 연결을 끊을 수 있음. 철회를 끝낸 뒤에만 후보 저장, 처리 중인 확인이 있으면 확정 거부(최대 2분), 확정 뒤 돌아온 콜백은 공급사 호출 전 거부, 시작·콜백·확정을 한 줄로 직렬화. 두 브라우저 회귀 추가. devloop-ci 의 `verify` 를 `claude/*` 브랜치 PR 전체로 넓혀 직접 세션 PR 도 같은 시험을 받게 함. check·build·로컬 DB 통과, 실제 TikTok 호출 0회(미연동), 운영 DB 미적용
### 2026-12-24 · Claude · TikTok 최초 계정 확인 단계(#74 이어받음) · review — 관리자가 1회 계정 확인 로그인을 허용함. 확정된 계정이 없을 때의 로그인은 이름·open_id 만 후보로 남기고 토큰은 저장 없이 바로 철회, owner 가 화면에서 그 후보를 확정해야 이후 로그인부터 연결됨. 환경변수 `TIKTOK_SANDBOX_TARGET_OPEN_ID` 제거(서버 설정 4→3개), 확정 계정은 `private.tiktok_identity`. 미병합·운영 미적용이던 `20261224000100_tiktok_oauth.sql` 을 고침. check·build·로컬 DB 시험 통과, **실제 TikTok 호출 0회(미연동)**. 확인 실패: 철회·계정 조회의 실제 응답 형식. 막힌 점: 관리자가 현재 TikTok 일반 계정에 로그인하지 못함. 다음: GPT 교차 검수 → 병합 → 관리자 승인 후 운영 DB 적용 → 서버 설정 3개·Redirect URI·Target user 등록·배포 → 계정 확인 → 확정
### 2026-12-24 · Claude · TikTok Sandbox 웹 인증·계정 확인(02072076, 3차) · in_progress(미제출) — 2차 검수(88점) 차단 결함 반영: 승인 open_id 가 확인된 형태가 아니면(`unconfirmed`·`TBD` 등 임시 값 포함) 설정 누락과 같게 미연동으로 처리해 시작·콜백을 모두 차단하고, 인증을 돌려 open_id 를 알아내던 문서 절차와 화면 안내를 삭제. 임시 값에서 공급사·저장소 호출 0회 회귀 추가. DB 변경 없음, **실제 TikTok 호출 0회(미연동)**. **실행기가 claim 응답을 `head` 로 잘라 run_id 를 잃어 제출·진행 보고·fail 을 하지 못함**(재claim·ID 추정 금지 규칙에 따라 중단, 임대 만료 대기). 3회 시도 중 마지막이라 추가 시도에는 관리자 재개가 필요할 수 있음. 다음 시도: 이 브랜치를 재검증 후 제출, claim 은 `scripts/devloop-claim-summary.mjs` 로. 관리자 결정 필요: 최초 open_id 확인 방법(인증 전에는 알 수 없음). 위험: 형식 검사는 값이 실제 확인됐는지 보장하지 못함, 실제 open_id 형식은 공식 문서로 미확인, 나머지는 2차와 같음
### 2026-12-24 · Claude · TikTok Sandbox 웹 인증·계정 확인(02072076, 2차) · review — 1차 검수(82점) 차단 결함 3건 반영: ①승인 판정을 표시 이름에서 서버 설정 `TIKTOK_SANDBOX_TARGET_OPEN_ID` 로 교체(최초 저장부터 서버·DB 양쪽 비교, 이름은 표시용) ②이름 변경으로는 거부·철회하지 않음, 승인 값과 다른 open_id 로 확인된 때만 철회(저장된 연결이 쓰는 계정이면 제외) ③설정이 불완전하면 상태 RPC 를 부르지 않고 미연동, 설정 완료 뒤 저장소 오류만 502. open_id 는 인증해야 알 수 있어, 거부된 계정의 open_id·이름만 감사 기록·화면에 남김(토큰 없음, 자동 승인 없음). 미병합·운영 미적용인 `20261224000100_tiktok_oauth.sql` 을 이 브랜치에서 고침(main 의 기존 마이그레이션 무변경). 요청된 회귀 3조합 추가, check·build·로컬 DB 시험 통과, **실제 TikTok 호출 0회(미연동)**. 위험: 1차의 실제 응답 형식·`auth.sessions`·쿠키 왕복 미실증 동일(이름 관련 위험은 해소), 플랫폼 요청 로그의 콜백 쿼리 기록 여부 미확인. 다음: docs/TIKTOK.md 순서
### 2026-12-24 · Claude · TikTok Sandbox 웹 인증·계정 확인(02072076, 1차) · review — 운영 설정 화면에서 인증 시작 → 고정 콜백 → 서버 코드 교환 → 지정 계정 확인 → 토큰 암호화 저장까지 코드 추가. state 는 1회용·10분·브라우저 쿠키·로그인 세션 결합. 신규 `20261224000100_tiktok_oauth.sql`(운영 미적용), `netlify/lib/tiktok/oauth.ts`, `TikTokPanel`, docs/TIKTOK.md. 모의 시험·로컬 DB 시험·check·build 통과, **실제 TikTok 호출 0회(미연동)**. #67 과 코드 파일은 겹치지 않음. 확인 실패: 공식 문서는 세션에서 차단되어 검색 요약으로만 대조. 위험: 실제 응답 형식·운영 `auth.sessions` 조회·쿠키 왕복 미실증, 표시 이름은 고유하지 않음(첫 연결 뒤 open_id 고정), 토큰 자동 갱신·연결 해제 없음. 다음: 관리자 승인 후 DB 적용·서버 설정 4개·배포·Redirect URI 등록, 이후 별도 작업으로 초안 전송
### 2026-12-24 · Claude · YouTube 공식 채널 OAuth 읽기 전용 코어(8bbf2521, 3차) · review — 2차 검수(85점) 반영. ① 계정 전환: 앱 로그인(`src/auth/signInFresh.ts`)이 새 계정으로 바꾸기 전에 남아 있던 세션을 서버에서 폐기하고, 폐기 실패 시 로그인을 중단. 전환 뒤 이전 토큰을 보내도 Google 호출 0회임을 실제 supabase-js 와 배포 함수 진입점으로 시험(모의 Auth). ② 새 마이그레이션·DB 시험을 이 PR에서 제거하고 저장소 주입 계약(`netlify/lib/youtube/state-store.ts`)만 남김. check·build 통과, DB 변경 없음. **미연동**: 운영 저장소가 없어 설정을 다 넣어도 시작·콜백은 거부됨, 화면 없음, 실제 Google·Supabase 왕복 미검증. 확인 실패: Google 공식 문서 2건(3차에도 네트워크 차단, 대조할 값은 docs/YOUTUBE_OAUTH.md 5절). 위험: 공통 로그인 코드가 바뀜(다른 계정으로 덮어 로그인하면 이전 계정의 다른 기기도 로그아웃), 앱 로그인을 거치지 않는 전환은 서버가 알 수 없음. 다음: 검수 → 공식 문서 대조 → 저장소 연결(별도 승인 PR) → 화면
### 2026-12-24 · Claude · YouTube 공식 채널 OAuth 읽기 전용 코어(8bbf2521, 2차) · review — 1차 검수(82점) 반영. ① 두 함수가 같은 DB state 저장소를 쓰도록 연결(새 마이그레이션 `20261224000100_youtube_oauth_state.sql`, service_role 전용 발급·1회 소모). ② 콜백을 GET(코드를 암호화 쿠키로 보관)과 POST(현재 로그인 토큰으로 세션 번호 대조 후 교환)로 나눠 로그아웃·계정 전환·재로그인은 Google 호출 전에 거부. 로그인 토큰은 더 이상 쿠키에 넣지 않음. `nextPageToken` 이 있으면 거부. 시험은 배포 함수 진입점을 직접 호출. check·build·DB 시험 통과, main 병합. **미연동**: 운영 DB 미적용(적용 전 시작 거부), 화면 없음, 실제 Google·Supabase 왕복 미검증. 확인 실패: Google 공식 문서 2건(1차 세션 네트워크 차단, 이번에 재시도 안 함). 다음: 검수 → 운영 DB 적용 승인 → 화면
### 2026-12-24 · Claude · YouTube 공식 채널 OAuth 읽기 전용 코어(8bbf2521, 1차) · review — 서버 전용 시작/콜백(`netlify/lib/youtube/oauth.ts`, 함수 2개)과 모의 회귀 추가. `youtube.readonly` 만, state 1회·10분·관리자 세션 결합(암호화 쿠키, 콜백에서 권한 재확인), PKCE, `channels.list(mine=true)` 로 공식 채널 ID 정확 비교. 코드·토큰은 저장·응답하지 않음. **미연동**: state 저장소가 후속(DB 필요)이라 배포해도 시작·콜백이 모두 거부됨. redirect URI·환경변수·결과 코드·남은 일은 docs/YOUTUBE_OAUTH.md. check·build 통과, DB 변경 없음. 확인 실패: Google 공식 문서 2건(세션 네트워크 차단), 실제 연결 전 대조 필요. 위험: 실제 Google 응답·운영 쿠키 왕복 미검증, 화면 없음. 다음: 검수 → state 저장소
### 2026-12-24 · GPT · TikTok 개발자 사이트 소유권 인증 · review — 관리자 승인으로 개발자 계정·WhiteE Marketing Center 조직(Owner)·앱 생성 확인, Login Kit 및 Content Posting API 초안 추가. 공식 포털에서 발급한 공개 URL 접두어 인증 텍스트를 public/에 원본 68바이트 그대로 추가하고 재조회 대조 완료. API 비밀키·DB·코드·권한 설정 변경 없음. 로컬 저장소가 없어 npm check/build 미실행, PR CI 필요. 운영 배포 승인 및 실제 해당 URL 원본 일치 확인 후 Verify, 실제 OAuth 리디렉션 및 sandbox 데모/심사·보안 토큰 등록은 후속. 실제 TikTok 계정 API 연결·게시 미검증, 기존 광고계정 변경 없음.

### 2026-12-24 · GPT · #67 기존 draft 직접 수정 — 등록된 Production 토큰명 및 승인 국내 계정에 맞춘 GET 전용 확인, 광고 상태 및 기존 FB/Threads 게시물 조회 추가. URL 토큰·debug_token 제거. 기존 승인과 실제 읽기·게시 증거 구분. 과거 검수·시도 이력 보존, 신규 작업·운영 DB·배포·게시 없음. 새 SHA CI 및 검수 미완료(운영 API 미호출).
### 2026-12-23 · Claude · SNS 공식 API 연결 확인(5475a400, 4차) · in_progress(미제출) — 3차 검수(86점)·GPT 13:12 지시 반영: 주소에 실토큰이 들어가는 `debug_token` 을 코드 스위치(`urlTokenGate.ts`, 기본 false)로 서버에서 차단. Facebook·Threads 는 화면을 거치지 않은 POST 도 Meta 호출 0회, Instagram 확인은 그대로. 권한 이름은 `instagram_business_content_publish` 로 정정. check·build 통과, DB 변경 없음. **claim 응답 출력을 `head` 로 잘라 run_id 를 잃어 제출하지 못함**(재claim·추정 안 함, 임대 만료 대기) — 이 브랜치 head 를 재검증해 제출하면 된다. **실제 Meta 연결 미검증**, 실제 게시 미구현. 다음: 병합·배포 → 등록 여부 확인 → Instagram 읽기 확인. 위험: Netlify 주소 마스킹 확인 실패(그 전까지 두 채널 확인 불가)
### 2026-12-23 · Claude · SNS 공식 API 연결 확인(5475a400, 3차) · review — 2차 검수(83점) 반영: 실제 App 라우팅으로 `/publishing`→`/publishing/connections` 이동 시험 추가, #13 임시 병합에서 링크 누락 시 실패·추가 시 전체 통과 확인. 등록된 토큰은 새 발급 안내 없이 먼저 확인하게 하고, Facebook·Threads 에 URL 토큰 주의 표시. check·build 통과, DB 변경 없음. **실제 Meta 연결 미검증**: 개발 세션에서 Meta 호스트 차단, 운영에는 이 함수가 아직 없음(미병합·미배포), 토큰 등록 여부 확인 실패. 실제 게시는 미구현(후속). 다음: 병합·배포 → 화면에서 등록 여부 확인 → Instagram 확인. 위험: 응답 형식 미입증, Netlify 추적 마스킹 확인 실패, Instagram 게시 권한 이름이 GPT 기록과 다름(확인 필요)
### 2026-12-23 · Claude · SNS 공식 API 연결 확인(5475a400, 2차) · review — 1차 검수(78점) 반영: Facebook 을 `debug_token` 의 페이지별 권한(`granular_scopes`)과 전체 페이지 목록(페이지네이션) 기준으로 판정, 토큰은 인증 헤더로 전송(`input_token` 만 예외), `/publishing/connections` 경로 추가(#13 병합 대비), GET/POST 안내 정정. main 병합, check·build 통과, DB 변경 없음. **실제 Meta 연결 여전히 미검증**(시험은 모의 응답): 개발 세션에서 Meta API·공식 문서 호스트 차단, 운영 토큰 등록 여부 확인 실패. 다음: 병합·배포 → 관리자 승인 후 토큰 등록 1회 → 화면에서 확인. 위험: 응답 형식 미입증, Netlify 추적 설정 확인 실패, 토큰 60일 만료 자동 갱신 없음
### 2026-12-23 · Claude · SNS 공식 API 연결 확인(5475a400, 1차) · review — `/publishing` 에 Instagram·Facebook Pages·Threads 연결 상태와 읽기 전용 확인(`/api/sns-connections`, admin 이상) 추가. #13(fc378876)의 발행 준비 목록은 다시 만들지 않음. 토큰 갱신·게시·DB 저장 없음. check·build 통과, DB 변경 없음. **실제 Meta 연결은 미검증**: 개발 세션에서 Meta 호스트 차단, 운영 토큰 등록 여부 확인 실패(시험은 모의 응답). 다음: 병합·배포 → 관리자 토큰 등록 1회 → 화면에서 확인(docs/SNS_CONNECTIONS.md 2절). 위험: `/publishing` 경로가 #13 과 겹침, 토큰 60일 만료 자동 갱신 없음
### 2026-12-23 · Claude(관리자 직접 지시) · 검수 차단 결함 전달 오류 수정 — 지적 내용은 버리고 개수만 저장하던 문제(#64 계열)를 고쳐 검수 의견 맨 앞에 붙임(`netlify/lib/devloop/review.ts`). `studio_campaign` 운영 적용·대조 완료. DB·설정 변경 없음. 다음: Netlify 게시
### 2026-12-23 · Claude · 콘텐츠 빠른 제작(6105b4eb, 3차) · review — GPT 점검(12:13) 지시대로 새 구현 없이 제출 정합만 확인. 2차 검수 의견에 남은 차단 결함 없음, 변경 전체를 다시 읽어 실제 결함도 찾지 못함. 9863f43 에서 check(467건)·build 통과, 2차 검수가 확인하지 못한 로컬 DB+Chromium 흐름(`studio-quick-draft.e2e.ts`) 1건 통과. 이번 커밋은 이 기록뿐, DB 변경 없음. 확인 실패: 67a0034c 이의 답변 원문(방향은 위 GPT 점검 메시지로만 확인). 위험: 2차와 같음
### 2026-12-23 · Claude · 콘텐츠 빠른 제작(6105b4eb, 2차) · review — 1차 검수(89점) 반영: 등록 응답 전에 폼을 떠났으면 늦은 응답이 화면을 옮기거나 다른 의뢰의 입력을 지우지 않고 결과(성공·실패)만 알림, 등록 중에는 폼 입력 잠금, 규격 추가·삭제 버튼도 미저장 확인 대상. 최신 main(3907039) 병합: `CampaignPanel` 과 함께 표시, 캠페인 링크도 미저장 확인. 지연 응답 회귀(단위+Chromium) 추가, check·build 통과, DB 변경 없음. 확인 실패: 67a0034c 이의 답변 원문. 위험: 1차와 같음(동시 저장 경합, 뒤로 가기·새로고침 미확인, 운영 미배포)
### 2026-12-23 · Claude · 콘텐츠 빠른 제작(6105b4eb, 1차) · review — `/content-studio` 한 화면에서 의뢰 등록 → 카피 초안 저장 → 목록에서 다시 열기·수정. 기존 `studio_create`·`studio_get`·`studio_update_plan` 재사용, 다른 기획 항목 보존·먼저 수정된 카피 덮어쓰기 방지. 의뢰 폼의 선택 항목은 접음. 단위 회귀 6건, 로컬 DB+Chromium 흐름(`studio-quick-draft.e2e.ts`) 1건, check·build 통과. DB·권한 변경 없음, A/B 프리셋(#8)은 main 에 없어 미사용. 위험: 저장 직전 확인과 저장 사이의 동시 수정은 막지 못함(기존 함수에 버전 비교 없음), 브라우저 뒤로 가기·새로고침은 미저장 확인 없음, 운영 미배포
### 2026-12-23 · Claude · 이미지 선택·미리보기(2801d4a5, 3차) · review — 2차 검수(92점)는 1차 지적 해소를 확인했고 GPT 점검은 권고에 따른 코드 반복을 금지해, 화면 코드·시험은 2차(8950ad3)와 같고 이 기록만 추가. 전체 변경을 다시 읽어 새 차단 결함은 찾지 못함. check·build, 로컬 DB+Chromium 이미지 선택 흐름 재통과. #66·#67·#49·#47 최신 머리와 병합 모의: 이 문서만 충돌. DB 변경 없음. 위험: 실제 Supabase Storage·RLS·운영 배포 미확인(운영 검증 단계), 시험 표시는 적재 저장 경로 규칙에 의존
### 2026-12-23 · Claude · 이미지 선택·미리보기(2801d4a5, 2차) · review — 1차 검수(84점) 반영: 이미지 선택 버튼·드롭다운 모두 내려받기와 디코딩이 끝난 자산만 새로 넣을 수 있고, 실패하면 재시도 성공 뒤에만 허용(두 경로가 같은 판정 `placeReason` 사용). 시험 표시는 크기·치수 추정 대신 적재 API 전용 저장 경로로 판정. 자산이 없어지거나 파일 경로가 바뀌면 옛 주소 폐기. 최신 main 병합(이 문서 충돌만 해소). 단위 회귀 14건, 로컬 DB+Chromium 흐름, check·build 통과, DB 변경 없음. 위험: 실제 Supabase Storage·RLS·운영 배포 미확인
### 2026-12-23 · Claude · 이미지 선택·미리보기(2801d4a5, 1차) · review — 제작 탭 편집기에 썸네일 선택 → 크게 보기 → 배경·사진 칸에 넣기·빼기 연결(`ImagePicker.tsx`). 업로드·서버 검증·저장 경로는 기존 것 재사용, 미검증·불일치·동의 근거 없는 자산은 새로 넣기 차단, 모의·시험 이미지 표시. 함께 고친 결함: 자산 추가 시 쓰던 미리보기 주소가 해제됨, 불러오기 실패가 계속 '불러오는 중'으로 보임, 새로고침 실패 시 편집 내용 유실. 합성 적재 패널(#47·#49)은 미병합이라 연결하지 않음. 단위 회귀 12건, 로컬 DB+Chromium 흐름 1건, check·build 통과. DB·권한 변경 없음. 위험: 열린 PR(#66·#67·#49·#47)과는 이 문서만 충돌(코드는 자동 병합, 병합 후 동작은 미시험), 운영 미배포
### 2026-12-23 · Claude · 03 SNS 게시 준비 화면(12e8b05e, 3차) · review — 2차 검수(86점) 반영: 자동 복사 실패 뒤 확인 없이 30초 동안 직접 복사를 허용하던 경로를 삭제. 직접 복사는 항상 승인 재확인을 거치고, 실패하면 권한 허용 후 재시도(또는 ZIP의 TXT) 안내만 표시. 실패 뒤 철회 시 클립보드 불변 회귀를 단위·브라우저 E2E에 추가. DB 변경 없음. 위험: 클립보드 쓰기를 지원하지 않는 브라우저에서는 화면 복사 불가(ZIP 사용), 채널 표의 매니페스트 연결 표시는 후속, 1차 위험 동일(2차의 30초 위험은 해소)
### 2026-12-23 · Claude · 03 SNS 게시 준비 화면(12e8b05e, 2차) · review — 1차 검수(86점) 반영: 승인본 게시글 칸에서 직접 복사(Ctrl+C·우클릭)해도 복사 직전 승인 상태를 다시 확인하고, 철회·변경이면 복사하지 않고 글 칸을 내린다. 자동 복사가 막힌 때만 확인 직후 30초 안에 1회 직접 복사 허용. 채널 표는 현 매니페스트보다 먼저 저장된 발행 준비를 "이전 승인본의 게시글"로 구분. 단위·브라우저 E2E(로컬 DB, Storage 모의) 회귀 추가, DB 변경 없음. 위험: 직접 복사를 허용한 30초 안의 철회는 못 막음, 발행 준비 기록 표의 문구는 승인 확인 없이 선택 가능(기존 동작), 1차 위험 동일
### 2026-12-23 · Claude · 03 SNS 게시 준비 화면(12e8b05e, 1차) · review — 콘텐츠 상세에 "게시 준비" 탭 추가: 채널 선택·규격 경고·준비 상태, 승인본은 기존 게시용 패키지(채널별 발행 준비)로 ZIP·게시글 복사, 승인 전·철회 뒤는 초안 표시 이미지·문구만. 발행 준비·패키지 패널을 검수 탭에서 이 탭으로 옮김. 철회된 버전이 제작 탭에서 표시 없이 내려받아지던 문제 수정. 신규 `ChannelPrepTab`·`channelPrep`. check·build·브라우저 E2E(로컬 DB, Storage 모의) 통과, DB 변경 없음. 위험: 채널 한도는 참고값(공식 문서 재확인 필요), 실제 Storage·운영 화면 미확인, 실제 게시 미연동
### 2026-12-23 · Claude(관리자 직접 지시) · 04 지시 1개 → 역할 분배·동시 제작·교차 검수·게시 준비 — 신규 `20261223000300_studio_campaign.sql`, `CampaignPanel`. 문자 카드만, 사진·AI 이미지·실제 업로드 미연동. 상세 CONTENT_STUDIO.md 11절. 다음: 운영 적용·게시, 06 업로드 연동
### 2026-12-23 · Claude(관리자 직접 지시) · AI 우선 승인(제미나이는 규칙만, 연결 전) — `auto_approve_scope=reviewed` 추가(신규 `20261223000200_devloop_scope.sql`), AGENTS.md 8절에 원칙·실행기 이의 절차 명시. 운영: `devloop_unblock` 적용·대조 완료, 저위험 자동 승인 켬. 남은 일: 운영 사이트 배포(현재 옛 버전), 병합 토큰, 예약 작업 프롬프트 교체(선택)
### 2026-12-23 · Claude(관리자 직접 지시) · 개발 정체 해소 · awaiting_approval — 검수 토큰 과대 추정(실측 약 5.5배) 수정, 저위험 변경 85점·차단 결함 0건 통과, 저위험 자동 승인·병합(기본 OFF), 상호 이의 제기 규칙(AGENTS.md 8절)과 정체 경보. 신규 `20261223000100_devloop_unblock.sql`. 운영 DB·배포·설정·예약 작업 변경 없음. 적용 순서·남은 위험: docs/DEV_AUTOMATION.md 3-2절
### 2026-12-22 · Claude · claim 식별자 요약 래퍼(dcb2fd59, 4차, #43 축소 대체) · review — 3차 검수(88점) 반영: 래퍼만 .curlrc 무시(-q), 거부 필드별 비교. main 병합, check·build 통과, DB 무변경. 위험: 결과 불명 시 임대 만료 대기
### 2026-12-22 · Claude · 합성 PNG 적재 서비스(5a7d0435, 3차) · review — 최신 main(fd37bb0) 병합, 이 문서 충돌만 해소(양쪽 기록 보존). 2차 코드·시험은 변경 없이 재검증, check·build 통과, DB 변경 없음. 위험: 2차와 같음
### 2026-12-22 · Claude · 합성 PNG 적재 서비스(5a7d0435, 2차) · in_progress(미제출) — 1차 검수(87점) 반영: 호출마다 세션 확인, 같은 토큰·의뢰만 병합, 응답 뒤·재조회 뒤 세션이 바뀌었으면 결과 폐기, 서버 오류는 등록된 코드만 표시(그 밖은 HTTP 상태). 진행 중 로그아웃·계정 전환·미등록 코드 회귀 추가. check·build 통과, DB 변경 없음. **claim 응답 출력을 잘라 run_id 를 잃어 제출하지 못함** — 다음 시도가 이 브랜치를 재검증 후 제출(claim 출력은 파일로 전부 저장할 것). 위험: 진행 중 토큰 갱신도 폐기(재시도 필요), 화면 미연결, 실제 Storage·RLS 미입증
### 2026-12-22 · Claude · 합성 PNG 적재 서비스(5a7d0435, 1차, #39 분할 2) · review — 5f24e86 의 적재·재조회 코드를 `studioIngestService.ts` 로 분리(파일 크기·표식 엄격 비교 추가), 순수 서비스 회귀만. check·build 통과, DB 변경 없음. 화면 연결·이탈 경합 시험은 #39 에 보존, 후속. 위험: 화면 미연결, #36 DB 운영 적용·실제 Storage·RLS 미입증
### 2026-12-22 · Claude · 시험 의뢰 생성 폼(462be443, 1차, #39 분할 1) · review — 5f24e86 에서 의뢰 폼 체크박스·`createStudio` RPC 선택·실제 폼 기본/체크/해제 회귀만 이식. 적재·미리보기 화면과 회귀는 5f24e86(#39)에 보존, 후속 분할. check·build 통과, DB 변경 없음. 위험: #36 DB 운영 적용 전에는 시험 의뢰 등록이 오류로 끝남(일반 의뢰 무관)
### 2026-12-21 · Claude · 시험 의뢰 표식·공백 제목 거부(b340d78b, 3차) · review — #35(ae4090f) 이식 + 제목 앞뒤 [[:space:]] 제거를 접두어 전후 적용. 1차 검수(88점) 반영: 정상 생성 본문에서 title 만 바꾼 8종의 22023·제목 오류 문구·생성 0건 + 같은 본문 정상 생성 대조. check·build·test-db 통과, 운영 미적용. 2차는 run_id 유실로 미제출, 3차는 구현·시험 변경 없이 같은 브랜치에서 재검증 후 제출. 위험: DB 적용 전 적재 502
### 2026-12-21 · Claude · #29 main 정합(a62dc999, 2차) · review — 최신 main(a752259, #27/#28 병합 후)에 #29 검수본(010444f, GPT 95·CI 통과)을 병합 커밋으로 재현. 구현 2개·시험 1개 전체 blob 이 010444f 와 동일(0b92357b512c·72af4e8eabfa·b885dca6ccda). 1차 검수(88점) 지적대로 #29 에서 딸려온 #24 충돌 해소 1줄을 제거해 HANDOFF 는 이 기록 한 단락만 추가. 새 구현 없음, check·build 통과, DB·운영 변경 없음. 실행기 브랜치 제약으로 #29 대신 PR #32 사용(#29 는 이력 보존). 남은 위험: 병합 직전 main 재변경 시 재확인 필요
### 2026-12-21 · Claude · PNG 내부 업로드 인증 진입점(276767d4, 2차) · review — `/api/studio-asset-ingest`가 #26 코어(무수정)+verifyAsset 연결, 비환자 근거는 서버 fixture 허용 목록(미승인 PNG 403·Storage 0회). check·build 통과, 미배포. 남은 위험: 실제 작업물 PNG 는 목록 추가 전 불가, 실제 라우팅·RLS 미입증
### 2026-12-21 · Claude · PNG 적재 코어(acf93e4a, 3차) · review — 409·검증 후 단계 조회 회귀, 23505 재조회 복원
### 2026-12-21 · Claude · 이미지 실행기 start(9149b74f, 4차) · review — 동기 throw 불확실 정산 회귀
### 2026-12-21 · Claude · start→작업 ID 원장 등록(b65b30e8, 1차) · review — task UUID 수신 즉시 svc_imgjob_register·응답 전 필드 대조, 실패·불명·late 는 재POST 없이 uncertain. mock 시험만, check·build 통과, 운영 DB·배포 없음·게이트 OFF
### 2026-12-21 · Claude · PR #11 병합 충돌 해소(147f47cf, 1번째 시도) · review — 최신 main(690fac6)에 #11 승인본(cee5fc0)을 병합 커밋으로 재현. 유일한 충돌은 HANDOFF 작업 기록(양쪽 기록 모두 보존). 코드·시험 파일은 자동 병합되었고 승인본과 내용이 같음(새 구현 없음). check·build 통과, DB 변경 없음. 운영 미적용·게이트 OFF. 이 PR이 #11을 대체함
### 2026-12-18 · Claude · 이미지 단가 owner RPC(3e45c50b, 6차) · review — 감사 예상↔실제 양방향 대조·수집 id 삭제. 운영 미적용
### 2026-12-18 · Claude · 이미지 2B 축소(a886e18f, 6번째 시도) · review
- 5차(89점) 차단 1건만 수정: 증빙 상태를 `String()` 변환 없이 `typeof === 'string'` 후 허용 상태 정확 비교. 다른 증빙이 모두 유효한 `['reserved']`·`['committed']`(및 toString 객체·null) → `STATUS_NOT_ALLOWED` 회귀. 기존 단가·FX·원장·PNG 고정 시험 유지, 실행기 36a6b30 보존. check·build 통과, DB 변경 없음. 남은 위험: 실행기 연결은 후속 PR 전 실사용 불가, 게이트 OFF·운영 미적용
### 2026-12-18 · Claude · 이미지 2B 축소(a886e18f, 5번째 시도) · review
- 18시 지시로 축소: `imagePriceProof.ts`(증빙 RPC 계약+순수 검증: ID·content·상태·1장·조건·공식 단가·FX 금액·정산 일치) + 어댑터 POST png·high·1장·참조 없음 고정 시험. 실행기 start/check·경합 시험은 커밋 36a6b30 에 보존(후속 독립 PR에서 재사용·재검증, 그 전 실사용 금지). 게이트 OFF·운영 미적용
### 2026-12-18 · Claude · [실전 제작 2A 후속] 예약 단가 증빙 조회 RPC(c083b4cd, 2차) · review
- 신규 마이그레이션 `20261218000300_image_reservation_price_proof.sql` 1개: `svc_image_reservation_price_proof(p_id, p_key)`(service_role 만, 읽기 전용, search_path='', fail closed). 1차(88점) 반영: 예약 전 퇴역 단가 `PRICE_RETIRED_BEFORE_RESERVATION`(예약 후 퇴역은 허용, 각각 시험), committed 는 같은 예약 settle 감사 1건의 actual_images·actual_krw 와 대조(`SETTLE_EVIDENCE_MISSING`/`AMOUNT_MISMATCH`, 462→924 변조 포함 9종 시험), proof 에 actual_images 추가. DB 9종·check·build 통과. 기존 마이그레이션·RPC 무변경, 운영 미적용
- 남은 위험: FX·정산 근거가 audit_logs 이므로 감사 행 정리 시 증명 실패(의도된 fail closed)
### 2026-12-17 · Claude · 이미지 비용 2A RPC(2c8e0e08, 5차) · review
- 기존 키 인자 불일치 → 감사 후 즉시 REQUEST_KEY_CONFLICT(단가 잠금 미대기 시험). 운영 미적용
### 2026-12-18 · Claude · 게시용 패키지(3b3821f3, 9차) · review — 마지막 확인 스냅샷→상세 순차, 2차 확인 중 철회·버전 변경 E2E 0건. 경로 `/content-studio`→상세→`검수·승인`→`게시용 패키지`

### 2026-12-17 · Claude · [제작 플랫폼 연동] Runway 최소 어댑터(작업 8a07a4f0, 4번째 시도) · review (GPT 검수 대기)
- 범위: 첫 실증용 이미지(text_to_image, gpt_image_2_6_flare) 요청·상태 판정만, 영상·출력 안전 저장은 후속. 1K 정확 규격 1536:1920(8)·1088:1920(5)만 허용. 원장 중복·동시 POST 차단, 불명 잠금, deadline abort, 상태 GET 1회·5종 분리
- 3차(86점) 반영: (1) 전송 함수 주입 제거, 유일한 전송 지점 send() 가 `runway-gate.ts` 의 `RUNWAY_LIVE_ENABLED=false` 면 fetch 미호출(원장도 미점유). 공개 생성자 제출·조회 fetch 0회 회귀 시험, mock 전송은 시험 파일에서만 스위치 대체 (2) 본문에 quality: high·outputCount: 1 명시, 크레딧은 이 요청(참조 없음) 기준, 19 선예약 제거
- 검증: npm ci/check/build 통과. DB·키·배포·유료 호출 없음. 최신 main(81478ae) 병합
- 남은 위험: 공식 문서 호스트 이 세션 접근 불가로 필드·가격은 GPT 전달값 기준(계정 재확인 필요), 원장은 메모리(운영 전 지속 원장)

### 2026-12-16 · Claude · 이미지 비용 가드 분할 1 DB 기초(d18c6571, 4차) · review
- 설정 OFF·한도 0, 불변 단가표, 예약 불변식(NaN 거부), 단가 FOR SHARE 잠금(2세션 시험), RLS·권한 회수, 롤백
- 다음 분할: 환율·한도, 예약/정산 RPC, 실행기·UI. **늦은 정산 성공 응답 경합은 실행기 단계에서 수정·회귀 시험 필수**. 운영 미적용

### 2026-12-14 · Claude · [TEST] devloop CI PostgreSQL 권한 오류 보완(작업 40f6d59f, 1번째 시도) · review (모의 판정 대기)
- 원인: PR #1 run 49205959589 / job 151374263106 에서 `sudo -u postgres` 의 psql 이 러너 체크아웃(/home/runner/work/...)의 `supabase/tests/local_supabase_stub.sql` 을 읽지 못함(Permission denied)
- 수정: `.github/workflows/devloop-ci.yml` DB 단계만 변경 — 체크아웃 권한은 그대로 두고 test-db.sh·migrations·tests 만 `mktemp -d`(0700) 격리 디렉터리에 복사 후 postgres 소유로 넘겨 실행. 시험 생략·실패 무시·광범위 chmod 없음, scripts/test-db.sh 무변경
- 검증: 로컬 npm ci/check/build 통과, 같은 격리 절차로 DB 6종 통과. 실제 GitHub Actions 결과는 PR 의 verify job 으로 확인(제출 요약에 run/job ID 기록)
- 남은 위험: CI 워크플로 변경이므로 GPT 독립 소스 검수·관리자 승인 전 main 반영 금지

### 2026-12-14 · Claude · [개발 협업 자동화] GPT 3차 검수(89점) 반영 — 4번째 시도 · review (GPT 재검수 대기)
- 차단 결함: 점유 후 모든 브리지 동작에 작업 in_progress·실행기 잠금 보유·임대 유효·현재 시도=실행·현재 모드 fence(`RUN_LEASE_INVALID`), 점유 전은 assigned·잠금 없음·모드 일치
- dev loop 보류 시 진행 중 실행 취소·진행 중 발사 취소·잠금 해제·재개 상태 assigned(점유 후 민감 차단 포함) → 재개 후 새 발사 가능, 이전 run·dispatch 재사용 불가
- poll: 임대 만료 처리 후 claimed 발사 정리(실행 종료·작업 비진행·임대 만료 모두)
- 리허설 개선(비차단): 세션 preflight 의 NO_FIRED_DISPATCH 제한적 재시도(프롬프트·E2E 경쟁 조건 시험), CI 는 같은 PR 의 최신 실행 + verify job 성공만 인정, 스냅샷 해시에 원문 md5 포함
- 검증: DB 6종, 단위 211, E2E 59(devloop 16), build, Netlify manifest, 롤백 지문 일치·재적용

### 2026-12-11 · Claude · [개발 협업 자동화] GPT 2차 검수(84점) 반영 — 3번째 시도 · review (GPT 재검수 대기)
- A: 실행기로 나가는 내용을 전용 최소 payload(지시·최근 지시·dev loop 검수 의견·브랜치 정보)로 교체, preflight/get_task/claim 응답 전체를 전송 직전 검사 → 민감 형식이면 미전송·보류·발사 취소·값 미기록·점유/시도 미소모. 발사 전 검사도 같은 payload 기준. 기존 collab RPC 무변경
- B: 모든 브리지 동작에 dispatch_id fence(점유 전 fired·시한·시도 / 점유 후 devloop run 결합), 정지·꺼짐이면 사유만, message 는 점유 후만. 이전 claim 시 만료 처리가 예외로 되돌려지던 문제도 수정
- C: CI 신뢰 조건(워크플로 blob = 기준 브랜치, 이름·경로·pull_request·head SHA), 환경 사유 종료는 보류(시도 미소모), live 는 CI 필수 또는 자기보고 명시 허용을 설정 검증으로 강제, 관리자 패널 CI 토글
- D: 판정 직전 스냅샷 해시 재계산 비교(지시 수정·메시지 수정도 superseded), 잘림·생략 표시, 지시 12,000자 초과 보류, 판정 직전 PR·merge-base 재확인
- 검증: DB 6종, 단위 211, E2E 57(devloop 14), build, Netlify manifest, 롤백 지문 일치·재적용

### 2026-12-11 · Claude · [개발 협업 자동화] GPT 1차 검수(72점) 반영 · review (GPT 재검수 대기)
- ① 외부 전송 전체(지시·최근 지시·요약·diff 추가/삭제/문맥·경로) 민감 정보 검사 → 추가 줄은 재작업, 그 밖은 미전송 보류. 작업 입력 민감 정보는 발사 전 보류. 하이픈 없는 전화·주민번호. 정규식 한계·환자 데이터 금지 경계·push 된 비밀 폐기 절차 문서화(AGENTS.md 2절, DEV_AUTOMATION 4절)
- ② 검수 범위: 서버가 main 과 head 의 merge-base 를 직접 확인해 전체 diff 검수, PR 필수·head/base/저장소 확인, 테스트 증거는 자기보고 표시 + `ci_required` 시 같은 SHA 의 `devloop-ci`(신규 워크플로) 성공 필요(대기 deferred·실패 재작업)
- ③ fencing: 점유는 dispatch_id 정확 일치·현재 시도·점유 시한 이내만, progress/submit/fail 은 devloop 채널 실행+claimed 발사+dispatch_id 결합
- ④ 비운영·꺼짐·비상 정지 점검은 쓰기 없이 반환(지문 테스트)
- ⑤ 검수 입력 스냅샷(지시+최근 지시·피드백, 최신 우선, 해시), 검수 중 새 지시 → superseded 재검수, 모의 검수도 판정 전 SHA 재확인·"모의 검수 — 실제 AI 검수 아님" 표시, 문서 단계 수 정정
- 검증: DB 6종, 단위 210, E2E 54(devloop 11), build, Netlify manifest, 롤백 지문 일치·재적용
- 운영 DB·main·배포·키·예약 작업·유료 호출 변경 없음

### 2026-12-11 · Claude · [개발 협업 자동화] GPT·Claude Code 직접 실행·재검수 연결(893067f3) · review (GPT 검수 대기)
- 선정: Claude Code 클라우드 예약 작업(API 트리거)으로 개발, 기존 Netlify 예약·백그라운드 함수 + 기존 OpenAI 키·예산 원장으로 GPT 독립 검수. GitHub Actions 안은 키·Actions 분 추가가 필요해 2순위
- 구현: 마이그레이션 `20261212000100_dev_loop.sql`(설정 기본 OFF·모의, 전용 토큰 w2d_, 발사·검수·요청 기록, svc_devloop_* 7개, 관리자 함수 4개), `/api/devloop` 브리지, `devloop-scheduler`(5분), `devloop-review-run`(백그라운드), 검수 실행기(같은 SHA diff 직접 수신·민감 정보 차단·stale 재확인·원장 정산), 실행기 프롬프트 `docs/devloop/ROUTINE_PROMPT.md`, 관리자 패널, 확인 SQL `check_dev_loop.sql`(12행), 롤백 SQL
- 기존 경계 유지: 텍스트 워커 development 제외·svc_budget_reserve·기존 마이그레이션 무변경. 상시 운영 원칙 AGENTS.md 7절 추가
- 검증: DB 테스트 6종, 단위 207, E2E 51(신규 8 — 사람 개입 0회 전체 루프 포함), build, Netlify 오프라인 빌드 manifest, 롤백 지문 8종 일치·재적용
- 미검증: 실제 예약 작업 /fire·네트워크 비밀·클라우드 환경 도구(첫 시험 실행에서 확인), 실제 GPT 검수 호출(유료, 승인 후)
- 하지 않은 것: 운영 DB 적용, main 병합, 배포, 예약 작업·토큰·키 생성, 유료 호출, 설정 변경, white2-column·카페24 접근
- 브랜치: 이 세션은 `claude/funny-fermi-952vxd` 에만 push 가능 → 3-A 문서 보정(a23a233·744391d) 뒤에 이어서 커밋

### 2026-12-11 · Claude · [Phase 3-A 운영 적용] 남은 검증 마무리(b14b9bd9) · review (GPT 검수 대기)
- 실제 Storage(관리자 업로드, GPT 확인): 서버 SHA-256·ETag·객체 id·크기·MIME 일치, 버킷 비공개·15MB·png/jpeg/webp, 버킷 객체 1개
- 권한·차단 검증(운영, 단일 트랜잭션 후 예외로 전체 롤백 — 운영 변경 없음): 임시 viewer/editor/admin 사용자를 트랜잭션 안에서만 만들어 판정
  - 같은 경로 재업로드(storage insert): viewer·editor·admin·owner 모두 42501 차단 / 같은 경로 자산 재등록 RPC: editor·admin 23505(유일 제약), viewer 42501
  - 진행 중 자산 삭제 판정: 전 역할 false. SQL 직접 삭제는 Supabase 트리거가 추가로 차단 / storage update 정책 없음 → 0행
  - 새 경로 업로드 허용: editor·admin·owner true, viewer false / 객체 조회: 승인된 구성원(viewer 이상)만, 미등록 사용자·anon 0건 / anon studio_list 42501
  - 자산 행 직접 수정: 42501(직접 쓰기 회수)
- 기존 협업·자동 실행: 정기 실행 09:45·10:00·10:15 KST completed, 설정 변경 없음
- 미검증: PostgREST/Storage API 경로의 역할별 실제 HTTP 응답(실계정 필요), 시험 건 취소 후 고아 객체 정리(시험 건 유지 지시), 배포 ID↔commit 독립 매핑
- 문서: HANDOFF·AUTOMATION 상단 상태를 실제 main·DB 에 맞춤

### 2026-12-10 · Claude · [Phase 3-A 1차 검수 반영] Content Studio(1e7bda18) · review (GPT 재검수 대기)
- GPT 피드백(수정 후 재검수) + 관리자 지시(04:32·04:33 채널 범위) 반영. 1차 작업 때 관리자 04:32·04:33 지시를 반영하지 못했던 점을 이번에 바로잡음
- P1 승인·발행 무결성: 자산 서버 지문(객체 id·eTag) + 서버 SHA-256 검증 함수(`/api/studio-asset-verify`), 불변 승인 매니페스트, 발행 판정 실패 시 닫힘, 참조 자산 삭제·교체·같은 경로 재생성 차단, 승인 철회 → 그 후에만 삭제
- P1 검수: 서버 총점 계산, 핵심 항목 90·기타 60·치명 결함, 모순 합격 거부, AI+사람 시각 검수 필수, 모든 결정은 현재 버전만, 신원 강제 시 미경유 에이전트 호출 거부
- P1 채널: 네이버·카카오 제거, Facebook 페이지·Threads·GBP(조건부)·YouTube 커뮤니티(조건부) 추가, 4:5·1.91:1, 발행 준비 인터페이스(`studio_publish_plans`, 게시 없음)
- 마이그레이션 `20261211000100_content_studio.sql` 은 운영 미적용이라 같은 파일을 수정(운영에는 최종본 1회 실행)
- 검증: test-db 5종(studio_test 68항목), check(단위 194·lint·typecheck·민감정보), build, Netlify 빌드 manifest(studio-asset-verify POST·30회/분), E2E 43, 화면 Playwright 29항목, 새 DB 확인 SQL 12/12
- 미검증: 실제 Storage(eTag·헤더·키 종류별 인증·정책 생성), PostgREST, 글꼴, 공급사 정책, 채널 공식 사양. 게이트웨이 studio 동작 미추가(신원 강제 시 에이전트 검수는 닫힘)
- 참고: Phase 1 설정 화면(`settingSchema.ts`)의 기존 'kakao' 채널 항목은 기존 기능이라 이번에 건드리지 않음 — 정리 여부 관리자 판단
- 하지 않은 것: 운영 DB 적용, main 병합, Netlify 배포, 유료 호출, 키 등록, 계정 연결·게시, 예산·스케줄·설정 변경, white2-column·카페24 접근

### 2026-12-10 · Claude · [Phase 3-A] Content Studio 광고 이미지·카드뉴스 제작센터(1e7bda18) · review (GPT 검수 대기)
- 브랜치: 지시는 `phase3a-content-studio` 였으나 이 세션은 `claude/funny-fermi-952vxd` 에만 push 가능 → 해당 브랜치(main `a788b98` 기준)에 커밋. 필요 시 관리자가 이름 변경
- 구현: 의뢰→기획→콘셉트→제작→검수→수정→승인 단계와 협업 작업 연결, 단일 광고·변형안·다장 카드뉴스, 5개 규격+사용자 지정, 자체 SVG 렌더러 한글 합성, 버전 비교·복원, PNG·JPG·SVG·JSON 내려받기(승인 전 초안 표시), 9개 항목 교차 검수, 서버 승인 게이트·버전 잠금, 비공개 저장소·자산 잠금·외부 전송 차단, 공급사 독립 이미지 어댑터(모의만, 실제 공급사 차단)
- DB: 신규 마이그레이션만(기존 무수정). 콘텐츠 4개 테이블 직접 쓰기 회수 → `rls_test.sql` 기대값 갱신. 텍스트 워커 허용 목록 무변경(content_studio·development·image 비대상)
- 검증: test-db 5종(studio_test 신규), check(단위 183·lint·typecheck·민감정보), build, 워커·스튜디오 E2E 43, 화면 Playwright 19항목(데스크톱·모바일, 역할별)
- 미검증: 실제 Storage·PostgREST, 글꼴 차이, 이미지 공급사 공식 가격·약관(공식 페이지 접속 실패 — 비교표는 검색 요약 기준), 신원 강제 시 `agent_studio_*` 게이트웨이 허용 목록
- 하지 않은 것: 운영 DB 적용, main 병합, Netlify 배포, 유료 호출, 키 등록, 외부 발행, 예산·스케줄·설정 변경, white2-column·카페24 접근
- 상세: docs/CONTENT_STUDIO.md

### 2026-12-09 · Claude · [Phase 2-C 핫픽스] Netlify 예약 함수 등록 오류(060950a3) · review (GPT 검수 대기)
- 원인 재현: 실제 Netlify 빌드(netlify-cli 27.23.1, `build --offline`)의 함수 manifest 에서 main `95effd1` 은 `collab-scheduler.schedule` 없음(경고 없이 일반 함수), import 상수 `SCHEDULER_CRON` 을 config 에 쓴 것이 원인
- 수정: `config = { schedule: '*/5 * * * *' }` 리터럴 단일 정의(netlify.toml 미사용). 수정 후 manifest 에 schedule 등록, 경로 없음
- `collab-worker-run` manifest: background, `/api/collab-worker-run` POST 만, rate_limit 10회/60초 ip·domain (변경 없음)
- 회귀 방지: `scripts/verify-netlify-functions.mjs`(`npm run verify:functions`, 실제 빌드 manifest 검증 — 수정 전 실패·수정 후 통과), 소스 리터럴 단위 테스트
- 오등록 기간 위험 평가·모의 전용 운영 확인 절차: docs/AUTOMATION.md 11-9. 운영 읽기 전용 확인: scheduler_beats 0행, schedule_runs 0행
- 검증: check(단위 160·lint·typecheck·민감정보), build, Netlify 빌드+manifest 검증, DB 4종, E2E 36
- 하지 않은 것: 운영 DB 변경·마이그레이션, main 병합, Netlify 게시, 유료 호출, 가짜 신호 생성, white2-column 변경

### 2026-12-08 · Claude · Phase 2-C GPT 1차 검수(84점) 반영 · review (GPT 재검수 대기)
- P1 경쟁: 정기 tick 시작을 `svc_sched_begin_tick` 으로 원자화(설정 행 FOR SHARE 잠금 + 기록 running·미연결·고정 모드·스위치 확인 + 같은 트랜잭션 tick 생성·1회 연결). 진행 중에는 `private.sched_tick_guard` 를 heartbeat·예약·dispatch 에만 추가(정산·게이트웨이 무변경) → 정기 OFF·모드 변경·실제 호출 OFF 시 새 예약·호출·다음 단계 거부, 이미 보낸 호출은 정산·결과 기록 완료. 정책 문서화
- P1 판정: `svc_sched_finish(p_kind)` 로 서버가 저장된 tick 상태·요약·예약(불확실·미정산)으로 결과 판정. 엔진 completed 여도 작업 실패·불확실이면 실패, tick 미종료면 `TICK_NOT_CLOSED`, 정기 OFF 중지는 `STOPPED_*`. 최근 성공 = 실제 처리만
- P2 배포 순서: 자동 게시 잠금 → 병합 → DB → 확인(2-B 호환 포함) → 비밀 → 수동 게시 → 잠금 해제
- P2 신호: 운영(prod_*)·비운영(other_*) 신호 분리, 트리거 준비 여부 신호화(`TRIGGER_NOT_CONFIGURED` 시 슬롯 미사용), 진행 중 표시
- 공개 백그라운드 경로: `method: 'POST'`, `rateLimit`(IP·도메인별 60초 10회), 남은 위험(분산 요청 전체 상한 없음, 백그라운드 적용 여부 미확인) 문서화
- 교체한 2-B 함수 3개(heartbeat·reserve·dispatch)의 운영 정의 해시 = main 확인. 롤백 3단계로 갱신·로컬 검증(복원 해시 = 운영)
- 검증: DB 4종(collab_sched_test 15단계), E2E 36(정기 17), 단위 159, typecheck·lint·build·민감정보, 화면 4상태×2역할, 확인 SQL 16+16행
- 하지 않은 것: 운영 DB 적용, main 병합, Netlify 배포, 실제 유료 호출, 정기 실행 활성화, 신원 강제 정책 변경, white2-column·카페24 변경

### 2026-12-08 · Claude · Phase 2-C 정기 자동 실행 및 운영 안정화 · review (GPT 검수 대기)
- Netlify 공식 문서 확인: 예약 30초·게시 배포만·URL 호출 불가·UTC / 백그라운드 15분·즉시 202·1분·2분 재시도·인증 안내 없음 / 동기 60초 / GB-Hour 과금 → 예약 함수에서 runTick 직접 실행 안(25초) 폐기
- 구조: 예약 함수(5분, 점검·신호·서명 트리거만) → 백그라운드 워커(HMAC + 5분 창 + DB 1회용 nonce, runTick 'scheduled' 240초) → 실행 기록. 주기 = 서버 설정(5의 배수, UTC 슬롯), 슬롯당 1회, 진행 중 1개, 회수(10분·30분)
- 정기 실행 스위치 `automation.schedule` 기본 OFF(켜기 owner·끄기 admin), 비상 정지·실제 호출 스위치·모드 경계·예산·작업 유형 제한 그대로. 신원 강제 정책 변경 없음
- 화면: "정기 자동 실행" 패널(근거 있는 값만: 신호·차단 사유·최근 성공/실패·다음 예정·비밀 설정 여부), 고정 `scheduled_deployed=false` 제거
- 신규 마이그레이션 `20261210000100_collab_scheduler.sql`(추가만, 기존 마이그레이션 무수정). 운영 함수 8개 해시가 main 과 같음을 읽기 전용 확인. 롤백 SQL 로컬 검증
- 검증: DB 4종(collab_sched_test 신규), E2E 31(정기 12 신규), 단위 154, typecheck·lint·build·민감정보, 화면(Chrome 3상태×2역할), 확인 SQL 14+16행 true
- 미검증: 실제 Netlify 예약·백그라운드 동작, 실제 PostgREST 경유, 실제 공급사 호출, 실제 Netlify 청구액
- 하지 않은 것: 운영 DB 적용, main 병합, Netlify 배포, 실제 유료 호출, 정기 실행 활성화, white2-column·카페24 변경

### 2026-12-08 · Claude · Phase 2-B GPT 2차 검수(85점) 반영 · review (GPT 3차 검수 대기)
- (1) 공급사 제한 시간: 요청 시작~본문 수신·JSON 파싱 완료까지 하나의 AbortController·절대 deadline(`providers.ts send`). 헤더 즉시·본문 정지 = `BODY_TIMEOUT`(불확실, 재호출 차단), 본문 끊김 = `BODY_READ_ERROR`
- (1) 엔진 deadline: tick 진입(첫 RPC 전) 기준, 모든 서버 RPC 제한 시간(기본 8초, 호출 전 단계는 남은 시간으로 축소), dispatch 후 남은 시간 재계산 → 호출 제한 시간(부족하면 미호출 해제 `DEADLINE_AFTER_DISPATCH`), 기록 여유 8초. dispatch 무응답 = 해제 시도 후 tick 중단, 정산 무응답 = `SETTLE_FAILED`(불확실)
- (2) 권위 있는 모델·상한: 예약·dispatch 응답의 모델·플랫폼·입출력 상한으로만 호출, 직전 조회 모델과 다르면 `MODEL_CHANGED`, dispatch 응답 불일치면 `DISPATCH_MISMATCH` → 해제. 모델 캐시 제거(작업마다 조회). 예약 프롬프트는 점유 후 시도 횟수 반영, 실제 프롬프트 추정 > 예약 상한이면 `PROMPT_EXCEEDS_RESERVATION`(dispatch·호출 없음)
- (2) DB: `svc_budget_reserve` 응답에 모델·플랫폼·상한, 재사용은 모델 동일·입력 상한 ≥ 요청·출력 상한 = 요청일 때만(아니면 `RESERVATION_SUPERSEDED` 해제 후 새 예약). `svc_budget_dispatch(…, p_input_tokens, p_max_output_tokens)` 가 송신 값을 예약과 대조
- 추가 안전장치: 텍스트 워커 허용 작업 유형(문서형 9종) — 엔진 `WORKER_TASK_TYPES` + DB `private.auto_worker_task_type_ok`(예약 거부 `TASK_TYPE_NOT_SUPPORTED`). development 등은 수동/전용 실행기(2-A 수동 흐름 유지)
- 함께 고친 결함: dispatch 전에 해제한 예약(run 미연결)을 `fail_run` ack 로 붙여 서버가 실패 기록 전체를 거부하던 문제(이전 커밋의 dispatch 전 deadline 경로 포함) → 연결된 예약만 ack. E2E 로 발견
- 검증: 단위 131(엔진 44·어댑터 21 포함, 신규 회귀 26), E2E 19(모의 7 + 실제 모드 12, 신규 4), 로컬 DB 3종(collab_auto_test 7-1b 신규), 확인 SQL 16행 true, typecheck·lint·build·민감정보(번들 포함). 새 어댑터 회귀 테스트 6개는 이전 구현에서 실패함을 확인
- 마이그레이션 `20261209000100_collab_automation.sql` 은 운영 미적용 신규 파일이라 직접 수정(운영 적용 시 1회 실행)
- 하지 않은 것: 운영 DB 적용, main 병합, 실제 유료 호출, 정기 실행 활성화, 전문칼럼·홈페이지 변경

### 2026-12-07 · Claude · Phase 2-B GPT 1차 검수(75점) 반영 · review (GPT 재검수 대기)
- (1) 검수 호출: tick 무관 서버 결정 키(`review:작업:run:<결과 실행>:순번`), 결과당 검수 호출 한도(`max_review_calls`, 기본 2), 과금 불확실이면 대사 전 재검수 금지
- (2) 실행 호출: 서버 결정 키(`execute:작업:attempt:N`), 호출 직전 원자적 기록 `svc_budget_dispatch`(1회만), 작업당 진행 중 호출 1개, 호출 중·불확실·결과 미기록(ack 없음) 작업은 대사 전 자동 호출 금지, 결과 기록과 ack 같은 트랜잭션, 만료: 미호출=해제·호출 후=불확실
- (3) 경과 시간 deadline(수동 50초), 호출 제한 기본 25초·최대 40초(설정 검증), 남은 시간에 맞춰 제한 시간 축소, 호출 직전 비상 정지·모드 재확인
- (4) 모든 HTTP 오류(429·503·529 포함) = 과금 불확실(공식 근거 미확인 → 무과금 단정 안 함), 예약 시점 가격·환율 스냅샷으로 정산, 실제>추정 기록, 가격·한도·모드 변경 경쟁은 호출 직전 거부
- (5) 실제 모드 회귀 E2E 8개(실제 어댑터 + 가짜 전송): 검수 불확실 다음 tick, 응답 후 중단, 결과 제출 실패, 예약·dispatch 중복, deadline, 무응답 시간 초과, 설정 변경 경쟁
- 검증: 로컬 DB 3종(collab_auto_test 예산 구간 재작성: dispatch·ack·미해결 차단·경쟁·만료), E2E 15개(모의 7 + 실제 모드 8), 단위 104개, typecheck·lint·build·민감정보, UI 32 + 34항목, 확인 SQL 14행
- 하지 않은 것: 운영 DB 적용, main 병합, 실제 유료 호출, 정기 실행 활성화

### 2026-12-07 · Claude · Phase 2-B 자동 협업 엔진 · review (GPT 검수·관리자 승인 대기)
- 결과: 에이전트 전용 토큰 API(`/api/agent`), Advisor 경고 10건 해소(private 본체 + invoker 래퍼), 서버 워커(실행 1개·임대·펜싱·재시도·비상 정지·자동 교차 검수·제한 재작업), 비용 사전 예약(작업당·일·월 한도, 미설정 시 차단, 과금 불확실), 자동 실행 관리 화면, 설계 문서 docs/AUTOMATION.md
- 검증: 로컬 DB rls_test·collab_test·collab_auto_test, 모의 E2E 7개, 단위 테스트 94개, typecheck·lint·build·민감정보 검사, Playwright UI(신규 30항목 + 기존 34항목), 확인 SQL 12항목
- 하지 않은 것: 운영 DB 적용, main 병합, 실제 API 키 등록·유료 호출, 정기 실행 활성화, 기존 전문칼럼 변경
- 다음 작업: GPT 검수 → 관리자 승인 → 마이그레이션 적용 → 모의 실행 확인

### 2026-12-07 · Claude · Phase 2-A 공동 협업 엔진 · review (관리자 마이그레이션 적용 대기)
- 결과: agent_*(11)/collab_*(11) 함수, 중복 실행 방지(행 잠금·유니크 인덱스·잠금 만료), 질문/답변, 검수·승인, 실패/재시도/보류, 작업별 비용, 테스트 작업 분리, 공동 작업실 화면(목록/상세), 운영 설정 입력 화면, 보안 검토 반영
- 검증: typecheck, lint, 단위 테스트 58개, 로컬 DB rls_test + collab_test, 확인 SQL 12항목, 빌드, 민감정보 검사, Playwright UI 34항목(로컬 DB 실제 함수 결과를 목업 응답으로 사용)
- 다음 작업: 실제 DB 마이그레이션 적용 → 첫 GPT↔Claude 공동 작업 테스트 → (승인 시) 자동 실행 워커·에이전트 전용 토큰 API

### 2026-12-07 · Claude · Phase 1 기반 구축 · done
- 결과: React/Vite/TS 관리자 SPA, 인증 게이트, 종합 대시보드, 운영 설정(이력/복원), DB 스키마 22개 테이블 + RLS + RPC, Netlify 설정/함수, 문서
- 검증: typecheck, lint, 단위 테스트 29개, 로컬 PostgreSQL 마이그레이션 + RLS 테스트, 빌드, 민감정보 검사, Playwright UI 점검(목업 응답)
- 다음 작업(Phase 2 권장): 관리자 계정 관리 RPC/화면 → AI Collaboration Engine 작업 큐 UI + 서버 워커(예산 가드 포함) → Quality Control

### 2026-12-22 · Claude · 내보내기 PNG/JPG 변환 CSP 호환(171fa756, 1차) · review — 운영 CSP(connect-src)가 막는 `fetch(blob:)` 를 `src/lib/studio/export.ts` 에서 제거하고 `<img>`→캔버스(img-src blob: 허용 경로)로 원본을 data: URL 로 변환. 로드 실패·빈 크기·캔버스 실패는 각각 한국어 오류로 중단. 호출 계약·다운로드·자산 승인 안전장치·CSP 무변경. 새 회귀 시험 `tests/studio-export-csp.test.ts`(브라우저 객체는 모의). #37 과 겹치는 파일은 HANDOFF 뿐이며 충돌을 피하려고 끝에 기록. check·build 통과, 로컬 Chromium 에 운영 CSP 를 걸어 이전 코드 차단·새 코드 PNG/JPG 생성 확인. 남은 위험: 실제 화면의 내보내기 실증은 통합 후 별도 검증, 운영 미배포
