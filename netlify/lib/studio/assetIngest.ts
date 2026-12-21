/**
 * 검증 PNG → 비공개 Storage 불변 경로 → 자산 등록 → 서버 재검증(코어, 진입점은 후속 PR).
 * 같은 토큰에서 resolveUser(verifyAdmin)로 user_id·editor 이상 확인, 업로드·등록은 사용자 토큰(RLS),
 * verify(서비스 키, 주입)에는 그 user_id 만. 바이트 스냅샷 하나로 확인·SHA·업로드, 재사용도 항상 재검증.
 */
import { createHash } from 'node:crypto';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, sniffImageMime, type VerifyResult } from './assetVerify.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IEND_TAIL = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
export const INGEST_ROLES = ['reference', 'final_artwork', 'other'] as const;
const RANK: Record<string, number> = { viewer: 10, editor: 20, admin: 30, owner: 40 };
/** studio_register_asset·studio_object_insertable 의 종료 단계 */
const CLOSED = ['approved', 'rejected', 'cancelled', 'withdrawn'];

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

/** 서명·IHDR·IEND 만 확인(디코딩 검증 아님) */
export function readPngSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 45 || sniffImageMime(b) !== 'image/png') return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(8) !== 13 || String.fromCharCode(b[12], b[13], b[14], b[15]) !== 'IHDR') return null;
  const tail = b.length - IEND_TAIL.length;
  if (!IEND_TAIL.every((v, i) => b[tail + i] === v)) return null;
  const [width, height] = [dv.getUint32(16), dv.getUint32(20)];
  if (width < 1 || height < 1 || width > 8192 || height > 8192) return null;
  return { width, height };
}

