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
