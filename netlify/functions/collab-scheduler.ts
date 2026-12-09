/**
 * 예약 함수 — 정기 자동 실행 점검 (Phase 2-C, docs/AUTOMATION.md 11절)
 *
 * 5분마다(UTC) 실행. 운영(published) 배포에서만 플랫폼이 예약대로 실행한다. URL 로 직접 호출할 수 없다.
 * 하는 일: 서버에 신호를 남기고(배포 근거) "지금 실행할 차례인가"를 서버가 판정 → 차례면 서명된 1회용 트리거를
 *         백그라운드 워커(/api/collab-worker-run)로 보낸 뒤 바로 끝난다(30초 제한 안, AI 호출 없음).
 * 정기 실행 스위치(automation.schedule)는 기본 OFF 이며 owner 만 켤 수 있다. OFF·비상 정지·실제 호출 스위치 OFF 이면
 * 서버가 차단 사유만 기록하고 아무것도 실행하지 않는다.
 *
 * 필요 환경변수(서버 전용, Functions 범위): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SCHEDULER_TRIGGER_SECRET(32자 이상)
 */
import { runSchedulerCheck, TRIGGER_SECRET_ENV } from '../lib/worker/scheduler.ts';
import { serviceRpc } from '../lib/worker/server.ts';

interface NetlifyContext {
  deploy?: { id?: string; context?: string; published?: boolean };
  site?: { url?: string };
}

export default async (_req: Request, context: NetlifyContext): Promise<void> => {
  const rpc = serviceRpc();
  if (!rpc) {
    console.warn('[collab-scheduler] 연결 미설정: SUPABASE_SERVICE_ROLE_KEY 없음 — 점검하지 않음');
    return;
  }
  try {
    const r = await runSchedulerCheck({
      rpc,
      secret: process.env[TRIGGER_SECRET_ENV] ?? null,
      siteUrl: context?.site?.url ?? process.env.URL ?? null,
      deploy: {
        id: context?.deploy?.id ?? null,
        context: context?.deploy?.context ?? null,
        published: typeof context?.deploy?.published === 'boolean' ? context.deploy.published : null,
      },
      fetchFn: fetch,
    });
    // 비밀 값·nonce 는 기록하지 않는다
    console.warn(`[collab-scheduler] dispatched=${r.dispatched} reason=${r.reason ?? '-'} run=${r.run_id ?? '-'}`);
  } catch (e) {
    console.error(`[collab-scheduler] 점검 실패: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
};

// 반드시 문자열 리터럴. Netlify 빌드는 config 를 정적 분석하므로 import 한 상수·변수·표현식을 쓰면 schedule 이
// 함수 manifest 에 실리지 않아 예약 함수로 등록되지 않는다(일반 함수로 배포됨 — Phase 2-C 핫픽스 원인).
// 값은 SCHEDULER_CRON 과 같아야 하며 tests/worker-scheduler.test.ts·scripts/verify-netlify-functions.mjs 가 확인한다.
export const config = { schedule: '*/5 * * * *' };
