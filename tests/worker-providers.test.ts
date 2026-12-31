import { describe, expect, it } from 'vitest';
import {
  AnthropicProvider,
  OpenAIProvider,
  classifyHttpError,
  parseAnthropic,
  parseOpenAI,
  parseReviewVerdict,
  type FetchLike,
} from '../netlify/lib/worker/providers';

const REQ = { model: 'model-from-db', system: 's', prompt: 'p', maxOutputTokens: 100, timeoutMs: 1000 };

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}): { fn: FetchLike; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };
  return { fn, calls };
}

describe('Anthropic adapter', () => {
  it('정상 응답: 텍스트·사용량·요청 ID, 고정 URL·헤더, 모델은 전달받은 값', async () => {
    const f = fakeFetch(200, { content: [{ type: 'text', text: '결과' }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 }, stop_reason: 'end_turn' }, { 'request-id': 'req_1' });
    const r = await new AnthropicProvider('k', f.fn).complete(REQ);
    expect(r).toMatchObject({ ok: true, text: '결과', usage: { inputTokens: 12, outputTokens: 5 }, requestId: 'req_1', incomplete: false });
    expect(f.calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    const h = f.calls[0].init.headers as Record<string, string>;
    expect(h['x-api-key']).toBe('k');
    expect(h['anthropic-version']).toBeTruthy();
    expect(JSON.parse(f.calls[0].init.body as string).model).toBe('model-from-db');
  });
  it('max_tokens 도달은 불완전 표시', () => {
    const r = parseAnthropic({ content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'max_tokens' }, null);
    expect(r.ok && r.incomplete).toBe(true);
  });
  it('usage 없는 응답은 과금 불확실(재시도 금지)', () => {
    const r = parseAnthropic({ content: [{ type: 'text', text: 'x' }] }, null);
    expect(r).toMatchObject({ ok: false, billing: 'uncertain', retryable: false, code: 'MALFORMED_RESPONSE' });
  });
  it('JSON 이 아닌 200 응답도 불확실', async () => {
    const f = fakeFetch(200, '<html>oops</html>');
    const r = await new AnthropicProvider('k', f.fn).complete(REQ);
    expect(r).toMatchObject({ ok: false, billing: 'uncertain' });
  });
  it('빈 본문·거절은 과금됨(usage 포함) 실패', () => {
    const r = parseAnthropic({ content: [], usage: { input_tokens: 3, output_tokens: 0 }, stop_reason: 'refusal' }, null);
    expect(r).toMatchObject({ ok: false, billing: 'billed', code: 'REFUSAL', usage: { inputTokens: 3, outputTokens: 0 } });
  });
});

describe('OpenAI adapter', () => {
  it('Responses API 응답 파싱 + store:false', async () => {
    const f = fakeFetch(200, {
      status: 'completed',
      output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: '안녕' }] }],
      usage: { input_tokens: 7, output_tokens: 3 },
    }, { 'x-request-id': 'r2' });
    const r = await new OpenAIProvider('k', f.fn).complete(REQ);
    expect(r).toMatchObject({ ok: true, text: '안녕', usage: { inputTokens: 7, outputTokens: 3 }, requestId: 'r2' });
    expect(f.calls[0].url).toBe('https://api.openai.com/v1/responses');
    expect(JSON.parse(f.calls[0].init.body as string)).toMatchObject({ store: false, max_output_tokens: 100 });
  });
  it('incomplete 상태 표시, failed 는 과금된 실패', () => {
    expect(parseOpenAI({ status: 'incomplete', output: [{ type: 'message', content: [{ type: 'output_text', text: 'x' }] }], usage: { input_tokens: 1, output_tokens: 1 } }, null))
      .toMatchObject({ ok: true, incomplete: true });
    expect(parseOpenAI({ status: 'failed', usage: { input_tokens: 1, output_tokens: 0 } }, null)).toMatchObject({ ok: false, billing: 'billed' });
  });
});

