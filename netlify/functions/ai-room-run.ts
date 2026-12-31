/**
 * POST /api/ai-room-run — AI 단톡방 회의 시작 요청. editor 이상만. 로그인을 확인하고 서명한 요청으로 백그라운드 함수(ai-room-meeting)를 부른다.
 * 백그라운드 함수는 실패해도 항상 202 라 이유를 알 수 없으므로, 로그인·권한 확인은 여기서 하고 결과를 HTTP 상태로 돌려준다.
 */
import { startRoomRun } from '../lib/room/trigger.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';

export default (req: Request): Promise<Response> => startRoomRun(req, { secret: process.env[TRIGGER_SECRET_ENV] ?? null, fetchFn: fetch, now: Date.now });

export const config = {
  path: '/api/ai-room-run',
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
