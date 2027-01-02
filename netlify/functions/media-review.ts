/**
 * POST /api/media-review — 업로드 파일의 실제 검수를 시작한다(editor 이상, 운영 배포에서만). 본문 { post_id }
 * automation.switches.quality_review 가 꺼져 있으면 DB 가 거부한다. 처리부: netlify/lib/publishing/mediaReview.ts
 */
import { startReview } from '../lib/publishing/mediaReview.ts';
import { PROVIDER_KEY_ENV } from '../lib/worker/providers.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { envSet, serviceRpc } from '../lib/worker/server.ts';

export default (req: Request, context: { deploy?: { context?: string } }): Promise<Response> =>
  startReview(req, { rpc: serviceRpc(), secret: process.env[TRIGGER_SECRET_ENV] ?? null, fetchFn: fetch, now: Date.now, deployContext: context?.deploy?.context ?? null, keySet: envSet(PROVIDER_KEY_ENV.google) });

export const config = {
  path: '/api/media-review',
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
