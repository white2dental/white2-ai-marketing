/**
 * Runway 이미지 결과 안전 수신 → Content Studio 비공개 저장·서버 검증(서버 전용, 사용자 URL 입력 없음).
 * 호출 계약: deps.authorize 는 서버가 DB 에서 (요청 사용자 editor 권한·열린 콘텐츠·승인된 작업↔콘텐츠 매핑)을 확인하는
 *   함수여야 하고, task 는 서버가 공급사 API 로 직접 조회한 응답이어야 한다. 'ok' 가 아니면 다운로드를 시작하지 않는다.
 *   (승인 작업 매핑 저장소·호출 함수는 미연결 — 후속)
 * 다운로드: HTTPS·허용 호스트 정확 일치(비면 전부 차단)·IP/사용자정보/포트 금지 → DNS 결과 전부 전역 주소일 때만
 *   검증된 IP 로 직접 연결(TLS 인증서는 원래 호스트명으로 검증) · 리다이렉트 거부 · 15MB · DNS 포함 전체 deadline
 *   · 조기 거부 시 본문 취소 · PNG/JPEG/WebP 구조 검증(잘림·손상 거부) · SHA-256. URL·키 미기록.
 * 저장: 사용자 토큰 업로드(upsert 금지) → studio_register_asset(같은 콘텐츠·작업은 확장자 무관 유니크) → verifyAsset.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { crc32, inflateSync } from 'node:zlib';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, verifyAsset } from '../studio/assetVerify.ts';
import type { Rpc } from '../worker/engine.ts';
import type { RunwayTask } from './runway.ts';
import { RUNWAY_RESULT_HOSTS } from './runway-result-hosts.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
type ImageMime = keyof typeof EXT;
export type Fail = { ok: false; code: string; assetId?: string; completed: false };
const no = (code: string, assetId?: string): Fail => ({ ok: false, code, completed: false, ...(assetId ? { assetId } : {}) });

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

/** PNG(청크 CRC·IHDR·IDAT 압축 해제·IEND 끝) / JPEG(세그먼트·SOF·SOS·EOI) / WebP(RIFF 크기·청크) 구조 검증. 실패 null */
export function inspectImage(b: Uint8Array): { mime: ImageMime; width: number; height: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(...b.subarray(o, o + 4));
  const out = (mime: ImageMime, width: number, height: number) => (width > 0 && height > 0 ? { mime, width, height } : null);
  if (b.length > 45 && dv.getUint32(0) === 0x89504e47 && dv.getUint32(4) === 0x0d0a1a0a) {
    const idat: Uint8Array[] = [];
    let o = 8;
    let last = '';
    while (last !== 'IEND') {
      if (o + 12 > b.length) return null;
      const len = dv.getUint32(o);
      last = tag(o + 4);
      if (o + 12 + len > b.length || crc32(b.subarray(o + 4, o + 8 + len)) !== dv.getUint32(o + 8 + len)) return null;
      if ((o === 8) !== (last === 'IHDR') || (last === 'IHDR' && len !== 13)) return null;
      if (last === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
      o += 12 + len;
    }
    const [w, h, depth, ch] = [dv.getUint32(16), dv.getUint32(20), b[24], ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[b[25]]];
    if (o !== b.length || !ch || !idat.length) return null;
    try {
      const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: 64 << 20 });
      if (b[28] === 0 && raw.length !== h * (1 + Math.ceil((w * ch * depth) / 8))) return null;
    } catch {
      return null;
    }
    return out('image/png', w, h);
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9) {
    let o = 2;
    let wh: [number, number] | null = null;
    while (o + 4 <= b.length && b[o] === 0xff) {
      const m = b[o + 1];
      const len = dv.getUint16(o + 2);
      if (len < 2 || o + 2 + len > b.length - 2) return null;
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m) && len >= 8) wh = [dv.getUint16(o + 7), dv.getUint16(o + 5)];
      if (m === 0xda) return wh && o + 2 + len < b.length - 2 ? out('image/jpeg', ...wh) : null;
      o += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && tag(0) === 'RIFF' && tag(8) === 'WEBP' && dv.getUint32(4, true) + 8 === b.length) {
    let o = 12;
    let wh: [number, number] | null = null;
    while (o + 8 <= b.length) {
      const [t, len, d] = [tag(o), dv.getUint32(o + 4, true), o + 8];
      if (d + len > b.length) return null;
      if (!wh) {
        if (t === 'VP8X' && len >= 10) wh = [1 + (dv.getUint32(d + 4, true) & 0xffffff), 1 + (dv.getUint32(d + 6, true) >>> 8)];
        else if (t === 'VP8 ' && len >= 10 && b[d + 3] === 0x9d && b[d + 4] === 0x01 && b[d + 5] === 0x2a) {
          wh = [dv.getUint16(d + 6, true) & 0x3fff, dv.getUint16(d + 8, true) & 0x3fff];
        } else if (t === 'VP8L' && len >= 5 && b[d] === 0x2f) {
          const v = dv.getUint32(d + 1, true);
          wh = [(v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1];
        } else return null;
      }
      o = d + len + (len & 1);
    }
    return o === b.length && wh ? out('image/webp', ...wh) : null;
  }
  return null;
}

