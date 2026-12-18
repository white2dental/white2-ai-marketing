import { afterEach, describe, expect, it, vi } from 'vitest';
import * as R from '../netlify/lib/production/runway';

// 운영 모듈 그대로(스위치 대체 없음). 모든 값은 가상 시험 값(실제 키·환자 정보 아님)
const TASK = '11111111-2222-4333-8444-555555555555';
const IMG = { requestKey: 'req-img-0001', promptText: '가상 캐릭터 칫솔 일러스트', ratio: '1536:1920' };
afterEach(() => vi.unstubAllGlobals());

describe('Runway 어댑터 — 승인 전 전송 차단', () => {
  it('공개 생성자로 제출·조회해도 fetch 호출 0회, 원장 미점유', async () => {
    expect(R.RUNWAY_LIVE_ENABLED).toBe(false);
    const spy = vi.fn(async () => new Response(JSON.stringify({ id: TASK }), { status: 200 }));
    vi.stubGlobal('fetch', spy);
    const ledger = R.memoryLedger();
    // 이전 버전의 fetchFn 주입을 흉내 내도 무시된다
    const a = new R.RunwayAdapter({ apiKey: 'test-key-not-real', ledger, fetchFn: spy } as unknown as ConstructorParameters<typeof R.RunwayAdapter>[0]);
    for (let i = 0; i < 2; i++) {
      expect(await a.submitImage(IMG)).toMatchObject({ ok: false, code: 'RUNWAY_LIVE_BLOCKED', billing: 'not_sent' });
      expect(await a.getTask(TASK)).toMatchObject({ ok: false, code: 'RUNWAY_LIVE_BLOCKED', billing: 'not_sent' });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(ledger.get(IMG.requestKey)).toBeNull();
  });

  it('요청 본문 계약: quality high·outputCount 1 명시, 정확 1K 규격만', () => {
    expect(R.buildImageBody(IMG)).toEqual({
      ok: true,
      body: { model: 'gpt_image_2_6_flare', promptText: IMG.promptText, ratio: '1536:1920', quality: 'high', outputCount: 1 },
    });
    expect(R.estimateImageCredits('1536:1920')).toEqual({ credits: 8 });
    expect(R.estimateImageCredits('1088:1920')).toEqual({ credits: 5 });
    for (const ratio of ['1080:1350', '4:5', '9:16', '1024:1024', 'toString']) {
      expect(R.estimateImageCredits(ratio)).toBeNull();
      expect(R.buildImageBody({ ...IMG, ratio })).toMatchObject({ ok: false, code: 'INVALID_REQUEST', billing: 'not_sent' });
    }
    for (const promptText of [' ', 'a'.repeat(1001)]) expect(R.buildImageBody({ ...IMG, promptText }).ok).toBe(false);
  });

  it('상태 판정: 성공·실패·취소·대기·불명 분리', () => {
    const p = (b: Record<string, unknown> | null) => R.parseTask(TASK, b && { id: TASK, ...b });
    expect(p({ status: 'SUCCEEDED', output: ['https://cdn.test/o.png'] })).toMatchObject({ state: 'succeeded', outputs: ['https://cdn.test/o.png'] });
    expect(p({ status: 'SUCCEEDED', output: ['http://cdn.test/o.png'] }).state).toBe('unknown');
    expect(p({ status: 'SUCCEEDED', output: [] }).state).toBe('unknown');
    expect(R.parseTask(TASK, { id: '99999999-2222-4333-8444-555555555555', status: 'SUCCEEDED', output: ['https://x.test/a'] }).state).toBe('unknown');
    expect(p({ status: 'FAILED', failureCode: 'SAFETY' })).toMatchObject({ state: 'failed', failureCode: 'SAFETY' });
    expect(p({ status: 'CANCELLED' }).state).toBe('cancelled');
    expect([p({ status: 'PENDING' }).state, p({ status: 'THROTTLED' }).state, p({ status: 'RUNNING' }).state]).toEqual(['in_progress', 'in_progress', 'in_progress']);
    expect([p({ status: 'WEIRD' }).state, p(null).state]).toEqual(['unknown', 'unknown']);
  });
});

describe('이미지 실행기 — 승인 전 게이트', () => {
  it('게이트 OFF: start·check 모두 provider·RPC·fetch 0회(어댑터 차단에 의존 안 함)', async () => {
    const { ImageExecutor } = await import('../netlify/lib/production/imageExecutor');
    const f = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    vi.stubGlobal('fetch', f[0]);
    const ex = new ImageExecutor({ rpc: { call: f[1] }, provider: { submitImage: f[2], getTask: f[3] } });
    expect(await ex.start('c', IMG)).toMatchObject({ status: 'blocked', sent: false });
    expect(await ex.check({ reservationId: 'r1', requestKey: 'k', taskId: TASK, imageCount: 1, maxKrw: 40 })).toMatchObject({ status: 'blocked' });
    expect(f.map((x) => x.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });
});
