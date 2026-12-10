/**
 * Content Studio 자산 서버 검증 — 브라우저가 신고한 SHA-256·MIME 을 서버가 실제 바이트로 다시 계산한다.
 *
 * 흐름(서비스 키는 서버에만): svc_studio_asset_target(저장 경로·등록 지문) → 저장소에서 원본 내려받기
 *   (최대 15MB, ETag 필수, 크기 일치) → SHA-256·매직 바이트 MIME 계산 → svc_studio_asset_verified 에 기록.
 * DB 는 저장 객체가 등록 당시와 같은지(객체 id·eTag·크기) 다시 확인하고, 해시·MIME 이 신고값과 같을 때만
 * server_verified, 다르면 mismatch 로 남긴다. 승인 게이트·발행 판정은 server_verified 자산만 통과시킨다.
 *
 * 이 모듈은 환경변수를 읽지 않는다(설정은 호출자가 주입). 외부 AI·유료 API 호출 없음.
 */
import { createHash } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';

export const MAX_ASSET_BYTES = 15 * 1024 * 1024;
export const STUDIO_BUCKET = 'content-studio';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PATH_RE = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(png|jpg|jpeg|webp)$/;

/** 파일 앞부분(매직 바이트)으로 판별한 실제 형식. 허용 형식이 아니면 null */
export function sniffImageMime(b: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return 'image/png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

export type VerifyDeps = {
  rpc: Rpc;
  fetchFn: typeof fetch;
  supabaseUrl: string;
  serviceKey: string;
};

export type VerifyTarget = {
  asset_id: string;
  storage_path: string;
  storage_object_id: string | null;
  storage_etag: string | null;
  file_size: number;
  mime_type: string;
};

export type VerifyResult =
  | { ok: true; asset_id: string; sha256_source: 'server_verified' | 'mismatch'; detected_mime: string | null }
  | { ok: false; error: string };

/** 크기 상한을 지키며 본문을 읽는다(상한 초과 시 즉시 중단) */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.length > max ? null : buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

export async function verifyAsset(deps: VerifyDeps, assetId: string, userId: string): Promise<VerifyResult> {
  if (!UUID_RE.test(assetId) || !UUID_RE.test(userId)) return { ok: false, error: 'INVALID_INPUT' };
  let t: VerifyTarget;
  try {
    t = await deps.rpc.call<VerifyTarget>('svc_studio_asset_target', { p_asset_id: assetId }, { timeoutMs: 8000 });
  } catch {
    return { ok: false, error: 'ASSET_NOT_FOUND' };
  }
  if (!PATH_RE.test(t.storage_path) || !t.storage_object_id || !t.storage_etag) return { ok: false, error: 'NO_FINGERPRINT' };
  if (!(t.file_size > 0 && t.file_size <= MAX_ASSET_BYTES)) return { ok: false, error: 'SIZE_INVALID' };

  const headers: Record<string, string> = { apikey: deps.serviceKey };
  if (deps.serviceKey.startsWith('eyJ')) headers.authorization = `Bearer ${deps.serviceKey}`;
  const url = `${deps.supabaseUrl.replace(/\/$/, '')}/storage/v1/object/authenticated/${STUDIO_BUCKET}/${t.storage_path}`;
  let res: Response;
  try {
    res = await deps.fetchFn(url, { method: 'GET', headers, signal: AbortSignal.timeout(20000) });
  } catch {
    return { ok: false, error: 'STORAGE_UNREACHABLE' };
  }
  if (res.status === 404) return { ok: false, error: 'OBJECT_MISSING' };
  if (!res.ok) return { ok: false, error: `STORAGE_HTTP_${res.status}` };
  // 내려받은 객체가 등록 당시 객체인지: ETag 가 없거나 다르면 검증하지 않는다(실패 시 닫힘)
  const etag = res.headers.get('etag');
  if (!etag) return { ok: false, error: 'ETAG_UNAVAILABLE' };
  if (etag !== t.storage_etag) return { ok: false, error: 'OBJECT_CHANGED' };
  const declaredLen = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_ASSET_BYTES) return { ok: false, error: 'TOO_LARGE' };

  const bytes = await readCapped(res, MAX_ASSET_BYTES);
  if (!bytes) return { ok: false, error: 'TOO_LARGE' };
  if (bytes.length !== t.file_size) return { ok: false, error: 'SIZE_MISMATCH' };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const detected = sniffImageMime(bytes);

  try {
    const r = await deps.rpc.call<{ asset_id: string; sha256_source: 'server_verified' | 'mismatch' }>(
      'svc_studio_asset_verified',
      {
        p_asset_id: assetId, p_user: userId, p_object_id: t.storage_object_id, p_etag: etag,
        p_size: bytes.length, p_sha256: sha256, p_detected_mime: detected ?? 'unknown',
      },
      { timeoutMs: 8000 },
    );
    return { ok: true, asset_id: r.asset_id, sha256_source: r.sha256_source, detected_mime: detected };
  } catch {
    return { ok: false, error: 'RECORD_FAILED' };
  }
}
