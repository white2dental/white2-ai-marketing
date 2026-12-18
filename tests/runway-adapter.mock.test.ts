import { afterEach, describe, expect, it, vi } from 'vitest';
import * as R from '../netlify/lib/production/runway';

// 시험 전용: 전송 스위치를 이 파일에서만 켜고 전역 fetch 를 대역으로 바꾼다(실제 네트워크 없음, 가상 값만)
vi.mock('../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
afterEach(() => vi.unstubAllGlobals());

const KEY = 'test-key-not-real';
const TASK = '11111111-2222-4333-8444-555555555555';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 캐릭터 칫솔 일러스트', ratio: '1536:1920' };

function fake(handler: (init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (calls.push({ url, init }), handler(init)));
  return calls;
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });
const make = (ledger = R.memoryLedger(), timeoutMs = 1000) => new R.RunwayAdapter({ apiKey: KEY, ledger, timeoutMs });

describe('Runway 이미지 어댑터(mock 전송)', () => {
  it('제출: 고정 URL·헤더·본문(quality·outputCount) → task id, 검증 실패는 호출 없음', async () => {
    const calls = fake(json(200, { id: TASK }));
    const a = make();
    expect(await a.submitImage({ ...IMG, ratio: '9:16' })).toMatchObject({ billing: 'not_sent' });
    expect(await a.submitImage({ ...IMG, requestKey: 'a b' })).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(calls).toHaveLength(0);
    expect(await a.submitImage(IMG)).toEqual({ ok: true, taskId: TASK, billing: 'accepted' });
    const { url, init } = calls[0];
    expect([url, init.method]).toEqual(['https://api.dev.runwayml.com/v1/text_to_image', 'POST']);
    expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'x-runway-version': '2024-11-06' });
    expect(JSON.parse(String(init.body))).toEqual({ model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1536:1920', quality: 'high', outputCount: 1, outputFormat: 'png' });
  });

  it('실제 POST 본문 고정: png·high·1장·참조 필드 없음(입력의 추가 필드 무시)', async () => {
    const calls = fake(json(200, { id: TASK }));
    const extra = { ...IMG, referenceImages: [{ uri: 'https://example.invalid/a.png' }], outputCount: 2, outputFormat: 'webp', quality: 'auto' };
    expect(await make().submitImage(extra as typeof IMG)).toMatchObject({ ok: true });
    const body = JSON.parse(String(calls[0].init.body));
    expect(Object.keys(body).sort()).toEqual(['model', 'outputCount', 'outputFormat', 'promptText', 'quality', 'ratio']);
    expect(body).toMatchObject({ outputFormat: 'png', quality: 'high', outputCount: 1 });
  });

  it('중복·동시 제출은 1회만 POST', async () => {
    const calls = fake(json(200, { id: TASK }));
    const a = make();
    const [x, y] = await Promise.all([a.submitImage(IMG), a.submitImage(IMG)]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    expect(await a.submitImage(IMG)).toMatchObject({ code: 'DUPLICATE_SUBMIT', billing: 'not_sent' });
    expect(calls).toHaveLength(1);
  });

  it('HTTP 오류·잘못된 응답은 불명 잠금 → 재제출 차단', async () => {
    const ledger = R.memoryLedger();
    const calls = fake(json(500, { error: 'internal' }));
    expect(await make(ledger).submitImage(IMG)).toMatchObject({ code: 'HTTP_ERROR', billing: 'uncertain' });
    expect(await make(ledger).submitImage(IMG)).toMatchObject({ code: 'SUBMIT_UNCERTAIN_LOCKED', billing: 'not_sent' });
    expect(calls).toHaveLength(1);
    fake(json(200, { id: '../x' }));
    const l2 = R.memoryLedger();
    expect(await make(l2).submitImage(IMG)).toMatchObject({ code: 'BAD_RESPONSE', billing: 'uncertain' });
    expect(l2.get(IMG.requestKey)?.state).toBe('uncertain');
  });

  it('시간 초과(abort·signal 무시·본문 정지)·연결 실패는 불명', async () => {
    let aborted = false;
    fake((init) => new Promise((_r, rej) => init.signal?.addEventListener('abort', () => ((aborted = true), rej(new Error('abort'))))));
    expect(await make(R.memoryLedger(), 20).submitImage(IMG)).toMatchObject({ code: 'TIMEOUT', billing: 'uncertain' });
    expect(aborted).toBe(true);
    fake(() => new Promise(() => undefined));
    expect(await make(R.memoryLedger(), 20).getTask(TASK)).toMatchObject({ code: 'TIMEOUT' });
    fake(async () => new Response(new ReadableStream({ start() {} }), { status: 200 }));
    expect(await make(R.memoryLedger(), 20).submitImage(IMG)).toMatchObject({ code: 'TIMEOUT', billing: 'uncertain' });
    fake(async () => { throw new TypeError('fetch failed'); });
    expect(await make().submitImage(IMG)).toMatchObject({ code: 'NETWORK_ERROR', billing: 'uncertain' });
  });

  it('상태 조회: GET 1회, 잘못된 id 는 호출 없음', async () => {
    const calls = fake(json(200, { id: TASK, status: 'RUNNING' }));
    expect(await make().getTask(TASK)).toMatchObject({ ok: true, state: 'in_progress' });
    expect([calls[0].url, calls[0].init.method, calls[0].init.body]).toEqual([`https://api.dev.runwayml.com/v1/tasks/${TASK}`, 'GET', undefined]);
    expect(await make().getTask('../v1/organization')).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(calls).toHaveLength(1);
  });
});
