/**
 * Runway 이미지 결과 1건 안전 다운로드·PNG 검증(서버 전용, 사용자 URL 입력 없음). 저장·등록·권한 연동은 후속 PR.
 * HTTPS·허용 호스트 정확 일치(비면 전부 차단)·IP/사용자정보/포트 금지 → DNS 결과 전부 전역 주소일 때만 검증된 IP 로
 * 직접 연결(TLS 인증서·SNI 는 원래 호스트명) · 리다이렉트 거부 · 15MB · DNS 포함 전체 deadline · 조기 거부·기한 초과 시
 * 본문 취소 · 단일 PNG 완전 검증(IHDR·CRC·IDAT 해제 크기·IEND 끝) · SHA-256. URL·키는 기록하지 않는다.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { crc32, inflateSync } from 'node:zlib';
import { RUNWAY_RESULT_HOSTS } from './runway-result-hosts.ts';

export const MAX_RESULT_BYTES = 15 * 1024 * 1024;
const MAX_RAW_BYTES = 64 << 20; // 압축 해제 상한(압축 폭탄 차단)
export type Fail = { ok: false; code: string };
const no = (code: string): Fail => ({ ok: false, code });

const V4_SPECIAL: [string, number][] = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]];
const v4 = (ip: string) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);

/** 전역 라우팅 가능한 유니캐스트만 true(기본 거부). IPv6 는 2000::/3 중 문서·6to4·Teredo 등 특수 대역 제외, IPv4 내장 표기 거부 */
export function isGlobalAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !V4_SPECIAL.some(([b, n]) => Math.floor(v4(ip) / 2 ** (32 - n)) === Math.floor(v4(b) / 2 ** (32 - n)));
  if (isIP(ip) !== 6 || ip.includes('.') || ip.includes('%')) return false;
  const [head, tail] = ip.toLowerCase().split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const h = [...a, ...Array(tail === undefined ? 0 : 8 - a.length - b.length).fill('0'), ...b].map((x) => parseInt(x, 16));
  return h.length === 8 && h[0] >= 0x2000 && h[0] <= 0x3fff && h[0] !== 0x2002
    && !(h[0] === 0x2001 && (h[1] < 0x200 || h[1] === 0xdb8)) && !(h[0] === 0x3fff && h[1] < 0x1000);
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

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

/** 완전한 PNG 1장만 통과: 시그니처·첫 청크 IHDR(13B, 규격 조합·압축/필터 0·인터레이스 0|1)·모든 CRC·팔레트형 PLTE·
 *  IDAT 압축 해제 크기 = 폭·높이·형식 계산값·IEND 로 정확히 끝(꼬리 바이트 거부). 실패 null */
export function inspectPng(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 57) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0) !== 0x89504e47 || dv.getUint32(4) !== 0x0d0a1a0a) return null;
  const idat: Uint8Array[] = [];
  const seen = new Set<string>();
  let o = 8;
  let t = '';
  while (t !== 'IEND') {
    if (o + 12 > b.length) return null;
    const len = dv.getUint32(o);
    t = String.fromCharCode(...b.subarray(o + 4, o + 8));
    if (o + 12 + len > b.length || crc32(b.subarray(o + 4, o + 8 + len)) !== dv.getUint32(o + 8 + len)) return null;
    if ((o === 8) !== (t === 'IHDR') || (t === 'IHDR' && len !== 13) || (t === 'IEND' && len !== 0)) return null;
    if (t === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    seen.add(t);
    o += 12 + len;
  }
  const [w, h, depth, ct] = [dv.getUint32(16), dv.getUint32(20), b[24], b[25]];
  const ch = CHANNELS[ct];
  if (o !== b.length || !idat.length || !w || !h || w > 0x7fffffff || h > 0x7fffffff) return null;
  if (!ch || !DEPTHS[ct].includes(depth) || b[26] !== 0 || b[27] !== 0 || b[28] > 1 || (ct === 3 && !seen.has('PLTE'))) return null;
  const rows = (pw: number, ph: number) => (pw && ph ? ph * (1 + Math.ceil((pw * ch * depth) / 8)) : 0);
  const span = (n: number, s: number, step: number) => Math.max(0, Math.ceil((n - s) / step));
  const expected = b[28] === 0 ? rows(w, h) : ADAM7.reduce((a, [xs, ys, dx, dy]) => a + rows(span(w, xs, dx), span(h, ys, dy)), 0);
  if (expected > MAX_RAW_BYTES) return null;
  try {
    if (inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 }).length !== expected) return null;
  } catch {
    return null;
  }
  return { width: w, height: h };
}

