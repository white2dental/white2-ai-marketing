/** POST /api/publish-recheck — 올린 게시물이 공식 계정에서 보이는지 다시 읽는다(admin 이상, 읽기 전용). 본문 { delivery_id }. 처리부: netlify/lib/publishing/send.ts */
import { checkSent } from '../lib/publishing/send.ts';
import { serviceRpc } from '../lib/worker/server.ts';

export default (req: Request): Promise<Response> => checkSent(req, { rpc: serviceRpc(), fetchFn: fetch, pause: async () => {} });

export const config = {
  path: '/api/publish-recheck',
  method: 'POST',
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
