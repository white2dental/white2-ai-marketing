import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchResult, inspectPng, isGlobalAddress, pinnedGet, type Resp, type Transport } from '../netlify/lib/production/runwayResult';

vi.mock('../netlify/lib/production/runway-result-hosts', () => ({ get RUNWAY_RESULT_HOSTS() { return st.hosts; } }));
const st = vi.hoisted(() => {
  const r = () => ({ hosts: ['h.test'], addrs: ['8.8.8.8'], dns: 0, at: '', skew: 0 });
  return { ...r(), r, opts: {} as { lookup?: unknown }, jump: (at: string) => void (st.at === at && (st.skew += 1e7)) };
});
vi.spyOn(performance, 'now').mockImplementation(() => st.skew);
vi.mock('node:dns/promises', () => ({
  lookup: async () => (st.dns++, st.jump('dns'), st.addrs.map((ip) => ({ get address() { return (st.jump('addr'), ip); }, family: ip.includes(':') ? 6 : 4 }))),
}));
vi.mock('node:zlib', async (o) => {
  const z = await o<typeof import('node:zlib')>();
  return { ...z, inflateSync: (...a: Parameters<typeof z.inflateSync>) => (st.jump('inflate'), z.inflateSync(...a)) };
});
vi.mock('node:https', () => ({ request: (o: object, cb: (r: object) => void) => (st.opts = o, { on: () => 0, end: () => cb({ statusCode: 200 }) }) }));
afterEach(() => void Object.assign(st, st.r()));

const OUT = 'https://h.test/x?s=1';
const chunk = (t: string, d: Uint8Array) => {
  const b = Buffer.concat([Buffer.alloc(4), Buffer.from(t), d, Buffer.alloc(4)]);
  b.writeUInt32BE(d.length);
  return (b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4), b);
};
const SIG = Buffer.from('89504e470d0a1a0a', 'hex');
const mk = (ih: Iterable<number>, ...cs: Buffer[]) => new Uint8Array(Buffer.concat([SIG, chunk('IHDR', Buffer.from([...ih])), ...cs, chunk('IEND', Buffer.alloc(0))]));
const idat = (d: Buffer) => chunk('IDAT', d);
const png = (ih: Iterable<number>, raw: Buffer, ex: Buffer[] = []) => mk(ih, ...ex, idat(deflateSync(raw)));
const set = (a: Iterable<number>, i: number, v: number) => Object.assign(Buffer.from([...a]), { [i]: v });
const IH = [0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0];
const RAW = Buffer.alloc(14, 9).fill(0, 7, 8).fill(0, 0, 1);
const PNG = png(IH, RAW);

const gen = async function* (...b: Uint8Array[]) { yield* b; };
function tp(r: { status?: number; type?: string; len?: string; body?: AsyncIterable<Uint8Array> } = {}) {
  const t = Object.assign(async (url: URL, ip: string): Promise<Resp> => {
    t.calls.push(`${url.hostname}@${ip}`);
    const h: Record<string, string> = { 'content-type': r.type ?? 'image/png', 'content-length': r.len ?? '' };
    return { status: r.status ?? 200, header: (n) => h[n] ?? '', body: r.body ?? gen(PNG), cancel: () => void t.cancelled++ };
  }, { calls: [] as string[], cancelled: 0 });
  return t;
}
const DL = { ok: false, code: 'DEADLINE' };
const go = (t: Transport, u: unknown = OUT, ms = 1000) => fetchResult(u, ms, t);

