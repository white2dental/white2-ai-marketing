# AI 단톡방

**상태: 1단계(모의 회의). 실제 GPT·Gemini·Claude 는 미연동**이며 답은 정해진 시험 문장입니다. AI 호출·비용이 없습니다.

- 화면: 공동 작업실 → "AI 단톡방" (`/collaboration/room`). 보기는 승인된 관리자, 말하기·중지는 editor 이상
- 코드: `src/modules/collaboration/RoomPage.tsx`, `netlify/lib/room/meeting.ts`, `netlify/functions/ai-room-run.ts`, `supabase/migrations/20261231000100_ai_rooms.sql`
- 시험: `tests/ai-room.test.ts`, `supabase/tests/ai_rooms_test.sql`, `./scripts/test-worker-e2e.sh tests/e2e/ai-room.e2e.ts`(로컬 DB)

## 흐름

1. 관리자가 한 번 말하면 `room_send` 가 방과 지시를 저장하고 회의를 대기로 둡니다. 전화번호·주민등록번호·비밀키 형태는 거부합니다.
2. 화면이 `POST /api/ai-room-run` 을 부릅니다. 백그라운드 함수라 창을 닫아도 서버에서 계속됩니다.
3. 서버가 `svc_room_begin` 으로 진행권을 얻습니다. 동시에 여러 번 불러도 1개만 진행합니다.
4. GPT(기획) → Gemini(비판) → Claude(분석·보완) → GPT(결론) 순서로 `svc_room_say` 가 1건씩 기록합니다. **정확히 4번이면 끝**나므로 AI 끼리 무한히 말하지 않습니다.
5. 같은 방에서 다시 말하면 앞 대화(최근 5회의)를 이어받아 새 회의를 합니다. 방 1개에 회의 50번까지입니다.

중지하면 진행 중이던 발언은 기록되지 않습니다. 서버가 멈추면 2분 뒤, 시작하지 못하면 10초 뒤 화면에 "이어하기"가 나오고 끝난 발언 다음부터 계속합니다.

## 1단계의 경계

- `ai_room_messages` 의 제약(`is_mock or speaker = 'owner'`)이 실제 AI 발언 기록을 막습니다. 2단계 마이그레이션에서만 풉니다.
- 단톡방의 GPT 는 서버가 부르는 별도 참여자입니다. ChatGPT 앱의 대화를 기억하지 않습니다.
- 방 삭제·보관 기간은 없습니다. 실제 회의를 쓰기 전에 정합니다.

## 운영 적용 (관리자 승인 후)

마이그레이션 적용 → 배포. 새 환경변수는 없습니다(기존 Supabase 서버 설정 사용). DB 적용 전에는 화면이 "아직 적용되지 않았습니다"라고 알립니다.

## 다음 단계 (별도 승인)

- **2단계**: 실제 AI 3개 연결. 발언마다 기존 예산 예약·정산을 거치고, 회의당·월 한도와 모델은 관리자가 정합니다. Gemini 어댑터·키 등록 필요
- **3단계**: 결론을 제작 작업(콘텐츠 제작)으로 넘기고 검수·업로드로 연결
