/** GET /api/tiktok-oauth/callback — TikTok 이 돌려보내는 고정 주소. 처리부: netlify/lib/tiktok/oauth.ts */
import { handleCallback } from '../lib/tiktok/oauth.ts';

export default (req: Request): Promise<Response> => handleCallback(req);

export const config = {
  path: '/api/tiktok-oauth/callback',
  method: 'GET',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
