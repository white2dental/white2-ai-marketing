/**
 * POST /api/agent — 에이전트(GPT·Claude) 전용 게이트웨이
 *
 * 인증: Authorization: Bearer w2a_<에이전트 토큰>   (관리자가 owner 화면에서 발급, 평문은 1회만 표시)
 * 본문: { "action": "inbox" | "claim_task" | ..., "args": { ... } }
 *
 * 서버는 토큰만 DB(svc_agent_call)로 전달하고, 에이전트 신원은 DB 가 토큰 해시로 결정한다.
 * 본문에 agent 이름을 넣어도 무시된다(자기 신고 신원 불가). 워커 전용 표시(via, tick_id)는 외부 호출에서 제거한다.
 * 유료 AI API 를 호출하지 않는다.
 *
 * approve_dev_task {task_id, head_sha, comment?}: owner 위임이 켜진 동안만 되는 "내부 개발 승인"(svc_agent_dev_approve).
 * 작업실 상태만 완료로 바꾸며 병합·배포·운영 적용은 하지 않는다. 판정은 모두 DB 가 저장된 검수 증거로 한다.
 */
import { bearer, json, serviceRpc } from '../lib/worker/server.ts';

const MAX_BODY_BYTES = 64 * 1024;
const ACTIONS = new Set([
  'heartbeat', 'inbox', 'get_task', 'claim_task', 'update_progress', 'submit_result',
  'fail_run', 'post_message', 'submit_review', 'create_task', 'approve_dev_task',
]);

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!/^w2a_[0-9a-f]{64}$/.test(token)) return json(401, { ok: false, error: 'INVALID_TOKEN' });

  const rpc = serviceRpc();
  if (!rpc) return json(503, { ok: false, error: 'NOT_CONFIGURED', message: '연결 미설정: 서버 환경변수(SUPABASE_SERVICE_ROLE_KEY)가 없습니다.' });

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
  // 외부 에이전트는 워커 채널을 사칭할 수 없음
  const { via: _via, tick_id: _tick, ...clean } = args as Record<string, unknown>;
  void _via;
  void _tick;

  try {
    const r = action === 'approve_dev_task'
      ? await rpc.call<{ ok: boolean; error?: string }>('svc_agent_dev_approve', { p_token: token, p_args: clean })
      : await rpc.call<{ ok: boolean; error?: string }>('svc_agent_call', { p_token: token, p_action: action, p_args: clean });
    const status = r.ok ? 200
      : r.error === 'RATE_LIMITED' ? 429
      : r.error === 'INVALID_TOKEN' || r.error === 'TOKEN_REVOKED' || r.error === 'TOKEN_EXPIRED' ? 401
      : r.error === '42501' || r.error === 'DELEGATION_OFF' || r.error === 'AGENT_NOT_DELEGATED' ? 403
      : 400;
    return json(status, r, status === 429 ? { 'retry-after': '60' } : {});
  } catch {
    return json(502, { ok: false, error: 'UPSTREAM_ERROR' });
  }
};

export const config = { path: '/api/agent' };
