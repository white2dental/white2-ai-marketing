import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchResult, inspectPng, type Resp } from '../netlify/lib/production/runwayResult';

// 시험 전용: 가상 허용 호스트·DNS·전송 대역(실제 네트워크 없음, 가상 값만)
vi.mock('../netlify/lib/production/runway-result-hosts', () => ({ RUNWAY_RESULT_HOSTS: ['img.example.test'] }));
const dns = vi.hoisted(() => ({ addrs: ['93.184.216.34'], delay: 0 }));
vi.mock('node:dns/promises', () => ({
  lookup: async () => (await new Promise((r) => setTimeout(r, dns.delay)), dns.addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))),
}));
afterEach(() => ((dns.addrs = ['93.184.216.34']), (dns.delay = 0)));

const OUT = 'https://img.example.test/out/x.png?sig=test';
const chunk = (t: string, d: Uint8Array) => {
  const b = Buffer.alloc(12 + d.length);
  b.writeUInt32BE(d.length);
  b.write(t, 4, 'latin1');
  b.set(d, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length);
  return b;
};
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (ihdr: number[], raw: Buffer, extra: Buffer[] = []) =>
  new Uint8Array(Buffer.concat([SIG, chunk('IHDR', Buffer.from(ihdr)), ...extra, chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())]));
/** 실제 디코딩 가능한 2x2 RGB 8bit PNG(가상 픽셀): 행마다 필터 1B + 6B */
const IH = [0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0];
const PNG = png(IH, Buffer.alloc(14, 0x40));
const SHA = createHash('sha256').update(PNG).digest('hex');

function transport(make: () => { status?: number; type?: string; len?: string; body?: AsyncIterable<Uint8Array> | Uint8Array }) {
  const t = Object.assign(async (url: URL, ip: string): Promise<Resp> => {
    t.calls.push({ host: url.hostname, ip });
    const r = make();
    const one = r.body instanceof Uint8Array ? r.body : PNG;
    const body = r.body && !(r.body instanceof Uint8Array) ? r.body : (async function* () { yield one; })();
    return { status: r.status ?? 200, header: (n) => (n === 'content-type' ? (r.type ?? 'image/png') : n === 'content-length' ? (r.len ?? '') : ''), body, cancel: () => void t.cancelled++ };
  }, { calls: [] as { host: string; ip: string }[], cancelled: 0 });
  return t;
}

