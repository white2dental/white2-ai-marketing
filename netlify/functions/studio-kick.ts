/**
 * POST /api/studio-kick — 자동 제작을 정기 실행 차례를 기다리지 않고 바로 시작한다. editor 이상만.
 * 할 일이 있는지·비상 정지·예산은 서버(svc_sched_kick 과 기존 워커)가 판정한다. 실패해도 다음 정기 실행이 이어받는다.
 */
import { handleKick } from '../lib/worker/kick.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { serviceRpc } from '../lib/worker/server.ts';

interface NetlifyContext {
  deploy?: { id?: string; context?: string; published?: boolean };
  site?: { url?: string };
}

export default (req: Request, context: NetlifyContext): Promise<Response> => handleKick(req, {
  rpc: serviceRpc(),
  secret: process.env[TRIGGER_SECRET_ENV] ?? null,
  siteUrl: context?.site?.url ?? process.env.URL ?? null,
  deploy: { id: context?.deploy?.id ?? null, context: context?.deploy?.context ?? null, published: context?.deploy?.published ?? null },
  fetchFn: fetch,
});

export const config = {
  path: '/api/studio-kick',
  method: 'POST',
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
