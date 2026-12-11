/**
 * POST /api/devloop — 개발 협업 자동화 실행기(Claude Code 클라우드 세션) 전용 브리지
 *
 * 인증: Authorization: Bearer w2d_<dev loop 전용 토큰>
 *   토큰은 owner 가 관리자 화면에서 발급하고, Claude Code 클라우드 환경의 "네트워크 비밀"(호스트: 운영 사이트 도메인)에만 저장한다.
 *   에이전트 프록시가 요청에 붙이므로 세션 안의 모델·명령은 토큰 값을 볼 수 없다.
 * 본문: { "action": "preflight" | "get_task" | "claim" | "progress" | "submit" | "fail" | "message", "args": { ... } }
 * 서버는 토큰만 DB(svc_devloop_call)로 넘긴다. 신원·허용 동작·대상 작업·발사 기록·결과 형식·민감 정보 검사는 DB 가 판정한다.
 * 서비스 키·운영 키는 이 함수 밖으로 나가지 않는다. 유료 AI API 를 호출하지 않는다.
 */
import { bearer, json, serviceRpc } from '../lib/worker/server.ts';

const MAX_BODY_BYTES = 64 * 1024;
const ACTIONS = new Set(['preflight', 'get_task', 'claim', 'progress', 'submit', 'fail', 'message']);

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!/^w2d_[0-9a-f]{64}$/.test(token)) return json(401, { ok: false, error: 'INVALID_TOKEN' });
  const rpc = serviceRpc();
  if (!rpc) return json(503, { ok: false, error: 'NOT_CONFIGURED' });

  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return json(413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
  let body: { action?: unknown; args?: unknown };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return json(400, { ok: false, error: 'INVALID_JSON' });
  }
  const action = typeof body.action === 'string' ? body.action : '';
  if (!ACTIONS.has(action)) return json(400, { ok: false, error: 'ACTION_NOT_ALLOWED' });
  const args = body.args ?? {};
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return json(400, { ok: false, error: 'INVALID_ARGS' });

  try {
    const r = await rpc.call<{ ok: boolean; error?: string }>('svc_devloop_call', { p_token: token, p_action: action, p_args: args },
                                                             { timeoutMs: 15_000 });
    const status = r.ok ? 200
      : r.error === 'RATE_LIMITED' ? 429
      : r.error === 'INVALID_TOKEN' || r.error === 'AGENT_MISMATCH' ? 401
      : r.error === '42501' ? 403
      : r.error === '55000' || r.error === '55P03' ? 409
      : 400;
    return json(status, r, status === 429 ? { 'retry-after': '60' } : {});
  } catch {
    return json(502, { ok: false, error: 'UPSTREAM_ERROR' });
  }
};

// POST 만, 방문자 IP·도메인별 분당 60회(실행기 1개 기준 충분). DB 는 토큰별 분당 30회로 다시 제한
export const config = {
  path: '/api/devloop',
  method: 'POST',
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
