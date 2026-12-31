/**
 * 백그라운드 함수 — 정기 자동 실행 워커 (Phase 2-C, docs/AUTOMATION.md 11절)
 *
 * POST /api/collab-worker-run  (플랫폼이 즉시 202 응답, 최대 15분 실행)
 * 브라우저·외부에서 실행할 수 없다: 예약 함수가 서버 전용 비밀(SCHEDULER_TRIGGER_SECRET)로 서명한 요청만,
 * 발급 5분 이내, DB 의 1회용 nonce 가 남아 있을 때만 실행한다(재전송·플랫폼 재시도 거부).
 * 실행 내용은 관리자 수동 1회 실행과 같은 워커 엔진(runTick, trigger='scheduled')이며 비상 정지·실제 호출 스위치·
 * 예산 예약·작업 유형 제한이 그대로 적용된다. 자동 제작에 할 일이 남으면 같은 확인을 거쳐 이어서 실행한다(kick.ts). 예외를 밖으로 던지지 않는다(플랫폼 자동 재시도 방지).
 */
import { runWorkerChain } from '../lib/worker/kick.ts';
import { SIGNATURE_HEADER, TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { providerFromEnv, serviceRpc, workerAgents } from '../lib/worker/server.ts';

interface NetlifyContext {
  deploy?: { id?: string; context?: string; published?: boolean };
}

export default async (req: Request, context: NetlifyContext): Promise<void> => {
  try {
    if (req.method !== 'POST') return;
    const rpc = serviceRpc();
    if (!rpc) {
      console.warn('[collab-worker-run] 연결 미설정: SUPABASE_SERVICE_ROLE_KEY 없음');
      return;
    }
    const body = await req.text();
    const runs = await runWorkerChain(
      { body: body.slice(0, 4096), signature: req.headers.get(SIGNATURE_HEADER) },
      { rpc, secret: process.env[TRIGGER_SECRET_ENV] ?? null, agents: workerAgents(), providerFor: (p) => providerFromEnv(p) },
      { id: context?.deploy?.id ?? null, context: context?.deploy?.context ?? null, published: context?.deploy?.published ?? null },
    );
    for (const r of runs) console.warn(`[collab-worker-run] accepted=${r.accepted} status=${r.status ?? '-'} reason=${r.reason ?? '-'} run=${r.run_id ?? '-'}`);
  } catch (e) {
    console.error(`[collab-worker-run] 처리 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

// POST 만 호출(그 외 메서드는 함수가 실행되지 않음), 방문자 IP·도메인별 분당 10회 제한(예약 트리거는 5분에 1회).
// 공개 경로이므로 서명 위조 요청도 함수 실행량은 발생할 수 있다 → 위 제한으로 줄이고, 실행·AI 호출은 서명·nonce 로 차단
export const config = {
  path: '/api/collab-worker-run',
  background: true,
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
