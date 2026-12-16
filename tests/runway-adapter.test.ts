import { describe, expect, it } from 'vitest';
import {
  RUNWAY_LIVE_ENABLED,
  RunwayAdapter,
  buildImageToVideoBody,
  buildTextToImageBody,
  classifyAspect,
  createLiveRunwayAdapter,
  estimateImageCredits,
  estimateVideoCredits,
  memoryLedger,
  parseTask,
  type FetchLike,
} from '../netlify/lib/production/runway';

// 모든 값은 가상 시험 값(실제 키·환자 정보 아님)
const KEY = 'test-runway-key-not-real';
const TASK = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-16T00:00:00.000Z');
const IMG = { requestKey: 'req-img-0001', promptText: '밝은 일러스트 스타일의 가상 캐릭터 칫솔 광고 배경', ratio: '1080:1350' };
const VID = { requestKey: 'req-vid-0001', promptImage: 'https://example.test/fake.png', promptText: '천천히 줌인', ratio: '720:1280', duration: 5 };

function fake(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fn, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const adapter = (fn: FetchLike, ledger = memoryLedger(), timeoutMs = 1000) => new RunwayAdapter({ apiKey: KEY, fetchFn: fn, ledger, timeoutMs, now: () => NOW });

describe('Runway 실제 호출 차단', () => {
  it('운영 경로는 키·네트워크 없이 미연동으로 거부', () => {
    expect(RUNWAY_LIVE_ENABLED).toBe(false);
    expect(createLiveRunwayAdapter()).toMatchObject({ ok: false, code: 'RUNWAY_LIVE_BLOCKED', billing: 'not_sent' });
  });
});

describe('요청 본문', () => {
  it('text_to_image: 고정 모델·프롬프트·비율', () => {
    expect(buildTextToImageBody(IMG)).toEqual({ ok: true, body: { model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1080:1350' } });
  });
  it('text_to_image: 빈 프롬프트·잘못된 비율·참조 이미지는 미전송 거부', () => {
    expect(buildTextToImageBody({ ...IMG, promptText: '  ' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST', billing: 'not_sent' });
    expect(buildTextToImageBody({ ...IMG, ratio: '4:5x' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(buildTextToImageBody({ ...IMG, promptText: 'a'.repeat(1001) })).toMatchObject({ ok: false });
    expect(buildTextToImageBody({ ...IMG, referenceImageCount: 1 })).toMatchObject({ ok: false });
  });
  it('image_to_video: gen4_turbo 9:16 5초, https 이미지만', () => {
    expect(buildImageToVideoBody(VID)).toEqual({ ok: true, body: { model: 'gen4_turbo', promptImage: VID.promptImage, ratio: '720:1280', duration: 5, promptText: '천천히 줌인' } });
    expect(buildImageToVideoBody({ ...VID, promptImage: 'http://example.test/a.png' })).toMatchObject({ ok: false });
    expect(buildImageToVideoBody({ ...VID, promptImage: 'data:image/png;base64,AAAA' })).toMatchObject({ ok: false });
    expect(buildImageToVideoBody({ ...VID, ratio: '1080:1350' })).toMatchObject({ ok: false });
    expect(buildImageToVideoBody({ ...VID, duration: 7 })).toMatchObject({ ok: false });
  });
});

describe('크레딧 추정(참고용, 과소 예약 방지)', () => {
  it('비율별 이미지 크레딧: 4:5=8, 9:16=5, 1:1=11, 참조 1장당 +1', () => {
    expect(classifyAspect('1080:1350')).toBe('4:5');
    expect(estimateImageCredits('1080:1350')).toMatchObject({ credits: 8, usd: 0.08, verified: false });
    expect(estimateImageCredits('1080:1920').credits).toBe(5);
    expect(estimateImageCredits('1024:1024', 2).credits).toBe(13);
  });
  it('4:5 피드에 9:16 단가(5)를 쓰지 않는다', () => {
    expect(estimateImageCredits('1080:1350').credits).toBeGreaterThan(estimateImageCredits('1080:1920').credits);
  });
  it('판정 불가 비율은 auto high 선예약 19크레딧(보수적)', () => {
    expect(classifyAspect('1536:1024')).toBeNull();
    expect(estimateImageCredits('1536:1024')).toMatchObject({ credits: 19 });
    expect(estimateImageCredits('bad', 1).credits).toBe(20);
  });
  it('gen4_turbo 5크레딧/초: 5초 25크레딧 $0.25, 소수 초는 올림', () => {
    expect(estimateVideoCredits(5)).toMatchObject({ credits: 25, usd: 0.25, verified: false });
    expect(estimateVideoCredits(4.2).credits).toBe(25);
  });
});

describe('제출 → task_id', () => {
  it('고정 URL·헤더(Bearer, X-Runway-Version)·본문, task id 반환', async () => {
    const f = fake(() => json(200, { id: TASK }));
    const r = await adapter(f.fn).submitTextToImage(IMG);
    expect(r).toEqual({ ok: true, taskId: TASK, billing: 'accepted' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe('https://api.dev.runwayml.com/v1/text_to_image');
    expect(f.calls[0].init.method).toBe('POST');
    const h = f.calls[0].init.headers as Record<string, string>;
    expect(h.authorization).toBe(`Bearer ${KEY}`);
    expect(h['x-runway-version']).toBe('2024-11-06');
    expect(JSON.parse(String(f.calls[0].init.body))).toMatchObject({ model: 'gpt_image_2_6_flare' });
  });
  it('영상 제출은 image_to_video 경로', async () => {
    const f = fake(() => json(200, { id: TASK }));
    expect(await adapter(f.fn).submitImageToVideo(VID)).toMatchObject({ ok: true });
    expect(f.calls[0].url).toBe('https://api.dev.runwayml.com/v1/image_to_video');
  });
  it('검증 실패는 네트워크 호출 없음', async () => {
    const f = fake(() => json(200, { id: TASK }));
    expect(await adapter(f.fn).submitTextToImage({ ...IMG, ratio: 'x' })).toMatchObject({ ok: false, billing: 'not_sent' });
    expect(await adapter(f.fn).submitTextToImage({ ...IMG, requestKey: 'a b' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(f.calls).toHaveLength(0);
  });
});

describe('중복 유료 POST 방지', () => {
  it('같은 요청 키 두 번째 제출은 전송하지 않음', async () => {
    const f = fake(() => json(200, { id: TASK }));
    const a = adapter(f.fn);
    await a.submitTextToImage(IMG);
    const r = await a.submitTextToImage(IMG);
    expect(r).toMatchObject({ ok: false, code: 'DUPLICATE_SUBMIT', billing: 'not_sent' });
    expect(f.calls).toHaveLength(1);
  });
  it('동시 제출도 1회만 전송', async () => {
    const f = fake(() => json(200, { id: TASK }));
    const a = adapter(f.fn);
    const [x, y] = await Promise.all([a.submitTextToImage(IMG), a.submitTextToImage(IMG)]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    expect(f.calls).toHaveLength(1);
  });
  it('5xx·불명 응답 뒤에는 불명 잠금 → 재제출 차단', async () => {
    const ledger = memoryLedger();
    const f = fake(() => json(500, { error: 'internal' }));
    const r = await adapter(f.fn, ledger).submitTextToImage(IMG);
    expect(r).toMatchObject({ ok: false, code: 'HTTP_ERROR', billing: 'uncertain', httpStatus: 500 });
    expect(ledger.get(IMG.requestKey)?.state).toBe('uncertain');
    expect(await adapter(f.fn, ledger).submitTextToImage(IMG)).toMatchObject({ code: 'SUBMIT_UNCERTAIN_LOCKED', billing: 'not_sent' });
    expect(f.calls).toHaveLength(1);
  });
  it('200 이지만 task id 가 없으면 BAD_RESPONSE·불명', async () => {
    const ledger = memoryLedger();
    const r = await adapter(fake(() => json(200, { id: '../x' })).fn, ledger).submitTextToImage(IMG);
    expect(r).toMatchObject({ ok: false, code: 'BAD_RESPONSE', billing: 'uncertain' });
    expect(ledger.get(IMG.requestKey)?.state).toBe('uncertain');
  });
  it('4xx 도 과금 불명으로 두고 재제출 차단', async () => {
    const r = await adapter(fake(() => json(400, { error: 'bad ratio' })).fn).submitTextToImage(IMG);
    expect(r).toMatchObject({ ok: false, code: 'HTTP_ERROR', billing: 'uncertain', message: 'HTTP 400: bad ratio' });
  });
});

describe('시간 초과·연결 실패', () => {
  it('헤더 대기 초과 → abort·TIMEOUT·불명', async () => {
    let aborted = false;
    const fn: FetchLike = (_u, init) => new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => {
        aborted = true;
        rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
    const r = await adapter(fn, memoryLedger(), 20).submitTextToImage(IMG);
    expect(r).toMatchObject({ ok: false, code: 'TIMEOUT', billing: 'uncertain' });
    expect(aborted).toBe(true);
  });
  it('signal 을 무시하는 fetch 도 deadline 에 반환', async () => {
    const fn: FetchLike = () => new Promise(() => undefined);
    expect(await adapter(fn, memoryLedger(), 20).getTask(TASK)).toMatchObject({ ok: false, code: 'TIMEOUT' });
  });
  it('본문 정지 → BODY_TIMEOUT', async () => {
    const stalled = new ReadableStream({ start() { /* 데이터 없음 */ } });
    const fn: FetchLike = async () => new Response(stalled, { status: 200 });
    expect(await adapter(fn, memoryLedger(), 20).submitTextToImage(IMG)).toMatchObject({ ok: false, code: 'BODY_TIMEOUT', billing: 'uncertain' });
  });
  it('연결 실패 → NETWORK_ERROR·불명', async () => {
    const fn: FetchLike = async () => { throw new TypeError('fetch failed'); };
    expect(await adapter(fn).submitImageToVideo(VID)).toMatchObject({ ok: false, code: 'NETWORK_ERROR', billing: 'uncertain' });
  });
});

describe('상태 조회(1회, 대기 없음)', () => {
  it('GET /v1/tasks/{id}, 본문 없음', async () => {
    const f = fake(() => json(200, { id: TASK, status: 'RUNNING' }));
    expect(await adapter(f.fn).getTask(TASK)).toMatchObject({ ok: true, state: 'in_progress', rawStatus: 'RUNNING' });
    expect(f.calls[0].url).toBe(`https://api.dev.runwayml.com/v1/tasks/${TASK}`);
    expect(f.calls[0].init.method).toBe('GET');
    expect(f.calls[0].init.body).toBeUndefined();
  });
  it('잘못된 task id 는 호출 없이 거부(경로 주입 차단)', async () => {
    const f = fake(() => json(200, {}));
    expect(await adapter(f.fn).getTask('../v1/organization')).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(f.calls).toHaveLength(0);
  });
  it('성공: https 출력 URL·24시간 저장 시한', () => {
    const r = parseTask(TASK, { id: TASK, status: 'SUCCEEDED', output: ['https://cdn.example.test/out.png'] }, NOW);
    expect(r).toMatchObject({ state: 'succeeded', outputs: ['https://cdn.example.test/out.png'], storeBy: '2026-12-17T00:00:00.000Z' });
  });
  it('성공인데 출력 없음·비 https 출력은 불명', () => {
    expect(parseTask(TASK, { status: 'SUCCEEDED', output: [] }, NOW).state).toBe('unknown');
    expect(parseTask(TASK, { status: 'SUCCEEDED', output: ['http://x.test/a.png'] }, NOW).state).toBe('unknown');
  });
  it('실패·취소·대기·불명 상태 분리', () => {
    expect(parseTask(TASK, { status: 'FAILED', failure: '정책 위반', failureCode: 'SAFETY' }, NOW)).toMatchObject({ state: 'failed', failure: '정책 위반', failureCode: 'SAFETY' });
    expect(parseTask(TASK, { status: 'CANCELLED' }, NOW).state).toBe('cancelled');
    expect(parseTask(TASK, { status: 'THROTTLED' }, NOW).state).toBe('in_progress');
    expect(parseTask(TASK, { status: 'PENDING' }, NOW).state).toBe('in_progress');
    expect(parseTask(TASK, { status: 'WEIRD' }, NOW)).toMatchObject({ state: 'unknown', rawStatus: 'WEIRD' });
    expect(parseTask(TASK, null, NOW)).toMatchObject({ state: 'unknown', rawStatus: '(없음)' });
  });
  it('다른 작업 id 응답은 불명', () => {
    expect(parseTask(TASK, { id: '99999999-2222-4333-8444-555555555555', status: 'SUCCEEDED', output: ['https://x.test/a.png'] }, NOW).state).toBe('unknown');
  });
});