export function ingestPath(contentId: string, sha256: string): string {
  const h = createHash('sha256').update(`w2-studio-ingest:v1:${contentId}:${sha256}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${contentId}/${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}.png`;
}

type Existing = { id: string; sha256: string | null; sha256_source: string | null };

export async function ingestVerifiedPng(deps: IngestDeps, input: IngestInput): Promise<IngestResult> {
  const fail = (stage: Stage, error: string, asset_id?: string): IngestResult =>
    ({ ok: false, stage, error, ...(asset_id ? { asset_id } : {}) });

  if (input.nonPatient !== true) return fail('input', 'NON_PATIENT_REQUIRED'); // 비환자 명시 필수
  if (!UUID_RE.test(input.contentId)) return fail('input', 'INVALID_CONTENT_ID');
  if (!(input.bytes instanceof Uint8Array) || input.bytes.length > MAX_ASSET_BYTES) return fail('input', 'TOO_LARGE');
  const bytes = new Uint8Array(input.bytes);
  const role = input.role ?? 'other';
  if (!(INGEST_ROLES as readonly string[]).includes(role)) return fail('input', 'ROLE_NOT_ALLOWED');
  if (!/^[a-z0-9_-]{1,32}$/.test(input.source)) return fail('input', 'INVALID_SOURCE');
  const size = readPngSize(bytes);
  if (!size) return fail('input', 'NOT_PNG');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== input.sha256) return fail('input', 'SHA256_MISMATCH'); // 소문자 hex 정확 일치

  if (!deps.userToken || !deps.anonKey) return fail('auth', 'UNAUTHENTICATED');
  const user = await deps.resolveUser(deps.userToken).catch(() => 'unreachable' as const);
  if (user === 'unreachable') return fail('auth', 'AUTH_UNREACHABLE');
  if (!user || !UUID_RE.test(user.userId) || (RANK[user.role] ?? 0) < RANK.editor) return fail('auth', 'FORBIDDEN');

  const base = deps.supabaseUrl.replace(/\/$/, '');
  const path = ingestPath(input.contentId, sha256);
  const auth = { apikey: deps.anonKey, authorization: `Bearer ${deps.userToken}` };
  const call = (url: string, init: RequestInit): Promise<Response | null> =>
    deps.fetchFn(url, { ...init, signal: AbortSignal.timeout(20000) }).catch(() => null);
  const get = (q: string) => call(`${base}/rest/v1/${q}`, { method: 'GET', headers: { ...auth, accept: 'application/json' } });
  const httpErr = (r: Response) => (r.status === 401 || r.status === 403 ? 'FORBIDDEN' : `HTTP_${r.status}`);

  // 건 단계(RLS), 같은 경로 기존 자산
  const st = await get(`studio_briefs?select=stage&content_id=eq.${input.contentId}`);
  if (!st) return fail('lookup', 'LOOKUP_FAILED');
  if (!st.ok) return fail('lookup', httpErr(st));
  const briefs = (await st.json().catch(() => null)) as { stage?: unknown }[] | null;
  if (!Array.isArray(briefs) || briefs.length !== 1) return fail('lookup', 'CONTENT_NOT_FOUND');
  if (typeof briefs[0].stage !== 'string' || CLOSED.includes(briefs[0].stage)) return fail('lookup', 'CONTENT_CLOSED');

  const lookup = async (): Promise<Existing | null | 'error'> => {
    const r = await get(`content_assets?select=id,sha256,sha256_source&storage_path=eq.${encodeURIComponent(path)}`);
    if (!r || !r.ok) return 'error';
    const rows = (await r.json().catch(() => null)) as Existing[] | null;
    return Array.isArray(rows) && rows.length <= 1 ? rows[0] ?? null : 'error';
  };
  let existing = await lookup();
  if (existing === 'error') return fail('lookup', 'LOOKUP_FAILED');
  let reused = existing !== null;

  if (!existing) {
    // 덮어쓰기 금지, 객체만 있으면 재사용(바이트는 서버 검증이 판정)
    const up = await call(`${base}/storage/v1/object/${STUDIO_BUCKET}/${path}`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-upsert': 'false', 'cache-control': 'no-store' },
      body: new Blob([bytes], { type: 'image/png' }),
    });
    if (!up) return fail('upload', 'STORAGE_UNREACHABLE');
    if (!up.ok) {
      const b = (await up.json().catch(() => null)) as { statusCode?: unknown; error?: unknown } | null;
      if (!(up.status === 409 || String(b?.statusCode) === '409' || b?.error === 'Duplicate')) return fail('upload', httpErr(up));
      reused = true;
    }

    const reg = await call(`${base}/rest/v1/rpc/studio_register_asset`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        p_content_id: input.contentId, p_storage_path: path, p_mime: 'image/png', p_size: bytes.length,
        p_width: size.width, p_height: size.height, p_role: role, p_locked: false, p_sensitivity: 'none',
        p_consent_ref: null, p_sha256: sha256, p_original_name: `ingest-${input.source}-${sha256.slice(0, 12)}.png`,
      }),
    });
    if (!reg) return fail('register', 'REGISTER_UNREACHABLE');
    const b = (await reg.json().catch(() => null)) as { code?: unknown; asset_id?: unknown } | null;
    if (!reg.ok) {
      if (b?.code !== '23505') return fail('register', typeof b?.code === 'string' ? `DB_${b.code}` : httpErr(reg));
      existing = await lookup();
      if (!existing || existing === 'error') return fail('register', 'REGISTER_RACE_LOOKUP_FAILED');
      reused = true;
    } else {
      if (typeof b?.asset_id !== 'string' || !UUID_RE.test(b.asset_id)) return fail('register', 'REGISTER_BAD_RESPONSE');
      existing = { id: b.asset_id, sha256, sha256_source: 'client_declared' };
    }
  }

  if (existing.sha256 !== sha256) return fail('register', 'PATH_SHA_CONFLICT', existing.id);
  if (existing.sha256_source === 'mismatch') return fail('verify', 'SERVER_MISMATCH', existing.id);

  // DB 가 활성 editor·등록 당시 객체 지문 재확인
  const v = await deps.verify(existing.id, user.userId).catch((): VerifyResult => ({ ok: false, error: 'VERIFY_FAILED' }));
  if (!v.ok) return fail('verify', v.error, existing.id);
  if (v.asset_id !== existing.id || v.sha256_source !== 'server_verified') return fail('verify', 'SERVER_MISMATCH', existing.id);
  return { ok: true, asset_id: existing.id, storage_path: path, sha256, ...size, reused };
}
