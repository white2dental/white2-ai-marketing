/** Runway 결과 안전 수신·PNG 검증(서버 전용, URL 미기록) */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { crc32, inflateSync } from 'node:zlib';
import { RUNWAY_RESULT_HOSTS } from './runway-result-hosts.ts';

const MAX_BYTES = 15 << 20;
const MAX_RAW = 64 << 20;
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

export function isGlobalAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !SPECIAL.check(ip, 'ipv4');
  return isIP(ip) === 6 && !/[.%]/.test(ip) && V6_GLOBAL.check(ip, 'ipv6') && !SPECIAL.check(ip, 'ipv6');
}

function checkUrl(raw: unknown): URL | Fail {
  const u = URL.parse(String(raw));
  if (!u) return no('URL_INVALID');
  if (u.protocol !== 'https:') return no('URL_NOT_HTTPS');
  if (u.username || u.password) return no('URL_USERINFO');
  if (u.port) return no('URL_PORT');
  const host = u.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, '')) || !RUNWAY_RESULT_HOSTS.includes(host)) return no('HOST_NOT_ALLOWED');
  return u;
}

const D8 = [8, 16];
const FMT: Record<number, [number, number[]]> = { 0: [1, [1, 2, 4, ...D8]], 2: [3, D8], 3: [1, [1, 2, 4, 8]], 4: [2, D8], 6: [4, D8] };
const ANC: Record<string, (d: Uint8Array) => unknown> = { // 허용 보조 청크만(구조 검사)
  gAMA: (d) => d.length === 4 && d.some(Boolean), // 감마 0 금지
  sRGB: (d) => d.length === 1 && d[0] < 4, pHYs: (d) => d.length === 9 && d[8] < 2,
  // keyword 1~79자, 선행·후행·연속 공백 금지(PNG 11.3.4.3)
  tEXt: (d) => /^(?=[^\0]{1,79}\0)[!-~\xa1-\xff]+(?: [!-~\xa1-\xff]+)*\0[^\0]*$/.test(Buffer.from(d).toString('latin1')),
};
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

/** 규격에 맞는 완전한 PNG 만, 아니면 null */
export function inspectPng(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 57) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0) !== 0x89504e47 || dv.getUint32(4) !== 0x0d0a1a0a) return null;
  const idat: Uint8Array[] = [];
  let [o, t, plte, seen] = [8, '', 0, ''];
  while (t !== 'IEND') {
    if (o + 12 > b.length) return null;
    const len = dv.getUint32(o);
    t = String.fromCharCode(...b.subarray(o + 4, o + 8));
    if (o + 12 + len > b.length || crc32(b.subarray(o + 4, o + 8 + len)) !== dv.getUint32(o + 8 + len)) return null;
    const d = b.subarray(o + 8, o + 8 + len);
    if ((o === 8) !== (t === 'IHDR') || (t === 'IHDR' && len !== 13) || (t === 'IEND' && len)) return null;
    if (t > 'Z' ? !ANC[t]?.(d) || (t < 't' && (seen.includes(t) || idat.length || (plte && t !== 'pHYs'))) : !/^(IHDR|PLTE|IDAT|IEND)$/.test(t)) return null;
    if (t === 'PLTE' && (plte || idat.length || !len || len % 3 || len > 768)) return null;
    if (t === 'PLTE') plte = len / 3;
    if (t === 'IDAT' && idat.push(d) > 1 && !seen.endsWith('IDAT')) return null;
    seen += t;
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
  if (expected > MAX_RAW) return null;
  let raw: Buffer | undefined;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch { /* 손상 */ }
  if (raw?.length !== expected) return null;
  let p = 0;
  for (const [pw, ph] of passes) {
    const n = stride(pw) - 1;
    let up: Uint8Array = new Uint8Array(n);
    for (let r = 0, f; pw && r < ph; r++, p += n + 1) {
      if ((f = raw[p]) > 4) return null;
      if (ct !== 3) continue;
      const cur = raw.subarray(p + 1, p + 1 + n); // 필터 복원 후 인덱스 < PLTE 수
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
/** 검증 IP 로만 연결, 호스트명은 TLS·Host 에만(재조회 없음) */
export type Transport = (url: URL, ip: string, family: number, signal: AbortSignal) => Promise<Resp>;

export const pinnedGet: Transport = (url, ip, family, signal) => new Promise((resolve, reject) => {
  const req = request({
    hostname: url.hostname, servername: url.hostname, path: url.pathname + url.search, method: 'GET', agent: false,
    rejectUnauthorized: true, signal, headers: { accept: 'image/png' },
    lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family))) as never,
  }, (res) => resolve({ status: res.statusCode ?? 0, header: (n) => String(res.headers[n] ?? ''), body: res, cancel: () => res.destroy() }));
  req.on('error', reject);
  req.end();
});

type Fetched = { ok: true; bytes: Uint8Array<ArrayBuffer>; mime: 'image/png'; width: number; height: number; sha256: string };

/** DNS~해시 전체에 단조 시계 기한, ok 는 기한 안 검증 성공만 */
export async function fetchResult(raw: unknown, deadlineMs = 30_000, transport: Transport = pinnedGet): Promise<Fetched | Fail> {
  const u = checkUrl(raw);
  if (!(u instanceof URL)) return u;
  const ctrl = new AbortController();
  const limit = Math.min(Math.max(deadlineMs, 1), 60_000);
  const end = performance.now() + limit;
  const late = () => ctrl.signal.aborted || performance.now() >= end;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Fail>((res) => (timer = setTimeout(() => (ctrl.abort(), res(no('DEADLINE'))), limit)));
  const run = async (): Promise<Fetched | Fail> => {
    const addrs = await lookup(u.hostname, { all: true }).catch(() => null);
    if (!addrs) return no('DNS_FAILED');
    if (!addrs.length || !addrs.every((a) => isGlobalAddress(a.address))) return no('PRIVATE_NETWORK');
    if (late()) return no('DEADLINE');
    const res = await transport(u, addrs[0].address, addrs[0].family, ctrl.signal).catch(() => null);
    if (!res || late()) return (res?.cancel(), no(late() ? 'DEADLINE' : 'NETWORK_ERROR'));
    ctrl.signal.addEventListener('abort', () => res.cancel(), { once: true });
    const stop = (code: string) => (res.cancel(), no(code));
    if (res.status !== 200) return stop(res.status >= 300 && res.status < 400 ? 'REDIRECT_BLOCKED' : `RESULT_HTTP_${res.status}`);
    if (res.header('content-type').split(';')[0].trim().toLowerCase() !== 'image/png') return stop('MIME_NOT_ALLOWED');
    if (Number(res.header('content-length')) > MAX_BYTES) return stop('TOO_LARGE');
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const ch of res.body) {
        if (late()) return stop('DEADLINE');
        total += ch.length;
        if (total > MAX_BYTES) return stop('TOO_LARGE');
        chunks.push(ch);
      }
    } catch {
      return stop(late() ? 'DEADLINE' : 'NETWORK_ERROR');
    }
    const bytes = new Uint8Array(Buffer.concat(chunks));
    const img = inspectPng(bytes);
    if (!img || late()) return no(late() ? 'DEADLINE' : 'IMAGE_INVALID');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return late() ? no('DEADLINE') : { ok: true, bytes, mime: 'image/png', ...img, sha256 };
  };
  return Promise.race([run(), deadline]).finally(() => clearTimeout(timer));
}
