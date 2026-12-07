/**
 * AI 공급사 어댑터 (Phase 2-B)
 *
 * - MockProvider: 네트워크 호출 없음. 결정적 결과. 테스트 작업(is_test)에만 사용된다.
 * - AnthropicProvider: POST https://api.anthropic.com/v1/messages
 * - OpenAIProvider:    POST https://api.openai.com/v1/responses
 *
 * 공급사 URL·키 환경변수 이름은 코드에 고정한다. DB 값으로 임의 주소·임의 환경변수를 읽지 않는다.
 * 모델 ID 는 관리자가 DB(ai_models)에 등록한 값만 사용하며 코드에서 만들지 않는다.
 *
 * 과금 판정(billing)
 *   ok         : 정상 응답 + usage → 실제 토큰으로 정산(committed)
 *   uncertain  : HTTP 오류(4xx·5xx·429·503·529 모두), 시간 초과·연결 끊김·응답 손상
 *                → 추정액으로 기록, 관리자 대사 전 같은 작업 자동 재호출 금지
 *   not_billed : 현재 어댑터는 사용하지 않음. 오류 응답의 과금 여부를 공식 문서로 확인하지 못했으므로
 *                "과금 없음"으로 단정하지 않는다 (docs/AUTOMATION.md 6절). 호출 자체를 하지 않은 경우만
 *                워커가 예약을 해제(released)한다.
 */

export type Billing = 'billed' | 'not_billed' | 'uncertain';

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ProviderSuccess {
  ok: true;
  text: string;
  usage: ProviderUsage;
  requestId: string | null;
  /** 응답이 잘렸는지(최대 토큰 도달 등). 과금은 되었으나 결과가 불완전 */
  incomplete: boolean;
  stopReason: string | null;
}

export interface ProviderFailure {
  ok: false;
  billing: Billing;
  /** 같은 요청을 나중에 다시 시도해도 되는지 (과금 불확실이면 항상 false) */
  retryable: boolean;
  code: string;
  message: string;
  httpStatus: number | null;
  requestId: string | null;
  /** 과금이 확정된 실패(예: 응답 파싱 실패이지만 usage 는 있음) */
  usage?: ProviderUsage;
}

export type ProviderResult = ProviderSuccess | ProviderFailure;

export interface ProviderRequest {
  model: string;
  system: string;
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface Provider {
  readonly name: 'mock' | 'anthropic' | 'openai';
  complete(req: ProviderRequest): Promise<ProviderResult>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** 플랫폼 코드 → 고정된 서버 환경변수 이름 (DB 의 credential_env_var 는 표시용으로만 사용) */
export const PROVIDER_KEY_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
};

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const OPENAI_URL = 'https://api.openai.com/v1/responses';

function nonNegInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
}

function fail(
  billing: Billing,
  code: string,
  message: string,
  httpStatus: number | null = null,
  requestId: string | null = null,
  usage?: ProviderUsage,
): ProviderFailure {
  // 실패한 실제 호출은 자동 재시도하지 않는다(과금 불확실·과금됨). 재시도는 관리자 대사·재시도 후에만
  return { ok: false, billing, retryable: false, code, message, httpStatus, requestId, usage };
}

/** HTTP 오류 → 과금 판정. 4xx 는 처리 전 거절로 본다. 503/529 는 과부하 거절. 그 외 5xx 는 불확실 */
export function classifyHttpError(status: number, body: unknown): { billing: Billing; code: string } {
  const errType = typeof body === 'object' && body !== null
    ? String(((body as { error?: { type?: unknown; code?: unknown } }).error?.type ?? (body as { error?: { code?: unknown } }).error?.code) ?? '')
    : '';
  // 모든 HTTP 오류는 과금 불확실로 처리한다(공식 근거 없이 무과금 단정 금지). 코드만 원인 표시용으로 구분
  const code = status === 429
    ? (/spend|quota|billing|insufficient/i.test(errType) ? 'PROVIDER_SPEND_LIMIT' : 'RATE_LIMITED')
    : status === 529 || status === 503 ? 'OVERLOADED'
    : status === 401 || status === 403 ? 'PROVIDER_AUTH'
    : status === 402 ? 'PROVIDER_BILLING'
    : status === 404 ? 'MODEL_NOT_FOUND'
    : status >= 400 && status < 500 ? 'PROVIDER_REJECTED'
    : 'PROVIDER_SERVER_ERROR';
  return { billing: 'uncertain', code };
}

async function timedFetch(fetchFn: FetchLike, url: string, init: RequestInit, timeoutMs: number) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function send(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  requestIdHeader: string,
): Promise<{ res: Response; body: unknown; requestId: string | null } | ProviderFailure> {
  let res: Response;
  try {
    res = await timedFetch(fetchFn, url, init, timeoutMs);
  } catch (e) {
    const aborted = e instanceof Error && e.name === 'AbortError';
    // 요청이 공급사에 도달했는지 알 수 없음 → 과금 불확실
    return fail('uncertain', aborted ? 'TIMEOUT' : 'NETWORK_ERROR', aborted ? `응답 시간 초과 (${timeoutMs}ms)` : '공급사 연결 실패');
  }
  const requestId = res.headers.get(requestIdHeader);
  const body = await readJson(res);
  if (!res.ok) {
    const c = classifyHttpError(res.status, body);
    const msg = typeof body === 'object' && body !== null
      ? String((body as { error?: { message?: unknown } }).error?.message ?? '').slice(0, 300)
      : '';
    return fail(c.billing, c.code, `HTTP ${res.status}${msg ? `: ${msg}` : ''}`, res.status, requestId);
  }
  return { res, body, requestId };
}

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic' as const;
  constructor(private readonly apiKey: string, private readonly fetchFn: FetchLike = fetch) {}

  async complete(req: ProviderRequest): Promise<ProviderResult> {
    const r = await send(
      this.fetchFn,
      ANTHROPIC_URL,
      {
        method: 'POST',
        headers: {
          'x-api-key': this.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: req.model,
          max_tokens: req.maxOutputTokens,
          system: req.system,
          messages: [{ role: 'user', content: req.prompt }],
        }),
      },
      req.timeoutMs,
      'request-id',
    );
    if ('ok' in r) return r;
    return parseAnthropic(r.body, r.requestId);
  }
}

