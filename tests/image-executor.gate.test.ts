import { expect, it, vi } from 'vitest';
import { ImageExecutor } from '../netlify/lib/production/imageExecutor';

it('실제 게이트 OFF: RPC·fetch 0회', async () => {
  const call = vi.fn(), fetch = vi.fn(), submitImage = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const r = await new ImageExecutor({ rpc: { call }, provider: { submitImage } }).start('x', {} as never);
  expect(r).toMatchObject({ sent: false, code: 'RUNWAY_LIVE_BLOCKED' });
  for (const f of [call, fetch, submitImage]) expect(f).not.toHaveBeenCalled();
});
