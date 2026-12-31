/** 자동 제작 즉시 실행(관리자 요청)과 이어서 실행(백그라운드 워커). 차례 판정은 DB 의 svc_sched_kick */
import { runScheduledWorker, runSchedulerCheck, signTrigger, validSecret, type DeployInfo, type SchedulerDeps, type WorkerRunDeps, type WorkerRunReport } from './scheduler.ts';
import type { Rpc } from './engine.ts';
import { bearer, json, verifyAdmin } from './server.ts';

export async function handleKick(req: Request, deps: Omit<SchedulerDeps, 'rpc'> & { rpc: Rpc | null }): Promise<Response> {
  const token = bearer(req);
  if (!token) return json(401, { error: 'unauthorized' });
  const user = await verifyAdmin(token, deps.fetchFn);
  if (user === 'unreachable') return json(502, { error: 'AUTH_UNREACHABLE' });
  if (!user) return json(401, { error: 'unauthorized' });
  if (!['editor', 'admin', 'owner'].includes(user.role)) return json(403, { error: 'forbidden' });
  if (!deps.rpc) return json(503, { error: 'NOT_CONFIGURED' });
  try {
    const r = await runSchedulerCheck({ ...deps, rpc: deps.rpc }, 'svc_sched_kick');
    return json(202, { started: r.dispatched, reason: r.reason });
  } catch {
    return json(502, { error: 'KICK_FAILED' });
  }
}

/** 백그라운드 함수 15분 제한: 1회 최대 4분이므로 10분 안에서만 다음 회를 시작한다 */
export const CHAIN_WINDOW_MS = 600_000;
export const CHAIN_MAX_RUNS = 8;

/** 1회 실행한 뒤, 문제없이 처리한 것이 있고 자동 제작에 할 일이 남았으면 이어서 실행한다. 실패가 있으면 멈추고 다음 정기 실행에 맡긴다 */
export async function runWorkerChain(req: { body: string; signature: string | null }, deps: WorkerRunDeps, deploy: DeployInfo, run = runScheduledWorker): Promise<WorkerRunReport[]> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const runs = [await run(req, deps)];
  while (runs.length < CHAIN_MAX_RUNS && now() - startedAt < CHAIN_WINDOW_MS && validSecret(deps.secret)) {
    const last = runs[runs.length - 1];
    const kinds = last.tick?.events.map((e) => e.kind) ?? [];
    if (last.status !== 'completed' || !kinds.some((k) => k === 'executed' || k === 'reviewed')) break;
    const p = await deps.rpc.call<{ due: boolean; run_id: string | null; nonce: string | null }>('svc_sched_kick', {
      p_deploy_id: deploy.id, p_deploy_context: deploy.context, p_published: deploy.published, p_trigger_ready: true,
    }, { timeoutMs: 8_000 }).catch(() => null);   // 확인하지 못하면 다음 정기 실행이 이어받는다
    if (!p?.due) break;
    const body = JSON.stringify({ v: 1, run_id: p.run_id, nonce: p.nonce, ts: now() });
    runs.push(await run({ body, signature: signTrigger(deps.secret, body) }, deps));
  }
  return runs;
}
