// 검증 PNG → 비공개 Storage 불변 경로 → 자산 등록 → 서버 재검증(코어). 한 토큰으로 사용자 확인·RLS, verify 엔 그 user_id 만.
// 종료 보장 범위: 쓰기 전·검증 직후 단계 조회 두 시점뿐(그 뒤 종료는 호출자가 재확인)
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, sniffImageMime, type VerifyResult } from './assetVerify.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const INGEST_ROLES = ['reference', 'final_artwork', 'other'] as const;
const L = (...a: string[]): readonly unknown[] => a;
const WRITERS = L('editor', 'admin', 'owner'), SOURCES = L('client_declared', 'server_verified', 'mismatch');
/** studio_register_asset 이 받는 DB 단계만 통과, 모르는 값 차단 */
const OPEN = L('brief', 'plan', 'copy_concept', 'production', 'review', 'revision'), CLOSED = L('approved', 'rejected', 'cancelled', 'withdrawn');

export type IngestInput = { contentId: string; bytes: Uint8Array; sha256: string; role?: (typeof INGEST_ROLES)[number]; source: string; nonPatient: true };
export type IngestDeps = { fetchFn: typeof fetch; supabaseUrl: string; anonKey: string; userToken: string;
  resolveUser: (token: string) => Promise<{ userId: string; role: string } | 'unreachable' | null>;
  verify: (assetId: string, userId: string) => Promise<VerifyResult> };
type Stage = 'input' | 'auth' | 'lookup' | 'upload' | 'register' | 'verify';
export type IngestResult = | { ok: true; asset_id: string; storage_path: string; sha256: string; width: number; height: number; reused: boolean }
  | { ok: false; stage: Stage; error: string; asset_id?: string };
type Row = Record<string, unknown>;

