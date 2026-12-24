/** POST /api/youtube-oauth/start — YouTube 공식 채널 OAuth(읽기 전용). 처리부: netlify/lib/youtube/oauth.ts */
import { handleStart } from '../lib/youtube/oauth.ts';

// state 1회 사용 저장소는 후속 작업(운영 DB 변경 필요). 연결 전에는 항상 거부된다.
export default (req: Request): Promise<Response> => handleStart(req, { store: null });

export const config = {
  path: '/api/youtube-oauth/start',
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
