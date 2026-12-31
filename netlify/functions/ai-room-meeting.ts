/**
 * POST /api/ai-room-meeting — AI 단톡방 회의 1회를 진행한다(백그라운드, 브라우저를 닫아도 계속). ai-room-run 이 서명한 요청만 받는다.
 * 운영 설정 automation.ai_room 이 꺼져 있으면 모의 회의(비용 없음), 켜져 있으면 실제 AI 호출(예산 예약·정산). 처리부: netlify/lib/room/meeting.ts
 */
import { mockSpeak } from '../lib/room/meeting.ts';
import { handleRoomMeeting } from '../lib/room/trigger.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { providerFromEnv, serviceRpc } from '../lib/worker/server.ts';

export default async (req: Request): Promise<void> => {
  try {
    const pause = () => new Promise<void>((r) => setTimeout(r, 1500));
    const secret = process.env[TRIGGER_SECRET_ENV] ?? null;
    console.warn(`[ai-room-meeting] ${await handleRoomMeeting(req, serviceRpc(), { speak: mockSpeak, provider: providerFromEnv, pause }, secret, Date.now())}`);
  } catch (e) {
    // 예외를 밖으로 던지면 플랫폼이 자동으로 다시 실행한다
    console.error(`[ai-room-meeting] 처리 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

export const config = {
  path: '/api/ai-room-meeting',
  background: true,
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
