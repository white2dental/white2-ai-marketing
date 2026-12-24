/** GET·POST /api/sns-connections — SNS 공식 API 연결 확인(읽기 전용, admin 이상). 처리부: netlify/lib/publishing/snsHandler.ts */
import { handleSnsConnections } from '../lib/publishing/snsHandler.ts';

export default (req: Request): Promise<Response> => handleSnsConnections(req);

export const config = {
  path: '/api/sns-connections',
  method: ['GET', 'POST'],
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
