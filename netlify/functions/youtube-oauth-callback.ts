/** GET·POST /api/youtube-oauth/callback — YouTube 공식 채널 OAuth(채널 확인 / 비공개 업로드 동의). 처리부: netlify/lib/youtube/oauth.ts */
import { handleCallback } from '../lib/youtube/oauth.ts';
import { stateStore } from '../lib/youtube/state-store.ts';
import { uploadStore } from '../lib/youtube/upload-store.ts';

// state 저장소는 두 함수가 같은 주입 지점에서 받는다.
export default (req: Request): Promise<Response> => handleCallback(req, { store: stateStore(), uploads: uploadStore() });

export const config = {
  path: '/api/youtube-oauth/callback',
  method: ['GET', 'POST'],
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
