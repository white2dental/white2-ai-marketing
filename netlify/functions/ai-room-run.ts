/**
 * POST /api/ai-room-run — AI 단톡방 회의 시작 요청. editor 이상만. 로그인을 확인하고 서명한 요청으로 백그라운드 함수(ai-room-meeting)를 부른다.
 * 백그라운드 함수에는 브라우저의 Authorization 헤더가 도착하지 않아(2026-12-31 운영에서 확인) 로그인 확인을 여기서 끝낸다.
 */
import { startRoomRun } from '../lib/room/trigger.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';

export default (req: Request): Promise<Response> => startRoomRun(req, { secret: process.env[TRIGGER_SECRET_ENV] ?? null, fetchFn: fetch, now: Date.now });

export const config = {
  path: '/api/ai-room-run',
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
