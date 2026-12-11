/**
 * 개발 협업 자동화 — 예약 점검(devloop-scheduler, 5분) · 실행기 발사 · 검수 트리거
 *
 * 예약 함수는 30초 제한: 서버 판정(svc_devloop_poll) → (개발) Claude Code 예약 작업 /fire 1회 → (검수) 서명된 트리거 1회 → 종료.
 * 실제 개발은 Claude Code 클라우드 세션이, 실제 검수는 백그라운드 함수(15분)가 한다.
 *
 * 실행기에 넘기는 것은 작업 ID·발사 ID 뿐이다(지시 원문·비밀 없음). 세션은 /api/devloop 로 지시를 직접 조회한다.
 * /fire 의 text 는 세션에 "신뢰하지 않는 데이터"로 감싸져 전달되므로, 예약 작업 프롬프트가 이 형식만 읽도록 한다
 * (docs/devloop/ROUTINE_PROMPT.md).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';
import type { FetchLike } from '../worker/providers.ts';
import { signTrigger, validSecret } from '../worker/scheduler.ts';

export const DEVLOOP_CRON = '*/5 * * * *';
export const ROUTINE_URL_ENV = 'DEVLOOP_ROUTINE_FIRE_URL';
export const ROUTINE_TOKEN_ENV = 'DEVLOOP_ROUTINE_TOKEN';
export const REVIEW_TRIGGER_PATH = '/api/devloop-review-run';
export const REVIEW_SIGNATURE_HEADER = 'x-w2-devloop-signature';
export const ROUTINE_BETA = 'experimental-cc-routine-2026-04-01';
const FIRE_URL = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]{10,64}\/fire$/;
const FIRE_TIMEOUT_MS = 12_000;
const TRIGGER_TIMEOUT_MS = 8_000;
const TRIGGER_MAX_AGE_MS = 300_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface DevloopSchedulerDeps {
  rpc: Rpc;
  fetchFn: FetchLike;
  fireUrl: string | null;
  fireToken: string | null;
  triggerSecret: string | null;
  siteUrl: string | null;
  deploy: { id: string | null; published: boolean | null };
  now?: () => number;
}

export interface DevloopSchedulerReport {
  reason: string | null;
  fired: Array<{ dispatch_id: string; task_id: string; ok: boolean; http_status: number | null; error: string | null }>;
  review_triggers: Array<{ task_id: string; ok: boolean; error: string | null }>;
}

interface PollResult {
  ok: boolean;
  reason: string | null;
  fire: Array<{ dispatch_id: string; task_id: string; attempt_no: number; fire_no: number }>;
  review: Array<{ task_id: string; run_id: string }>;
}

export function validFireUrl(u: string | null | undefined): u is string {
  return typeof u === 'string' && FIRE_URL.test(u.trim());
}

/** 예약 작업 프롬프트가 읽는 형식(고정). 다른 내용은 넣지 않는다 */
export function fireText(taskId: string, dispatchId: string): string {
  return `W2_DEVLOOP task_id=${taskId} dispatch_id=${dispatchId}`;
}