/** 청크·CRC·IHDR·IDAT·IEND 구조만 확인(디코딩 아님, crc32 없으면 거부) */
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
  const bytes = input.bytes instanceof Uint8Array && input.bytes.length <= MAX_ASSET_BYTES ? new Uint8Array(input.bytes) : null;
  const size = bytes && readPngSize(bytes), sha256 = bytes ? createHash('sha256').update(bytes).digest('hex') : '';
  const bad = input.nonPatient !== true ? 'NON_PATIENT_REQUIRED' : typeof contentId !== 'string' || !UUID.test(contentId) ? 'INVALID_CONTENT_ID'
    : !bytes ? 'TOO_LARGE' : !(INGEST_ROLES as readonly string[]).includes(role) ? 'ROLE_NOT_ALLOWED'
    : typeof source !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(source) ? 'INVALID_SOURCE' : !size ? 'NOT_PNG' : sha256 !== declared && 'SHA256_MISMATCH';
  if (bad || !bytes || !size) return fail('input', bad || 'NOT_PNG');
  if (!token || !anonKey || typeof token !== 'string') return fail('auth', 'UNAUTHENTICATED');

  const user = await resolveUser(token).catch(() => 'unreachable' as const);
  if (user === 'unreachable') return fail('auth', 'AUTH_UNREACHABLE');
  const userId = user?.userId;
  if (typeof userId !== 'string' || !UUID.test(userId) || !WRITERS.includes(user?.role)) return fail('auth', 'FORBIDDEN');

  const path = ingestPath(contentId, sha256);
  const auth = { apikey: anonKey, authorization: `Bearer ${token}` };
  const call = (url: string, init: RequestInit) => fetchFn(url, { ...init, signal: AbortSignal.timeout(20000) }).catch(() => null);
  const get = (q: string) => call(`${base}/rest/v1/${q}`, { method: 'GET', headers: { ...auth, accept: 'application/json' } });
  const denied = (r: Response) => r.status === 401 || r.status === 403;
  const httpErr = (r: Response) => (denied(r) ? 'FORBIDDEN' : `HTTP_${r.status}`);
  const body = (r: Response) => r.json().catch(() => null) as Promise<Row | null>;
  // 빈 배열 → 없음(null), 객체 1행 → 행, [null]·여러 행·비배열 → 'bad'(없음과 구분, 쓰기 차단)
  const one = (rows: unknown): Row | null | 'bad' => !Array.isArray(rows) ? 'bad' : !rows.length ? null
    : rows.length === 1 && rows[0] && typeof rows[0] === 'object' && !Array.isArray(rows[0]) ? rows[0] : 'bad';

  const stageError = async (): Promise<string | null> => {
    const r = await get(`studio_briefs?select=stage&content_id=eq.${contentId}`);
    if (!r?.ok) return r ? httpErr(r) : 'LOOKUP_FAILED';
    const x = one(await body(r)), stage = x && x !== 'bad' ? x.stage : null;
    if (x === null) return 'CONTENT_NOT_FOUND';
    if (typeof stage !== 'string') return 'STAGE_ROW_INVALID';
    return OPEN.includes(stage) ? null : CLOSED.includes(stage) ? 'CONTENT_CLOSED' : 'STAGE_NOT_ALLOWED';
  };
  const early = await stageError();
  if (early) return fail('lookup', early);

  // 기존 행은 UUID·같은 건·필수 필드가 맞을 때만 검증기로
  const lookup = async (): Promise<Row & { id: string } | null | 'bad'> => {
    const r = await get(`content_assets?select=id,content_id,sha256,sha256_source&storage_path=eq.${encodeURIComponent(path)}`);
    const x = one(r?.ok ? await body(r) : 'x');
    if (!x || x === 'bad') return x;
    return typeof x.id === 'string' && UUID.test(x.id) && x.content_id === contentId && typeof x.sha256 === 'string'
      && /^[0-9a-f]{64}$/.test(x.sha256) && SOURCES.includes(x.sha256_source) ? { ...x, id: x.id } : 'bad';
  };
  let existing = await lookup();
  if (existing === 'bad') return fail('lookup', 'LOOKUP_FAILED');
  let reused = existing !== null;

  if (!existing) {
    // 덮어쓰기 금지, 객체만 있으면 재사용(바이트는 서버 검증 판정)
    const up = await call(`${base}/storage/v1/object/${STUDIO_BUCKET}/${path}`, { method: 'POST', body: new Blob([bytes]),
      headers: { ...auth, 'content-type': 'image/png', 'x-upsert': 'false' } });
    if (!up) return fail('upload', 'STORAGE_UNREACHABLE');
    if (denied(up)) return fail('upload', 'FORBIDDEN'); // 본문의 중복 표식보다 먼저
    if (!up.ok && !(up.status === 409 || (up.status === 400 && (await body(up))?.statusCode === '409'))) return fail('upload', httpErr(up));
    reused ||= !up.ok;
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
      if (typeof b?.asset_id !== 'string' || !UUID.test(b.asset_id)) return fail('register', 'REGISTER_BAD_RESPONSE');
      existing = { id: b.asset_id, sha256, sha256_source: 'client_declared' };
    } else if (b?.code !== '23505') return fail('register', typeof b?.code === 'string' ? `DB_${b.code}` : httpErr(reg));
    else if (!(existing = await lookup()) || existing === 'bad') return fail('register', 'REGISTER_RACE_LOOKUP_FAILED');
    else reused = true;
  }

  const id = existing.id;
  if (existing.sha256 !== sha256) return fail('register', 'PATH_SHA_CONFLICT', id);
  if (existing.sha256_source === 'mismatch') return fail('verify', 'SERVER_MISMATCH', id);
  // DB 가 활성 editor·등록 당시 객체 지문 재확인
  const v = await verify(id, userId).catch((): VerifyResult => ({ ok: false, error: 'VERIFY_FAILED' }));
  if (!v.ok) return fail('verify', v.error, id);
  if (v.asset_id !== id || v.sha256_source !== 'server_verified') return fail('verify', 'SERVER_MISMATCH', id);
  const late = await stageError(); // 재사용 중 종료·조회 실패 → 성공 아님
  if (late) return fail('verify', late, id);
  return { ok: true, asset_id: id, storage_path: path, sha256, ...size, reused };
}
