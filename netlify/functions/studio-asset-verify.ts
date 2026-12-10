/**
 * POST /api/studio-asset-verify — Content Studio 자산 서버 검증(SHA-256·실제 형식)
 *
 * 인증: 관리자 로그인 토큰(Authorization: Bearer <access token>), editor 이상.
 * 본문: { "asset_id": "<uuid>" }
 * 서비스 키는 서버 환경변수에서만 읽고 응답·로그에 남기지 않는다. 외부 AI·유료 API 호출 없음.
 */
import { verifyAsset } from '../lib/studio/assetVerify.ts';
import { bearer, json, serviceRpc, supabaseUrl, verifyAdmin } from '../lib/worker/server.ts';

const RANK: Record<string, number> = { viewer: 10, editor: 20, admin: 30, owner: 40 };

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });

  const user = await verifyAdmin(token);
  if (user === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!user || (RANK[user.role] ?? 0) < RANK.editor) return json(403, { ok: false, error: 'forbidden' });

  const rpc = serviceRpc();
  const url = supabaseUrl();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!rpc || !url || !key) return json(503, { ok: false, error: 'NOT_CONFIGURED', message: '연결 미설정: SUPABASE_SERVICE_ROLE_KEY 가 없습니다.' });

  let body: { asset_id?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json(400, { ok: false, error: 'INVALID_JSON' });
  }
  const assetId = typeof body.asset_id === 'string' ? body.asset_id : '';
  const r = await verifyAsset({ rpc, fetchFn: fetch, supabaseUrl: url, serviceKey: key }, assetId, user.userId);
  return json(r.ok ? 200 : r.error === 'INVALID_INPUT' ? 400 : 409, r);
};

export const config = {
  path: '/api/studio-asset-verify',
  method: 'POST',
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
