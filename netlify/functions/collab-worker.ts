/**
 * POST /api/collab-worker — 관리자 수동 1회 실행 (Phase 2-B)
 *
 * 인증: Authorization: Bearer <Supabase 관리자 access token> (admin 이상)
 * 동작: 워커 엔진 1회(tick). 현재 설정(automation.worker.mode)에 따라
 *   - mock: 테스트 작업(is_test)만, 네트워크·비용 없음
 *   - live: 운영 작업, 예산 예약 후 실제 공급사 호출 (자동 실행 스위치·한도·모델·키가 모두 설정된 경우에만)
 *
 * 예약(정기) 실행 함수는 배포하지 않는다. 활성화는 GPT 검수 + 관리자 승인 후 별도 진행 (docs/AUTOMATION.md).
 * Netlify 동기 함수 제한(60초)을 넘지 않도록 경과 시간 기준 deadline(50초)을 적용한다: 남은 시간이 호출 1회(설정 최대 40초)
 * + 기록 여유(5초)보다 짧으면 호출하지 않고 다음 실행으로 미룬다. 기본 설정(25초)에서는 tick 당 실제 호출이 사실상 1회다.
 */
import { runTick, SYNC_TICK_BUDGET_MS } from '../lib/worker/engine.ts';
import { bearer, json, providerFromEnv, serviceRpc, verifyAdmin, workerAgents } from '../lib/worker/server.ts';

const RANK: Record<string, number> = { viewer: 10, editor: 20, admin: 30, owner: 40 };

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });

  const admin = await verifyAdmin(token);
  if (admin === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!admin || (RANK[admin.role] ?? 0) < RANK.admin) return json(403, { ok: false, error: 'forbidden' });

  const rpc = serviceRpc();
  if (!rpc) return json(503, { ok: false, error: 'NOT_CONFIGURED', message: '연결 미설정: SUPABASE_SERVICE_ROLE_KEY 가 없습니다.' });
  const agents = workerAgents();
  if (agents.length === 0) {
    return json(503, { ok: false, error: 'NOT_CONFIGURED', message: '연결 미설정: 워커용 에이전트 토큰(AGENT_TOKEN_GPT_MAIN / AGENT_TOKEN_CLAUDE_MAIN / AGENT_TOKEN_GEMINI_MAIN)이 없습니다.' });
  }

  try {
    const report = await runTick(
      { rpc, agents, providerFor: (p) => providerFromEnv(p), executorRef: 'netlify collab-worker (manual)' },
      { trigger: 'manual', requestedBy: admin.userId, budgetMs: SYNC_TICK_BUDGET_MS },
    );
    return json(200, { ok: true, report });
  } catch (e) {
    return json(500, { ok: false, error: 'WORKER_ERROR', message: e instanceof Error ? e.message.slice(0, 300) : 'unknown' });
  }
};

export const config = { path: '/api/collab-worker' };
