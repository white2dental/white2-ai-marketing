import { afterEach, expect, it, vi } from 'vitest';
import { checkResultUrl, ingestRunwayResult, isPrivateAddress } from '../netlify/lib/production/runwayResult';
import { RUNWAY_RESULT_HOSTS } from '../netlify/lib/production/runway-result-hosts';

// 기본 상태(허용 호스트 미확정): 모든 결과 URL 이 네트워크 호출 없이 차단돼야 한다. 가상 값만
afterEach(() => vi.unstubAllGlobals());
const ID = '11111111-2222-4333-8444-555555555555';

it('기본: 허용 호스트 없음 → HOST_NOT_ALLOWED, fetch·RPC 0회', async () => {
  expect(RUNWAY_RESULT_HOSTS).toEqual([]);
  expect(checkResultUrl('https://api.dev.runwayml.com/x.png')).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  const spy = vi.fn();
  vi.stubGlobal('fetch', spy);
  const task = { ok: true as const, taskId: ID, state: 'succeeded' as const, outputs: ['https://cdn.example.test/a.png'], failureCode: null };
  const deps = { supabaseUrl: 'https://db.example.test', anonKey: 'a', userToken: 'u', userId: ID, rpc: { call: spy }, serviceKey: 's' };
  expect(await ingestRunwayResult(deps, { contentId: ID, approvedTaskId: ID }, task)).toMatchObject({ code: 'HOST_NOT_ALLOWED', completed: false });
  expect(spy).not.toHaveBeenCalled();
});

it('사설·예약 주소 판별(닫힘)', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.0.9', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'x']) {
    expect(isPrivateAddress(ip)).toBe(true);
  }
  for (const ip of ['93.184.216.34', '2606:4700::1111']) expect(isPrivateAddress(ip)).toBe(false);
});
