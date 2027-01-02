/**
 * POST /api/image-run — AI 이미지 제작 시작 또는 이어서 확인(admin 이상, 운영 배포에서만).
 * Runway 전송 스위치(runway-gate.ts)가 꺼져 있는 동안은 NOT_CONNECTED 로 끝난다. 처리부: netlify/lib/production/imageRun.ts
 */
import { startImageRun } from '../lib/production/imageRun.ts';
import { RUNWAY_KEY_ENV } from '../lib/production/runway.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { envSet, serviceRpc } from '../lib/worker/server.ts';

export default (req: Request, context: { deploy?: { context?: string } }): Promise<Response> =>
  startImageRun(req, { rpc: serviceRpc(), secret: process.env[TRIGGER_SECRET_ENV] ?? null, fetchFn: fetch, now: Date.now, deployContext: context?.deploy?.context ?? null, keySet: envSet(RUNWAY_KEY_ENV) });

export const config = {
  path: '/api/image-run',
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
