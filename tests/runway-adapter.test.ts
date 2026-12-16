import { describe, expect, it } from 'vitest';
import * as R from '../netlify/lib/production/runway';

// 모든 값은 가상 시험 값(실제 키·환자 정보 아님)
const KEY = 'test-key-not-real';
const TASK = '11111111-2222-4333-8444-555555555555';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 캐릭터 칫솔 일러스트', ratio: '1536:1920' };

function fake(handler: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn: R.FetchLike = async (url, init) => (calls.push({ url, init }), handler());
  return { fn, calls };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });
const make = (fn: R.FetchLike, ledger = R.memoryLedger(), timeoutMs = 1000) => new R.RunwayAdapter({ apiKey: KEY, fetchFn: fn, ledger, timeoutMs });

describe('Runway 이미지 어댑터', () => {
  it('운영 경로는 미연동 거부', () => {
    expect(R.RUNWAY_LIVE_ENABLED).toBe(false);
    expect(R.createLiveRunwayAdapter()).toMatchObject({ ok: false, code: 'RUNWAY_LIVE_BLOCKED', billing: 'not_sent' });
  });

  it('본문 검증·크레딧: 정확 1K 규격만(4:5=8, 9:16=5), 그 밖 비율 거부', () => {
    expect(R.buildImageBody(IMG)).toEqual({ ok: true, body: { model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1536:1920' } });
    expect(R.estimateImageCredits('1536:1920')).toEqual({ credits: 8, reserveCredits: 19 });
    expect(R.estimateImageCredits('1088:1920')?.credits).toBe(5);
    for (const ratio of ['1080:1350', '4:5', '1024:1024', 'toString']) {
      expect(R.estimateImageCredits(ratio)).toBeNull();
      expect(R.buildImageBody({ ...IMG, ratio })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    }
    for (const promptText of [' ', 'a'.repeat(1001)]) expect(R.buildImageBody({ ...IMG, promptText }).ok).toBe(false);
  });

  it('제출: 고정 URL·헤더·본문 → task id, 검증 실패는 호출 없음', async () => {
    const f = fake(json(200, { id: TASK }));
    const a = make(f.fn);
    expect(await a.submitImage({ ...IMG, ratio: '9:16' })).toMatchObject({ billing: 'not_sent' });
    expect(await a.submitImage({ ...IMG, requestKey: 'a b' })).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.calls).toHaveLength(0);
    expect(await a.submitImage(IMG)).toEqual({ ok: true, taskId: TASK, billing: 'accepted' });
    const { url, init } = f.calls[0];
    expect([url, init.method]).toEqual(['https://api.dev.runwayml.com/v1/text_to_image', 'POST']);
    expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'x-runway-version': '2024-11-06' });
    expect(JSON.parse(String(init.body))).toEqual({ model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1536:1920' });
  });

  it('중복·동시 제출은 1회만 POST', async () => {
    const f = fake(json(200, { id: TASK }));
    const a = make(f.fn);
    const [x, y] = await Promise.all([a.submitImage(IMG), a.submitImage(IMG)]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    expect(await a.submitImage(IMG)).toMatchObject({ code: 'DUPLICATE_SUBMIT', billing: 'not_sent' });
    expect(f.calls).toHaveLength(1);
  });

  it('HTTP 오류·잘못된 응답은 불명 잠금 → 재제출 차단', async () => {
    const ledger = R.memoryLedger();
    const f = fake(json(500, { error: 'internal' }));
    expect(await make(f.fn, ledger).submitImage(IMG)).toMatchObject({ code: 'HTTP_ERROR', billing: 'uncertain' });
    expect(await make(f.fn, ledger).submitImage(IMG)).toMatchObject({ code: 'SUBMIT_UNCERTAIN_LOCKED', billing: 'not_sent' });
    expect(f.calls).toHaveLength(1);
    const l2 = R.memoryLedger();
    expect(await make(fake(json(200, { id: '../x' })).fn, l2).submitImage(IMG)).toMatchObject({ code: 'BAD_RESPONSE', billing: 'uncertain' });
    expect(l2.get(IMG.requestKey)?.state).toBe('uncertain');
  });

  it('시간 초과(abort·signal 무시·본문 정지)·연결 실패는 불명', async () => {
    let aborted = false;
    const hang: R.FetchLike = (_u, init) => new Promise((_r, rej) => init.signal?.addEventListener('abort', () => ((aborted = true), rej(new Error('abort')))));
    expect(await make(hang, R.memoryLedger(), 20).submitImage(IMG)).toMatchObject({ code: 'TIMEOUT', billing: 'uncertain' });
    expect(aborted).toBe(true);
    expect(await make(() => new Promise(() => undefined), R.memoryLedger(), 20).getTask(TASK)).toMatchObject({ code: 'TIMEOUT' });
    const stalled: R.FetchLike = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    expect(await make(stalled, R.memoryLedger(), 20).submitImage(IMG)).toMatchObject({ code: 'TIMEOUT', billing: 'uncertain' });
    const down: R.FetchLike = async () => { throw new TypeError('fetch failed'); };
    expect(await make(down).submitImage(IMG)).toMatchObject({ code: 'NETWORK_ERROR', billing: 'uncertain' });
  });

  it('상태 조회: GET 1회, 잘못된 id 는 호출 없음', async () => {
    const f = fake(json(200, { id: TASK, status: 'RUNNING' }));
    expect(await make(f.fn).getTask(TASK)).toMatchObject({ ok: true, state: 'in_progress' });
    expect([f.calls[0].url, f.calls[0].init.method, f.calls[0].init.body]).toEqual([`https://api.dev.runwayml.com/v1/tasks/${TASK}`, 'GET', undefined]);
    expect(await make(f.fn).getTask('../v1/organization')).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.calls).toHaveLength(1);
  });

  it('상태 판정: 성공·실패·취소·대기·불명 분리', () => {
    const p = (b: Record<string, unknown> | null) => R.parseTask(TASK, b && { id: TASK, ...b });
    expect(p({ status: 'SUCCEEDED', output: ['https://cdn.test/o.png'] })).toMatchObject({ state: 'succeeded', outputs: ['https://cdn.test/o.png'] });
    expect(p({ status: 'SUCCEEDED', output: ['http://cdn.test/o.png'] }).state).toBe('unknown');
    expect(p({ status: 'SUCCEEDED', output: [] }).state).toBe('unknown');
    expect(R.parseTask(TASK, { id: '99999999-2222-4333-8444-555555555555', status: 'SUCCEEDED', output: ['https://x.test/a'] }).state).toBe('unknown');
    expect(p({ status: 'FAILED', failureCode: 'SAFETY' })).toMatchObject({ state: 'failed', failureCode: 'SAFETY' });
    expect(p({ status: 'CANCELLED' }).state).toBe('cancelled');
    expect([p({ status: 'PENDING' }).state, p({ status: 'THROTTLED' }).state]).toEqual(['in_progress', 'in_progress']);
    expect([p({ status: 'WEIRD' }).state, p(null).state]).toEqual(['unknown', 'unknown']);
  });
});
