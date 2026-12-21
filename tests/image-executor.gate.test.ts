import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageExecutor } from '../netlify/lib/production/imageExecutor';
import { RunwayAdapter, RUNWAY_LIVE_ENABLED, memoryLedger } from '../netlify/lib/production/runway';

afterEach(() => vi.unstubAllGlobals());

describe('ImageExecutor.start — 실제 게이트(OFF)', () => {
  it('게이트 OFF 면 RPC·fetch 0회, 입력 검증도 하기 전 차단', async () => {
    expect(RUNWAY_LIVE_ENABLED).toBe(false);
    const rpcCalls: string[] = [];
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const ex = new ImageExecutor({
      rpc: { call: async (fn: string) => (rpcCalls.push(fn), {}) as never },
      provider: new RunwayAdapter({ apiKey: 'fake', ledger: memoryLedger() }),
    });
    for (const c of ['c0000000-0000-4000-8000-000000000001', 'bad'])
      expect(await ex.start(c, { requestKey: 'req-img-0001', promptText: '가상 일러스트', ratio: '1536:1920' }))
        .toEqual({ ok: false, status: 'blocked', sent: false, code: 'RUNWAY_LIVE_BLOCKED' });
    expect([rpcCalls, fetchSpy.mock.calls.length]).toEqual([[], 0]);
  });
});
