# AI 단톡방

관리자, GPT, Gemini, Claude 가 한 방에서 회의합니다. **기본은 모의 회의(실제 AI 미연동, 비용 0)** 이고, owner 가 설정을 켜면 실제 회의가 됩니다.

- 화면: 공동 작업실 → "AI 단톡방" (`/collaboration/room`). 보기는 승인된 관리자, 말하기·중지는 editor 이상
- 코드: `src/modules/collaboration/RoomPage.tsx`, `netlify/lib/room/meeting.ts`, `netlify/lib/room/trigger.ts`, `netlify/functions/ai-room-run.ts`, `netlify/functions/ai-room-meeting.ts`, `netlify/lib/worker/providers.ts`(`GoogleProvider`), `supabase/migrations/20261231000100_ai_rooms.sql`
- 시험: `tests/ai-room.test.ts`, `supabase/tests/ai_rooms_test.sql`, `./scripts/test-worker-e2e.sh tests/e2e/ai-room.e2e.ts`(로컬 DB)

## 회의 순서 (2026-12-31 관리자 지시)

1. **GPT**: 기획, 제안, 개선안
2. **Gemini**: 비판, 제안, 수정안
3. **Claude**: 보완, 제안, 의료광고 표현 점검
4. **GPT**: 결론 정리(채택한 안, 받아들이지 않은 의견, 다음 할 일)

정확히 4번이면 끝나므로 AI 끼리 무한히 말하지 않습니다. 회의 중에 관리자가 말하면 진행 중이던 회의를 멈추고, 지금까지의 말과 그 의견을 넣어 1번부터 다시 시작합니다. 이미 보낸 호출의 비용은 남습니다.

## 진행 방식

- 홈과 단톡방은 실제·모의·확인 실패를 항상 표시합니다. 화면이 본 모드(`p_live`)를 함께 보내고, `room_send` 가 현재 설정과 다르면 아무것도 만들지 않고 거부합니다. 확인하지 못하면 보낼 수 없습니다.
- `room_send` 가 지시를 저장하고 화면이 `POST /api/ai-room-run` 을 부릅니다. 이 함수가 로그인을 확인하고, `SCHEDULER_TRIGGER_SECRET` 으로 서명한 요청으로 백그라운드 함수 `ai-room-meeting` 을 시작합니다. 창을 닫아도 계속됩니다.
- 백그라운드 함수에는 브라우저의 `Authorization` 헤더가 도착하지 않습니다(2026-12-31 운영에서 같은 토큰으로 비교 확인). 로그인 확인을 백그라운드 함수에 두지 마십시오.
- `svc_room_begin` 의 진행권(2분)으로 동시에 불러도 1개만 진행합니다. 서버가 멈추면 "이어하기"로 끝난 발언 다음부터 계속합니다.
- 앞 대화는 최근 5회의, 12,000자까지 이어받습니다. 방 1개에 회의 50번까지입니다.
- 전화번호·주민등록번호·비밀키 형태는 거부합니다.

## 실제 회의의 비용 안전장치

발언마다 `svc_room_reserve`(한도 확인·예산 확보) → 호출 1회 → `svc_room_settle`(정산) → `svc_room_say`(기록)입니다. 정산된 호출이 없는 실제 발언은 DB 가 기록을 거부합니다.

- 한도: 회의 1번, 단톡방 월, 공통 1회·하루·월·플랫폼별. 하나라도 0(미설정)이거나 넘으면 호출하지 않습니다.
- `automation.worker` 의 비상 정지가 켜져 있으면 단톡방도 멈춥니다.
- 막히거나 실패하면 이유를 남기고 멈춥니다. 모의 답으로 바꾸거나 자동으로 다시 부르지 않습니다. 시간 초과처럼 과금을 알 수 없으면 추정액으로 기록하며, 사람이 이어하기를 누르면 두 번 모두 한도에 들어갑니다.

## 실제 회의 켜기 (관리자 승인 후, 순서대로)

1. 마이그레이션 적용 → 배포
2. Netlify 환경변수에 `GEMINI_API_KEY` 등록(Functions 범위). GPT·Claude 는 기존 `OPENAI_API_KEY`·`ANTHROPIC_API_KEY` 를 씁니다.
3. 운영 설정에서 월 예산의 Gemini 한도, "AI 단톡방 실제 회의"의 월 한도·회의 1번 한도를 정하고 켜기
4. 안건 1건으로 실제 회의 확인

Gemini 모델은 `gemini-3.8-flash`, 가격은 100만 토큰당 입력 $1.5·출력 $7.5(2027-01-01 인상 후 값)로 등록됩니다. **외부 자료로 찾은 값이며 구글 공식 요금표로는 확인하지 못했습니다.** 켜기 전에 대조하고, 다르면 자동화 화면의 모델 설정에서 고칩니다.

## 확인된 것과 아닌 것

- 확인(2026-12-31, 비용 없는 모델 목록·토큰 계산 호출): 키가 유효하고, 위 모델과 요청 형식(`systemInstruction`, `maxOutputTokens`, `thinkingLevel: low`)을 구글 서버가 받습니다.
- 미확인: 실제 답변 생성은 GPT·Gemini·Claude 모두 0회입니다. 응답 읽기는 가짜 응답으로만 시험했습니다.
- 남은 위험: Gemini 가 생각 토큰을 출력 한도보다 많이 쓴 사례가 보고되어 있습니다. 그러면 1회 비용이 예상보다 커질 수 있고, 실제 금액으로 정산되어 다음 발언부터 한도에 걸립니다.
- 단톡방의 GPT·Claude 는 서버가 부르는 참여자입니다. ChatGPT 앱이나 Claude Code 의 대화를 기억하지 않습니다.
- 방 삭제·보관 기간은 없습니다.

## 다음 단계 (별도 승인)

**3단계**: 결론을 제작 작업(콘텐츠 제작)으로 넘기고 검수·업로드로 연결
