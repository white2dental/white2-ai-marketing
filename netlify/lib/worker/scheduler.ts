/**
 * Phase 2-C 정기 자동 실행: 예약 트리거 → 인증된 백그라운드 워커 (docs/AUTOMATION.md 11절)
 *
 * 왜 예약 함수에서 워커를 직접 돌리지 않는가
 *   - Netlify 예약 함수는 30초 제한. 워커는 호출 1회(최대 40초) + 기록 여유(8초)가 필요하므로 30초 안에서는
 *     호출이 잘리거나(과금 불확실) 사실상 호출할 수 없다. → 예약 함수는 "차례 판정 + 서명된 트리거"만 하고 즉시 끝난다.
 *   - 실제 실행은 백그라운드 함수(15분 제한)에서 기존 runTick 을 trigger='scheduled' 로 1회 실행한다.
 *
 * 안전장치
 *   - 차례 판정·슬롯 기록·1회용 nonce 는 서버(svc_sched_poll). 슬롯당 1건 → 예약 함수가 몇 번 불려도 같은 슬롯은 1회.
 *   - 트리거 요청은 HMAC-SHA256 서명(서버 전용 비밀 SCHEDULER_TRIGGER_SECRET) + 발급 시각 5분 창 + DB 의 1회용 nonce.
 *     재전송·플랫폼 자동 재시도(1분·2분 뒤)는 nonce 가 이미 소모되어 거부된다 → 같은 슬롯을 두 번 실행하지 않는다.
 *   - 백그라운드 워커는 예외를 밖으로 던지지 않는다(플랫폼 재시도 유발 방지). 결과는 svc_sched_finish 로 기록.
 *   - 실행 1개·임대·펜싱·비상 정지·모의/실제 경계·예산 예약·dispatch·ack·작업 유형 제한은 기존 엔진·DB 가 그대로 적용.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { runTick, type AgentCredential, type Rpc, type TickReport } from './engine.ts';
import type { FetchLike, Provider } from './providers.ts';

/** 예약 함수 점검 주기(분) — netlify/functions/collab-scheduler.ts 의 cron 과 같아야 한다. 실행 주기는 서버 설정(5의 배수) */
export const SCHEDULE_CHECK_EVERY_MINUTES = 5;
export const SCHEDULER_CRON = '*/5 * * * *';
/** 백그라운드 워커 1회 실행 예산. 15분 제한보다 충분히 작게: 실행 1 + 검수 1(각 최대 40초) + 기록 */
export const BACKGROUND_TICK_BUDGET_MS = 240_000;
/** 트리거 서명 유효 시간 */
export const TRIGGER_MAX_AGE_MS = 300_000;
/** 트리거 전송 제한 시간(백그라운드 함수는 즉시 202 응답) — 예약 함수 30초 제한 안 */
export const TRIGGER_SEND_TIMEOUT_MS = 8_000;
export const TRIGGER_PATH = '/api/collab-worker-run';
export const SIGNATURE_HEADER = 'x-w2-trigger-signature';
export const TRIGGER_SECRET_ENV = 'SCHEDULER_TRIGGER_SECRET';
export const MIN_SECRET_LENGTH = 32;
const MAX_BODY_BYTES = 2048;

