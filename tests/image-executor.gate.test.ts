import { expect, it, vi } from 'vitest';
import { ImageExecutor } from '../netlify/lib/production/imageExecutor';

it('실제 게이트 OFF: RPC·fetch 0회', async () => {
  const call = vi.fn(), fetch = vi.fn(), submitImage = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const r = await new ImageExecutor({ rpc: { call }, provider: { submitImage } }).start('x', { requestKey: 'req-img-0001', promptText: 'p', ratio: '1536:1920' });
  expect(r).toEqual({ ok: false, status: 'blocked', sent: false, code: 'RUNWAY_LIVE_BLOCKED' });
  expect([call, fetch, submitImage].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
  vi.unstubAllGlobals();
});
