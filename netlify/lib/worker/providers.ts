/**
 * AI 공급사 어댑터 (Phase 2-B)
 *
 * - MockProvider: 네트워크 호출 없음. 결정적 결과. 테스트 작업(is_test)에만 사용된다.
 * - AnthropicProvider: POST https://api.anthropic.com/v1/messages
 * - OpenAIProvider:    POST https://api.openai.com/v1/responses
 * - GoogleProvider:    POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent (AI 단톡방)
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
  /** 공급사가 실제로 읽은 파일의 종류별 입력 토큰(IMAGE·VIDEO·AUDIO). 파일을 열어 봤다는 근거. 지금은 Google 만 돌려준다 */
  mediaTokens?: Record<string, number>;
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
  /** 함께 보낼 파일(base64). Google 만 지원한다. 다른 공급사는 mediaTokens 가 없으므로 파일을 본 것으로 인정되지 않는다 */
  media?: { mime: string; data: string }[];
}

export interface Provider {
  readonly name: 'mock' | 'anthropic' | 'openai' | 'google';
  complete(req: ProviderRequest): Promise<ProviderResult>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** 플랫폼 코드 → 고정된 서버 환경변수 이름 (DB 의 credential_env_var 는 표시용으로만 사용) */
export const PROVIDER_KEY_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
};

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const OPENAI_URL = 'https://api.openai.com/v1/responses';
const GOOGLE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';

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
  // 구글은 잘못된 키를 401 이 아니라 400 + reason 으로 알린다
  const g = (body as { error?: { status?: unknown; details?: unknown } } | null)?.error;
  const reasons = (Array.isArray(g?.details) ? g.details : []).map((d) => (d as { reason?: unknown } | null)?.reason);
  const badGoogleKey = reasons.some((r) => typeof r === 'string' && r.startsWith('API_KEY_'));
  // 구글의 정해진 사유 이름(대문자)만 코드에 붙인다. 원문 메시지는 남기지 않는다
  const why = [...reasons, g?.status].find((r) => typeof r === 'string' && /^[A-Z][A-Z_]{2,38}$/.test(r));
  // 모든 HTTP 오류는 과금 불확실로 처리한다(공식 근거 없이 무과금 단정 금지). 코드만 원인 표시용으로 구분
  const code = status === 429
    ? (/spend|quota|billing|insufficient/i.test(errType) ? 'PROVIDER_SPEND_LIMIT' : 'RATE_LIMITED')
    : status === 529 || status === 503 ? 'OVERLOADED'
    : status === 401 || status === 403 || badGoogleKey ? 'PROVIDER_AUTH'
    : status === 402 ? 'PROVIDER_BILLING'
    : status === 404 ? 'MODEL_NOT_FOUND'
    : status >= 400 && status < 500 ? `PROVIDER_REJECTED${why ? `:${why}` : ''}`
    : 'PROVIDER_SERVER_ERROR';
  return { billing: 'uncertain', code };
}

const TIMED_OUT = Symbol('timed-out');

/**
 * 공급사 요청 1회: 요청 시작부터 응답 본문 수신·JSON 파싱 완료까지 하나의 AbortController 와
 * 하나의 절대 deadline(시작 + timeoutMs)을 유지한다.
 *   - 헤더가 빨리 와도 타이머를 해제하지 않는다. 본문이 지연·정지하면 deadline 에 abort 하고 즉시 반환
 *   - fetch 구현이 signal 을 본문 스트림에 전달하지 않더라도 deadline 경합(race)으로 반환을 보장
 *   - 헤더 대기 초과 = TIMEOUT, 본문 대기 초과 = BODY_TIMEOUT. 모두 과금 불확실(공급사가 처리했을 수 있음) → 재호출 차단
 */
