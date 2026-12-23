/**
 * 백그라운드 함수 — 개발 협업 자동화 독립 검수 (docs/DEV_AUTOMATION.md)
 *
 * POST /api/devloop-review-run (플랫폼이 즉시 202, 최대 15분)
 * 예약 함수가 SCHEDULER_TRIGGER_SECRET 으로 서명한 요청만, 발급 5분 이내만 처리한다.
 * 같은 결과(run)의 검수는 DB 가 1건만 허용하므로 재전송·플랫폼 재시도는 아무 일도 하지 않는다.
 * GitHub 읽기 토큰(DEVLOOP_GITHUB_TOKEN)으로 같은 SHA 의 diff 를 받아, 모의 모드면 규칙 판정, 실제 모드면 검수 에이전트
 * 플랫폼(기존 OPENAI_API_KEY)으로 1회 호출한다. 예산 예약·한도·정산은 기존 원장을 공유한다. 예외를 밖으로 던지지 않는다.
 */
import { REVIEW_SIGNATURE_HEADER, verifyReviewTrigger } from '../lib/devloop/dispatcher.ts';
import { GITHUB_TOKEN_ENV, GitHubRestReader } from '../lib/devloop/github.ts';
import { MERGE_TOKEN_ENV } from '../lib/devloop/merge.ts';
import { runDevloopReview } from '../lib/devloop/review.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { envSet, providerFromEnv, serviceRpc } from '../lib/worker/server.ts';

export default async (req: Request): Promise<void> => {
  try {
    if (req.method !== 'POST') return;
    const body = (await req.text()).slice(0, 2048);
    const v = verifyReviewTrigger(process.env[TRIGGER_SECRET_ENV] ?? null, body, req.headers.get(REVIEW_SIGNATURE_HEADER), Date.now());
    if (!v.ok) {
      console.warn(`[devloop-review-run] 거부: ${v.reason}`);
      return;
    }
    const rpc = serviceRpc();
    if (!rpc) {
      console.warn('[devloop-review-run] 연결 미설정: SUPABASE_SERVICE_ROLE_KEY 없음');
      return;
    }
    const github = envSet(GITHUB_TOKEN_ENV) ? new GitHubRestReader(process.env[GITHUB_TOKEN_ENV]!.trim()) : null;
    const mergeToken = envSet(MERGE_TOKEN_ENV) ? process.env[MERGE_TOKEN_ENV]!.trim() : null;
    const r = await runDevloopReview({ rpc, github, mergeToken, providerFor: (platform) => providerFromEnv(platform) }, v.payload.task_id, v.payload.run_id);
    console.warn(`[devloop-review-run] task=${r.task_id} outcome=${r.outcome} reason=${r.reason ?? '-'} task_status=${r.task_status ?? '-'} merge=${r.merge ?? '-'}`);
  } catch (e) {
    console.error(`[devloop-review-run] 처리 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

export const config = {
  path: '/api/devloop-review-run',
  background: true,
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