describe('Runway 결과 다운로드(대역 전송)', () => {
  it('URL 규칙 위반·비전역 DNS 는 연결 0회', async () => {
    const t = transport(() => ({}));
    for (const [u, code] of [
      ['http://img.example.test/a.png', 'URL_NOT_HTTPS'], ['https://u:p@img.example.test/a.png', 'URL_USERINFO'],
      ['https://img.example.test:8443/a.png', 'URL_PORT'], ['https://93.184.216.34/a.png', 'HOST_NOT_ALLOWED'],
      ['https://img.example.test.evil.test/a.png', 'HOST_NOT_ALLOWED'], ['https://x.img.example.test/a', 'HOST_NOT_ALLOWED'], ['nope', 'URL_INVALID'],
    ]) expect(await fetchResult(u, 1000, t)).toMatchObject({ ok: false, code });
    for (const addrs of [['169.254.169.254'], ['93.184.216.34', '10.0.0.1'], ['64:ff9b::a00:1'], []]) {
      dns.addrs = addrs;
      expect(await fetchResult(OUT, 1000, t)).toMatchObject({ code: 'PRIVATE_NETWORK' });
    }
    expect(t.calls).toHaveLength(0);
  });

  it('정상: 검증된 IP 로만 연결(호스트명 유지)·SHA-256, DNS 단계 기한 초과면 연결 시작 안 함', async () => {
    const t = transport(() => ({}));
    const r = await fetchResult(OUT, 1000, t);
    expect(r).toMatchObject({ ok: true, mime: 'image/png', width: 2, height: 2, sha256: SHA });
    expect(r.ok && r.bytes).toEqual(PNG);
    expect(t.calls).toEqual([{ host: 'img.example.test', ip: '93.184.216.34' }]);
    dns.delay = 60;
    expect(await fetchResult(OUT, 10, t)).toEqual({ ok: false, code: 'DEADLINE' });
    await new Promise((r) => setTimeout(r, 100));
    expect(t.calls).toHaveLength(1);
  });

  it('조기 거부(리다이렉트·HTTP 오류·MIME·선언 크기·누적 크기)와 본문 단계 기한 초과는 본문 취소', async () => {
    for (const [r, code] of [[{ status: 302 }, 'REDIRECT_BLOCKED'], [{ status: 500 }, 'RESULT_HTTP_500'], [{ type: 'image/jpeg' }, 'MIME_NOT_ALLOWED'],
      [{ type: 'text/html' }, 'MIME_NOT_ALLOWED'], [{ len: String(16 << 20) }, 'TOO_LARGE']] as const) {
      const t = transport(() => r);
      expect(await fetchResult(OUT, 1000, t)).toEqual({ ok: false, code });
      expect(t.cancelled).toBe(1);
    }
    let n = 0;
    const big = transport(() => ({ body: (async function* () { while (n++ < 40) yield new Uint8Array(1 << 20); })() }));
    expect(await fetchResult(OUT, 5000, big)).toMatchObject({ code: 'TOO_LARGE' });
    expect([big.cancelled, n]).toEqual([1, 16]);
    const slow = transport(() => ({ body: (async function* () { yield PNG; await new Promise((r) => setTimeout(r, 200)); })() }));
    expect(await fetchResult(OUT, 30, slow)).toEqual({ ok: false, code: 'DEADLINE' });
    expect(slow.cancelled).toBe(1);
  });

  it('PNG 완전 검증: 잘림·손상·꼬리·IHDR 규격·압축 해제 크기 불일치·비PNG 거부', async () => {
    expect(inspectPng(PNG)).toEqual({ width: 2, height: 2 });
    const bad = Uint8Array.from(PNG);
    bad[40] ^= 0xff; // IDAT 손상 → CRC 불일치
    const ih = (i: number, v: number) => png(IH.map((x, k) => (k === i ? v : x)), Buffer.alloc(14, 0x40));
    for (const b of [PNG.subarray(0, PNG.length - 12), PNG.subarray(0, 50), bad, new Uint8Array([...PNG, 0]),
      png(IH, Buffer.alloc(13, 0x40)), png(IH, Buffer.alloc(15, 0x40)), // 압축 해제 크기 불일치
      ih(9, 7), ih(8, 4), ih(10, 1), ih(11, 1), ih(12, 2), ih(3, 0), ih(9, 3), // 색 형식·비트 깊이·압축·필터·인터레이스·0폭·PLTE 없음
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, ...new Array(60).fill(0)])]) {
      expect(inspectPng(b)).toBeNull();
      expect(await fetchResult(OUT, 1000, transport(() => ({ body: b })))).toEqual({ ok: false, code: 'IMAGE_INVALID' });
    }
  });

  it('인터레이스(Adam7) PNG 는 패스별 크기로 검증', () => {
    // 3x3 RGBA8 Adam7 패스: 1x1, 없음, 없음, 1x1, 2x1, 1x2, 3x1 → 행당 1+4·폭 = 5+5+9+10+13
    const ih = [0, 0, 0, 3, 0, 0, 0, 3, 8, 6, 0, 0, 1];
    expect(inspectPng(png(ih, Buffer.alloc(42)))).toEqual({ width: 3, height: 3 });
    expect(inspectPng(png(ih, Buffer.alloc(39)))).toBeNull(); // 비인터레이스 크기(3·13)로는 거부
  });
});
