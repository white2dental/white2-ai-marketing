/** POST /api/devloop-intent {task_id, head_sha} — GPT 승인 의사 기록(위임 토큰 전용, docs/devloop/APPROVAL_INTENT.md) */
import { GITHUB_TOKEN_ENV, GitHubRestReader } from '../lib/devloop/github.ts';
import { recordIntent } from '../lib/devloop/intent.ts';
import { bearer, envSet, json, serviceRpc } from '../lib/worker/server.ts';

export default async (req: Request): Promise<Response> => {
  const token = bearer(req);
  if (!/^w2d_[0-9a-f]{64}$/.test(token)) return json(401, { ok: false, error: 'INVALID_TOKEN' });
  const b = (await req.json().catch(() => null)) as { task_id?: unknown; head_sha?: unknown } | null;
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(String(b?.task_id)) || !/^[0-9a-f]{40}$/.test(String(b?.head_sha))) {
    return json(400, { ok: false, error: 'INVALID_ARGS' });
  }
  const rpc = serviceRpc();
  if (!rpc) return json(503, { ok: false, error: 'NOT_CONFIGURED' });
  try {
    const gh = envSet(GITHUB_TOKEN_ENV) ? new GitHubRestReader(process.env[GITHUB_TOKEN_ENV]!.trim()) : null;
    const r = await recordIntent(rpc, gh, token, String(b!.task_id), String(b!.head_sha));
    return json(r.ok ? 200 : r.error === 'INVALID_TOKEN' ? 401 : 409, r);
  } catch {
    return json(502, { ok: false, error: 'UPSTREAM_ERROR' });
  }
};

export const config = {
  path: '/api/devloop-intent', method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