async function send(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  requestIdHeader: string,
): Promise<{ status: number; body: unknown; requestId: string | null } | ProviderFailure> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve(TIMED_OUT);
    }, Math.max(0, timeoutMs));
  });
  // 진 쪽 promise 의 늦은 거부는 race 가 처리하므로 미처리 거부가 남지 않는다
  const withinDeadline = <T>(p: Promise<T>) => Promise.race([p, expired]);
  try {
    let res: Response;
    try {
      const r = await withinDeadline(fetchFn(url, { ...init, signal: ctrl.signal }));
      if (r === TIMED_OUT) return fail('uncertain', 'TIMEOUT', `응답 시간 초과 (${timeoutMs}ms, 헤더 대기)`);
      res = r;
    } catch (e) {
      const aborted = ctrl.signal.aborted || (e instanceof Error && e.name === 'AbortError');
      // 요청이 공급사에 도달했는지 알 수 없음 → 과금 불확실
      return fail('uncertain', aborted ? 'TIMEOUT' : 'NETWORK_ERROR', aborted ? `응답 시간 초과 (${timeoutMs}ms, 헤더 대기)` : '공급사 연결 실패');
    }
    const requestId = res.headers.get(requestIdHeader);

    let text: string | typeof TIMED_OUT;
    try {
      text = await withinDeadline(res.text());
    } catch {
      text = ctrl.signal.aborted ? TIMED_OUT : '';
      if (text !== TIMED_OUT) {
        return fail('uncertain', 'BODY_READ_ERROR', '응답 본문 수신 중 연결이 끊겼습니다.', res.status, requestId);
      }
    }
    if (text === TIMED_OUT) {
      // 스트림 정리(이미 abort 로 끊겼으면 무시)
      res.body?.cancel().catch(() => undefined);
      return fail('uncertain', 'BODY_TIMEOUT', `응답 본문 수신 시간 초과 (${timeoutMs}ms, HTTP ${res.status} 헤더 수신 후)`, res.status, requestId);
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const c = classifyHttpError(res.status, body);
      const msg = typeof body === 'object' && body !== null
        ? String((body as { error?: { message?: unknown } }).error?.message ?? '').slice(0, 300)
        : '';
      return fail(c.billing, c.code, `HTTP ${res.status}${msg ? `: ${msg}` : ''}`, res.status, requestId);
    }
    return { status: res.status, body, requestId };
  } finally {
    clearTimeout(timer);
  }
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

export class GoogleProvider implements Provider {
  readonly name = 'google' as const;
  constructor(private readonly apiKey: string, private readonly fetchFn: FetchLike = fetch) {}

  async complete(req: ProviderRequest): Promise<ProviderResult> {
    const r = await send(
      this.fetchFn,
      `${GOOGLE_URL}${encodeURIComponent(req.model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'x-goog-api-key': this.apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: [{ role: 'user', parts: [...(req.media ?? []).map((m) => ({ inlineData: { mimeType: m.mime, data: m.data } })), { text: req.prompt }] }],
          // 생각 토큰도 출력 요금이므로 낮게 둔다
          generationConfig: { maxOutputTokens: req.maxOutputTokens, thinkingConfig: { thinkingLevel: 'low' }, ...(req.media ? { responseMimeType: 'application/json' } : {}) },
        }),
      },
      req.timeoutMs,
      'x-request-id',
    );
    if ('ok' in r) return r;
    return parseGoogle(r.body, r.requestId);
  }
}

export function parseGoogle(body: unknown, requestId: string | null): ProviderResult {
  const b = body as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: unknown; thought?: unknown }> }; finishReason?: unknown }>;
    usageMetadata?: Record<string, unknown>;
    promptFeedback?: { blockReason?: unknown };
    responseId?: unknown;
  } | null;
  const id = requestId ?? (typeof b?.responseId === 'string' ? b.responseId : null);
  const u = b?.usageMetadata;
  const input = nonNegInt(u?.promptTokenCount);
  const total = nonNegInt(u?.totalTokenCount);
  if (input == null || total == null) return fail('uncertain', 'MALFORMED_RESPONSE', '응답에 사용량(usage)이 없습니다.', 200, id);
  // 생각 토큰 항목이 빠져 오는 경우가 있어 합계에서 뺀 값과 비교해 큰 쪽으로 정산한다
  const usage = {
    inputTokens: input,
    outputTokens: Math.max(total - input, (nonNegInt(u?.candidatesTokenCount) ?? 0) + (nonNegInt(u?.thoughtsTokenCount) ?? 0)),
  };
  const c = b?.candidates?.[0];
  const stop = typeof c?.finishReason === 'string' ? c.finishReason : null;
  if (b?.promptFeedback?.blockReason || (stop && stop !== 'STOP' && stop !== 'MAX_TOKENS')) {
    return fail('billed', 'REFUSAL', '모델이 요청을 거절했습니다.', 200, id, usage);
  }
  const text = (Array.isArray(c?.content?.parts) ? c.content.parts : [])
    .filter((p) => p?.thought !== true && typeof p?.text === 'string').map((p) => p.text as string).join('');
  if (!text.trim()) return fail('billed', 'EMPTY_RESPONSE', '응답 본문이 비어 있습니다.', 200, id, usage);
  const mediaTokens: Record<string, number> = {};
  for (const d of Array.isArray(u?.promptTokensDetails) ? (u.promptTokensDetails as Array<{ modality?: unknown; tokenCount?: unknown } | null>) : []) {
    const n = nonNegInt(d?.tokenCount);
    if (n && ['IMAGE', 'VIDEO', 'AUDIO'].includes(String(d?.modality))) mediaTokens[String(d?.modality)] = (mediaTokens[String(d?.modality)] ?? 0) + n;
  }
  return { ok: true, text, usage, requestId: id, incomplete: stop === 'MAX_TOKENS', stopReason: stop, ...(Object.keys(mediaTokens).length ? { mediaTokens } : {}) };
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
