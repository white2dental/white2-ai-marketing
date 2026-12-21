/**
 * 검증 PNG 바이트 → Storage 새 불변 경로 → 자산 등록 → 서버 SHA 확인. 입력 계약은 downloader 와 분리, 바이트 재검사.
 * 업로드·등록은 사용자 토큰(기존 Storage 정책·RLS), 검증은 주입된 verifyAsset(서비스 키는 이 모듈에 없음).
 * 경로는 content_id+SHA 결정적(재시도·중복 재사용, 덮어쓰기 없음). server_verified 가 아니면 실패 → 발행 차단.
 * 바이트는 시작 시 복사한 스냅샷 하나로 PNG 구조 확인·SHA·업로드를 모두 수행(호출 중 원본 변경 무시).
 * 재사용(기존 행)도 건 단계(진행 중)를 사용자 토큰으로 다시 확인하고 verify 를 항상 다시 실행한다:
 *   DB(svc_studio_asset_verified)가 활성 editor 이상·등록 당시 객체 지문을 재확인. 건 소유자 개념은 기존 정책에 없음
 *   (editor 이상 공동 작업, studio_register_asset·Storage insert 정책과 같은 기준).
 */
import { createHash } from 'node:crypto';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, type VerifyResult } from './assetVerify.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IEND_TAIL = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
/** 인물·임상·로고 역할 제외 */
export const INGEST_ROLES = ['reference', 'final_artwork', 'other'] as const;
export const MAX_DIMENSION = 8192;

/** 내려받기와 분리된 입력 계약 */
export type IngestInput = {
  contentId: string;
  bytes: Uint8Array;
  sha256: string;
  role?: (typeof INGEST_ROLES)[number];
  /** 출처 코드(fixture·mock·공급사), 파일명에만 */
  source: string;
  /** 비환자·비식별 명시(필수) */
  nonPatient: true;
};

export type IngestDeps = {
  fetchFn: typeof fetch;
  supabaseUrl: string;
  anonKey: string;
  /** 요청 사용자 토큰(RLS 적용) */
  userToken: string;
  verify: (assetId: string) => Promise<VerifyResult>;
  timeoutMs?: number;
};

export type IngestStage = 'input' | 'lookup' | 'upload' | 'register' | 'verify';
export type IngestResult =
  | { ok: true; asset_id: string; storage_path: string; sha256: string; width: number; height: number; reused: boolean }
  | { ok: false; stage: IngestStage; error: string; asset_id?: string };

/** PNG 구조 일부(서명·첫 IHDR·끝 IEND)만 확인해 크기 반환, 아니면 null. 디코딩·CRC·중간 청크는 검사하지 않음(완전한 PNG 검증 아님) */
export function readPngSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 8 + 25 + 12) return null;
  if (!PNG_SIG.every((v, i) => b[i] === v)) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(8) !== 13 || String.fromCharCode(b[12], b[13], b[14], b[15]) !== 'IHDR') return null;
  const tail = b.length - IEND_TAIL.length;
  if (!IEND_TAIL.every((v, i) => b[tail + i] === v)) return null;
  const width = dv.getUint32(16);
  const height = dv.getUint32(20);
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) return null;
  return { width, height };
}

