/** POST /api/media-review-run — media-review 가 서명한 검수 1건을 실행한다(백그라운드). 결과는 media_reviews 에 남고, 통과하면 확정할 때 승인한 매체에 이어서 올린다 */
import { handleReviewRun } from '../lib/publishing/mediaReview.ts';
import { sendApproved } from '../lib/publishing/send.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { providerFromEnv, serviceRpc, supabaseUrl } from '../lib/worker/server.ts';

export default async (req: Request): Promise<void> => {
  try {
    const rpc = serviceRpc(), url = supabaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const deps = rpc && url && key ? { rpc, store: { fetchFn: fetch, supabaseUrl: url, serviceKey: key }, provider: providerFromEnv } : null;
    const secret = process.env[TRIGGER_SECRET_ENV] ?? null;
    const onPass = rpc && secret ? (id: string) => sendApproved(id, req.url, { rpc, secret, fetchFn: fetch, now: Date.now }) : undefined;
    console.warn(`[media-review-run] ${await handleReviewRun(req, { deps, secret, now: Date.now(), onPass })}`);
  } catch (e) {
    // 예외를 밖으로 던지면 플랫폼이 자동으로 다시 실행한다
    console.error(`[media-review-run] 처리 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

export const config = {
  path: '/api/media-review-run',
  background: true,
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
