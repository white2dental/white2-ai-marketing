/** GET 연결 상태 · POST 인증 시작 — /api/tiktok-oauth (admin 이상 로그인 토큰). 처리부: netlify/lib/tiktok/oauth.ts */
import { handleTikTok } from '../lib/tiktok/oauth.ts';

export default (req: Request): Promise<Response> => handleTikTok(req);

export const config = {
  path: '/api/tiktok-oauth',
  method: ['GET', 'POST'],
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
