/** Runway 결과 1건 안전 다운로드·PNG 검증(서버 전용, URL·키 미기록). 저장·권한은 후속 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { crc32, inflateSync } from 'node:zlib';
import { RUNWAY_RESULT_HOSTS } from './runway-result-hosts.ts';

export const MAX_RESULT_BYTES = 15 << 20;
const MAX_RAW_BYTES = 64 << 20; // 압축 폭탄 차단
export type Fail = { ok: false; code: string };
const no = (code: string): Fail => ({ ok: false, code });

const SPECIAL = new BlockList();
for (const c of ('0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 '
  + '192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/3 2001::/23 2001:db8::/32 2002::/16 3fff::/20').split(' ')) {
  const [b, n] = c.split('/');
  SPECIAL.addSubnet(b, +n, b.includes(':') ? 'ipv6' : 'ipv4');
}
const V6_GLOBAL = new BlockList();
V6_GLOBAL.addSubnet('2000::', 3, 'ipv6');

/** 전역 유니캐스트만 true(기본 거부, IPv4 내장 표기·zone 거부) */
export function isGlobalAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !SPECIAL.check(ip, 'ipv4');
  return isIP(ip) === 6 && !/[.%]/.test(ip) && V6_GLOBAL.check(ip, 'ipv6') && !SPECIAL.check(ip, 'ipv6');
}

export function checkResultUrl(raw: unknown): { ok: true; url: URL } | Fail {
  const u = URL.canParse(String(raw)) ? new URL(String(raw)) : null;
  if (!u) return no('URL_INVALID');
  if (u.protocol !== 'https:') return no('URL_NOT_HTTPS');
  if (u.username || u.password) return no('URL_USERINFO');
  if (u.port) return no('URL_PORT');
  const host = u.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, '')) || !RUNWAY_RESULT_HOSTS.includes(host)) return no('HOST_NOT_ALLOWED');
  return { ok: true, url: u };
}

const D8 = [8, 16];
const FMT: Record<number, [number, number[]]> = { 0: [1, [1, 2, 4, ...D8]], 2: [3, D8], 3: [1, [1, 2, 4, 8]], 4: [2, D8], 6: [4, D8] }; // 채널 수, 비트 깊이
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const CRITICAL = ['IHDR', 'PLTE', 'IDAT', 'IEND'];

/** 완전한 PNG 만(IHDR·CRC·청크 순서·해제 크기·행 필터 0~4·팔레트 인덱스·IEND 끝), 실패 null */
export function inspectPng(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 57) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0) !== 0x89504e47 || dv.getUint32(4) !== 0x0d0a1a0a) return null;
  const idat: Uint8Array[] = [];
  let [o, t, prev, plte] = [8, '', '', 0];
  while (t !== 'IEND') {
    if (o + 12 > b.length) return null;
    const len = dv.getUint32(o);
    t = String.fromCharCode(...b.subarray(o + 4, o + 8));
    if (o + 12 + len > b.length || crc32(b.subarray(o + 4, o + 8 + len)) !== dv.getUint32(o + 8 + len)) return null;
    if (!/^[A-Za-z]{4}$/.test(t) || (t < 'a' && !CRITICAL.includes(t))) return null; // 대문자 시작 = 필수 청크
    if ((o === 8) !== (t === 'IHDR') || (t === 'IHDR' && len !== 13) || (t === 'IEND' && len)) return null;
    if (t === 'PLTE' && (plte || idat.length || !len || len % 3 || len > 768)) return null;
    if (t === 'IDAT' && idat.length && prev !== 'IDAT') return null;
    if (t === 'PLTE') plte = len / 3;
    if (t === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    prev = t;
    o += 12 + len;
  }
  const [w, h, depth, ct] = [dv.getUint32(16), dv.getUint32(20), b[24], b[25]];
  const [ch, depths] = FMT[ct] ?? [0, []];
  if (o !== b.length || !w || !h || (w | h) < 0) return null;
  if (!ch || !depths.includes(depth) || b[26] || b[27] || b[28] > 1) return null;
  if (ct === 3 ? !plte || plte > 2 ** depth : plte && (ct === 0 || ct === 4)) return null;
  const span = (n: number, s: number, step: number) => Math.max(0, Math.ceil((n - s) / step));
  const passes = b[28] === 0 ? [[w, h]] : ADAM7.map(([xs, ys, dx, dy]) => [span(w, xs, dx), span(h, ys, dy)]);
  const stride = (pw: number) => 1 + Math.ceil((pw * ch * depth) / 8);
  const expected = passes.reduce((a, [pw, ph]) => a + (pw && ph ? ph * stride(pw) : 0), 0);
  if (expected > MAX_RAW_BYTES) return null;
  let raw: Buffer | undefined;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch { /* 손상 */ }
  if (raw?.length !== expected) return null;
  let p = 0;
  for (const [pw, ph] of passes) {
    const n = stride(pw) - 1;
    let up: Uint8Array = new Uint8Array(n);
    for (let r = 0; pw && r < ph; r++, p += n + 1) {
      const f = raw[p];
      if (f > 4) return null;
      if (ct !== 3) continue;
      const cur = raw.subarray(p + 1, p + 1 + n); // 팔레트: 필터 복원(바이트 단위) 후 인덱스 < PLTE 항목 수, 패딩 비트 제외
      for (let i = 0; f && i < n; i++) {
        const [a, b, c] = [i ? cur[i - 1] : 0, up[i], i ? up[i - 1] : 0];
        const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
        cur[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      }
      for (let x = 0; x < pw; x++) if (((cur[(x * depth) >> 3] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1)) >= plte) return null;
      up = cur;
    }
  }
  return { width: w, height: h };
}

export interface Resp { status: number; header(name: string): string; body: AsyncIterable<Uint8Array>; cancel(): void }
/** 검증 IP 로만 연결, 호스트명은 TLS·Host 에만 */
export type Transport = (url: URL, ip: string, family: number, signal: AbortSignal) => Promise<Resp>;

export const pinnedGet: Transport = (url, ip, family, signal) => new Promise((resolve, reject) => {
  const req = request({
    hostname: url.hostname, servername: url.hostname, path: url.pathname + url.search, method: 'GET', agent: false,
    rejectUnauthorized: true, signal, headers: { accept: 'image/png' },
    // 재조회 없음(재바인딩 차단)
    lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family))) as never,
  }, (res) => resolve({ status: res.statusCode ?? 0, header: (n) => String(res.headers[n] ?? ''), body: res, cancel: () => res.destroy() }));
  req.on('error', reject);
  req.end();
});