export async function runDevloopCheck(deps: DevloopSchedulerDeps): Promise<DevloopSchedulerReport> {
  const report: DevloopSchedulerReport = { reason: null, fired: [], review_triggers: [] };
  const now = deps.now ?? Date.now;
  // 실행기 연결(발사 주소·토큰)과 검수 트리거(서명 비밀·https 주소)가 모두 준비되지 않으면 서버 상태를 바꾸지 않는다
  //   (발사 실패로 시도를 소모하지 않도록 poll 자체를 하지 않음)
  let base: URL | null = null;
  try {
    const u = new URL(deps.siteUrl ?? '');
    base = u.protocol === 'https:' ? u : null;
  } catch {
    base = null;
  }
  if (!validFireUrl(deps.fireUrl) || !deps.fireToken || deps.fireToken.trim().length < 20) {
    report.reason = 'ROUTINE_NOT_CONFIGURED';
    return report;
  }
  if (!validSecret(deps.triggerSecret) || !base) {
    report.reason = 'REVIEW_TRIGGER_NOT_CONFIGURED';
    return report;
  }

  const p = await deps.rpc.call<PollResult>('svc_devloop_poll', { p_deploy_id: deps.deploy.id, p_published: deps.deploy.published === true },
                                            { timeoutMs: 8_000 });
  report.reason = p.reason;

  for (const f of p.fire ?? []) {
    if (!UUID.test(f.task_id) || !UUID.test(f.dispatch_id)) continue;
    let ok = false;
    let status: number | null = null;
    let sessionUrl: string | null = null;
    let error: string | null = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FIRE_TIMEOUT_MS);
    try {
      const res = await deps.fetchFn(deps.fireUrl.trim(), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${deps.fireToken.trim()}`,
          'anthropic-beta': ROUTINE_BETA,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: fireText(f.task_id, f.dispatch_id) }),
        signal: ctrl.signal,
        redirect: 'error',
      });
      status = res.status;
      const body = (await res.json().catch(() => null)) as { claude_code_session_url?: unknown } | null;
      ok = res.ok;
      if (typeof body?.claude_code_session_url === 'string') sessionUrl = body.claude_code_session_url.slice(0, 500);
      if (!ok) error = `FIRE_HTTP_${res.status}`;
    } catch {
      error = ctrl.signal.aborted ? 'FIRE_TIMEOUT' : 'FIRE_SEND_FAILED';
    } finally {
      clearTimeout(timer);
    }
    // 발사 결과 기록(멱등). 시간 초과는 실제로 시작됐을 수 있으나 실패로 기록 → 점유가 들어오지 않으면 회수, 들어오면
    //   발사 기록이 없어 점유가 거부된다(이중 실행 차단). 다음 점검에서 같은 시도의 다음 발사로 재시도
    try {
      await deps.rpc.call('svc_devloop_fired', { p_dispatch_id: f.dispatch_id, p_ok: ok, p_http_status: status,
                                                 p_session_url: sessionUrl, p_error: error }, { timeoutMs: 8_000 });
    } catch {
      // 기록 실패: pending 으로 남고 10분 뒤 서버가 회수(점유는 fired 가 아니므로 거부)
    }
    report.fired.push({ dispatch_id: f.dispatch_id, task_id: f.task_id, ok, http_status: status, error });
  }

  for (const r of p.review ?? []) {
    if (!UUID.test(r.task_id) || !UUID.test(r.run_id)) continue;
    const body = JSON.stringify({ v: 1, task_id: r.task_id, run_id: r.run_id, ts: now() } satisfies ReviewTriggerPayload);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TRIGGER_TIMEOUT_MS);
    try {
      const res = await deps.fetchFn(new URL(REVIEW_TRIGGER_PATH, base).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', [REVIEW_SIGNATURE_HEADER]: signTrigger(deps.triggerSecret, body) },
        body,
        signal: ctrl.signal,
        redirect: 'manual',
      });
      report.review_triggers.push({ task_id: r.task_id, ok: res.status === 202, error: res.status === 202 ? null : `HTTP_${res.status}` });
    } catch {
      // 다음 점검에서 다시 선택된다(검수 기록이 없으므로)
      report.review_triggers.push({ task_id: r.task_id, ok: false, error: ctrl.signal.aborted ? 'TIMEOUT' : 'SEND_FAILED' });
    } finally {
      clearTimeout(timer);
    }
  }
  return report;
}

// ---------------------------------------------------------------------------------------------
// 검수 트리거 검증 (백그라운드 함수). 재전송돼도 svc_devloop_review_begin 이 결과(run)당 1건만 허용 → 멱등
// ---------------------------------------------------------------------------------------------
export interface ReviewTriggerPayload {
  v: 1;
  task_id: string;
  run_id: string;
  ts: number;
}

export function verifyReviewTrigger(secret: string | null | undefined, body: string, signature: string | null, nowMs: number):
  { ok: true; payload: ReviewTriggerPayload } | { ok: false; reason: string } {
  if (!validSecret(secret)) return { ok: false, reason: 'NOT_CONFIGURED' };
  if (Buffer.byteLength(body, 'utf8') > 1024) return { ok: false, reason: 'TOO_LARGE' };
  if (!signature || !/^v1=[0-9a-f]{64}$/.test(signature)) return { ok: false, reason: 'BAD_SIGNATURE' };
  const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`, 'utf8');
  const given = Buffer.from(signature, 'utf8');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: 'BAD_SIGNATURE' };
  let p: Partial<ReviewTriggerPayload>;
  try {
    p = JSON.parse(body) as Partial<ReviewTriggerPayload>;
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (p.v !== 1 || typeof p.task_id !== 'string' || !UUID.test(p.task_id) || typeof p.run_id !== 'string' || !UUID.test(p.run_id)
      || typeof p.ts !== 'number' || !Number.isFinite(p.ts)) {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (Math.abs(nowMs - p.ts) > TRIGGER_MAX_AGE_MS) return { ok: false, reason: 'STALE' };
  return { ok: true, payload: p as ReviewTriggerPayload };
}
