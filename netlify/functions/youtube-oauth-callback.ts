/** GET·POST /api/youtube-oauth/callback — YouTube 공식 채널 OAuth(읽기 전용). 처리부: netlify/lib/youtube/oauth.ts */
import { handleCallback, stateStoreFromEnv } from '../lib/youtube/oauth.ts';

// state 저장소는 두 함수가 같은 DB 함수를 쓴다. 서버 키·마이그레이션(20261224000100)이 없으면 거부된다.
export default (req: Request): Promise<Response> => handleCallback(req, { store: stateStoreFromEnv() });

export const config = {
  path: '/api/youtube-oauth/callback',
  method: ['GET', 'POST'],
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
