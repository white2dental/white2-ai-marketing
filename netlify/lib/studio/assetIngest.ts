// 검증 PNG → 비공개 Storage 불변 경로 → 자산 등록 → 서버 재검증(코어, 진입점은 후속 PR). 한 토큰으로 사용자 확인·RLS,
// verify 에는 그 user_id 만. svc_studio_asset_verified 는 건 종료를 안 보므로 검증 뒤 단계 재조회(fail closed).
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, sniffImageMime, type VerifyResult } from './assetVerify.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const INGEST_ROLES = ['reference', 'final_artwork', 'other'] as const;
const WRITERS: readonly unknown[] = ['editor', 'admin', 'owner'];
const SOURCES: readonly unknown[] = ['client_declared', 'server_verified', 'mismatch'];
/** studio_register_asset 의 종료 단계 */
const CLOSED: readonly unknown[] = ['approved', 'rejected', 'cancelled', 'withdrawn'];

export type IngestInput = {
  contentId: string; bytes: Uint8Array; sha256: string; role?: (typeof INGEST_ROLES)[number]; source: string; nonPatient: true;
};
export type IngestDeps = {
  fetchFn: typeof fetch; supabaseUrl: string; anonKey: string; userToken: string;
  resolveUser: (token: string) => Promise<{ userId: string; role: string } | 'unreachable' | null>;
  verify: (assetId: string, userId: string) => Promise<VerifyResult>;
};
type Stage = 'input' | 'auth' | 'lookup' | 'upload' | 'register' | 'verify';
export type IngestResult =
  | { ok: true; asset_id: string; storage_path: string; sha256: string; width: number; height: number; reused: boolean }
  | { ok: false; stage: Stage; error: string; asset_id?: string };

/** 청크·CRC·IHDR·IDAT·IEND 구조 확인(디코딩 아님, crc32 없는 런타임은 거부) */
export function readPngSize(b: Uint8Array): { width: number; height: number } | null {
  const crc32 = (zlib as { crc32?: (d: Uint8Array) => number }).crc32;
  if (!crc32 || sniffImageMime(b) !== 'image/png') return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const [width, height] = b.length >= 24 ? [dv.getUint32(16), dv.getUint32(20)] : [0, 0];
  let off = 8, idat = false;
  while (off + 12 <= b.length) {
    const len = dv.getUint32(off), end = off + 12 + len;
    if (end > b.length || crc32(b.subarray(off + 4, end - 4)) !== dv.getUint32(end - 4)) return null;
    const type = String.fromCharCode(...b.subarray(off + 4, off + 8));
    if ((off === 8) !== (type === 'IHDR') || (type === 'IHDR' && len !== 13)) return null;
    idat ||= type === 'IDAT';
    if (type === 'IEND') return !len && end === b.length && idat && Math.min(width, height) >= 1 && Math.max(width, height) <= 8192 ? { width, height } : null;
    off = end;
  }
  return null;
}

/** 건·SHA 로 정해지는 불변 경로 */
export const ingestPath = (contentId: string, sha256: string) =>
  `${contentId}/${createHash('sha256').update(`w2-studio-ingest:v1:${contentId}:${sha256}`).digest('hex').slice(0, 36)}.png`;