describe('HTTP 오류 분류 — 공식 근거 없는 무과금 단정 금지: 모든 HTTP 오류는 과금 불확실', () => {
  it('429·지출 한도 429 → 불확실, 원인 코드는 구분', () => {
    expect(classifyHttpError(429, { error: { type: 'rate_limit_error' } })).toEqual({ billing: 'uncertain', code: 'RATE_LIMITED' });
    expect(classifyHttpError(429, { error: { code: 'insufficient_quota' } }).code).toBe('PROVIDER_SPEND_LIMIT');
  });
  it('과부하 529/503, 4xx, 5xx 모두 불확실', () => {
    for (const st of [400, 401, 403, 404, 413, 429, 500, 502, 503, 504, 529]) {
      expect(classifyHttpError(st, null).billing).toBe('uncertain');
    }
    expect(classifyHttpError(529, null).code).toBe('OVERLOADED');
    expect(classifyHttpError(401, null).code).toBe('PROVIDER_AUTH');
    expect(classifyHttpError(400, { error: { code: 400, details: [{ reason: 'API_KEY_INVALID' }] } }).code).toBe('PROVIDER_AUTH');
    for (const details of [undefined, null, 'x', [null], [{ reason: 'AIza secret' }]]) expect(classifyHttpError(400, { error: { details } }).code).toBe('PROVIDER_REJECTED');
    expect(classifyHttpError(400, { error: { status: 'FAILED_PRECONDITION', details: [] } }).code).toBe('PROVIDER_REJECTED:FAILED_PRECONDITION');
    expect(classifyHttpError(400, { error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'OTHER' }] } }).code).toBe('PROVIDER_REJECTED:OTHER');
    expect(classifyHttpError(404, null).code).toBe('MODEL_NOT_FOUND');
  });
  it('어댑터: 429·529·500 → 불확실 + 자동 재시도 금지', async () => {
    const r1 = await new AnthropicProvider('k', fakeFetch(429, { error: { type: 'rate_limit_error', message: 'slow' } }).fn).complete(REQ);
    expect(r1).toMatchObject({ ok: false, billing: 'uncertain', retryable: false, httpStatus: 429, code: 'RATE_LIMITED' });
    const r2 = await new AnthropicProvider('k', fakeFetch(529, { error: { type: 'overloaded_error' } }).fn).complete(REQ);
    expect(r2).toMatchObject({ ok: false, billing: 'uncertain', retryable: false });
    const r3 = await new OpenAIProvider('k', fakeFetch(500, {}).fn).complete(REQ);
    expect(r3).toMatchObject({ ok: false, billing: 'uncertain', retryable: false });
  });
  it('시간 초과 → 불확실(재시도 금지)', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_, rej) => {
      init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const r = await new AnthropicProvider('k', hang).complete({ ...REQ, timeoutMs: 20 });
    expect(r).toMatchObject({ ok: false, billing: 'uncertain', code: 'TIMEOUT', retryable: false });
  });
  it('연결 실패 → 불확실', async () => {
    const r = await new OpenAIProvider('k', async () => { throw new TypeError('fetch failed'); }).complete(REQ);
    expect(r).toMatchObject({ ok: false, billing: 'uncertain', code: 'NETWORK_ERROR' });
  });
});

/**
 * GPT 2차 검수 회귀: 헤더는 즉시 오고 본문이 지연·정지하는 경우.
 * 이전 구현은 헤더 수신 즉시 타이머를 해제해 본문 대기에 제한 시간이 없었다.
 * signalAware=false 는 fetch 구현이 abort 를 본문 스트림에 전달하지 않는 최악의 경우.
 */
function slowBodyFetch(opts: {
  status?: number;
  headerDelayMs?: number;
  /** 첫 조각 뒤 나머지 본문까지 지연. null 이면 영원히 정지 */
  bodyDelayMs: number | null;
  body: unknown;
  signalAware: boolean;
  headers?: Record<string, string>;
}): { fn: FetchLike; state: { cancelled: boolean; aborted: boolean } } {
  const state = { cancelled: false, aborted: false };
  const fn: FetchLike = async (_url, init) => {
    if (opts.headerDelayMs) await new Promise((r) => setTimeout(r, opts.headerDelayMs));
    const full = JSON.stringify(opts.body);
    const enc = new TextEncoder();
    let pending: ReturnType<typeof setTimeout> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(full.slice(0, 5)));
        if (opts.signalAware) {
          init.signal?.addEventListener('abort', () => {
            state.aborted = true;
            clearTimeout(pending);
            try { c.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch { /* closed */ }
          });
        }
        if (opts.bodyDelayMs !== null) {
          pending = setTimeout(() => {
            try { c.enqueue(enc.encode(full.slice(5))); c.close(); } catch { /* errored */ }
          }, opts.bodyDelayMs);
        }
      },
      cancel() {
        state.cancelled = true;
        clearTimeout(pending);
      },
    });
    return new Response(stream, { status: opts.status ?? 200, headers: opts.headers ?? { 'request-id': 'req_slow' } });
  };
  return { fn, state };
}

