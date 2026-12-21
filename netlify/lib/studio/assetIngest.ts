// PNG → 비공개 Storage 불변 경로 → 등록 → 서버 재검증(사용자 토큰·RLS). 종료 보장: 쓰기 전·검증 직후 단계 조회뿐
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, sniffImageMime, type VerifyResult } from './assetVerify.ts';

const isId = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
const L = (...a: string[]): readonly unknown[] => a;
const WRITERS = L('editor', 'admin', 'owner'), SOURCES = L('client_declared', 'server_verified', 'mismatch');
// stage check·register 종료 목록(20261211000100_content_studio.sql 87-89·1097)
const OPEN = L('brief', 'plan', 'copy_concept', 'production', 'review', 'revision'), CLOSED = L('approved', 'rejected', 'cancelled', 'withdrawn');

export type IngestInput = { contentId: string; bytes: Uint8Array; sha256: string; role?: 'reference' | 'final_artwork' | 'other'; nonPatient: true };
export type IngestDeps = { fetchFn: typeof fetch; supabaseUrl: string; anonKey: string; userToken: string;
  resolveUser: (token: string) => Promise<{ userId: string; role: string } | 'unreachable' | null>;
  verify: (assetId: string, userId: string) => Promise<VerifyResult> };
export type IngestResult = { ok: true; asset_id: string; storage_path: string; sha256: string; width: number; height: number; reused: boolean }
  | { ok: false; stage: string; error: string };
type Row = Record<string, unknown>;

