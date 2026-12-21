/**
 * POST /api/studio-asset-ingest — 검증 PNG 내부 Storage 적재·자산 등록·서버 SHA 확인
 *
 * 인증: 관리자 로그인 토큰(Authorization: Bearer <access token>), editor 이상(studio-asset-verify 와 같은 기준).
 * 본문: { "content_id": "<진행 중 제작 건 uuid>", "source": "fixture" } — 서버가 만든 비환자 시험 PNG 만 적재.
 * 업로드·등록은 사용자 토큰(Storage 정책·RLS), 검증만 서버 키. 외부 AI·유료 API·발행 호출 없음.
 */
import { handleIngestRequest } from '../lib/studio/ingestEnv.ts';

export default (req: Request): Promise<Response> => handleIngestRequest(req);

export const config = {
  path: '/api/studio-asset-ingest',
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
