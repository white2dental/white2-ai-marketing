/**
 * POST /api/publish-media-check — 업로드 파일을 서버가 실제 바이트로 확인한다(editor 이상). 본문 { "media_id": "<uuid>" }
 * 외부 매체·유료 API 호출 없음. 서비스 키는 서버에만 있고 응답·로그에 남기지 않는다.
 */
import { checkMedia } from '../lib/publishing/mediaStore.ts';
import { bearer, json, serviceRpc, supabaseUrl, verifyAdmin } from '../lib/worker/server.ts';

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });
  const user = await verifyAdmin(token);
  if (user === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!user || user.role === 'viewer') return json(403, { ok: false, error: 'forbidden' });
  const rpc = serviceRpc(), url = supabaseUrl(), key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!rpc || !url || !key) return json(503, { ok: false, error: 'NOT_CONFIGURED' });
  const body = (await req.json().catch(() => null)) as { media_id?: unknown } | null;
  if (typeof body?.media_id !== 'string' || !/^[0-9a-f-]{36}$/.test(body.media_id)) return json(400, { ok: false, error: 'INVALID_INPUT' });
  try {
    const r = await checkMedia({ rpc, fetchFn: fetch, supabaseUrl: url, serviceKey: key }, body.media_id, user.userId);
    return json(r.ok ? 200 : 409, r);
  } catch {
    return json(502, { ok: false, error: 'CHECK_FAILED' });
  }
};

export const config = {
  path: '/api/publish-media-check',
  method: 'POST',
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