/** 청크·CRC·IHDR·IDAT·IEND 구조만 확인(디코딩 아님) */
export function readPngSize(b: Uint8Array): { width: number; height: number } | null {
  const crc32 = (zlib as { crc32?: (d: Uint8Array) => number }).crc32;
  if (!crc32 || sniffImageMime(b) !== 'image/png' || b.length < 24) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), width = dv.getUint32(16), height = dv.getUint32(20);
  for (let off = 8, idat = false; off + 12 <= b.length;) {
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

export const ingestPath = (contentId: string, sha256: string) =>
  `${contentId}/${createHash('sha256').update(`w2-studio-ingest:v1:${contentId}:${sha256}`).digest('hex').slice(0, 36)}.png`;

export async function ingestVerifiedPng(deps: IngestDeps, input: IngestInput): Promise<IngestResult> {
  const fail = (stage: string, error: string): IngestResult => ({ ok: false, stage, error });
  // 첫 await 전 스냅샷(대기 중 input·deps 변경 무시)
  const { contentId, sha256: declared, role = 'other' } = input, { fetchFn, verify, userToken: token, anonKey, supabaseUrl: base } = deps;
  const bytes = input.bytes instanceof Uint8Array && input.bytes.length <= MAX_ASSET_BYTES ? new Uint8Array(input.bytes) : null;
  const size = bytes && readPngSize(bytes), sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : '';
  const bad = input.nonPatient !== true ? 'NON_PATIENT_REQUIRED' : !isId(contentId) || !bytes ? 'INVALID_INPUT'
    : !['other', 'reference', 'final_artwork'].includes(role) ? 'ROLE_NOT_ALLOWED' : !size ? 'NOT_PNG' : sha256 !== declared && 'SHA256_MISMATCH';
  if (bad || !bytes || !size) return fail('input', bad || 'NOT_PNG');

  const user = await deps.resolveUser(token).catch(() => 'unreachable' as const);
  if (user === 'unreachable') return fail('auth', 'AUTH_UNREACHABLE');
  const userId = user?.userId;
  if (!isId(userId) || !WRITERS.includes(user?.role)) return fail('auth', 'FORBIDDEN');

  const path = ingestPath(contentId, sha256), auth = { apikey: anonKey, authorization: `Bearer ${token}` };
  const call = (p: string, init: RequestInit = { headers: auth }) => fetchFn(base + p, { ...init, signal: AbortSignal.timeout(20000) }).catch(() => null);
  const denied = (r: Response) => r.status === 401 || r.status === 403;
  const httpErr = (r: Response) => (denied(r) ? 'FORBIDDEN' : `HTTP_${r.status}`);
  const body = (r: Response) => r.json().catch(() => null) as Promise<Row | null>;
  // 그 외([null] 등)는 'bad' → 쓰기 차단
  const one = async (r: Response | null): Promise<Row | null | 'bad'> => {
    const x: unknown = r?.ok ? await body(r) : 0;
    return !Array.isArray(x) ? 'bad' : !x.length ? null : x.length === 1 && x[0] && typeof x[0] === 'object' ? x[0] : 'bad';
  };
  const stageError = async () => {
    const r = await call(`/rest/v1/studio_briefs?select=stage&content_id=eq.${contentId}`);
    if (!r?.ok) return r ? httpErr(r) : 'LOOKUP_FAILED';
    const x = await one(r), stage = x !== 'bad' && x?.stage;
    return x === null ? 'CONTENT_NOT_FOUND' : typeof stage !== 'string' ? 'STAGE_ROW_INVALID'
      : OPEN.includes(stage) ? null : CLOSED.includes(stage) ? 'CONTENT_CLOSED' : 'STAGE_NOT_ALLOWED';
  };
  const early = await stageError();
  if (early) return fail('lookup', early);

  const lookup = async (): Promise<Row & { id: string } | null | 'bad'> => {
    const x = await one(await call(`/rest/v1/content_assets?select=id,content_id,sha256,sha256_source&storage_path=eq.${encodeURIComponent(path)}`));
    return !x || x === 'bad' ? x : isId(x.id) && x.content_id === contentId && /^[0-9a-f]{64}$/.test(String(x.sha256))
      && SOURCES.includes(x.sha256_source) ? x as Row & { id: string } : 'bad';
  };
  let ex = await lookup();
  if (ex === 'bad') return fail('lookup', 'LOOKUP_FAILED');
  let reused = ex !== null;

  if (!ex) {
    // 덮어쓰기 금지, 객체만 있으면 재사용(바이트는 서버 검증이 판정)
    const up = await call(`/storage/v1/object/${STUDIO_BUCKET}/${path}`, { method: 'POST', body: new Blob([bytes]),
      headers: { ...auth, 'content-type': 'image/png', 'x-upsert': 'false' } });
    if (!up) return fail('upload', 'STORAGE_UNREACHABLE');
    if (denied(up)) return fail('upload', 'FORBIDDEN'); // 중복 표식보다 먼저
    if (!up.ok && !(up.status === 409 || (up.status === 400 && (await body(up))?.statusCode === '409'))) return fail('upload', httpErr(up));
    reused ||= !up.ok;
    const reg = await call('/rest/v1/rpc/studio_register_asset', {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({
        p_content_id: contentId, p_storage_path: path, p_mime: 'image/png', p_size: bytes.length,
        p_width: size.width, p_height: size.height, p_role: role, p_sensitivity: 'none', p_sha256: sha256,
      }),
    });
    const b = reg && await body(reg), code = !reg ? 'REGISTER_UNREACHABLE' : !reg.ok && !denied(reg) && typeof b?.code === 'string' ? `DB_${b.code}` : null;
    if (!reg?.ok || !isId(b?.asset_id)) return fail('register', code ?? (reg?.ok ? 'REGISTER_BAD_RESPONSE' : httpErr(reg!)));
    ex = { id: b.asset_id, sha256, sha256_source: 'client_declared' };
  }

  if (ex.sha256 !== sha256) return fail('register', 'PATH_SHA_CONFLICT');
  if (ex.sha256_source === 'mismatch') return fail('verify', 'SERVER_MISMATCH');
  const v = await verify(ex.id, userId).catch((): VerifyResult => ({ ok: false, error: 'VERIFY_FAILED' }));
  if (!v.ok) return fail('verify', v.error);
  if (v.asset_id !== ex.id || v.sha256_source !== 'server_verified') return fail('verify', 'SERVER_MISMATCH');
  const late = await stageError();
  return late ? fail('verify', late) : { ok: true, asset_id: ex.id, storage_path: path, sha256, ...size, reused };
}
