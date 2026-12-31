/** POST /api/publish-send-run — publish-send 가 선점하고 서명한 전송 1건을 실행한다(백그라운드). 결과는 publish_deliveries 에 남는다 */
import { mediaUrl } from '../lib/publishing/mediaStore.ts';
import { runSend } from '../lib/publishing/send.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { serviceRpc, supabaseUrl } from '../lib/worker/server.ts';

export default async (req: Request): Promise<void> => {
  try {
    const rpc = serviceRpc(), url = supabaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const send = rpc && url && key ? { rpc, url: (path: string) => mediaUrl({ fetchFn: fetch, supabaseUrl: url, serviceKey: key }, path) } : null;
    const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    console.warn(`[publish-send-run] ${await runSend(req, { send, secret: process.env[TRIGGER_SECRET_ENV] ?? null, now: Date.now(), fetchFn: fetch, pause })}`);
  } catch (e) {
    // 예외를 밖으로 던지면 플랫폼이 자동으로 다시 실행한다
    console.error(`[publish-send-run] 처리 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

export const config = {
  path: '/api/publish-send-run',
  background: true,
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
