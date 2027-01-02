/**
 * 자동 협업 워커 엔진 (Phase 2-B)
 *
 * 한 번의 실행(tick):
 *   1. svc_worker_begin_tick  — 비상 정지·스위치·모드 확인, 동시 실행 1개 보장(펜싱 토큰 = tick_id)
 *   2. 실행: 각 에이전트 inbox → (실제 모드) 예약 → claim → dispatch(호출 직전 1회 기록) → 공급사 호출 → 정산
 *      → submit_result(review) + 예약 ack (결과 기록과 같은 트랜잭션)
 *   3. 자동 검수: 다른 에이전트의 결과(to_review)를 검수 → submit_review + ack (불합격 시 2-A 규칙대로 재작업/보류)
 *   4. svc_worker_end_tick
 *
 * 중복 과금 방지(실제 모드):
 *   - 호출 키는 서버가 작업·시도·결과버전으로 만든다(tick 과 무관). 시도당 실행 1회, 결과당 검수 max_review_calls 회
 *   - 예약은 호출 허가가 아니다. svc_budget_dispatch 가 호출 직전에 1회만 성공하며 비상 정지·모드·모델·가격·한도를 재확인
 *   - 호출 중·과금 불확실·결과 미기록(ack 없음) 호출이 있는 작업은 관리자 대사 전까지 자동 호출하지 않는다
 *   - 공급사 호출의 모델·플랫폼·출력 상한은 예약/dispatch 응답(서버가 예약한 값)만 쓴다. 직전 조회값과 다르면 호출하지 않는다
 *   - 실제 송신 프롬프트의 입력 추정이 예약 입력 상한을 넘으면 호출하지 않는다(서버 dispatch 도 거부)
 * 실행 시간: tick 진입 시점부터 잰 경과 시간 기준 deadline. 서버 RPC 마다 제한 시간. dispatch 가 끝난 뒤 남은 시간을
 *   다시 계산해 호출 제한 시간으로 쓰고, 호출 1회 + 기록 여유가 남지 않으면 호출하지 않고(예약 해제) 다음 tick 으로 미룬다.
 *   공급사 제한 시간은 요청 시작~본문 파싱 완료까지(providers.ts). 플랫폼 강제 종료는 dispatch 후 만료 = 과금 불확실로 차단.
 * 작업 유형: WORKER_TASK_TYPES 에 있는 문서형 작업만 자동 수행·검수. 개발 등은 수동/전용 실행기.
 *
 * 모든 작업 상태 변경은 에이전트 토큰 게이트웨이(svc_agent_call)를 거친다 → 서버가 검증한 에이전트 신원으로만 기록.
 * 관리자 승인이 필요한 작업은 검수를 통과해도 awaiting_approval 에서 멈춘다(완료·발행 없음).
 * 모의(mock) 모드: 테스트 작업(is_test)만, 네트워크·비용 없음. 실제(live) 모드: 운영 작업만, 예산 예약 필수.
 */
import {
  MockProvider,
  parseReviewVerdict,
  type Provider,
  type ProviderResult,
} from './providers.ts';

export interface RpcOptions {
  /** 이 시간 안에 응답이 없으면 요청을 끊는다(구현이 지원하면). 엔진은 별도로 경합 타이머도 둔다 */
  timeoutMs?: number;
}

export interface Rpc {
  call<T = unknown>(fn: string, args: Record<string, unknown>, opts?: RpcOptions): Promise<T>;
}

/** 서버 RPC 가 제한 시간 안에 응답하지 않음. 서버에서 처리되었는지 알 수 없다 */
export class RpcTimeoutError extends Error {
  constructor(readonly fn: string, readonly timeoutMs: number) {
    super(`RPC_TIMEOUT: ${fn} (${timeoutMs}ms)`);
  }
}

export interface AgentCredential {
  code: string;
  token: string;
}

export interface ModelInfo {
  ok: boolean;
  error?: string;
  platform?: string;
  model?: string;
  pricing?: { input_usd?: number; output_usd?: number };
  message?: string;
}

export interface EngineDeps {
  rpc: Rpc;
  agents: AgentCredential[];
  /** 실제 모드용 공급사 생성. 키가 없으면 null (→ "연결 미설정") */
  providerFor: (platform: string) => Provider | null;
  executorRef?: string;
  /** 시계(테스트 주입용). 기본 Date.now */
  now?: () => number;
}

export interface TickOptions {
  trigger: 'manual' | 'scheduled' | 'test';
  requestedBy?: string | null;
  /** 이 tick 에 허용된 총 실행 시간(ms). 동기 서버 함수는 제한(60초)보다 작게: 기본 50초 */
  budgetMs?: number;
  /** 서버 RPC 1회 제한 시간(ms). 기본 RPC_TIMEOUT_MS. 테스트에서 줄이는 용도 */
  rpcTimeoutMs?: number;
  /**
   * Phase 2-C 정기 실행 기록 id. 있으면 tick 시작을 svc_sched_begin_tick 으로 한다
   * (설정 행 잠금 + 기록·고정 모드·스위치 확인 + tick 1회 연결을 서버가 원자적으로). trigger 는 'scheduled' 여야 한다
   */
  scheduleRunId?: string;
}

