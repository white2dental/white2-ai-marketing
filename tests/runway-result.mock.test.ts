import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchResult, inspectPng, type Resp } from '../netlify/lib/production/runwayResult';

// 가상 호스트·DNS·전송·시계. at 단계에서 단조 시계만 기한 초과로
vi.mock('../netlify/lib/production/runway-result-hosts', () => ({ RUNWAY_RESULT_HOSTS: ['h.test'] }));
const st = vi.hoisted(() => ({ addrs: ['8.8.8.8'], at: '', skew: 0, jump: (at: string) => void (st.at === at && (st.skew += 1e7)) }));
const realNow = performance.now.bind(performance);
vi.spyOn(performance, 'now').mockImplementation(() => realNow() + st.skew);
vi.mock('node:dns/promises', () => ({
  lookup: async () => (st.jump('dns'), st.addrs.map((ip) => ({ get address() { return (st.jump('addr'), ip); }, family: ip.includes(':') ? 6 : 4 }))),
}));
vi.mock('node:zlib', async (o) => {
  const z = await o<typeof import('node:zlib')>();
  return { ...z, inflateSync: (...a: Parameters<typeof z.inflateSync>) => (st.jump('inflate'), z.inflateSync(...a)) };
});
afterEach(() => void Object.assign(st, { addrs: ['8.8.8.8'], at: '', skew: 0 }));

const OUT = 'https://h.test/x.png?s=1';
const chunk = (t: string, d: Uint8Array) => {
  const b = Buffer.concat([Buffer.alloc(4), Buffer.from(t, 'latin1'), d, Buffer.alloc(4)]);
  b.writeUInt32BE(d.length);
  return (b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4), b);
};
const SIG = Buffer.from('89504e470d0a1a0a', 'hex');
const mk = (ihdr: number[], ...cs: Buffer[]) => new Uint8Array(Buffer.concat([SIG, chunk('IHDR', Buffer.from(ihdr)), ...cs, chunk('IEND', new Uint8Array())]));
const idat = (d: Buffer) => chunk('IDAT', d);
const png = (ihdr: number[], raw: Buffer, extra: Buffer[] = []) => mk(ihdr, ...extra, idat(deflateSync(raw)));
const rows = (n: number, stride: number) => Buffer.from(Array.from({ length: n * stride }, (_, i) => (i % stride ? 0x40 : 0)));
const set = <A extends number[] | Uint8Array>(a: A, i: number, v: number) => Object.assign((Array.isArray(a) ? [...a] : Buffer.from(a)) as A, { [i]: v });
const IH = [0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]; // 2x2 RGB8, 행 1+6
const RAW = rows(2, 7);
const PNG = png(IH, RAW);

const gen = async function* (...b: Uint8Array[]) { yield* b; };
function tp(r: { status?: number; type?: string; len?: string; body?: () => AsyncIterable<Uint8Array> } = {}) {
  const t = Object.assign(async (url: URL, ip: string): Promise<Resp> => {
    t.calls.push(`${url.hostname}@${ip}`);
    const h: Record<string, string> = { 'content-type': r.type ?? 'image/png', 'content-length': r.len ?? '' };
    return { status: r.status ?? 200, header: (n) => h[n] ?? '', body: r.body?.() ?? gen(PNG), cancel: () => void t.cancelled++ };
  }, { calls: [] as string[], cancelled: 0 });
  return t;
}
const DL = { ok: false, code: 'DEADLINE' };

it('URL 규칙 위반·비전역 DNS 는 연결 0회', async () => {
  const t = tp();
  for (const [u, code] of [
    ['http://h.test/a', 'URL_NOT_HTTPS'], ['https://u:p@h.test/a', 'URL_USERINFO'],
    ['https://h.test:8443/a', 'URL_PORT'], ['https://8.8.8.8/a', 'HOST_NOT_ALLOWED'],
    ['https://h.test.evil.test/a', 'HOST_NOT_ALLOWED'], ['https://x.h.test/a', 'HOST_NOT_ALLOWED'], ['nope', 'URL_INVALID'],
  ]) expect(await fetchResult(u, 1000, t)).toMatchObject({ ok: false, code });
  for (const addrs of [['8.8.8.8', '10.0.0.1'], []]) expect(await fetchResult(OUT, 1000, (st.addrs = addrs, t))).toMatchObject({ code: 'PRIVATE_NETWORK' });
  expect(t.calls).toHaveLength(0);
});

it('정상: 검증 IP 연결·SHA-256 / 단조 기한: DNS 후·주소 검사 중 초과 시 연결 0회, 검증 중 초과는 성공·실패 무관 DEADLINE', async () => {
  const t = tp();
  const r = await fetchResult(OUT, 1000, t);
  expect(r).toMatchObject({ ok: true, mime: 'image/png', width: 2, height: 2, sha256: createHash('sha256').update(PNG).digest('hex') });
  expect(r.ok && r.bytes).toEqual(PNG);
  expect(t.calls).toEqual(['h.test@8.8.8.8']);
  st.at = 'dns';
  expect(await fetchResult(OUT, 1000, t)).toEqual(DL);
  expect(t.calls).toHaveLength(1);
  st.at = 'addr';
  expect(await fetchResult(OUT, 1000, t)).toEqual(DL);
  expect(t.calls).toHaveLength(1);
  st.at = 'inflate';
  expect(await fetchResult(OUT, 1000, t)).toEqual(DL);
  expect(await fetchResult(OUT, 1000, tp({ body: () => gen(png(IH, set(RAW, 7, 5))) }))).toEqual(DL);
  expect(t.calls).toHaveLength(2);
});