const ANTHROPIC_OK = { content: [{ type: 'text', text: '늦은 본문' }], usage: { input_tokens: 4, output_tokens: 2 }, stop_reason: 'end_turn' };
const OPENAI_OK = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '늦은 본문' }] }], usage: { input_tokens: 4, output_tokens: 2 } };

describe('제한 시간은 요청 시작~본문 파싱 완료까지 (GPT 2차 검수 1)', () => {
  for (const signalAware of [true, false]) {
    it(`헤더 즉시 + 본문 정지 → BODY_TIMEOUT·불확실·재시도 금지, 제한 시간 안에 반환 (signal 전달 ${signalAware})`, async () => {
      const f = slowBodyFetch({ bodyDelayMs: null, body: ANTHROPIC_OK, signalAware });
      const t0 = Date.now();
      const r = await new AnthropicProvider('k', f.fn).complete({ ...REQ, timeoutMs: 80 });
      const took = Date.now() - t0;
      expect(r).toMatchObject({ ok: false, billing: 'uncertain', retryable: false, code: 'BODY_TIMEOUT', httpStatus: 200, requestId: 'req_slow' });
      expect(took).toBeGreaterThanOrEqual(70);
      expect(took).toBeLessThan(400);
      if (signalAware) expect(f.state.aborted).toBe(true);
    });
  }
  it('OpenAI: 헤더 즉시 + 본문 지연(제한 초과) → BODY_TIMEOUT', async () => {
    const f = slowBodyFetch({ bodyDelayMs: 1000, body: OPENAI_OK, signalAware: false, headers: { 'x-request-id': 'r_slow' } });
    const r = await new OpenAIProvider('k', f.fn).complete({ ...REQ, timeoutMs: 60 });
    expect(r).toMatchObject({ ok: false, billing: 'uncertain', code: 'BODY_TIMEOUT', requestId: 'r_slow' });
  });
  it('헤더 지연 + 본문 지연의 합이 제한을 넘으면 실패 (절대 deadline, 단계별 타이머 아님)', async () => {
    const f = slowBodyFetch({ headerDelayMs: 60, bodyDelayMs: 60, body: ANTHROPIC_OK, signalAware: false });
    const r = await new AnthropicProvider('k', f.fn).complete({ ...REQ, timeoutMs: 100 });
    expect(r).toMatchObject({ ok: false, code: 'BODY_TIMEOUT', billing: 'uncertain' });
  });
  it('오류 상태(500) 본문이 정지해도 제한 시간 안에 불확실로 반환', async () => {
    const f = slowBodyFetch({ status: 500, bodyDelayMs: null, body: { error: {} }, signalAware: false });
    const r = await new OpenAIProvider('k', f.fn).complete({ ...REQ, timeoutMs: 50 });
    expect(r).toMatchObject({ ok: false, billing: 'uncertain', code: 'BODY_TIMEOUT', httpStatus: 500 });
  });
  it('본문이 제한 시간 안에 끝나면 정상', async () => {
    const f = slowBodyFetch({ bodyDelayMs: 20, body: ANTHROPIC_OK, signalAware: true });
    const r = await new AnthropicProvider('k', f.fn).complete({ ...REQ, timeoutMs: 500 });
    expect(r).toMatchObject({ ok: true, text: '늦은 본문', usage: { inputTokens: 4, outputTokens: 2 } });
  });
  it('본문 수신 중 연결 끊김 → BODY_READ_ERROR·불확실', async () => {
    const fn: FetchLike = async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"con')); setTimeout(() => c.error(new TypeError('socket hang up')), 5); },
    }), { status: 200 });
    const r = await new AnthropicProvider('k', fn).complete({ ...REQ, timeoutMs: 500 });
    expect(r).toMatchObject({ ok: false, billing: 'uncertain', code: 'BODY_READ_ERROR', retryable: false });
  });
});

describe('검수 응답 파싱', () => {
  it('정상 JSON', () => {
    expect(parseReviewVerdict('결과: {"score": 88.5, "passed": true, "comment": "좋음"}')).toEqual({ score: 88.5, passed: true, comment: '좋음' });
  });
  it('형식 오류·범위 오류는 null', () => {
    expect(parseReviewVerdict('통과입니다')).toBeNull();
    expect(parseReviewVerdict('{"score": 120, "passed": true, "comment": "x"}')).toBeNull();
    expect(parseReviewVerdict('{"score": 50, "passed": "yes", "comment": "x"}')).toBeNull();
    expect(parseReviewVerdict('{"score": 50, "passed": false, "comment": ""}')).toBeNull();
    expect(parseReviewVerdict('{broken')).toBeNull();
  });
});
