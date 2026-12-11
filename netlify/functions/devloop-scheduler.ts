/**
 * 예약 함수 — 개발 협업 자동화 점검 (docs/DEV_AUTOMATION.md)
 *
 * 5분마다(UTC), 운영(published) 배포에서만 플랫폼이 실행한다. URL 로 직접 호출할 수 없다.
 * 하는 일: svc_devloop_poll(회수·판정) → 개발 작업이면 Claude Code 예약 작업 /fire 1회, 결과가 있으면 검수 트리거 1회 → 종료.
 * 스위치 automation.devloop.enabled(기본 OFF, owner)·비상 정지 2종이 서버에서 다시 검사된다.
 * 실행기 연결이 없으면(아래 환경변수 미설정) poll 도 하지 않는다.
 *
 * 필요 환경변수(서버 전용, Functions 범위): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SCHEDULER_TRIGGER_SECRET,
 *   DEVLOOP_ROUTINE_FIRE_URL(예약 작업 API 트리거 주소), DEVLOOP_ROUTINE_TOKEN(예약 작업 API 토큰)
 */
import { ROUTINE_TOKEN_ENV, ROUTINE_URL_ENV, runDevloopCheck } from '../lib/devloop/dispatcher.ts';
import { TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { serviceRpc } from '../lib/worker/server.ts';

interface NetlifyContext {
  deploy?: { id?: string; context?: string; published?: boolean };
  site?: { url?: string };
}

export default async (_req: Request, context: NetlifyContext): Promise<void> => {
  const rpc = serviceRpc();
  if (!rpc) {
    console.warn('[devloop-scheduler] 연결 미설정: SUPABASE_SERVICE_ROLE_KEY 없음');
    return;
  }
  try {
    const r = await runDevloopCheck({
      rpc,
      fetchFn: fetch,
      fireUrl: process.env[ROUTINE_URL_ENV] ?? null,
      fireToken: process.env[ROUTINE_TOKEN_ENV] ?? null,
      triggerSecret: process.env[TRIGGER_SECRET_ENV] ?? null,
      siteUrl: context?.site?.url ?? process.env.URL ?? null,
      deploy: {
        id: context?.deploy?.id ?? null,
        published: context?.deploy?.context === 'production' && context?.deploy?.published === true,
      },
    });
    console.warn(`[devloop-scheduler] reason=${r.reason ?? '-'} fired=${r.fired.length} reviews=${r.review_triggers.length}`);
  } catch (e) {
    console.error(`[devloop-scheduler] 점검 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

// 반드시 문자열 리터럴(Netlify 정적 분석). DEVLOOP_CRON 과 같아야 한다(tests/devloop.test.ts 확인)
export const config = { schedule: '*/5 * * * *' };
