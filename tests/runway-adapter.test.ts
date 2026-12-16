import { describe, expect, it } from 'vitest';
import * as R from '../netlify/lib/production/runway';

// 모든 값은 가상 시험 값(실제 키·환자 정보 아님)
const KEY = 'test-key-not-real';
const TASK = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-16T00:00:00.000Z');
const IMG = { requestKey: 'req-img-0001', promptText: '가상 캐릭터 칫솔 일러스트', ratio: '1080:1350' };
const VID = { requestKey: 'req-vid-0001', promptImage: 'https://example.test/a.png', promptText: '줌인', ratio: '720:1280', duration: 5 };

type Call = { url: string; init: RequestInit };
function fake(handler: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn: R.FetchLike = async (url, init) => (calls.push({ url, init }), handler());
  return { fn, calls };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });
const make = (fn: R.FetchLike, ledger = R.memoryLedger(), timeoutMs = 1000) => new R.RunwayAdapter({ apiKey: KEY, fetchFn: fn, ledger, timeoutMs, now: () => NOW });

describe('Runway 어댑터', () => {
  it('운영 경로는 키·네트워크 없이 미연동 거부', () => {
    expect(R.RUNWAY_LIVE_ENABLED).toBe(false);
    expect(R.createLiveRunwayAdapter()).toMatchObject({ ok: false, code: 'RUNWAY_LIVE_BLOCKED', billing: 'not_sent' });
  });

  it('요청 본문 검증', () => {
    expect(R.buildTextToImageBody(IMG)).toEqual({ ok: true, body: { model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1080:1350' } });
    for (const bad of [{ promptText: ' ' }, { ratio: '4:5x' }, { promptText: 'a'.repeat(1001) }, { referenceImageCount: 1 }]) {
      expect(R.buildTextToImageBody({ ...IMG, ...bad })).toMatchObject({ ok: false, code: 'INVALID_REQUEST', billing: 'not_sent' });
    }
    expect(R.buildImageToVideoBody(VID)).toEqual({ ok: true, body: { model: 'gen4_turbo', promptImage: VID.promptImage, ratio: '720:1280', duration: 5, promptText: '줌인' } });
    for (const bad of [{ promptImage: 'http://x.test/a.png' }, { promptImage: 'data:image/png;base64,AA' }, { ratio: '1080:1350' }, { duration: 7 }]) {
      expect(R.buildImageToVideoBody({ ...VID, ...bad })).toMatchObject({ ok: false });
    }
  });

  it('크레딧 추정: 비율별(4:5≠9:16), 참조 +1, 판정 불가 19, 영상 5/초', () => {
    expect(R.estimateImageCredits('1080:1350')).toMatchObject({ credits: 8, usd: 0.08, verified: false });
    expect(R.estimateImageCredits('1080:1920').credits).toBe(5);
    expect(R.estimateImageCredits('1024:1024', 2).credits).toBe(13);
    expect(R.classifyAspect('1536:1024')).toBeNull();
    expect(R.estimateImageCredits('1536:1024').credits).toBe(19);
    expect(R.estimateVideoCredits(5)).toMatchObject({ credits: 25, usd: 0.25 });
  });

  it('제출: 고정 URL·헤더·본문 → task id', async () => {
    const f = fake(json(200, { id: TASK }));
    expect(await make(f.fn).submitTextToImage(IMG)).toEqual({ ok: true, taskId: TASK, billing: 'accepted' });
    const { url, init } = f.calls[0];
    expect([url, init.method]).toEqual(['https://api.dev.runwayml.com/v1/text_to_image', 'POST']);
    expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'x-runway-version': '2024-11-06' });
    const v = fake(json(200, { id: TASK }));
    await make(v.fn).submitImageToVideo(VID);
    expect(v.calls[0].url).toBe('https://api.dev.runwayml.com/v1/image_to_video');
  });

  it('검증 실패는 네트워크 호출 없음', async () => {
    const f = fake(json(200, { id: TASK }));
    expect(await make(f.fn).submitTextToImage({ ...IMG, ratio: 'x' })).toMatchObject({ billing: 'not_sent' });
    expect(await make(f.fn).submitTextToImage({ ...IMG, requestKey: 'a b' })).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.calls).toHaveLength(0);
  });

  it('중복·동시 제출은 1회만 POST', async () => {
    const f = fake(json(200, { id: TASK }));
    const a = make(f.fn);
    const [x, y] = await Promise.all([a.submitTextToImage(IMG), a.submitTextToImage(IMG)]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    expect(await a.submitTextToImage(IMG)).toMatchObject({ code: 'DUPLICATE_SUBMIT', billing: 'not_sent' });
    expect(f.calls).toHaveLength(1);
  });

  it('HTTP 오류·잘못된 응답은 불명 잠금 → 재제출 차단', async () => {
    const ledger = R.memoryLedger();
    const f = fake(json(500, { error: 'internal' }));
    expect(await make(f.fn, ledger).submitTextToImage(IMG)).toMatchObject({ code: 'HTTP_ERROR', billing: 'uncertain', httpStatus: 500 });
    expect(await make(f.fn, ledger).submitTextToImage(IMG)).toMatchObject({ code: 'SUBMIT_UNCERTAIN_LOCKED', billing: 'not_sent' });
    expect(f.calls).toHaveLength(1);
    const l2 = R.memoryLedger();
    expect(await make(fake(json(200, { id: '../x' })).fn, l2).submitTextToImage(IMG)).toMatchObject({ code: 'BAD_RESPONSE', billing: 'uncertain' });
    expect(l2.get(IMG.requestKey)?.state).toBe('uncertain');
  });

  it('시간 초과(abort)·본문 정지·signal 무시·연결 실패', async () => {
    let aborted = false;
    const hang: R.FetchLike = (_u, init) => new Promise((_r, rej) => init.signal?.addEventListener('abort', () => { aborted = true; rej(new Error('abort')); }));
    expect(await make(hang, R.memoryLedger(), 20).submitTextToImage(IMG)).toMatchObject({ code: 'TIMEOUT', billing: 'uncertain' });
    expect(aborted).toBe(true);
    expect(await make(() => new Promise(() => undefined), R.memoryLedger(), 20).getTask(TASK)).toMatchObject({ code: 'TIMEOUT' });
    const stalled: R.FetchLike = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    expect(await make(stalled, R.memoryLedger(), 20).submitTextToImage(IMG)).toMatchObject({ code: 'BODY_TIMEOUT', billing: 'uncertain' });
    const down: R.FetchLike = async () => { throw new TypeError('fetch failed'); };
    expect(await make(down).submitImageToVideo(VID)).toMatchObject({ code: 'NETWORK_ERROR', billing: 'uncertain' });
  });

  it('상태 조회: GET 1회, 잘못된 id 는 호출 없음', async () => {
    const f = fake(json(200, { id: TASK, status: 'RUNNING' }));
    expect(await make(f.fn).getTask(TASK)).toMatchObject({ ok: true, state: 'in_progress' });
    expect([f.calls[0].url, f.calls[0].init.method, f.calls[0].init.body]).toEqual([`https://api.dev.runwayml.com/v1/tasks/${TASK}`, 'GET', undefined]);
    expect(await make(f.fn).getTask('../v1/organization')).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.calls).toHaveLength(1);
  });

  it('상태 판정: 성공·실패·취소·대기·불명 분리', () => {
    const p = (b: unknown) => R.parseTask(TASK, b, NOW);
    expect(p({ id: TASK, status: 'SUCCEEDED', output: ['https://cdn.test/o.png'] })).toMatchObject({ state: 'succeeded', outputs: ['https://cdn.test/o.png'], storeBy: '2026-12-17T00:00:00.000Z' });
    expect(p({ status: 'SUCCEEDED', output: [] }).state).toBe('unknown');
    expect(p({ id: '99999999-2222-4333-8444-555555555555', status: 'SUCCEEDED', output: ['https://x.test/a'] }).state).toBe('unknown');
    expect(p({ status: 'FAILED', failure: '정책', failureCode: 'SAFETY' })).toMatchObject({ state: 'failed', failure: '정책', failureCode: 'SAFETY' });
    expect(p({ status: 'CANCELLED' }).state).toBe('cancelled');
    expect([p({ status: 'PENDING' }).state, p({ status: 'THROTTLED' }).state]).toEqual(['in_progress', 'in_progress']);
    expect(p({ status: 'WEIRD' })).toMatchObject({ state: 'unknown', rawStatus: 'WEIRD' });
    expect(p(null).rawStatus).toBe('(없음)');
  });
});