export function parseAnthropic(body: unknown, requestId: string | null): ProviderResult {
  const b = body as {
    content?: Array<{ type?: string; text?: unknown }>;
    usage?: Record<string, unknown>;
    stop_reason?: unknown;
  } | null;
  const u = b?.usage;
  const input = nonNegInt(u?.input_tokens);
  const output = nonNegInt(u?.output_tokens);
  if (input == null || output == null) {
    return fail('uncertain', 'MALFORMED_RESPONSE', '응답에 사용량(usage)이 없습니다.', 200, requestId);
  }
  // 캐시 토큰도 입력으로 합산(보수적)
  const usage = {
    inputTokens: input + (nonNegInt(u?.cache_creation_input_tokens) ?? 0) + (nonNegInt(u?.cache_read_input_tokens) ?? 0),
    outputTokens: output,
  };
  const text = Array.isArray(b?.content)
    ? b!.content!.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text as string).join('\n')
    : '';
  const stop = typeof b?.stop_reason === 'string' ? b.stop_reason : null;
  if (stop === 'refusal') return fail('billed', 'REFUSAL', '모델이 요청을 거절했습니다.', 200, requestId, usage);
  if (!text.trim()) return fail('billed', 'EMPTY_RESPONSE', '응답 본문이 비어 있습니다.', 200, requestId, usage);
  return { ok: true, text, usage, requestId, incomplete: stop === 'max_tokens' || stop === 'model_context_window_exceeded', stopReason: stop };
}

export class OpenAIProvider implements Provider {
  readonly name = 'openai' as const;
  constructor(private readonly apiKey: string, private readonly fetchFn: FetchLike = fetch) {}

  async complete(req: ProviderRequest): Promise<ProviderResult> {
    const r = await send(
      this.fetchFn,
      OPENAI_URL,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: req.model,
          instructions: req.system,
          input: req.prompt,
          max_output_tokens: req.maxOutputTokens,
          store: false,
        }),
      },
      req.timeoutMs,
      'x-request-id',
    );
    if ('ok' in r) return r;
    return parseOpenAI(r.body, r.requestId);
  }
}

export function parseOpenAI(body: unknown, requestId: string | null): ProviderResult {
  const b = body as {
    status?: unknown;
    output?: Array<{ type?: string; content?: Array<{ type?: string; text?: unknown }> }>;
    usage?: Record<string, unknown>;
    incomplete_details?: { reason?: unknown } | null;
    error?: { message?: unknown } | null;
  } | null;
  const input = nonNegInt(b?.usage?.input_tokens);
  const output = nonNegInt(b?.usage?.output_tokens);
  if (input == null || output == null) {
    return fail('uncertain', 'MALFORMED_RESPONSE', '응답에 사용량(usage)이 없습니다.', 200, requestId);
  }
  const usage = { inputTokens: input, outputTokens: output };
  const status = typeof b?.status === 'string' ? b.status : null;
  if (status === 'failed' || status === 'cancelled') {
    return fail('billed', 'PROVIDER_FAILED', String(b?.error?.message ?? status).slice(0, 300), 200, requestId, usage);
  }
  const text = (Array.isArray(b?.output) ? b!.output! : [])
    .filter((o) => o?.type === 'message' && Array.isArray(o.content))
    .flatMap((o) => o.content!)
    .filter((c) => c?.type === 'output_text' && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('\n');
  if (!text.trim()) return fail('billed', 'EMPTY_RESPONSE', '응답 본문이 비어 있습니다.', 200, requestId, usage);
  return { ok: true, text, usage, requestId, incomplete: status === 'incomplete', stopReason: status };
}

/** 모의 공급사: 네트워크·비용 없음 */
export class MockProvider implements Provider {
  readonly name = 'mock' as const;
  async complete(req: ProviderRequest): Promise<ProviderResult> {
    return {
      ok: true,
      text: `[모의 응답] 실제 AI 호출 없이 생성된 테스트 결과입니다. (지시 ${req.prompt.length}자)`,
      usage: { inputTokens: 0, outputTokens: 0 },
      requestId: null,
      incomplete: false,
      stopReason: 'mock',
    };
  }
}

export interface ReviewVerdict {
  score: number;
  passed: boolean;
  comment: string;
}

/** 검수 응답(JSON) 파싱. 형식이 어긋나면 null (검수 결과로 쓰지 않음) */
export function parseReviewVerdict(text: string): ReviewVerdict | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let v: unknown;
  try {
    v = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const o = v as { score?: unknown; passed?: unknown; comment?: unknown };
  if (typeof o.score !== 'number' || !Number.isFinite(o.score) || o.score < 0 || o.score > 100) return null;
  if (typeof o.passed !== 'boolean') return null;
  if (typeof o.comment !== 'string' || !o.comment.trim()) return null;
  return { score: Math.round(o.score * 100) / 100, passed: o.passed, comment: o.comment.trim().slice(0, 4000) };
}