export interface TriggerPayload {
  v: 1;
  run_id: string;
  nonce: string;
  ts: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NONCE = /^[0-9a-f]{64}$/;

export function validSecret(secret: string | null | undefined): secret is string {
  return typeof secret === 'string' && secret.trim().length >= MIN_SECRET_LENGTH;
}

export function signTrigger(secret: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

export type VerifyResult =
  | { ok: true; payload: TriggerPayload }
  | { ok: false; reason: 'NOT_CONFIGURED' | 'TOO_LARGE' | 'BAD_SIGNATURE' | 'MALFORMED' | 'STALE' };

/** 서명·형식·시각 검증. nonce 1회 소모는 DB(svc_sched_start)가 한다 */
export function verifyTrigger(secret: string | null | undefined, body: string, signature: string | null, nowMs: number): VerifyResult {
  if (!validSecret(secret)) return { ok: false, reason: 'NOT_CONFIGURED' };
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return { ok: false, reason: 'TOO_LARGE' };
  if (!signature || !/^v1=[0-9a-f]{64}$/.test(signature)) return { ok: false, reason: 'BAD_SIGNATURE' };
  const expected = Buffer.from(signTrigger(secret, body), 'utf8');
  const given = Buffer.from(signature, 'utf8');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: 'BAD_SIGNATURE' };
  let p: Partial<TriggerPayload>;
  try {
    p = JSON.parse(body) as Partial<TriggerPayload>;
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (p.v !== 1 || typeof p.run_id !== 'string' || !UUID.test(p.run_id) || typeof p.nonce !== 'string' || !NONCE.test(p.nonce)
      || typeof p.ts !== 'number' || !Number.isFinite(p.ts)) {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (Math.abs(nowMs - p.ts) > TRIGGER_MAX_AGE_MS) return { ok: false, reason: 'STALE' };
  return { ok: true, payload: p as TriggerPayload };
}

// ---------------------------------------------------------------------------------------------
// 예약 함수: 차례 판정 → 서명된 트리거 전송
// ---------------------------------------------------------------------------------------------
export interface DeployInfo {
  id: string | null;
  context: string | null;
  published: boolean | null;
}

export interface SchedulerDeps {
  rpc: Rpc;
  secret: string | null;
  /** 백그라운드 함수 주소의 기준(사이트 주 주소). https 만 허용 */
  siteUrl: string | null;
  deploy: DeployInfo;
  fetchFn: FetchLike;
  now?: () => number;
}

export interface SchedulerReport {
  dispatched: boolean;
  reason: string | null;
  run_id?: string;
  slot_at?: string;
}

interface PollResult {
  due: boolean;
  reason: string | null;
  run_id: string | null;
  nonce: string | null;
  slot_at: string | null;
}

export async function runSchedulerCheck(deps: SchedulerDeps): Promise<SchedulerReport> {
  const now = deps.now ?? Date.now;
  // 신호(배포 근거)는 항상 남긴다. 실행 여부·주기·차단 사유는 서버가 판정
  const p = await deps.rpc.call<PollResult>('svc_sched_poll', {
    p_deploy_id: deps.deploy.id,
    p_deploy_context: deps.deploy.context,
    p_published: deps.deploy.published,
  }, { timeoutMs: 8_000 });
  if (!p.due || !p.run_id || !p.nonce) return { dispatched: false, reason: p.reason };

  const abandon = async (reason: string): Promise<SchedulerReport> => {
    try {
      await deps.rpc.call('svc_sched_abandon', { p_run_id: p.run_id, p_reason: reason }, { timeoutMs: 8_000 });
    } catch {
      // 닫지 못하면 10분 뒤 서버가 회수(lost). 시작되지 않았으므로 호출·과금 없음
    }
    return { dispatched: false, reason, run_id: p.run_id!, slot_at: p.slot_at ?? undefined };
  };

  if (!validSecret(deps.secret)) return abandon('TRIGGER_SECRET_NOT_CONFIGURED');
  let base: URL;
  try {
    base = new URL(deps.siteUrl ?? '');
    if (base.protocol !== 'https:') throw new Error('not https');
  } catch {
    return abandon('SITE_URL_NOT_AVAILABLE');
  }

  const body = JSON.stringify({ v: 1, run_id: p.run_id, nonce: p.nonce, ts: now() } satisfies TriggerPayload);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TRIGGER_SEND_TIMEOUT_MS);
  try {
    const res = await deps.fetchFn(new URL(TRIGGER_PATH, base).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signTrigger(deps.secret, body) },
      body,
      signal: ctrl.signal,
      redirect: 'manual',
    });
    // 백그라운드 함수는 접수 즉시 202. 그 외는 접수되지 않은 것으로 보고 닫는다(늦게 시작돼도 nonce 거부)
    if (res.status !== 202) return abandon(`TRIGGER_HTTP_${res.status}`);
  } catch {
    return abandon(ctrl.signal.aborted ? 'TRIGGER_TIMEOUT' : 'TRIGGER_SEND_FAILED');
  } finally {
    clearTimeout(timer);
  }
  return { dispatched: true, reason: null, run_id: p.run_id, slot_at: p.slot_at ?? undefined };
}

