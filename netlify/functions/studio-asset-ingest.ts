/** POST /api/studio-asset-ingest — 승인 비환자 PNG fixture 내부 적재(editor 이상 토큰). 처리부: netlify/lib/studio/ingestHandler.ts */
import { handleIngest } from '../lib/studio/ingestHandler.ts';

export default (req: Request): Promise<Response> => handleIngest(req);

export const config = {
  path: '/api/studio-asset-ingest',
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