it('조기 거부(리다이렉트·HTTP·MIME·크기)·본문 기한 초과는 본문 취소', async () => {
  for (const [r, code] of [[{ status: 302 }, 'REDIRECT_BLOCKED'], [{ status: 500 }, 'RESULT_HTTP_500'], [{ type: 'image/jpeg' }, 'MIME_NOT_ALLOWED'], [{ len: String(16 << 20) }, 'TOO_LARGE']] as const) {
    const t = tp(r);
    expect(await fetchResult(OUT, 1000, t)).toEqual({ ok: false, code });
    expect(t.cancelled).toBe(1);
  }
  let n = 0;
  const big = tp({ body: async function* () { while (n++ < 40) yield new Uint8Array(1 << 20); } });
  expect(await fetchResult(OUT, 5000, big)).toMatchObject({ code: 'TOO_LARGE' });
  expect([big.cancelled, n]).toEqual([1, 16]);
  const slow = tp({ body: async function* () { yield PNG; await new Promise((r) => setTimeout(r, 200)); } });
  expect(await fetchResult(OUT, 30, slow)).toEqual(DL);
  expect(slow.cancelled).toBe(1);
});

it('PNG: 잘림·손상·IHDR·해제 크기·행 필터(Adam7)·PLTE·팔레트 인덱스(복원·1비트 패딩)·IDAT 연속·필수 청크', async () => {
  const A7 = [0, 0, 0, 3, 0, 0, 0, 3, 8, 6, 0, 0, 1]; // 3x3 RGBA8 Adam7
  const P8 = [0, 0, 0, 2, 0, 0, 0, 2, 8, 3, 0, 0, 0]; // 2x2 팔레트
  const raw3 = Buffer.alloc(6); // 인덱스 0
  const P1A7 = [0, 0, 0, 3, 0, 0, 0, 3, 1, 3, 0, 0, 1]; // 3x3 1비트 팔레트 Adam7, 6행 x 2바이트
  const rawP = (...b: number[]) => Buffer.from(b);
  const paeth = (v: number) => rawP(0, 0, 1, 4, 0, v); // Paeth 복원: 0xff→0, 1→2
  const pl = (n: number) => chunk('PLTE', Buffer.alloc(n, 1));
  const z = deflateSync(RAW);
  const tx = chunk('teXt', Buffer.from('a'));
  for (const b of [PNG, png(A7, Buffer.alloc(42)), png(P8, raw3, [pl(3)]), png(P8, paeth(0xff), [pl(6)]), png(P8, rawP(1, 1, 0xff, 0, 1, 1), [pl(6)]),
    png(P1A7, set(Buffer.alloc(12), 11, 0x1f), [pl(3)]), png(IH, RAW, [pl(6), tx]), mk(IH, idat(z.subarray(0, 5)), idat(z.subarray(5)))])
    expect(inspectPng(b)).toEqual({ width: b[19], height: b[23] });
  for (const b of [PNG.subarray(0, PNG.length - 12), set(PNG, 40, PNG[40] ^ 0xff), new Uint8Array([...PNG, 0]),
    png(IH, RAW.subarray(1)), png(IH, Buffer.concat([RAW, Buffer.alloc(1)])), png(IH, set(RAW, 7, 5)),
    ...[[9, 7], [0, 0x80], [8, 4], [10, 1], [11, 1], [12, 2], [3, 0]].map(([i, v]) => png(set(IH, i, v), RAW)),
    png(A7, Buffer.alloc(39)), png(A7, set(Buffer.alloc(42), 29, 7)),
    ...[[], [4], [0], [771], [3, 3]].map((n) => png(P8, raw3, n.map(pl))),
    mk(P8, idat(deflateSync(raw3)), pl(3)), ...[rawP(0, 0, 1, 0, 0, 0), rawP(2, 0, 0, 1, 1, 0)].map((x) => png(P8, x, [pl(3)])), png(P8, paeth(1), [pl(6)]),
    png(P1A7, set(Buffer.alloc(12), 11, 0x20), [pl(3)]), png(P8, rawP(0, 0, 1, 0, 0, 2), [pl(6)]), png(set(P8, 8, 1), rows(2, 2), [pl(9)]), png(set(IH, 9, 0), raw3, [pl(3)]),
    mk(IH, idat(z.subarray(0, 5)), tx, idat(z.subarray(5))), ...['ABCD', 'ab1d'].map((c) => png(IH, RAW, [chunk(c, tx)])),
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, ...new Array(60).fill(0)])]) {
    expect(inspectPng(b)).toBeNull();
    expect(await fetchResult(OUT, 1000, tp({ body: () => gen(b) }))).toEqual({ ok: false, code: 'IMAGE_INVALID' });
  }
});