it('URL·DNS 거부, 정상, 단조 기한(주소 검사·검증 중 초과)', async () => {
  const t = tp();
  for (const [u, code] of [
    ['http://h.test/a', 'URL_NOT_HTTPS'], ['https://u:p@h.test/a', 'URL_USERINFO'],
    ['https://h.test:8443/a', 'URL_PORT'], ['https://8.8.8.8/a', 'HOST_NOT_ALLOWED'],
    ['https://h.test.evil.test/a', 'HOST_NOT_ALLOWED'], ['https://x.h.test/a', 'HOST_NOT_ALLOWED'], ['nope', 'URL_INVALID'],
  ]) expect(await go(t, u)).toMatchObject({ code });
  for (const a of [['8.8.8.8', '10.0.0.1'], []]) expect(await go((st.addrs = a, t))).toMatchObject({ code: 'PRIVATE_NETWORK' });
  expect(t.calls).toHaveLength(0);
  st.addrs = ['8.8.8.8'];
  expect(await go(t)).toMatchObject({ ok: true, mime: 'image/png', width: 2, height: 2, sha256: createHash('sha256').update(PNG).digest('hex') });
  expect(t.calls).toEqual(['h.test@8.8.8.8']);
  for (const at of ['dns', 'addr', 'inflate']) expect(await go((st.at = at, t))).toEqual(DL);
  expect(await go(tp({ body: gen(png(IH, set(RAW, 7, 5))) }))).toEqual(DL);
  expect(t.calls).toHaveLength(2); // dns·addr 는 연결 0회
});

it('조기 거부·본문 기한 초과는 본문 취소', async () => {
  for (const [r, code] of [[{ status: 302 }, 'REDIRECT_BLOCKED'], [{ status: 500 }, 'RESULT_HTTP_500'], [{ type: 'image/jpeg' }, 'MIME_NOT_ALLOWED'], [{ len: String(16 << 20) }, 'TOO_LARGE']] as const) {
    const t = tp(r);
    expect(await go(t)).toEqual({ ok: false, code });
    expect(t.cancelled).toBe(1);
  }
  let n = 0;
  const big = tp({ body: (async function* () { while (n++ < 40) yield new Uint8Array(1 << 20); })() });
  expect(await go(big, OUT, 5000)).toMatchObject({ code: 'TOO_LARGE' });
  expect([big.cancelled, n]).toEqual([1, 16]);
  const slow = tp({ body: (async function* () { yield PNG; await new Promise((r) => setTimeout(r, 200)); })() });
  expect(await go(slow, OUT, 30)).toEqual(DL);
  expect(slow.cancelled).toBe(1);
});

it('PNG 구조·보조 청크·행 필터·팔레트 인덱스', async () => {
  const A7 = [0, 0, 0, 3, 0, 0, 0, 3, 8, 6, 0, 0, 1];
  const P8 = [0, 0, 0, 2, 0, 0, 0, 2, 8, 3, 0, 0, 0];
  const raw3 = Buffer.alloc(6);
  const P1A7 = [0, 0, 0, 3, 0, 0, 0, 3, 1, 3, 0, 0, 1];
  const rawP = (...b: number[]) => Buffer.from(b);
  const paeth = (v: number) => rawP(0, 0, 1, 4, 0, v);
  const pl = (n: number) => chunk('PLTE', Buffer.alloc(n, 1));
  const z = deflateSync(RAW);
  const x = (t: string, s: string) => chunk(t, Buffer.from(s, 'latin1')), tx = x('tEXt', 'k\0v');
  const gs = [x('gAMA', '\0\x01\x86\xa0'), x('sRGB', '\0'), x('pHYs', '\0'.repeat(9))];
  for (const b of [PNG, png(A7, Buffer.alloc(42)), png(P8, raw3, [pl(3)]), png(P8, paeth(0xff), [pl(6)]), png(P8, rawP(1, 1, 0xff, 0, 1, 1), [pl(6)]),
    png(P1A7, set(Buffer.alloc(12), 11, 0x1f), [pl(3)]), png(IH, RAW, [...gs, pl(6), tx]), mk(IH, idat(z), tx), mk(IH, idat(z.subarray(0, 5)), idat(z.subarray(5)))])
    expect(inspectPng(b)).toEqual({ width: b[19], height: b[23] });
  for (const b of [PNG.subarray(0, -12), set(PNG, 40, PNG[40] ^ 0xff), new Uint8Array([...PNG, 0]),
    png(IH, RAW.subarray(1)), png(IH, Buffer.alloc(15)), png(IH, set(RAW, 7, 5)),
    ...[[9, 7], [0, 0x80], [8, 4], [10, 1], [11, 1], [12, 2], [3, 0]].map(([i, v]) => png(set(IH, i, v), RAW)),
    png(A7, Buffer.alloc(39)), png(A7, set(Buffer.alloc(42), 29, 7)),
    ...[[], [4], [0], [771], [3, 3]].map((n) => png(P8, raw3, n.map(pl))),
    mk(P8, idat(deflateSync(raw3)), pl(3)), png(P8, rawP(2, 0, 0, 1, 1, 0), [pl(3)]), png(P8, paeth(1), [pl(6)]),
    png(P1A7, set(Buffer.alloc(12), 11, 0x20), [pl(3)]), png(P8, rawP(0, 0, 1, 0, 0, 2), [pl(6)]), png(set(P8, 8, 1), Buffer.alloc(4), [pl(9)]), png(set(IH, 9, 0), raw3, [pl(3)]),
    mk(IH, idat(z.subarray(0, 5)), tx, idat(z.subarray(5))), mk(IH, idat(z), gs[2]),
    ...[[gs[1], gs[1]], [x('sRGB', '\x04')], [pl(6), gs[0]], ...'ABCD ab1d teXt'.split(' ').map((c) => [chunk(c, tx)]),
      ...['a', 'k\0v\0', '\0v'].map((v) => [x('tEXt', v)])].map((c) => png(IH, RAW, c)),
    new Uint8Array(66).fill(0xff)])
    expect(inspectPng(b)).toBeNull();
  expect(await go(tp({ body: gen(PNG.subarray(0, 60)) }))).toEqual({ ok: false, code: 'IMAGE_INVALID' });
});

