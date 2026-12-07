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
 * 실행 시간: 경과 시간 기준 deadline. 남은 시간이 호출 1회 + 기록 여유보다 짧으면 호출하지 않고 다음 tick 으로 미룬다.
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

export interface Rpc {
  call<T = unknown>(fn: string, args: Record<string, unknown>): Promise<T>;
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
}

/** 동기 서버 함수용 기본 실행 시간 예산 */
export const SYNC_TICK_BUDGET_MS = 50_000;
/** 호출 후 정산·결과 기록에 남겨 둘 여유 */
export const RECORD_RESERVE_MS = 5_000;
/** 이보다 짧은 호출 시간이 남으면 호출하지 않는다 */
export const MIN_CALL_MS = 5_000;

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
  return `# 검수 대상 작업: ${d.task.title}\n\n## 원래 지시\n${instruction}\n\n## 결과 요약\n${d.task.result_summary ?? ''}\n\n## 결과 본문\n${resultText}`
    .slice(0, MAX_PROMPT_CHARS);
}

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
  const begin = await rpc.call<{
    started: boolean;
    reason?: string;
    message?: string;
    tick_id?: string;
    mode?: 'mock' | 'live';
    config?: WorkerConfig;
  }>('svc_worker_begin_tick', { p_trigger: opts.trigger, p_requested_by: opts.requestedBy ?? null, p_lease_seconds: 120 });
  if (!begin.started || !begin.tick_id || !begin.config || !begin.mode) {
    return { started: false, reason: begin.reason, message: begin.message, events };
  }
  const tickId = begin.tick_id;
  const mode = begin.mode;
  const cfg = begin.config;
  const via = mode === 'mock' ? 'worker_mock' : 'worker_live';
  const mock = new MockProvider();
  const executorRef = deps.executorRef ?? `worker tick ${tickId}`;

  const gw = async <T>(agent: AgentCredential, action: string, args: Record<string, unknown> = {}) =>
    rpc.call<GatewayResponse<T>>('svc_agent_call', {
      p_token: agent.token,
      p_action: action,
      p_args: { ...args, via, tick_id: tickId },
    });

  // 각 단계 전에: tick 임대 연장 + 비상 정지 확인(정지 시 예외 → 즉시 중단)
  const keepAlive = async () => {
    try {
      await rpc.call('svc_worker_heartbeat', { p_tick_id: tickId, p_lease_seconds: 120 });
    } catch (e) {
      throw new TickAborted(e instanceof Error ? e.message : String(e));
    }
  };

  const now = deps.now ?? Date.now;
  const deadline = now() + (opts.budgetMs ?? SYNC_TICK_BUDGET_MS);
  let deadlineHit = false;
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

  const modelCache = new Map<string, ModelInfo>();
  const modelFor = async (code: string) => {
    if (!modelCache.has(code)) modelCache.set(code, await rpc.call<ModelInfo>('svc_worker_model', { p_agent: code }));
    return modelCache.get(code)!;
  };

  const req = (system: string, prompt: string, model = 'mock', timeoutMs = cfg.call_timeout_seconds * 1000) => ({
    model,
    system,
    prompt,
    maxOutputTokens: cfg.max_output_tokens,
    timeoutMs,
  });

  type Reserved = { reservationId: string; model: string; platform: string; provider: Provider };
  /** 실제 모드 1단계: 모델·키 확인 + 예산 예약 (작업 점유 전 → 거절되어도 시도 횟수 소모 없음). 예약 ≠ 호출 허가 */
  const reserve = async (
    agent: AgentCredential,
    purpose: 'execute' | 'review',
    taskId: string,
    system: string,
    prompt: string,
  ): Promise<({ ok: true } & Reserved) | { ok: false; code: string; kind: 'config' | 'budget' }> => {
    const model = await modelFor(agent.code);
    if (!model.ok || !model.model || !model.platform) return { ok: false, code: model.error ?? 'MODEL_NOT_CONFIGURED', kind: 'config' };
    const provider = deps.providerFor(model.platform);
    if (!provider) return { ok: false, code: 'PROVIDER_KEY_NOT_CONFIGURED', kind: 'config' };
    const r = await rpc.call<{ ok: boolean; reservation_id?: string; error?: string }>('svc_budget_reserve', {
      p_tick_id: tickId,
      p_agent: agent.code,
      p_task_id: taskId,
      p_purpose: purpose,
      p_max_input_tokens: estimateInputTokens(system, prompt),
      p_max_output_tokens: cfg.max_output_tokens,
    });
    if (!r.ok || !r.reservation_id) return { ok: false, code: r.error ?? 'RESERVATION_DENIED', kind: 'budget' };
    return { ok: true, reservationId: r.reservation_id, model: model.model, platform: model.platform, provider };
  };

  /** 실제 모드 2단계: 호출 직전 원자적 기록. 비상 정지·펜싱 실패는 tick 중단 */
  const dispatch = async (reservationId: string, runId: string | null, windowMs: number) => {
    try {
      return await rpc.call<{ ok: boolean; error?: string }>('svc_budget_dispatch', {
        p_reservation_id: reservationId,
        p_tick_id: tickId,
        p_run_id: runId,
        p_call_timeout_seconds: Math.ceil(windowMs / 1000),
      });
    } catch (e) {
      throw new TickAborted(e instanceof Error ? e.message : String(e));
    }
  };

  const settle = (reservationId: string, outcome: 'committed' | 'released' | 'uncertain', result?: ProviderResult, code?: string) => {
    const usage = result ? (result.ok ? result.usage : result.usage) : undefined;
    return rpc.call<{ actual_krw?: number | null; status?: string }>('svc_budget_settle', {
      p_reservation_id: reservationId,
      p_tick_id: tickId,
      p_outcome: outcome,
      p_input_tokens: usage ? usage.inputTokens : null,
      p_output_tokens: usage ? usage.outputTokens : null,
      p_provider_request_id: result?.requestId ?? null,
      p_error_code: code ?? (result && !result.ok ? result.code : null),
    });
  };

  /** 실제 모드 3단계: 공급사 호출(남은 시간 안에서) → 결과에 따라 정산 */
  const invoke = async (res: Reserved, system: string, prompt: string, windowMs: number)
    : Promise<{ result: ProviderResult; costKrw: number | null }> => {
    let result: ProviderResult;
    try {
      result = await res.provider.complete(req(system, prompt, res.model, windowMs));
    } catch (e) {
      result = { ok: false, billing: 'uncertain', retryable: false, code: 'ADAPTER_ERROR',
        message: e instanceof Error ? e.message : String(e), httpStatus: null, requestId: null };
    }
    const outcome = result.ok || result.usage ? 'committed' : result.billing === 'not_billed' ? 'released' : 'uncertain';
    const s = await settle(res.reservationId, outcome, result);
    // 만료 처리로 이미 불확실이 된 경우 등: 서버 상태를 따른다
    if (result.ok && s.status && s.status !== 'committed') {
      result = { ok: false, billing: 'uncertain', retryable: false, code: 'SETTLE_STATE_' + s.status.toUpperCase(),
        message: '정산 시점에 예약이 이미 다른 상태였습니다', httpStatus: null, requestId: result.requestId };
    }
    return { result, costKrw: s.actual_krw ?? null };
  };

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
          const r = await reserve(agent, 'execute', t.id, SYSTEM_EXECUTE, buildExecutePrompt(pre.result));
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
          if (live) await settle(live.reservationId, 'released', undefined, 'CLAIM_FAILED');
          events.push({ kind: 'skipped', agent: agent.code, task_id: t.id, detail: `점유 실패: ${claim.error} ${claim.message ?? ''}`.trim() });
          continue;
        }
        executed++;
        const runId = claim.result.run_id;
        const detail = claim.result.task;
        const prompt = buildExecutePrompt(detail);
        let result: ProviderResult;
        let costKrw: number | null = null;
        if (live) {
          // 호출 직전: 남은 시간 재확인 → dispatch(1회, 서버 재확인) → 호출
          const windowMs = callWindow();
          const disp = windowMs === null ? { ok: false, error: 'DEADLINE' } : await dispatch(live.reservationId, runId, windowMs);
          if (!disp.ok) {
            if (windowMs === null) await settle(live.reservationId, 'released', undefined, 'DEADLINE');
            await gw(agent, 'fail_run', { run_id: runId, error_code: disp.error ?? 'DISPATCH_DENIED',
              error_message: `호출 직전 확인 실패(${disp.error}) — 공급사 호출 없음, 과금 없음`, retryable: true,
              reservation_id: live.reservationId });
            events.push({ kind: 'skipped', agent: agent.code, task_id: t.id, detail: `호출 직전 차단: ${disp.error} (호출·과금 없음)` });
            if (windowMs === null) break;
            continue;
          }
          ({ result, costKrw } = await invoke(live, SYSTEM_EXECUTE, prompt, windowMs!));
        } else {
          result = await mock.complete(req(SYSTEM_EXECUTE, prompt));
        }
        if (!result.ok) {
          const uncertain = result.billing === 'uncertain';
          await gw(agent, 'fail_run', {
            run_id: runId,
            error_code: uncertain ? 'BILLING_UNCERTAIN' : result.code,
            error_message: `${result.code}: ${result.message}${uncertain ? ' — 과금 여부 불확실: 자동 재시도하지 않습니다. 공급사 사용량 확인(대사) 후 관리자가 재시도하십시오.' : ''}`,
            retryable: !uncertain && result.retryable,
            ...(live ? { reservation_id: live.reservationId } : {}),
          });
          events.push({ kind: 'failed', agent: agent.code, task_id: t.id, detail: `${result.code} (${result.billing})`, cost_krw: costKrw });
          continue;
        }
        const isMock = mode === 'mock';
        const summary = isMock
          ? `[모의 실행] ${detail.task.title} — 실제 AI 호출 없이 생성된 테스트 결과입니다.`
          : `${detail.task.title} — ${result.text.replace(/\s+/g, ' ').slice(0, 300)}${result.incomplete ? ' (응답이 최대 길이에서 잘림)' : ''}`;
        const submit = await gw(agent, 'submit_result', {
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
            provider_request_id: result.requestId,
            cost_krw: costKrw,
            tick_id: tickId,
            channel: via,
          },
        });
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
          await keepAlive();
          const got = await gw<TaskDetail>(agent, 'get_task', { task_id: r.id });
          if (!got.ok || !got.result) continue;
          const d = got.result;
          if (mode === 'mock' ? !d.task.is_test : d.task.is_test) continue;
          if (d.task.status !== 'review') continue;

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
            const r = await reserve(agent, 'review', d.task.id, SYSTEM_REVIEW, prompt);
            if (!r.ok) {
              events.push({ kind: 'skipped', agent: agent.code, task_id: d.task.id,
                detail: `검수 ${r.kind === 'config' ? '연결 미설정' : '호출 차단'}: ${denyDetail(r.code)} (호출하지 않음)` });
              if (r.kind === 'config') break;
              continue;
            }
            reservationId = r.reservationId;
            const windowMs = callWindow();
            const disp = windowMs === null ? { ok: false, error: 'DEADLINE' } : await dispatch(r.reservationId, null, windowMs);
            if (!disp.ok) {
              if (windowMs === null) await settle(r.reservationId, 'released', undefined, 'DEADLINE');
              events.push({ kind: 'skipped', agent: agent.code, task_id: d.task.id, detail: `검수 호출 직전 차단: ${disp.error} (호출·과금 없음)` });
              if (windowMs === null) break;
              continue;
            }
            const out = await invoke(r, SYSTEM_REVIEW, prompt, windowMs!);
            costKrw = out.costKrw;
            if (!out.result.ok) {
              await gw(agent, 'post_message', { task_id: d.task.id, type: 'note', reservation_id: r.reservationId,
                body: `[자동 검수] 검수 호출 실패(${out.result.code}). 과금 여부가 확인되지 않아 관리자 대사 전까지 자동 재검수하지 않습니다.` });
              events.push({ kind: 'failed', agent: agent.code, task_id: d.task.id,
                detail: `검수 호출 실패: ${out.result.code} (${out.result.billing})`, cost_krw: costKrw });
              continue;
            }
            verdict = parseReviewVerdict(out.result.text);
            if (!verdict) {
              // 형식 오류: 검수 결과로 쓰지 않음(상태 유지). 비용은 정산·ack. 결과당 검수 호출 한도 안에서만 다음 실행에 재시도
              await gw(agent, 'post_message', { task_id: d.task.id, type: 'note', reservation_id: r.reservationId,
                body: '[자동 검수] 검수 응답 형식 오류로 검수 결과를 기록하지 않았습니다. 결과당 자동 검수 호출 한도 안에서 다시 검수합니다.' });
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
          });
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
    events: events.slice(0, 50),
  };
  try {
    await rpc.call('svc_worker_end_tick', { p_tick_id: tickId, p_status: status, p_summary: summary, p_error: tickError });
  } catch {
    // 비상 정지로 이미 aborted 된 tick 은 종료 기록이 거부될 수 있음
  }
  return { started: true, tick_id: tickId, mode, status, events, deadline_hit: deadlineHit };
}