export type Fetched = { ok: true; bytes: Uint8Array<ArrayBuffer>; mime: 'image/png'; width: number; height: number; sha256: string };

/** DNS~해시 전체가 단조 시계 기한 하나(동기 단계는 시계 직접 확인), ok 는 기한 안 검증 성공만 */
export async function fetchResult(raw: unknown, deadlineMs = 30_000, transport: Transport = pinnedGet): Promise<Fetched | Fail> {
  const c = checkResultUrl(raw);
  if (!c.ok) return c;
  const ctrl = new AbortController();
  const limit = Math.min(Math.max(deadlineMs, 1), 60_000);
  const end = performance.now() + limit;
  const late = () => ctrl.signal.aborted || performance.now() >= end;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Fail>((res) => (timer = setTimeout(() => (ctrl.abort(), res(no('DEADLINE'))), limit)));
  const run = async (): Promise<Fetched | Fail> => {
    const addrs = await lookup(c.url.hostname, { all: true }).catch(() => null);
    if (!addrs) return no('DNS_FAILED');
    if (late()) return no('DEADLINE'); // 기한 후 연결 금지
    if (!addrs.length || !addrs.every((a) => isGlobalAddress(a.address))) return no('PRIVATE_NETWORK');
    const [{ address, family }] = addrs;
    if (late()) return no('DEADLINE'); // 주소 검사 뒤 연결 직전 재확인
    const res = await transport(c.url, address, family, ctrl.signal).catch(() => null);
    if (!res || late()) return (res?.cancel(), no(late() ? 'DEADLINE' : 'NETWORK_ERROR'));
    ctrl.signal.addEventListener('abort', () => res.cancel(), { once: true });
    const stop = (code: string) => (res.cancel(), no(code));
    if (res.status >= 300 && res.status < 400) return stop('REDIRECT_BLOCKED');
    if (res.status < 200 || res.status > 299) return stop(`RESULT_HTTP_${res.status}`);
    if (res.header('content-type').split(';')[0].trim().toLowerCase() !== 'image/png') return stop('MIME_NOT_ALLOWED');
    if (Number(res.header('content-length')) > MAX_RESULT_BYTES) return stop('TOO_LARGE');
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const ch of res.body) {
        if (late()) return stop('DEADLINE');
        total += ch.length;
        if (total > MAX_RESULT_BYTES) return stop('TOO_LARGE');
        chunks.push(ch);
      }
    } catch {
      return stop(late() ? 'DEADLINE' : 'NETWORK_ERROR');
    }
    if (late()) return no('DEADLINE');
    const bytes = new Uint8Array(Buffer.concat(chunks));
    const img = inspectPng(bytes);
    if (late()) return no('DEADLINE'); // 검증 성공·실패보다 기한 우선
    if (!img) return no('IMAGE_INVALID');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return late() ? no('DEADLINE') : { ok: true, bytes, mime: 'image/png', ...img, sha256 };
  };
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