// ---------------------------------------------------------------------------------------------
// 백그라운드 워커: 서명 검증 → nonce 1회 소모 → runTick('scheduled') → 결과 기록. 예외를 던지지 않는다
// ---------------------------------------------------------------------------------------------
export interface WorkerRunDeps {
  rpc: Rpc;
  secret: string | null;
  agents: AgentCredential[];
  providerFor: (platform: string) => Provider | null;
  now?: () => number;
  /** 테스트용 */
  budgetMs?: number;
  rpcTimeoutMs?: number;
}

export interface WorkerRunReport {
  accepted: boolean;
  reason: string | null;
  run_id?: string;
  status?: 'completed' | 'failed' | 'skipped';
  tick?: TickReport;
}

export async function runScheduledWorker(
  req: { body: string; signature: string | null },
  deps: WorkerRunDeps,
): Promise<WorkerRunReport> {
  const now = deps.now ?? Date.now;
  const v = verifyTrigger(deps.secret, req.body, req.signature, now());
  if (!v.ok) return { accepted: false, reason: v.reason };
  const runId = v.payload.run_id;

  let start: { ok: boolean; reason?: string };
  try {
    start = await deps.rpc.call('svc_sched_start', { p_run_id: runId, p_nonce: v.payload.nonce }, { timeoutMs: 8_000 });
  } catch {
    // 시작 여부를 알 수 없으면 실행하지 않는다(남은 실행은 서버가 회수)
    return { accepted: false, reason: 'START_RPC_FAILED', run_id: runId };
  }
  if (!start.ok) return { accepted: false, reason: start.reason ?? 'START_REJECTED', run_id: runId };

  const finish = async (status: 'completed' | 'failed' | 'skipped', reason: string | null, tick?: TickReport) => {
    const summary = tick ? {
      tick_status: tick.status ?? null,
      started: tick.started,
      deadline_hit: tick.deadline_hit ?? false,
      executed: tick.events.filter((e) => e.kind === 'executed').length,
      reviewed: tick.events.filter((e) => e.kind === 'reviewed').length,
      failed: tick.events.filter((e) => e.kind === 'failed').length,
      skipped: tick.events.filter((e) => e.kind === 'skipped').length,
      errors: tick.events.filter((e) => e.kind === 'error').length,
    } : {};
    try {
      await deps.rpc.call('svc_sched_finish', {
        p_run_id: runId, p_status: status, p_tick_id: tick?.tick_id ?? null, p_reason: reason, p_summary: summary,
      }, { timeoutMs: 8_000 });
    } catch {
      // 기록 실패: 30분 뒤 서버가 회수(lost). tick 자체 기록은 worker_ticks 에 남아 있다
    }
    return { accepted: true, reason, run_id: runId, status, tick };
  };

  if (deps.agents.length === 0) return finish('failed', 'WORKER_TOKENS_NOT_CONFIGURED');
  let tick: TickReport;
  try {
    tick = await runTick(
      { rpc: deps.rpc, agents: deps.agents, providerFor: deps.providerFor, executorRef: `netlify scheduled run ${runId}` },
      { trigger: 'scheduled', budgetMs: deps.budgetMs ?? BACKGROUND_TICK_BUDGET_MS, rpcTimeoutMs: deps.rpcTimeoutMs },
    );
  } catch (e) {
    return finish('failed', `WORKER_ERROR: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
  }
  if (!tick.started) return finish('skipped', tick.reason ?? 'TICK_NOT_STARTED', tick);
  return finish(tick.status === 'completed' ? 'completed' : 'failed', tick.status === 'completed' ? null : `TICK_${(tick.status ?? 'unknown').toUpperCase()}`, tick);
}
