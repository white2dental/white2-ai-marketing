/**
 * POST /api/publish-send — 확정한 이미지·영상을 매체 1곳에 올리기 시작한다(admin 이상, 운영 배포에서만). 본문 { post_id, channel, confirm_id, approved }
 * automation.switches.publishing 이 꺼져 있으면 DB 가 거부한다. 처리부: netlify/lib/publishing/send.ts
 */
import { startSend } from '../lib/publishing/send.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { serviceRpc } from '../lib/worker/server.ts';

export default (req: Request, context: { deploy?: { context?: string } }): Promise<Response> =>
  startSend(req, { rpc: serviceRpc(), secret: process.env[TRIGGER_SECRET_ENV] ?? null, fetchFn: fetch, now: Date.now, deployContext: context?.deploy?.context ?? null });

export const config = {
  path: '/api/publish-send',
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