it('tEXt keyword 공백 규칙·gAMA 0 거부(inspectPng·fetchResult)', async () => {
  const x = (t: string, s: string) => chunk(t, Buffer.from(s, 'latin1'));
  for (const k of ['a b', 'Comment', 'a b c', 'k'.repeat(79)]) expect(inspectPng(png(IH, RAW, [x('tEXt', `${k}\0v`)])), k).toEqual({ width: 2, height: 2 });
  expect(inspectPng(png(IH, RAW, [x('gAMA', '\0\0\0\x01')]))).toEqual({ width: 2, height: 2 });
  const bad = [...[' k', 'k ', 'a  b', ' ', '  ', 'k'.repeat(80), 'a\tb'].map((k) => x('tEXt', `${k}\0v`)), x('gAMA', '\0\0\0\0')];
  for (const c of bad) {
    const b = png(IH, RAW, [c]);
    expect(inspectPng(b)).toBeNull();
    const t = tp({ body: gen(b) });
    expect(await go(t)).toEqual({ ok: false, code: 'IMAGE_INVALID' });
    expect(t.calls).toEqual(['h.test@8.8.8.8']);
  }
});

it('기본 허용 호스트 없음·전역 주소만·IP 고정·TLS 호스트명', async () => {
  expect(await vi.importActual('../netlify/lib/production/runway-result-hosts')).toMatchObject({ RUNWAY_RESULT_HOSTS: [] });
  const t = tp();
  expect(await go((st.hosts = [], t))).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  expect([t.calls.length, st.dns]).toEqual([0, 0]);
  for (const [ok, ips] of [[false, '10.0.0.1 127.0.0.1 169.254.169.254 100.64.0.1 0.0.0.0 198.51.100.7 255.255.255.255 '
    + ':: ::1 fd00::1 fe80::1 ::ffff:10.0.0.1 64:ff9b::a00:1 2001:db8::1 2002:a00:1::1 2001::1 3fff::1 fe80::1%eth0 x'], [true, '93.184.216.34 2606:4700::1111 2001:200::1']] as const)
    for (const ip of ips.split(' ')) expect(isGlobalAddress(ip), ip).toBe(ok);
  expect((await pinnedGet(new URL('https://h.test/o/a.png?s=1'), '8.8.8.8', 4, new AbortController().signal)).status).toBe(200);
  expect(st.opts).toMatchObject({ hostname: 'h.test', servername: 'h.test', path: '/o/a.png?s=1', rejectUnauthorized: true, agent: false });
  const got: unknown[][] = [];
  for (const o of [{}, { all: true }]) (st.opts.lookup as (...a: unknown[]) => void)('h.test', o, (...a: unknown[]) => got.push(a));
  expect(got).toEqual([[null, '8.8.8.8', 4], [null, [{ address: '8.8.8.8', family: 4 }]]]);
});