/** 동기 서버 함수용 기본 실행 시간 예산(목표). tick 진입(첫 RPC 전) 시점부터 잰다 */
export const SYNC_TICK_BUDGET_MS = 50_000;
/** 공급사 호출이 끝난 뒤 정산·결과 기록(서버 RPC 2~3회)에 남겨 둘 여유 */
export const RECORD_RESERVE_MS = 8_000;
/** 이보다 짧은 호출 시간이 남으면 호출하지 않는다 */
export const MIN_CALL_MS = 5_000;
/** 서버 RPC 1회 제한 시간. 호출 전 단계는 남은 시간으로 더 줄인다 */
export const RPC_TIMEOUT_MS = 8_000;
/** 호출 전 단계 RPC 의 최소 제한 시간 */
export const MIN_RPC_MS = 1_000;

/**
 * 텍스트 공급사 워커(텍스트 응답 1회)가 수행·검수할 수 있는 작업 유형.
 * 코드 실행·저장소 변경·외부 도구·이미지/영상·발행이 필요한 작업(develop, development, image, video, publish 등)은
 * 자동 워커가 수행했다고 기록하지 않는다 → 기존 2-A 수동 흐름(Claude Code 세션 등) 또는 전용 실행기로 처리.
 * DB private.auto_worker_task_type_ok 와 같은 목록 (서버가 예약 단계에서 다시 거부)
 */
export const WORKER_TASK_TYPES: ReadonlySet<string> = new Set([
  'plan', 'write', 'draft', 'draft_review', 'review', 'summary', 'copywriting', 'collab_smoke_test', 'test_task',
]);

export interface WorkerConfig {
  enabled: boolean;
  mode: 'mock' | 'live';
  emergency_stop: boolean;
  max_tasks_per_tick: number;
  max_reviews_per_tick: number;
  auto_review: boolean;
  call_timeout_seconds: number;
  max_output_tokens: number;
  max_review_calls?: number;
}

export interface TickEvent {
  kind: 'executed' | 'reviewed' | 'skipped' | 'failed' | 'error';
  agent?: string;
  task_id?: string;
  detail: string;
  cost_krw?: number | null;
}

export interface TickReport {
  started: boolean;
  reason?: string;
  message?: string;
  tick_id?: string;
  mode?: 'mock' | 'live';
  status?: 'completed' | 'failed' | 'aborted';
  events: TickEvent[];
  /** 남은 시간 부족으로 호출을 다음 실행으로 미뤘는지 */
  deadline_hit?: boolean;
}

interface GatewayResponse<T> {
  ok: boolean;
  agent?: string;
  result?: T;
  error?: string;
  message?: string;
}

interface InboxTask {
  id: string;
  title: string;
  task_type?: string;
  status: string;
  is_test: boolean;
  attempt_count: number;
  max_attempts: number;
  locked_by_me?: boolean;
  lock_expires_at?: string | null;
}
interface InboxReview {
  id: string;
  title: string;
  task_type?: string;
  executed_by: string | null;
}
interface Inbox {
  to_execute: InboxTask[];
  to_review: InboxReview[];
}
interface TaskDetail {
  task: {
    id: string;
    title: string;
    task_type: string;
    is_test: boolean;
    status: string;
    input: Record<string, unknown> | null;
    result_summary: string | null;
    output: Record<string, unknown> | null;
    attempt_count: number;
    max_attempts: number;
    updated_at: string;
  };
  messages: Array<{ message_type: string; body: string; from_actor: string; created_at: string }>;
}

const SYSTEM_EXECUTE =
  '당신은 화이트이치과 AI 마케팅 운영센터의 협업 에이전트입니다. 지시를 수행하고 결과를 한국어로 작성하십시오. ' +
  '환자 개인정보를 만들거나 추정하지 마십시오. 의료 효과를 과장하거나 보장하지 마십시오. ' +
  '결과는 관리자 검토 전 초안이며 외부에 발행되지 않습니다.';

const SYSTEM_REVIEW =
  '당신은 다른 AI 의 작업 결과를 검수하는 에이전트입니다. 지시 충족도·정확성·의료광고 준수·안전성을 평가하십시오. ' +
  '반드시 JSON 한 개만 출력하십시오: {"score": 0~100 숫자, "passed": true|false, "comment": "한국어 검수 의견"}';

const MAX_PROMPT_CHARS = 60_000;

export function buildExecutePrompt(d: TaskDetail): string {
  const instruction = typeof d.task.input?.instruction === 'string' ? d.task.input.instruction : d.task.title;
  const feedback = d.messages
    .filter((m) => m.message_type === 'feedback' || m.message_type === 'instruction' || m.message_type === 'answer')
    .slice(-6)
    .map((m) => `- [${m.message_type}] ${m.body}`)
    .join('\n');
  const text = `# 작업: ${d.task.title}\n유형: ${d.task.task_type}\n시도: ${d.task.attempt_count}/${d.task.max_attempts}\n\n## 지시\n${instruction}\n` +
    (feedback ? `\n## 이전 지시·검수 의견 (재작업이면 반영)\n${feedback}\n` : '');
  return text.slice(0, MAX_PROMPT_CHARS);
}