/** content_id+SHA-256 결정적 경로 */
export function ingestPath(contentId: string, sha256: string): string {
  const h = createHash('sha256').update(`w2-studio-ingest:v1:${contentId}:${sha256}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${contentId}/${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}.png`;
}

type Existing = { id: string; sha256: string | null; sha256_source: string | null };
/** 등록·업로드가 허용되지 않는 단계(studio_register_asset·studio_object_insertable 과 동일) */
const CLOSED = ['approved', 'rejected', 'cancelled', 'withdrawn'];

export async function ingestVerifiedPng(deps: IngestDeps, input: IngestInput): Promise<IngestResult> {
  const fail = (stage: IngestStage, error: string, asset_id?: string): IngestResult =>
    ({ ok: false, stage, error, ...(asset_id ? { asset_id } : {}) });

  // 1) 입력 재검사
  if (input.nonPatient !== true) return fail('input', 'NON_PATIENT_REQUIRED');
  if (!UUID_RE.test(input.contentId)) return fail('input', 'INVALID_CONTENT_ID');
  if (!(input.bytes instanceof Uint8Array) || input.bytes.length === 0) return fail('input', 'EMPTY');
  if (input.bytes.length > MAX_ASSET_BYTES) return fail('input', 'TOO_LARGE');
  const bytes = new Uint8Array(input.bytes); // 복사(Buffer.slice 는 뷰라서 사용 안 함)
  if (!SHA_RE.test(input.sha256)) return fail('input', 'INVALID_SHA256');
  const role = input.role ?? 'other';
  if (!(INGEST_ROLES as readonly string[]).includes(role)) return fail('input', 'ROLE_NOT_ALLOWED');
  if (!/^[a-z0-9_-]{1,32}$/.test(input.source)) return fail('input', 'INVALID_SOURCE');
  const size = readPngSize(bytes);
  if (!size) return fail('input', 'NOT_PNG');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== input.sha256) return fail('input', 'SHA256_MISMATCH');
  if (!deps.userToken || !deps.anonKey) return fail('input', 'UNAUTHENTICATED');

  const base = deps.supabaseUrl.replace(/\/$/, '');
  const path = ingestPath(input.contentId, sha256);
  const auth = { apikey: deps.anonKey, authorization: `Bearer ${deps.userToken}` };
  const timeout = () => AbortSignal.timeout(deps.timeoutMs ?? 20000);
  const call = async (url: string, init: RequestInit): Promise<Response | null> => {
    try {
      return await deps.fetchFn(url, { ...init, signal: timeout() });
    } catch {
      return null;
    }
  };
  const httpErr = (r: Response) => (r.status === 401 || r.status === 403 ? 'FORBIDDEN' : `HTTP_${r.status}`);

  // 2) 건 단계(사용자 RLS: 조회 불가·없음 → 실패), 같은 경로 기존 자산(재시도·중복)
  const st = await call(`${base}/rest/v1/studio_briefs?select=stage&content_id=eq.${input.contentId}`,
    { method: 'GET', headers: { ...auth, accept: 'application/json' } });
  if (!st) return fail('lookup', 'LOOKUP_FAILED');
  if (!st.ok) return fail('lookup', httpErr(st));
  const briefs = (await st.json().catch(() => null)) as { stage?: unknown }[] | null;
  if (!Array.isArray(briefs) || briefs.length !== 1) return fail('lookup', 'CONTENT_NOT_FOUND');
  if (typeof briefs[0].stage !== 'string' || CLOSED.includes(briefs[0].stage)) return fail('lookup', 'CONTENT_CLOSED');

  const lookup = async (): Promise<Existing | null | 'error'> => {
    const r = await call(`${base}/rest/v1/content_assets?select=id,sha256,sha256_source`
      + `&content_id=eq.${input.contentId}&storage_path=eq.${encodeURIComponent(path)}`,
      { method: 'GET', headers: { ...auth, accept: 'application/json' } });
    if (!r || !r.ok) return 'error';
    const rows = (await r.json().catch(() => null)) as Existing[] | null;
    return Array.isArray(rows) ? rows[0] ?? null : 'error';
  };
  let existing = await lookup();
  if (existing === 'error') return fail('lookup', 'LOOKUP_FAILED');
  let reused = false;

  if (!existing) {
    // 3) 업로드(덮어쓰기 금지). 객체가 이미 있으면 재사용, 바이트는 서버 검증이 판정
    const up = await call(`${base}/storage/v1/object/${STUDIO_BUCKET}/${path}`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-upsert': 'false', 'cache-control': 'no-store' },
      body: new Blob([bytes], { type: 'image/png' }),
    });
    if (!up) return fail('upload', 'STORAGE_UNREACHABLE');
    if (!up.ok) {
      const b = (await up.json().catch(() => null)) as { statusCode?: string | number; error?: string } | null;
      const dup = up.status === 409 || String(b?.statusCode) === '409' || b?.error === 'Duplicate';
      if (!dup) return fail('upload', httpErr(up));
      reused = true;
    }

    // 4) 기존 등록 RPC — 건 상태·경로·저장소 메타 대조는 DB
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
    if (!reg.ok) {
      const b = (await reg.json().catch(() => null)) as { code?: string } | null;
      if (b?.code !== '23505') return fail('register', b?.code ? `DB_${b.code}` : httpErr(reg));
      // 동시 등록 → 재사용
      existing = await lookup();
      if (!existing || existing === 'error') return fail('register', 'REGISTER_RACE_LOOKUP_FAILED');
    } else {
      const b = (await reg.json().catch(() => null)) as { asset_id?: string } | null;
      if (!b?.asset_id || !UUID_RE.test(b.asset_id)) return fail('register', 'REGISTER_BAD_RESPONSE');
      existing = { id: b.asset_id, sha256, sha256_source: 'client_declared' };
    }
  } else {
    reused = true;
  }

  if (existing.sha256 !== sha256) return fail('register', 'PATH_SHA_CONFLICT', existing.id);
  if (existing.sha256_source === 'mismatch') return fail('verify', 'SERVER_MISMATCH', existing.id);

  // 5) 기존 서버 검증(재사용·server_verified 행도 항상) — server_verified 만 성공
  const v = await deps.verify(existing.id);
  if (!v.ok) return fail('verify', v.error, existing.id);
  if (v.sha256_source !== 'server_verified') return fail('verify', 'SERVER_MISMATCH', existing.id);
  return { ok: true, asset_id: existing.id, storage_path: path, sha256, ...size, reused };
}
