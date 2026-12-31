/** POST /api/image-run-work — image-run 이 서명한 제작 1건을 실행한다(백그라운드). 결과는 image_runs 에 남는다 */
import { handleImageRun } from '../lib/production/imageRun.ts';
import { memoryLedger, RUNWAY_KEY_ENV, RunwayAdapter } from '../lib/production/runway.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { serviceRpc, supabaseUrl } from '../lib/worker/server.ts';

export default async (req: Request): Promise<void> => {
  try {
    const rpc = serviceRpc(), url = supabaseUrl(), serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY, apiKey = process.env[RUNWAY_KEY_ENV];
    // 한 번만 요청하는 보장은 DB(svc_imgrun_take·svc_image_dispatch)가 한다. 어댑터의 메모리 원장은 이 실행 안의 추가 방어다
    const deps = rpc && url && serviceKey && apiKey ? {
      rpc, store: { fetchFn: fetch, supabaseUrl: url, serviceKey }, provider: new RunwayAdapter({ apiKey, ledger: memoryLedger() }), pause: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    } : null;
    console.warn(`[image-run-work] ${await handleImageRun(req, { deps, secret: process.env[TRIGGER_SECRET_ENV] ?? null, now: Date.now() })}`);
  } catch (e) {
    // 예외를 밖으로 던지면 플랫폼이 자동으로 다시 실행한다
    console.error(`[image-run-work] 처리 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

export const config = {
  path: '/api/image-run-work',
  background: true,
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
