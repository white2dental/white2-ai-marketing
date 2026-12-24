/** GET·POST /api/youtube-oauth/callback — YouTube 공식 채널 OAuth(읽기 전용). 처리부: netlify/lib/youtube/oauth.ts */
import { handleCallback } from '../lib/youtube/oauth.ts';
import { stateStore } from '../lib/youtube/state-store.ts';

// state 저장소는 두 함수가 같은 주입 지점에서 받는다. 운영 저장소는 후속 작업이라 지금은 거부된다(미연동).
export default (req: Request): Promise<Response> => handleCallback(req, { store: stateStore() });

export const config = {
  path: '/api/youtube-oauth/callback',
  method: ['GET', 'POST'],
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
