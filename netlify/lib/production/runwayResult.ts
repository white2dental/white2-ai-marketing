/**
 * Runway 이미지 결과 안전 수신 → Content Studio 비공개 저장·서버 검증(서버 전용). 입력은 승인된 작업의 RunwayTask 뿐(사용자 URL 없음).
 * 다운로드: HTTPS·허용 호스트 정확 일치(비면 전부 차단)·IP/사용자정보/포트 금지·DNS 사설망·리다이렉트 거부·15MB·전체 deadline·MIME·SHA-256.
 * 저장: 사용자 토큰 업로드(upsert 금지, <content>/<task>.<ext>) → studio_register_asset → verifyAsset. server_verified 만 완료.
 * URL·키 미기록. 남은 위험: DNS 확인~연결 사이 재바인딩(연결 IP 고정 미구현).
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, sniffImageMime, verifyAsset } from '../studio/assetVerify.ts';
import type { Rpc } from '../worker/engine.ts';
import type { RunwayTask } from './runway.ts';
import { RUNWAY_RESULT_HOSTS } from './runway-result-hosts.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
type ImageMime = keyof typeof EXT;
export type Fail = { ok: false; code: string; assetId?: string; completed: false };
const no = (code: string, assetId?: string): Fail => ({ ok: false, code, completed: false, ...(assetId ? { assetId } : {}) });

/** 사설·예약·루프백·링크로컬·멀티캐스트 주소면 true(판별 불가도 true = 닫힘) */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    return v === '::' || v === '::1' || /^(f[c-f]|::ffff:|64:ff9b:|2001:db8:)/.test(v);
  }
  return true;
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

export type Fetched = { ok: true; bytes: Uint8Array<ArrayBuffer>; mime: ImageMime; sha256: string };

/** 결과 1건 다운로드(전송 1회). DNS·헤더·본문 전체가 하나의 deadline */
export async function fetchResult(raw: unknown, deadlineMs = 30_000): Promise<Fetched | Fail> {
  const c = checkResultUrl(raw);
  if (!c.ok) return c;
  const ms = Math.min(Math.max(deadlineMs, 1), 60_000);
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Fail>((res) => {
    timer = setTimeout(() => (ctrl.abort(), res(no('DEADLINE'))), ms);
  });
  const run = async (): Promise<Fetched | Fail> => {
    let addrs: { address: string }[];
    try {
      addrs = await lookup(c.url.hostname, { all: true });
    } catch {
      return no('DNS_FAILED');
    }
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) return no('PRIVATE_NETWORK');
    let res: Response;
    try {
      res = await globalThis.fetch(c.url.href, { method: 'GET', redirect: 'manual', signal: ctrl.signal, headers: { accept: Object.keys(EXT).join(',') } });
    } catch {
      return no(ctrl.signal.aborted ? 'DEADLINE' : 'NETWORK_ERROR');
    }
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return no('REDIRECT_BLOCKED');
    if (!res.ok) return no(`RESULT_HTTP_${res.status}`);
    const declared = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!Object.hasOwn(EXT, declared)) return no('MIME_NOT_ALLOWED');
    if (Number(res.headers.get('content-length') ?? 0) > MAX_ASSET_BYTES) return no('TOO_LARGE');
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body?.getReader();
    if (!reader) return no('EMPTY');
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_ASSET_BYTES) {
          void reader.cancel().catch(() => undefined);
          return no('TOO_LARGE');
        }
        chunks.push(value);
      }
    } catch {
      return no(ctrl.signal.aborted ? 'DEADLINE' : 'NETWORK_ERROR');
    }
    if (!total) return no('EMPTY');
    const bytes = new Uint8Array(total);
    chunks.reduce((off, ch) => (bytes.set(ch, off), off + ch.length), 0);
    if (sniffImageMime(bytes) !== declared) return no('MIME_MISMATCH');
    return { ok: true, bytes, mime: declared as ImageMime, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** userToken: 요청 관리자(editor+) 토큰 — 업로드·등록 권한·RLS 재사용. rpc·serviceKey: verifyAsset 전용 */
export interface StoreDeps { supabaseUrl: string; anonKey: string; userToken: string; userId: string; rpc: Rpc; serviceKey: string }
export interface IngestTarget { contentId: string; approvedTaskId: string }
export type IngestOk = { ok: true; assetId: string; sha256: string; mime: ImageMime; size: number; completed: true };

/** 승인된 작업의 성공 결과 1건을 수신·저장·서버 검증. completed 는 server_verified 일 때만 true */
export async function ingestRunwayResult(d: StoreDeps, t: IngestTarget, task: RunwayTask, deadlineMs?: number): Promise<IngestOk | Fail> {
  const taskId = String(task?.taskId ?? '').toLowerCase();
  if (!UUID_RE.test(t.contentId) || !UUID_RE.test(t.approvedTaskId) || taskId !== t.approvedTaskId) return no('NOT_APPROVED_TASK');
  if (task.state !== 'succeeded') return no('NOT_SUCCEEDED');
  if (task.outputs.length !== 1) return no('OUTPUT_COUNT');
  const f = await fetchResult(task.outputs[0], deadlineMs);
  if (!f.ok) return f;

  const base = d.supabaseUrl.replace(/\/$/, '');
  const ext = EXT[f.mime];
  const path = `${t.contentId}/${taskId}.${ext}`;
  const user = { apikey: d.anonKey, authorization: `Bearer ${d.userToken}` };
  let up: Response;
  try {
    up = await globalThis.fetch(`${base}/storage/v1/object/${STUDIO_BUCKET}/${path}`, {
      method: 'POST', headers: { ...user, 'content-type': f.mime, 'x-upsert': 'false' }, body: f.bytes, signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return no('STORAGE_UNREACHABLE');
  }
  // 같은 작업 결과 존재(409 또는 400 Duplicate) → 덮어쓰지 않음
  if (up.status === 409 || (up.status === 400 && /duplicate|already exists/i.test(await up.text().catch(() => '')))) return no('DUPLICATE');
  if (up.status === 401 || up.status === 403) return no('STORAGE_FORBIDDEN');
  if (!up.ok) return no(`STORAGE_HTTP_${up.status}`);

  let assetId: unknown;
  try {
    const r = await globalThis.fetch(`${base}/rest/v1/rpc/studio_register_asset`, {
      method: 'POST', headers: { ...user, 'content-type': 'application/json' }, signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        p_content_id: t.contentId, p_storage_path: path, p_mime: f.mime, p_size: f.bytes.length, p_width: null, p_height: null,
        p_role: 'other', p_locked: false, p_sensitivity: 'none', p_consent_ref: null, p_sha256: f.sha256, p_original_name: `runway-${taskId}.${ext}`,
      }),
    });
    assetId = r.ok ? ((await r.json()) as { asset_id?: unknown } | null)?.asset_id : null;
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
