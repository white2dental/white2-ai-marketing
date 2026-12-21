/**
 * POST /api/studio-asset-ingest — Content Studio 비환자 PNG 내부 적재(업로드·등록·서버 검증 한 번에)
 *
 * 인증: 관리자 로그인 토큰(Authorization: Bearer <access token>), editor 이상. 처리부: netlify/lib/studio/ingestHandler.ts
 * 서비스 키는 서버 환경변수에서만 읽고 응답·로그에 남기지 않는다. 외부 AI·유료 API 호출 없음.
 */
import { handleIngest } from '../lib/studio/ingestHandler.ts';

export default (req: Request): Promise<Response> => handleIngest(req);

export const config = {
  path: '/api/studio-asset-ingest',
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