export function buildReviewPrompt(d: TaskDetail): string {
  const instruction = typeof d.task.input?.instruction === 'string' ? d.task.input.instruction : d.task.title;
  const resultText = typeof d.task.output?.text === 'string' ? d.task.output.text : JSON.stringify(d.task.output ?? {});
  const cut = d.task.output?.incomplete === true ? '\n\n## 주의\n결과가 최대 길이에서 잘렸습니다. 완성된 결과물이 아니면 불합격으로 판정하십시오.' : '';
  return `# 검수 대상 작업: ${d.task.title}\n\n## 원래 지시\n${instruction}${cut}\n\n## 결과 요약\n${d.task.result_summary ?? ''}\n\n## 결과 본문\n${resultText}`
    .slice(0, MAX_PROMPT_CHARS);
}

/**
 * 이 AI 가 검수해도 되는 작업인가. 지시 1개 자동 제작(campaign_id)은 GPT·Claude 가 서로 검수해야 다음 단계로 넘어가므로
 * (DB private.campaign_reviewed) 다른 AI 가 검수하면 비용만 쓰고 멈춘다
 */
export const mayReview = (agent: string, d: TaskDetail) =>
  !d.task.input?.campaign_id || agent === 'gpt-main' || agent === 'claude-main';

/** 예약용 입력 토큰 상한 추정: 한국어 포함 텍스트를 보수적으로 문자 수 × 2 + 여유분 */
export function estimateInputTokens(...parts: string[]): number {
  return parts.reduce((n, p) => n + p.length * 2, 0) + 500;
}

/** 모의 검수 규칙: input.mock_review = "fail" → 항상 불합격, "fail_once" → 첫 시도만 불합격 */
export function mockReview(d: TaskDetail): { score: number; passed: boolean; comment: string } {
  const rule = d.task.input?.mock_review;
  const fail = rule === 'fail' || (rule === 'fail_once' && d.task.attempt_count <= 1);
  return fail
    ? { score: 40, passed: false, comment: '[모의 검수] 테스트 규칙에 따른 불합격 — 재작업 흐름 확인용 (실제 AI 호출 없음)' }
    : { score: 90, passed: true, comment: '[모의 검수] 테스트 규칙에 따른 통과 (실제 AI 호출 없음)' };
}

class TickAborted extends Error {}

const UNRESOLVED = new Set(['CALL_IN_FLIGHT', 'BILLING_UNCERTAIN', 'RESULT_NOT_RECORDED']);
function denyDetail(code: string): string {
  if (UNRESOLVED.has(code)) return `${code} — 이전 호출의 과금·결과가 확인되지 않아 관리자 대사 전까지 자동 호출하지 않음`;
  if (code === 'REVIEW_CALL_LIMIT') return `${code} — 이 결과에 대한 자동 검수 호출 한도 도달, 수동 검수 필요`;
  return code;
}

