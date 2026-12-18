import { afterEach, expect, it, vi } from 'vitest';
import { checkResultUrl, ingestRunwayResult, isGlobalAddress, pinnedGet } from '../netlify/lib/production/runwayResult';
import { RUNWAY_RESULT_HOSTS } from '../netlify/lib/production/runway-result-hosts';

const https = vi.hoisted(() => ({ opts: {} as Record<string, unknown> }));
vi.mock('node:https', () => ({
  request: (o: Record<string, unknown>, cb: (r: unknown) => void) => (https.opts = o, { on: () => undefined, end: () => cb({ statusCode: 200, headers: {}, destroy: () => undefined }) }),
}));
// 기본 상태(허용 호스트 미확정): 모든 결과 URL 이 네트워크 호출 없이 차단돼야 한다. 가상 값만
afterEach(() => vi.unstubAllGlobals());
const ID = '11111111-2222-4333-8444-555555555555';

it('기본: 허용 호스트 없음 → HOST_NOT_ALLOWED, fetch·RPC·전송 0회', async () => {
  expect(RUNWAY_RESULT_HOSTS).toEqual([]);
  expect(checkResultUrl('https://api.dev.runwayml.com/x.png')).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  const spy = vi.fn();
  vi.stubGlobal('fetch', spy);
  const task = { ok: true as const, taskId: ID, state: 'succeeded' as const, outputs: ['https://cdn.example.test/a.png'], failureCode: null };
  const deps = { supabaseUrl: 'https://db.example.test', anonKey: 'a', userToken: 'u', userId: ID, rpc: { call: spy }, serviceKey: 's',
    authorize: async () => 'ok' as const, transport: spy };
  expect(await ingestRunwayResult(deps, ID, task)).toMatchObject({ code: 'HOST_NOT_ALLOWED', completed: false });
  expect(spy).not.toHaveBeenCalled();
});

it('전역 유니캐스트만 허용(기본 거부)', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.0.9', '100.64.0.1', '0.0.0.0', '198.51.100.7',
    '255.255.255.255', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2001:db8::1', '2002:a00:1::1', '2001::1',
    'fe80::1%eth0', 'x']) expect(isGlobalAddress(ip), ip).toBe(false);
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '2a00:1450:4001::1']) expect(isGlobalAddress(ip), ip).toBe(true);
});

it('연결 주소 고정: 재조회 없이 검증된 IP 로, TLS SNI·인증서 검증은 원래 호스트명', async () => {
  const r = await pinnedGet(new URL('https://img.example.test/o/a.png?s=1'), '93.184.216.34', 4, new AbortController().signal);
  expect(r.status).toBe(200);
  expect(https.opts).toMatchObject({ hostname: 'img.example.test', servername: 'img.example.test', path: '/o/a.png?s=1', rejectUnauthorized: true, agent: false });
  const got: unknown[][] = [];
  const lk = https.opts.lookup as (h: string, o: object, cb: (...a: unknown[]) => void) => void;
  lk('img.example.test', {}, (...a) => got.push(a));
  lk('img.example.test', { all: true }, (...a) => got.push(a));
  expect(got).toEqual([[null, '93.184.216.34', 4], [null, [{ address: '93.184.216.34', family: 4 }]]]);
});