export async function ingestVerifiedPng(deps: IngestDeps, input: IngestInput): Promise<IngestResult> {
  const fail = (stage: Stage, error: string, asset_id?: string): IngestResult => ({ ok: false, stage, error, ...(asset_id && { asset_id }) });
  // 첫 await 전 스냅샷(대기 중 input·deps 변경 무시)
  const { contentId, source, sha256: declared, role = 'other' } = input;
  const { fetchFn, verify, resolveUser, userToken: token, anonKey } = deps;
  const base = String(deps.supabaseUrl).replace(/\/$/, '');
  if (input.nonPatient !== true) return fail('input', 'NON_PATIENT_REQUIRED');
  if (typeof contentId !== 'string' || !UUID_RE.test(contentId)) return fail('input', 'INVALID_CONTENT_ID');
  const bytes = input.bytes instanceof Uint8Array && input.bytes.length <= MAX_ASSET_BYTES ? new Uint8Array(input.bytes) : null;
  if (!bytes) return fail('input', 'TOO_LARGE');
  if (!(INGEST_ROLES as readonly string[]).includes(role)) return fail('input', 'ROLE_NOT_ALLOWED');
  if (typeof source !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(source)) return fail('input', 'INVALID_SOURCE');
  const size = readPngSize(bytes);
  if (!size) return fail('input', 'NOT_PNG');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== declared) return fail('input', 'SHA256_MISMATCH');
  if (!token || !anonKey || typeof token !== 'string') return fail('auth', 'UNAUTHENTICATED');

  const user = await resolveUser(token).catch(() => 'unreachable' as const);
  if (user === 'unreachable') return fail('auth', 'AUTH_UNREACHABLE');
  const userId = user?.userId;
  if (typeof userId !== 'string' || !UUID_RE.test(userId) || !WRITERS.includes(user?.role)) return fail('auth', 'FORBIDDEN');

  const path = ingestPath(contentId, sha256);
  const auth = { apikey: anonKey, authorization: `Bearer ${token}` };
  const call = (url: string, init: RequestInit) => fetchFn(url, { ...init, signal: AbortSignal.timeout(20000) }).catch(() => null);
  const get = (q: string) => call(`${base}/rest/v1/${q}`, { method: 'GET', headers: { ...auth, accept: 'application/json' } });
  const denied = (r: Response) => r.status === 401 || r.status === 403;
  const httpErr = (r: Response) => (denied(r) ? 'FORBIDDEN' : `HTTP_${r.status}`);
  const body = (r: Response) => r.json().catch(() => null) as Promise<Record<string, unknown> | null>;

  const stageError = async (): Promise<string | null> => {
    const r = await get(`studio_briefs?select=stage&content_id=eq.${contentId}`);
    if (!r) return 'LOOKUP_FAILED';
    if (!r.ok) return httpErr(r);
    const rows = await body(r);
    if (!Array.isArray(rows) || rows.length !== 1) return 'CONTENT_NOT_FOUND';
    return typeof rows[0]?.stage === 'string' && !CLOSED.includes(rows[0].stage) ? null : 'CONTENT_CLOSED';
  };
  const early = await stageError();
  if (early) return fail('lookup', early);

  // 기존 행은 UUID·같은 건·필수 필드가 맞을 때만 검증기로
  const lookup = async (): Promise<{ id: string; sha256: unknown; sha256_source: unknown } | null | 'error'> => {
    const r = await get(`content_assets?select=id,content_id,sha256,sha256_source&storage_path=eq.${encodeURIComponent(path)}`);
    const rows = r?.ok ? await body(r) : null;
    if (!Array.isArray(rows) || rows.length > 1) return 'error';
    const x = rows[0];
    if (!x) return null;
    const valid = typeof x.id === 'string' && UUID_RE.test(x.id) && x.content_id === contentId
      && typeof x.sha256 === 'string' && /^[0-9a-f]{64}$/.test(x.sha256) && SOURCES.includes(x.sha256_source);
    return valid ? x : 'error';
  };
  let existing = await lookup();
  if (existing === 'error') return fail('lookup', 'LOOKUP_FAILED');
  let reused = existing !== null;

  if (!existing) {
    // 덮어쓰기 금지, 객체만 있으면 재사용(바이트는 서버 검증 판정)
    const up = await call(`${base}/storage/v1/object/${STUDIO_BUCKET}/${path}`, { method: 'POST', body: new Blob([bytes]),
      headers: { ...auth, 'content-type': 'image/png', 'x-upsert': 'false' } });
    if (!up) return fail('upload', 'STORAGE_UNREACHABLE');
    if (!up.ok) {
      if (denied(up)) return fail('upload', 'FORBIDDEN'); // 본문의 중복 표식보다 먼저
      const b = await body(up);
      if (!(up.status === 409 || (up.status === 400 && b?.statusCode === '409'))) return fail('upload', httpErr(up));
      reused = true;
    }
    const reg = await call(`${base}/rest/v1/rpc/studio_register_asset`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({
        p_content_id: contentId, p_storage_path: path, p_mime: 'image/png', p_size: bytes.length,
        p_width: size.width, p_height: size.height, p_role: role, p_locked: false, p_sensitivity: 'none',
        p_consent_ref: null, p_sha256: sha256, p_original_name: `ingest-${source}-${sha256.slice(0, 12)}.png`,
      }),
    });
    if (!reg) return fail('register', 'REGISTER_UNREACHABLE');
    if (denied(reg)) return fail('register', 'FORBIDDEN');
    const b = await body(reg);
    if (reg.ok) {
      if (typeof b?.asset_id !== 'string' || !UUID_RE.test(b.asset_id)) return fail('register', 'REGISTER_BAD_RESPONSE');
      existing = { id: b.asset_id, sha256, sha256_source: 'client_declared' };
    } else {
      if (b?.code !== '23505') return fail('register', typeof b?.code === 'string' ? `DB_${b.code}` : httpErr(reg));
      existing = await lookup();
      if (!existing || existing === 'error') return fail('register', 'REGISTER_RACE_LOOKUP_FAILED');
      reused = true;
    }
  }

  const id = existing.id;
  if (existing.sha256 !== sha256) return fail('register', 'PATH_SHA_CONFLICT', id);
  if (existing.sha256_source === 'mismatch') return fail('verify', 'SERVER_MISMATCH', id);
  // DB 가 활성 editor·등록 당시 객체 지문 재확인
  const v = await verify(id, userId).catch((): VerifyResult => ({ ok: false, error: 'VERIFY_FAILED' }));
  if (!v.ok) return fail('verify', v.error, id);
  if (v.asset_id !== id || v.sha256_source !== 'server_verified') return fail('verify', 'SERVER_MISMATCH', id);
  const finalErr = await stageError(); // 재사용 중 종료·조회 실패 → 성공 아님
  if (finalErr) return fail('verify', finalErr, id);
  return { ok: true, asset_id: id, storage_path: path, sha256, ...size, reused };
}