export interface Resp { status: number; header(name: string): string; body: AsyncIterable<Uint8Array>; cancel(): void }
/** 검증된 IP 로만 연결하는 GET(시험은 대역 주입). url 의 호스트명은 TLS SNI·인증서 검증·Host 헤더에만 쓰인다 */
export type Transport = (url: URL, ip: string, family: number, signal: AbortSignal) => Promise<Resp>;

export const pinnedGet: Transport = (url, ip, family, signal) => new Promise((resolve, reject) => {
  const req = request({
    hostname: url.hostname, servername: url.hostname, path: url.pathname + url.search, method: 'GET', agent: false,
    rejectUnauthorized: true, signal, headers: { accept: 'image/png' },
    // 연결 주소 고정: 다시 DNS 를 조회하지 않는다(재바인딩 차단)
    lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family))) as never,
  }, (res) => resolve({ status: res.statusCode ?? 0, header: (n) => String(res.headers[n] ?? ''), body: res, cancel: () => res.destroy() }));
  req.on('error', reject);
  req.end();
});

export type Fetched = { ok: true; bytes: Uint8Array<ArrayBuffer>; mime: 'image/png'; width: number; height: number; sha256: string };

/** 결과 1건 다운로드(전송 1회). DNS·헤더·본문·검증 전체가 하나의 deadline. ok 는 PNG 완전 검증 성공일 때만 */
export async function fetchResult(raw: unknown, deadlineMs = 30_000, transport: Transport = pinnedGet): Promise<Fetched | Fail> {
  const c = checkResultUrl(raw);
  if (!c.ok) return c;
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Fail>((res) => {
    timer = setTimeout(() => (ctrl.abort(), res(no('DEADLINE'))), Math.min(Math.max(deadlineMs, 1), 60_000));
  });
  const run = async (): Promise<Fetched | Fail> => {
    let addrs: { address: string; family: number }[];
    try {
      addrs = await lookup(c.url.hostname, { all: true });
    } catch {
      return no('DNS_FAILED');
    }
    if (ctrl.signal.aborted) return no('DEADLINE'); // 기한이 DNS 단계에서 끝나면 연결을 시작하지 않는다
    if (!addrs.length || !addrs.every((a) => isGlobalAddress(a.address))) return no('PRIVATE_NETWORK');
    let res: Resp;
    try {
      res = await transport(c.url, addrs[0].address, addrs[0].family, ctrl.signal);
    } catch {
      return no(ctrl.signal.aborted ? 'DEADLINE' : 'NETWORK_ERROR');
    }
    if (ctrl.signal.aborted) return (res.cancel(), no('DEADLINE'));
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
        if (ctrl.signal.aborted) return stop('DEADLINE');
        total += ch.length;
        if (total > MAX_RESULT_BYTES) return stop('TOO_LARGE');
        chunks.push(ch);
      }
    } catch {
      return stop(ctrl.signal.aborted ? 'DEADLINE' : 'NETWORK_ERROR');
    }
    if (ctrl.signal.aborted) return no('DEADLINE');
    const bytes = new Uint8Array(total);
    chunks.reduce((off, ch) => (bytes.set(ch, off), off + ch.length), 0);
    const img = inspectPng(bytes);
    if (!img) return no('IMAGE_INVALID');
    if (ctrl.signal.aborted) return no('DEADLINE');
    return { ok: true, bytes, mime: 'image/png', ...img, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