export async function runTick(deps: EngineDeps, opts: TickOptions): Promise<TickReport> {
  const { rpc } = deps;
  const events: TickEvent[] = [];
  // 경과 시간은 tick 진입 시점(첫 서버 RPC 전)부터 잰다 → begin·inbox·예약·dispatch 지연이 모두 반영된다
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + (opts.budgetMs ?? SYNC_TICK_BUDGET_MS);
  let deadlineHit = false;

  /** 서버 RPC: 제한 시간 경합. 구현이 지원하면 요청 자체도 끊는다 */
  const call = async <T>(fn: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new RpcTimeoutError(fn, timeoutMs)), timeoutMs);
    });
    try {
      return await Promise.race([rpc.call<T>(fn, args, { timeoutMs }), expired]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** 공급사 호출 전 단계 RPC 제한 시간: 남은 시간 안에서(최소 MIN_RPC_MS) */
  const rpcMax = opts.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const preMs = () => Math.max(Math.min(MIN_RPC_MS, rpcMax), Math.min(rpcMax, deadline - now()));
  /** 호출 후 정산·결과 기록 RPC 제한 시간: 고정. 목표 시간을 넘겨도 기록을 우선한다(플랫폼 강제 종료 = 불확실 차단) */
  const postMs = rpcMax;

  type Begin = { started: boolean; reason?: string; message?: string; tick_id?: string; mode?: 'mock' | 'live'; config?: WorkerConfig };
  if (opts.scheduleRunId && opts.trigger !== 'scheduled') throw new Error('scheduleRunId requires trigger=scheduled');
  const begin = opts.scheduleRunId
    ? await call<Begin>('svc_sched_begin_tick', { p_run_id: opts.scheduleRunId, p_lease_seconds: 120 }, preMs())
    : await call<Begin>('svc_worker_begin_tick', { p_trigger: opts.trigger, p_requested_by: opts.requestedBy ?? null, p_lease_seconds: 120 }, preMs());
  if (!begin.started || !begin.tick_id || !begin.config || !begin.mode) {
    return { started: false, reason: begin.reason, message: begin.message, events };
  }
  const tickId = begin.tick_id;
  const mode = begin.mode;
  const cfg = begin.config;
  const via = mode === 'mock' ? 'worker_mock' : 'worker_live';
  const mock = new MockProvider();
  const executorRef = deps.executorRef ?? `worker tick ${tickId}`;

  const gw = async <T>(agent: AgentCredential, action: string, args: Record<string, unknown> = {}, timeoutMs = preMs()) =>
    call<GatewayResponse<T>>('svc_agent_call', {
      p_token: agent.token,
      p_action: action,
      p_args: { ...args, via, tick_id: tickId },
    }, timeoutMs);

  // 각 단계 전에: tick 임대 연장 + 비상 정지 확인(정지·응답 없음 → 예외 → 즉시 중단)
  const keepAlive = async () => {
    try {
      await call('svc_worker_heartbeat', { p_tick_id: tickId, p_lease_seconds: 120 }, preMs());
    } catch (e) {
      throw new TickAborted(e instanceof Error ? e.message : String(e));
    }
  };

  /** 지금 호출하면 허용되는 호출 시간(ms). 호출 1회 + 기록 여유가 남지 않으면 null */
  const callWindow = (): number | null => {
    const remaining = deadline - now() - RECORD_RESERVE_MS;
    const ms = Math.min(cfg.call_timeout_seconds * 1000, remaining);
    if (ms < MIN_CALL_MS) {
      deadlineHit = true;
      return null;
    }
    return ms;
  };

  /** 실제 호출에 쓰는 값. 모두 서버(예약·dispatch 응답)가 돌려준 권위 있는 값 */
  type Reserved = {
    reservationId: string;
    model: string;
    platform: string;
    maxInputTokens: number;
    maxOutputTokens: number;
    provider: Provider;
  };

  const settle = (reservationId: string, outcome: 'committed' | 'released' | 'uncertain', result?: ProviderResult, code?: string) => {
    const usage = result ? (result.ok ? result.usage : result.usage) : undefined;
    return call<{ actual_krw?: number | null; status?: string }>('svc_budget_settle', {
      p_reservation_id: reservationId,
      p_tick_id: tickId,
      p_outcome: outcome,
      p_input_tokens: usage ? usage.inputTokens : null,
      p_output_tokens: usage ? usage.outputTokens : null,
      p_provider_request_id: result?.requestId ?? null,
      p_error_code: code ?? (result && !result.ok ? result.code : null),
    }, postMs);
  };
  /** 호출하지 않은 예약 해제. 실패해도 예약은 만료 시 해제(미호출) 또는 불확실(dispatch 후) 처리되어 재호출을 막는다 */
  const releaseQuietly = async (reservationId: string, code: string) => {
    try {
      await settle(reservationId, 'released', undefined, code);
    } catch {
      // 만료 처리에 맡김 (보수적)
    }
  };

  /**
   * 실제 모드 1단계: 모델·키 확인 + 예산 예약 (작업 점유 전 → 거절되어도 시도 횟수 소모 없음). 예약 ≠ 호출 허가
   * 호출 모델·플랫폼·상한은 예약 응답(서버가 예약한 값)을 쓴다. 직전에 조회한 모델과 다르면(그 사이 변경) 해제하고 호출하지 않는다.
   */
  const reserve = async (
    agent: AgentCredential,
    purpose: 'execute' | 'review',
    taskId: string,
    inputTokens: number,
  ): Promise<({ ok: true } & Reserved) | { ok: false; code: string; kind: 'config' | 'budget' }> => {
    const model = await call<ModelInfo>('svc_worker_model', { p_agent: agent.code }, preMs());
    if (!model.ok || !model.model || !model.platform) return { ok: false, code: model.error ?? 'MODEL_NOT_CONFIGURED', kind: 'config' };
    if (!deps.providerFor(model.platform)) return { ok: false, code: 'PROVIDER_KEY_NOT_CONFIGURED', kind: 'config' };
    const r = await call<{
      ok: boolean; reservation_id?: string; error?: string;
      model?: string; platform?: string; max_input_tokens?: number; max_output_tokens?: number;
    }>('svc_budget_reserve', {
      p_tick_id: tickId,
      p_agent: agent.code,
      p_task_id: taskId,
      p_purpose: purpose,
      p_max_input_tokens: inputTokens,
      p_max_output_tokens: cfg.max_output_tokens,
    }, preMs());
    if (!r.ok || !r.reservation_id) return { ok: false, code: r.error ?? 'RESERVATION_DENIED', kind: 'budget' };
    if (!r.model || !r.platform || typeof r.max_input_tokens !== 'number' || typeof r.max_output_tokens !== 'number') {
      await releaseQuietly(r.reservation_id, 'RESERVATION_FIELDS_MISSING');
      return { ok: false, code: 'RESERVATION_FIELDS_MISSING', kind: 'budget' };
    }
    if (r.model !== model.model || r.platform !== model.platform) {
      await releaseQuietly(r.reservation_id, 'MODEL_CHANGED');
      return { ok: false, code: 'MODEL_CHANGED', kind: 'budget' };
    }
    if (r.max_input_tokens < inputTokens || r.max_output_tokens !== cfg.max_output_tokens) {
      await releaseQuietly(r.reservation_id, 'RESERVATION_LIMIT_MISMATCH');
      return { ok: false, code: 'RESERVATION_LIMIT_MISMATCH', kind: 'budget' };
    }
    const provider = deps.providerFor(r.platform);
    if (!provider) {
      await releaseQuietly(r.reservation_id, 'PROVIDER_KEY_NOT_CONFIGURED');
      return { ok: false, code: 'PROVIDER_KEY_NOT_CONFIGURED', kind: 'config' };
    }
    return { ok: true, reservationId: r.reservation_id, model: r.model, platform: r.platform,
      maxInputTokens: r.max_input_tokens, maxOutputTokens: r.max_output_tokens, provider };
  };

  /** linked: 예약이 이 실행(run)에 연결되었는지(dispatch RPC 가 응답함). 연결된 예약만 실패 기록에 ack 로 붙일 수 있다 */
  type Armed = { ok: true; callMs: number } | { ok: false; code: string; stop: boolean; linked: boolean };
  /**
   * 실제 모드 2단계: 호출 직전 원자적 기록(dispatch, 1회) + 송신 값 일치 확인 + 남은 시간 재계산.
   *   - 실제 송신할 입력 추정·출력 상한을 서버에 보내 예약 상한과 대조(서버도 거부)
   *   - dispatch 응답의 모델·플랫폼·상한이 예약과 다르면 호출하지 않음
   *   - dispatch 가 끝난 시점에서 남은 시간을 다시 계산. 부족하면 호출하지 않고 해제(미호출 = 과금 없음)
   *   - dispatch RPC 무응답: 처리 여부 불명 → 호출하지 않고 해제 시도 후 tick 중단(해제 실패 시 만료 = 불확실로 차단)
   * 비상 정지·펜싱 실패(예외)는 tick 중단
   */
  const arm = async (res: Reserved, runId: string | null, inputTokens: number): Promise<Armed> => {
    if (inputTokens > res.maxInputTokens) {
      await releaseQuietly(res.reservationId, 'PROMPT_EXCEEDS_RESERVATION');
      return { ok: false, code: 'PROMPT_EXCEEDS_RESERVATION', stop: false, linked: false };
    }
    const windowMs = callWindow();
    if (windowMs === null) {
      await releaseQuietly(res.reservationId, 'DEADLINE');
      return { ok: false, code: 'DEADLINE', stop: true, linked: false };
    }
    let d: { ok: boolean; error?: string; model?: string; platform?: string; max_input_tokens?: number; max_output_tokens?: number };
    try {
      d = await call('svc_budget_dispatch', {
        p_reservation_id: res.reservationId,
        p_tick_id: tickId,
        p_run_id: runId,
        p_call_timeout_seconds: Math.ceil(windowMs / 1000),
        p_input_tokens: inputTokens,
        p_max_output_tokens: res.maxOutputTokens,
      }, preMs());
    } catch (e) {
      if (e instanceof RpcTimeoutError) {
        await releaseQuietly(res.reservationId, 'DISPATCH_RPC_TIMEOUT');
        throw new TickAborted(`${e.message} — 공급사 호출 없음`);
      }
      throw new TickAborted(e instanceof Error ? e.message : String(e));
    }
    // 서버 거부: 예약은 해제되고 이 run 에 연결됨(run_id 기록)
    if (!d.ok) return { ok: false, code: d.error ?? 'DISPATCH_DENIED', stop: false, linked: runId !== null };
    if (d.model !== res.model || d.platform !== res.platform || d.max_output_tokens !== res.maxOutputTokens
        || typeof d.max_input_tokens !== 'number' || d.max_input_tokens < inputTokens) {
      await releaseQuietly(res.reservationId, 'DISPATCH_MISMATCH');
      return { ok: false, code: 'DISPATCH_MISMATCH', stop: false, linked: runId !== null };
    }
    const callMs = callWindow();
    if (callMs === null) {
      await releaseQuietly(res.reservationId, 'DEADLINE_AFTER_DISPATCH');
      return { ok: false, code: 'DEADLINE_AFTER_DISPATCH', stop: true, linked: runId !== null };
    }
    return { ok: true, callMs };
  };

  /** 실제 모드 3단계: 공급사 호출(재계산된 남은 시간, 예약된 모델·출력 상한) → 결과에 따라 정산 */
  const invoke = async (res: Reserved, system: string, prompt: string, callMs: number)
    : Promise<{ result: ProviderResult; costKrw: number | null }> => {
    let result: ProviderResult;
    try {
      result = await res.provider.complete({ model: res.model, system, prompt, maxOutputTokens: res.maxOutputTokens, timeoutMs: callMs });
    } catch (e) {
      result = { ok: false, billing: 'uncertain', retryable: false, code: 'ADAPTER_ERROR',
        message: e instanceof Error ? e.message : String(e), httpStatus: null, requestId: null };
    }
    const outcome = result.ok || result.usage ? 'committed' : result.billing === 'not_billed' ? 'released' : 'uncertain';
    let s: { actual_krw?: number | null; status?: string };
    try {
      s = await settle(res.reservationId, outcome, result);
    } catch (e) {
      // 정산 기록 실패: 예약은 dispatched 로 남아 만료 시 불확실 처리 → 관리자 대사 전 재호출 없음
      return { result: { ok: false, billing: 'uncertain', retryable: false, code: 'SETTLE_FAILED',
        message: `정산 기록 실패(${e instanceof Error ? e.message : String(e)})`, httpStatus: null,
        requestId: result.requestId }, costKrw: null };
    }
    // 만료 처리로 이미 불확실이 된 경우 등: 서버 상태를 따른다
    if (result.ok && s.status && s.status !== 'committed') {
      result = { ok: false, billing: 'uncertain', retryable: false, code: 'SETTLE_STATE_' + s.status.toUpperCase(),
        message: '정산 시점에 예약이 이미 다른 상태였습니다', httpStatus: null, requestId: result.requestId };
    }
    return { result, costKrw: s.actual_krw ?? null };
  };

  const unsupported = (taskType: string | undefined) => taskType !== undefined && !WORKER_TASK_TYPES.has(taskType);
  const typeSkip = (agent: string, taskId: string, taskType: string | undefined, what: string): TickEvent => ({
    kind: 'skipped', agent, task_id: taskId,
    detail: `TASK_TYPE_NOT_SUPPORTED(${taskType}) — 텍스트 워커는 이 유형을 ${what}하지 않음. 수동(Claude Code 세션 등)·전용 실행기 대상`,
  });

  let status: 'completed' | 'failed' | 'aborted' = 'completed';
  let tickError: string | null = null;
  try {
    // ---- 1) 실행 ----
    let executed = 0;
    for (const agent of deps.agents) {
      if (executed >= cfg.max_tasks_per_tick) break;
      await keepAlive();
      const hb = await gw(agent, 'heartbeat');
      if (!hb.ok) {
        events.push({ kind: 'skipped', agent: agent.code, detail: `에이전트 사용 불가: ${hb.error} ${hb.message ?? ''}`.trim() });
        continue;
      }
      const inbox = await gw<Inbox>(agent, 'inbox', { include_test: mode === 'mock', limit: 20 });
      if (!inbox.ok || !inbox.result) continue;
      const candidates = inbox.result.to_execute.filter(
        (t) => (mode === 'mock' ? t.is_test : !t.is_test) && (
          t.status === 'queued' || t.status === 'assigned'
          // 내가 점유했다가 임대가 만료된 작업: claim 시 DB 가 이전 실행을 timeout 으로 회수
          || (t.status === 'in_progress' && t.locked_by_me === true && !!t.lock_expires_at && Date.parse(t.lock_expires_at) < Date.now())
        ),
      );
      for (const t of candidates) {
        if (executed >= cfg.max_tasks_per_tick) break;
        if (unsupported(t.task_type)) {
          events.push(typeSkip(agent.code, t.id, t.task_type, '수행'));
          continue;
        }
        await keepAlive();

        // 실제 모드: 점유(시도 횟수 소모) 전에 남은 시간·모델·키·예산을 먼저 확인
        let live: Reserved | null = null;
        if (mode === 'live') {
          if (callWindow() === null) {
            events.push({ kind: 'skipped', agent: agent.code, task_id: t.id, detail: 'DEADLINE — 남은 실행 시간 부족, 다음 실행으로 미룸(호출 없음)' });
            break;
          }
          const pre = await gw<TaskDetail>(agent, 'get_task', { task_id: t.id });
          if (!pre.ok || !pre.result) continue;
          if (unsupported(pre.result.task.task_type)) {
            events.push(typeSkip(agent.code, t.id, pre.result.task.task_type, '수행'));
            continue;
          }
          // 점유 후 프롬프트와 같게: 점유하면 시도 횟수가 1 늘어난다
          const projected: TaskDetail = { ...pre.result, task: { ...pre.result.task, attempt_count: pre.result.task.attempt_count + 1 } };
          const r = await reserve(agent, 'execute', t.id, estimateInputTokens(SYSTEM_EXECUTE, buildExecutePrompt(projected)));
          if (!r.ok) {
            events.push({ kind: 'skipped', agent: agent.code, task_id: t.id,
              detail: `${r.kind === 'config' ? '연결 미설정' : '호출 차단'}: ${denyDetail(r.code)} (점유·호출하지 않음)` });
            if (r.kind === 'config') break;
            continue;
          }
          live = r;
        }

        const claim = await gw<{ run_id: string; task: TaskDetail }>(agent, 'claim_task', { task_id: t.id, executor_ref: executorRef });
        if (!claim.ok || !claim.result) {
          if (live) await releaseQuietly(live.reservationId, 'CLAIM_FAILED');
          events.push({ kind: 'skipped', agent: agent.code, task_id: t.id, detail: `점유 실패: ${claim.error} ${claim.message ?? ''}`.trim() });
          continue;
        }
        executed++;
        const runId = claim.result.run_id;
        const detail = claim.result.task;
        // 실제로 보낼 프롬프트 = 점유 시점의 작업(그 사이 추가된 지시 포함)
        const prompt = buildExecutePrompt(detail);
        let result: ProviderResult;
        let costKrw: number | null = null;
        if (live) {
          const armed = await arm(live, runId, estimateInputTokens(SYSTEM_EXECUTE, prompt));
          if (!armed.ok) {
            // 해제된(미호출) 예약은 미해결이 아니므로 ack 가 필요 없다. run 에 연결된 경우에만 ack 로 붙인다
            const fr = await gw(agent, 'fail_run', { run_id: runId, error_code: armed.code,
              error_message: `호출 직전 확인 실패(${armed.code}) — 공급사 호출 없음, 과금 없음` +
                (armed.code === 'PROMPT_EXCEEDS_RESERVATION' ? ' (점유 사이 지시가 늘어 예약 입력 상한 초과 → 다음 실행에서 새로 예약)' : ''),
              retryable: true, ...(armed.linked ? { reservation_id: live.reservationId } : {}) }, postMs);
            events.push({ kind: 'skipped', agent: agent.code, task_id: t.id, detail: `호출 직전 차단: ${armed.code} (호출·과금 없음)` });
            if (!fr.ok) {
              events.push({ kind: 'error', agent: agent.code, task_id: t.id,
                detail: `실패 기록 거부: ${fr.error} ${fr.message ?? ''} — 임대 만료 후 회수(호출 없음)`.trim() });
            }
            if (armed.stop) break;
            continue;
          }
          ({ result, costKrw } = await invoke(live, SYSTEM_EXECUTE, prompt, armed.callMs));
        } else {
          result = await mock.complete({ model: 'mock', system: SYSTEM_EXECUTE, prompt,
            maxOutputTokens: cfg.max_output_tokens, timeoutMs: cfg.call_timeout_seconds * 1000 });
        }
        if (!result.ok) {
          const uncertain = result.billing === 'uncertain';
          await gw(agent, 'fail_run', {
            run_id: runId,
            error_code: uncertain ? 'BILLING_UNCERTAIN' : result.code,
            error_message: `${result.code}: ${result.message}${uncertain ? ' — 과금 여부 불확실: 자동 재시도하지 않습니다. 공급사 사용량 확인(대사) 후 관리자가 재시도하십시오.' : ''}`,
            retryable: !uncertain && result.retryable,
            ...(live ? { reservation_id: live.reservationId } : {}),
          }, postMs);
          events.push({ kind: 'failed', agent: agent.code, task_id: t.id, detail: `${result.code} (${result.billing})`, cost_krw: costKrw });
          continue;
        }
        const isMock = mode === 'mock';
        const summary = isMock
          ? `[모의 실행] ${detail.task.title} — 실제 AI 호출 없이 생성된 테스트 결과입니다.`
          : `${detail.task.title} — ${result.text.replace(/\s+/g, ' ').slice(0, 300)}${result.incomplete ? ' (응답이 최대 길이에서 잘림)' : ''}`;
        let submit: GatewayResponse<unknown>;
        try {
          submit = await gw(agent, 'submit_result', {
            run_id: runId,
            summary,
            next: 'review',
            ...(live ? { reservation_id: live.reservationId } : {}),
            output: {
              mock: isMock,
              provider: live ? live.platform : 'mock',
              model: live ? live.model : null,
              text: result.text,
              incomplete: result.incomplete,
              usage: result.usage,
              // 공급사가 보고한 실제 사용량은 예약 시 추정과 다를 수 있다(정산은 실제 사용량, 초과분은 over_estimate 기록)
              usage_note: isMock ? null : 'provider_reported',
              provider_request_id: result.requestId,
              cost_krw: costKrw,
              tick_id: tickId,
              channel: via,
            },
          }, postMs);
        } catch (e) {
          submit = { ok: false, error: e instanceof RpcTimeoutError ? 'RPC_TIMEOUT' : 'RPC_ERROR', message: e instanceof Error ? e.message : String(e) };
        }
        events.push(submit.ok
          ? { kind: 'executed', agent: agent.code, task_id: t.id, detail: isMock ? '모의 결과 제출 → 검수 대기' : '실제 결과 제출 → 검수 대기', cost_krw: costKrw }
          : { kind: 'error', agent: agent.code, task_id: t.id,
              detail: `결과 제출 실패: ${submit.error} ${submit.message ?? ''} — ${live ? '과금된 결과가 기록되지 않아 관리자 대사 전 재호출 안 함' : ''}`.trim() });
      }
    }

    // ---- 2) 다른 AI 결과 자동 검수 ----
    if (cfg.auto_review) {
      let reviewed = 0;
      for (const agent of deps.agents) {
        if (reviewed >= cfg.max_reviews_per_tick) break;
        await keepAlive();
        const inbox = await gw<Inbox>(agent, 'inbox', { include_test: mode === 'mock', limit: 20 });
        if (!inbox.ok || !inbox.result) continue;
        for (const r of inbox.result.to_review) {
          if (reviewed >= cfg.max_reviews_per_tick) break;
          if (r.executed_by === agent.code) continue;
          if (unsupported(r.task_type)) {
            events.push(typeSkip(agent.code, r.id, r.task_type, '검수'));
            continue;
          }
          await keepAlive();
          const got = await gw<TaskDetail>(agent, 'get_task', { task_id: r.id });
          if (!got.ok || !got.result) continue;
          const d = got.result;
          if (mode === 'mock' ? !d.task.is_test : d.task.is_test) continue;
          if (d.task.status !== 'review' || !mayReview(agent.code, d)) continue;
          if (unsupported(d.task.task_type)) {
            events.push(typeSkip(agent.code, d.task.id, d.task.task_type, '검수'));
            continue;
          }

          let verdict: { score: number; passed: boolean; comment: string } | null;
          let costKrw: number | null = null;
          let reservationId: string | null = null;
          if (mode === 'mock') {
            verdict = mockReview(d);
          } else {
            if (callWindow() === null) {
              events.push({ kind: 'skipped', agent: agent.code, task_id: d.task.id, detail: 'DEADLINE — 검수는 다음 실행으로 미룸(호출 없음)' });
              break;
            }
            const prompt = buildReviewPrompt(d);
            const inputTokens = estimateInputTokens(SYSTEM_REVIEW, prompt);
            const rv = await reserve(agent, 'review', d.task.id, inputTokens);
            if (!rv.ok) {
              events.push({ kind: 'skipped', agent: agent.code, task_id: d.task.id,
                detail: `검수 ${rv.kind === 'config' ? '연결 미설정' : '호출 차단'}: ${denyDetail(rv.code)} (호출하지 않음)` });
              if (rv.kind === 'config') break;
              continue;
            }
            reservationId = rv.reservationId;
            const armed = await arm(rv, null, inputTokens);
            if (!armed.ok) {
              events.push({ kind: 'skipped', agent: agent.code, task_id: d.task.id, detail: `검수 호출 직전 차단: ${armed.code} (호출·과금 없음)` });
              if (armed.stop) break;
              continue;
            }
            const out = await invoke(rv, SYSTEM_REVIEW, prompt, armed.callMs);
            costKrw = out.costKrw;
            if (!out.result.ok) {
              await gw(agent, 'post_message', { task_id: d.task.id, type: 'note', reservation_id: rv.reservationId,
                body: `[자동 검수] 검수 호출 실패(${out.result.code}). 과금 여부가 확인되지 않아 관리자 대사 전까지 자동 재검수하지 않습니다.` }, postMs);
              events.push({ kind: 'failed', agent: agent.code, task_id: d.task.id,
                detail: `검수 호출 실패: ${out.result.code} (${out.result.billing})`, cost_krw: costKrw });
              continue;
            }
            verdict = parseReviewVerdict(out.result.text);
            if (!verdict) {
              // 형식 오류: 검수 결과로 쓰지 않음(상태 유지). 비용은 정산·ack. 결과당 검수 호출 한도 안에서만 다음 실행에 재시도
              await gw(agent, 'post_message', { task_id: d.task.id, type: 'note', reservation_id: rv.reservationId,
                body: '[자동 검수] 검수 응답 형식 오류로 검수 결과를 기록하지 않았습니다. 결과당 자동 검수 호출 한도 안에서 다시 검수합니다.' }, postMs);
              events.push({ kind: 'error', agent: agent.code, task_id: d.task.id, detail: '검수 응답 형식 오류', cost_krw: costKrw });
              continue;
            }
          }
          reviewed++;
          const sub = await gw<{ status: string }>(agent, 'submit_review', {
            task_id: d.task.id,
            score: verdict.score,
            passed: verdict.passed,
            comment: verdict.comment,
            criteria: { mode, auto: true, cost_krw: costKrw },
            ...(reservationId ? { reservation_id: reservationId } : {}),
          }, postMs);
          events.push(sub.ok
            ? { kind: 'reviewed', agent: agent.code, task_id: d.task.id,
                detail: `${verdict.passed ? '통과' : '불합격'} ${verdict.score}점 → ${sub.result?.status}`, cost_krw: costKrw }
            : { kind: 'error', agent: agent.code, task_id: d.task.id, detail: `검수 제출 실패: ${sub.error} ${sub.message ?? ''}`.trim() });
        }
      }
    }
  } catch (e) {
    if (e instanceof TickAborted) {
      status = 'aborted';
      tickError = `중단: ${e.message}`;
    } else {
      status = 'failed';
      tickError = e instanceof Error ? e.message : String(e);
    }
    events.push({ kind: 'error', detail: tickError });
  }

  const summary = {
    executed: events.filter((e) => e.kind === 'executed').length,
    reviewed: events.filter((e) => e.kind === 'reviewed').length,
    failed: events.filter((e) => e.kind === 'failed').length,
    skipped: events.filter((e) => e.kind === 'skipped').length,
    errors: events.filter((e) => e.kind === 'error').length,
    deadline_hit: deadlineHit,
    elapsed_ms: now() - startedAt,
    events: events.slice(0, 50),
  };
  try {
    await call('svc_worker_end_tick', { p_tick_id: tickId, p_status: status, p_summary: summary, p_error: tickError }, postMs);
  } catch {
    // 비상 정지로 이미 aborted 된 tick 은 종료 기록이 거부될 수 있음
  }
  return { started: true, tick_id: tickId, mode, status, events, deadline_hit: deadlineHit };
}
