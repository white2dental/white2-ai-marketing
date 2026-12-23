/**
 * /api/sns-connections — admin 이상만.
 *   GET : 채널별 토큰 설정 여부·확인 차단 여부와 필요한 환경변수 이름(외부 호출 없음)
 *   POST: { channel } 1개를 공식 API 로 읽기 전용 확인
 */
import { bearer, json, verifyAdmin } from '../worker/server.ts';
import { checkSnsConnection, SNS_CHANNELS, SNS_ENV, snsCheckBlocked, snsConfigured } from './snsConnections.ts';

export async function handleSnsConnections(req: Request, fetchFn: typeof fetch = fetch): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });
  const user = await verifyAdmin(token, fetchFn);
  if (user === 'unreachable') return json(502, { ok: false, error: 'AUTH_UNREACHABLE' });
  if (!user) return json(401, { ok: false, error: 'unauthorized' });
  if (user.role !== 'admin' && user.role !== 'owner') return json(403, { ok: false, error: 'FORBIDDEN' });

  if (req.method === 'GET') {
    return json(200, { ok: true, channels: SNS_CHANNELS.map((c) => ({ channel: c, configured: snsConfigured(c), blocked: snsCheckBlocked(c), env: SNS_ENV[c] })) });
  }
  const body = (await req.json().catch(() => null)) as { channel?: unknown } | null;
  const channel = SNS_CHANNELS.find((c) => c === body?.channel);
  if (!channel) return json(400, { ok: false, error: 'INVALID_CHANNEL' });
  const result = await checkSnsConnection(channel, fetchFn);
  // 결과 코드만 기록(계정·토큰·URL 없음)
  console.warn(JSON.stringify({ event: 'sns_connection_check', channel, status: result.status, code: result.code, api_code: result.api_code }));
  return json(200, { ok: true, checked_at: new Date().toISOString(), result });
}
