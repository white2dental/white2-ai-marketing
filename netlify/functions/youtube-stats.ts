/** GET /api/youtube-stats — YouTube 공식 채널 공개 통계(읽기 전용, admin 이상). 처리부: netlify/lib/youtube/stats.ts */
import { handleYouTubeStats } from '../lib/youtube/stats.ts';

export default (req: Request): Promise<Response> => handleYouTubeStats(req);

export const config = {
  path: '/api/youtube-stats',
  method: 'GET',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
