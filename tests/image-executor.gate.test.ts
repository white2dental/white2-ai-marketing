import { expect, it, vi } from 'vitest';
import { ImageExecutor } from '../netlify/lib/production/imageExecutor';

it('실제 게이트 OFF: RPC·fetch 0회', async () => {
  const call = vi.fn(), fetch = vi.fn(), submitImage = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const r = await new ImageExecutor({ rpc: { call }, provider: { submitImage } }).start('x', {} as never);
  expect(r).toMatchObject({ sent: false, code: 'RUNWAY_LIVE_BLOCKED' });
  for (const f of [call, fetch, submitImage]) expect(f).not.toHaveBeenCalled();
});

it('실제 게이트 OFF: check 도 RPC·조회 0회', async () => {
  const { ImageChecker } = await import('../netlify/lib/production/imageCheck');
  const call = vi.fn(), getTask = vi.fn();
  expect(await new ImageChecker({ rpc: { call }, provider: { getTask } }).check({} as never)).toEqual({ ok: false, status: 'blocked', code: 'RUNWAY_LIVE_BLOCKED' });
  for (const f of [call, getTask]) expect(f).not.toHaveBeenCalled();
});