export interface Resp { status: number; header(name: string): string; body: AsyncIterable<Uint8Array>; cancel(): void }
/** 검증된 IP 로만 연결하는 GET(시험은 대역 주입). url 의 호스트명은 TLS SNI·인증서 검증·Host 헤더에만 쓰인다 */
export type Transport = (url: URL, ip: string, family: number, signal: AbortSignal) => Promise<Resp>;

export const pinnedGet: Transport = (url, ip, family, signal) => new Promise((resolve, reject) => {
  const req = request({
    hostname: url.hostname, servername: url.hostname, path: url.pathname + url.search, method: 'GET', agent: false,
    rejectUnauthorized: true, signal, headers: { accept: Object.keys(EXT).join(',') },
    // 연결 주소 고정: 다시 DNS 를 조회하지 않는다(재바인딩 차단)
    lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: ip, family }]) : cb(null, ip, family))) as never,
  }, (res) => resolve({ status: res.statusCode ?? 0, header: (n) => String(res.headers[n] ?? ''), body: res, cancel: () => res.destroy() }));
  req.on('error', reject);
  req.end();
});

export type Fetched = { ok: true; bytes: Uint8Array<ArrayBuffer>; mime: ImageMime; width: number; height: number; sha256: string };

/** 결과 1건 다운로드(전송 1회). DNS·헤더·본문 전체가 하나의 deadline */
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
    const stop = (code: string) => (res.cancel(), no(code));
    if (res.status >= 300 && res.status < 400) return stop('REDIRECT_BLOCKED');
    if (res.status < 200 || res.status > 299) return stop(`RESULT_HTTP_${res.status}`);
    const declared = res.header('content-type').split(';')[0].trim().toLowerCase();
    if (!Object.hasOwn(EXT, declared)) return stop('MIME_NOT_ALLOWED');
    if (Number(res.header('content-length')) > MAX_ASSET_BYTES) return stop('TOO_LARGE');
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const ch of res.body) {
        total += ch.length;
        if (total > MAX_ASSET_BYTES) return stop('TOO_LARGE');
        chunks.push(ch);
      }
    } catch {
      return stop(ctrl.signal.aborted ? 'DEADLINE' : 'NETWORK_ERROR');
    }
    if (ctrl.signal.aborted) return no('DEADLINE');
    const bytes = new Uint8Array(total);
    chunks.reduce((off, ch) => (bytes.set(ch, off), off + ch.length), 0);
    const img = inspectImage(bytes);
    if (!img) return no('IMAGE_INVALID');
    if (img.mime !== declared) return no('MIME_MISMATCH');
    return { ok: true, bytes, ...img, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export type Authz = 'ok' | 'denied' | 'mismatch';
/** userToken: 요청 관리자(editor+) 토큰 — 업로드·등록 권한·RLS 재사용. rpc·serviceKey: verifyAsset 전용 */
export interface StoreDeps {
  supabaseUrl: string; anonKey: string; userToken: string; userId: string; rpc: Rpc; serviceKey: string;
  /** 서버 확인(위 호출 계약). 예외·'ok' 외 값이면 다운로드 없이 거부 */
  authorize(contentId: string, providerTaskId: string): Promise<Authz>;
  transport?: Transport;
}
export type IngestOk = { ok: true; assetId: string; sha256: string; mime: ImageMime; size: number; completed: true };

/** 승인된 작업의 성공 결과 1건을 수신·저장·서버 검증. completed 는 server_verified 일 때만 true */
export async function ingestRunwayResult(d: StoreDeps, contentId: string, task: RunwayTask, deadlineMs?: number): Promise<IngestOk | Fail> {
  const taskId = String(task?.taskId ?? '').toLowerCase();
  if (!UUID_RE.test(contentId) || !UUID_RE.test(taskId)) return no('INVALID_INPUT');
  const authz = await d.authorize(contentId, taskId).catch(() => 'denied' as const);
  if (authz !== 'ok') return no(authz === 'mismatch' ? 'NOT_APPROVED_TASK' : 'FORBIDDEN');
  if (task.state !== 'succeeded') return no('NOT_SUCCEEDED');
  if (task.outputs.length !== 1) return no('OUTPUT_COUNT');
  const f = await fetchResult(task.outputs[0], deadlineMs, d.transport);
  if (!f.ok) return f;

  const base = d.supabaseUrl.replace(/\/$/, '');
  const path = `${contentId}/${taskId}.${EXT[f.mime]}`;
  const user = { apikey: d.anonKey, authorization: `Bearer ${d.userToken}` };
  let up: Response;
  try {
    up = await globalThis.fetch(`${base}/storage/v1/object/${STUDIO_BUCKET}/${path}`, {
      method: 'POST', headers: { ...user, 'content-type': f.mime, 'x-upsert': 'false' }, body: f.bytes, signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return no('STORAGE_UNREACHABLE');
  }
  // 같은 경로 객체 존재 → 덮어쓰지 않음
  if (up.status === 409 || (up.status === 400 && /duplicate|already exists/i.test(await up.text().catch(() => '')))) return no('DUPLICATE');
  if (up.status === 401 || up.status === 403) return no('STORAGE_FORBIDDEN');
  if (!up.ok) return no(`STORAGE_HTTP_${up.status}`);

  let assetId: unknown = null;
  try {
    const r = await globalThis.fetch(`${base}/rest/v1/rpc/studio_register_asset`, {
      method: 'POST', headers: { ...user, 'content-type': 'application/json' }, signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        p_content_id: contentId, p_storage_path: path, p_mime: f.mime, p_size: f.bytes.length, p_width: f.width, p_height: f.height,
        p_role: 'other', p_locked: false, p_sensitivity: 'none', p_consent_ref: null, p_sha256: f.sha256, p_original_name: `runway-${taskId}.${EXT[f.mime]}`,
      }),
    });
    // 다른 확장자로 이미 등록된 같은 작업 결과: DB 유니크(content_assets_storage_stem_uq) 위반 → 409
    if (r.status === 409) return no('DUPLICATE');
    if (r.ok) assetId = ((await r.json()) as { asset_id?: unknown } | null)?.asset_id;
  } catch {
    assetId = null;
  }
  // 등록 실패 객체는 미등록 고아(게이트·발행 불가, 정리는 admin)
  if (typeof assetId !== 'string' || !UUID_RE.test(assetId)) return no('REGISTER_FAILED');

  const v = await verifyAsset({ rpc: d.rpc, fetchFn: globalThis.fetch, supabaseUrl: base, serviceKey: d.serviceKey }, assetId, d.userId);
  if (!v.ok) return no(`VERIFY_${v.error}`, assetId);
  if (v.sha256_source !== 'server_verified') return no('VERIFY_MISMATCH', assetId);
  return { ok: true, assetId, sha256: f.sha256, mime: f.mime, size: f.bytes.length, completed: true };
}
