/**
 * Content Studio 서버 자산 적재 — 검증된 PNG 바이트 → 내부 Storage(새 불변 경로) → 자산 등록 → 서버 지문 확인.
 *
 * 입력 계약(IngestInput)은 내려받기(downloader)와 분리된 별도 계약이다. 내려받기 쪽은 바이트·SHA-256·출처만
 * 넘기고, 이 모듈은 그 바이트를 다시 검사(PNG 서명·IHDR·IEND·크기·SHA-256)한 뒤에만 저장한다.
 *
 * 권한 경계(기존 계약 재사용, 새 DB 객체 없음):
 *  - 업로드·등록·조회는 **요청 사용자 토큰**으로 호출 → 기존 Storage 정책(studio_object_insertable: editor 이상·
 *    진행 중 제작 건·미등록 경로)·studio_register_asset(collab_require editor·건 상태·저장소 메타 대조)·RLS 그대로 적용.
 *  - 서버 SHA 확인은 기존 verifyAsset(서비스 키는 호출자 클로저 안에만, 이 모듈 deps 에 없음)을 주입받아 호출.
 *  - 저장 경로는 <content_id>/<결정적 uuid>.png (content_id+SHA-256 에서 유도) → 같은 바이트 재시도는 같은 경로,
 *    덮어쓰기 없음(x-upsert:false, update 정책 없음). 중복·재시도는 기존 객체/자산을 재사용하고, 경로에 다른 바이트가
 *    있으면 서버 검증이 mismatch 로 남겨 발행 게이트(ASSET_NOT_VERIFIED)가 막는다.
 *  - 어느 단계든 실패하면 server_verified 가 되지 않으므로 승인·내보내기(postPackage)는 계속 불가(실패 시 닫힘).
 *
 * 환경변수를 읽지 않는다(설정은 호출자 주입). 외부 AI·유료 API 호출 없음.
 */
import { createHash } from 'node:crypto';
import { MAX_ASSET_BYTES, STUDIO_BUCKET, type VerifyResult } from './assetVerify.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IEND_TAIL = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
/** 서버 적재로 등록 가능한 역할(잠금 원본·인물·임상 역할은 제외 — 생성·시험 이미지 전용) */
export const INGEST_ROLES = ['reference', 'final_artwork', 'other'] as const;
export const MAX_DIMENSION = 8192;

/** 내려받기와 분리된 입력 계약 */
export type IngestInput = {
  contentId: string;
  bytes: Uint8Array;
  /** 내려받기 쪽이 계산한 SHA-256(소문자 hex). 바이트와 다르면 거부 */
  sha256: string;
  role?: (typeof INGEST_ROLES)[number];
  /** 출처 표시(예: fixture, mock, 공급사 코드) — 원본 파일명에만 쓰고 식별 정보는 넣지 않는다 */
  source: string;
  /** 비환자·비식별 이미지임을 호출자가 명시해야 한다(아니면 거부) */
  nonPatient: true;
};

export type IngestDeps = {
  fetchFn: typeof fetch;
  supabaseUrl: string;
  /** 공개(anon/publishable) 키 */
  anonKey: string;
  /** 요청 사용자 access token — RLS·Storage 정책이 이 사용자 기준으로 적용된다 */
  userToken: string;
  /** 기존 서버 검증(verifyAsset 를 서비스 키로 감싼 클로저) */
  verify: (assetId: string) => Promise<VerifyResult>;
  timeoutMs?: number;
};

export type IngestStage = 'input' | 'lookup' | 'upload' | 'register' | 'verify';
export type IngestResult =
  | { ok: true; asset_id: string; storage_path: string; sha256: string; width: number; height: number; reused: boolean }
  | { ok: false; stage: IngestStage; error: string; asset_id?: string };

/** PNG 서명·첫 청크 IHDR·끝 IEND 를 확인하고 크기를 읽는다. 아니면 null */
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

/** content_id + SHA-256 에서 유도한 결정적 uuid(형식 v5 비트) — 같은 바이트 재시도는 같은 경로 */
export function ingestPath(contentId: string, sha256: string): string {
  const h = createHash('sha256').update(`w2-studio-ingest:v1:${contentId}:${sha256}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${contentId}/${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}.png`;
}

type Existing = { id: string; sha256: string | null; sha256_source: string | null };

export async function ingestVerifiedPng(deps: IngestDeps, input: IngestInput): Promise<IngestResult> {
  const fail = (stage: IngestStage, error: string, asset_id?: string): IngestResult =>
    ({ ok: false, stage, error, ...(asset_id ? { asset_id } : {}) });

  // 1) 입력 재검사 — 내려받기 결과를 그대로 믿지 않는다
  if (input.nonPatient !== true) return fail('input', 'NON_PATIENT_REQUIRED');
  if (!UUID_RE.test(input.contentId)) return fail('input', 'INVALID_CONTENT_ID');
  if (!(input.bytes instanceof Uint8Array) || input.bytes.length === 0) return fail('input', 'EMPTY');
  if (input.bytes.length > MAX_ASSET_BYTES) return fail('input', 'TOO_LARGE');
  if (!SHA_RE.test(input.sha256)) return fail('input', 'INVALID_SHA256');
  const role = input.role ?? 'other';
  if (!(INGEST_ROLES as readonly string[]).includes(role)) return fail('input', 'ROLE_NOT_ALLOWED');
  if (!/^[a-z0-9_-]{1,32}$/.test(input.source)) return fail('input', 'INVALID_SOURCE');
  const size = readPngSize(input.bytes);
  if (!size) return fail('input', 'NOT_PNG');
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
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

  // 2) 이미 등록된 같은 경로(재시도·중복)인지 — 사용자 토큰·RLS 로 조회
  const lookup = async (): Promise<Existing | null | 'error'> => {
    const r = await call(`${base}/rest/v1/content_assets?select=id,sha256,sha256_source&storage_path=eq.${encodeURIComponent(path)}`,
      { method: 'GET', headers: { ...auth, accept: 'application/json' } });
    if (!r || !r.ok) return 'error';
    const rows = (await r.json().catch(() => null)) as Existing[] | null;
    return Array.isArray(rows) ? rows[0] ?? null : 'error';
  };
  let existing = await lookup();
  if (existing === 'error') return fail('lookup', 'LOOKUP_FAILED');
  let reused = false;

  if (!existing) {
    // 3) 새 불변 경로에 업로드(덮어쓰기 금지). 이미 객체가 있으면(이전 시도 중단) 재사용하고 서버 검증이 바이트를 판정
    const up = await call(`${base}/storage/v1/object/${STUDIO_BUCKET}/${path}`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/png', 'x-upsert': 'false', 'cache-control': 'no-store' },
      body: new Blob([new Uint8Array(input.bytes)], { type: 'image/png' }),
    });
    if (!up) return fail('upload', 'STORAGE_UNREACHABLE');
    if (!up.ok) {
      const b = (await up.json().catch(() => null)) as { statusCode?: string | number; error?: string } | null;
      const dup = up.status === 409 || String(b?.statusCode) === '409' || b?.error === 'Duplicate';
      if (!dup) return fail('upload', httpErr(up));
      reused = true;
    }

    // 4) 기존 등록 RPC(사용자 토큰) — 건 상태·경로 형식·저장소 메타(크기·MIME) 대조는 DB 가 한다
    const reg = await call(`${base}/rest/v1/rpc/studio_register_asset`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        p_content_id: input.contentId, p_storage_path: path, p_mime: 'image/png', p_size: input.bytes.length,
        p_width: size.width, p_height: size.height, p_role: role, p_locked: false, p_sensitivity: 'none',
        p_consent_ref: null, p_sha256: sha256, p_original_name: `ingest-${input.source}-${sha256.slice(0, 12)}.png`,
      }),
    });
    if (!reg) return fail('register', 'REGISTER_UNREACHABLE');
    if (!reg.ok) {
      const b = (await reg.json().catch(() => null)) as { code?: string } | null;
      if (b?.code !== '23505') return fail('register', b?.code ? `DB_${b.code}` : httpErr(reg));
      // 동시 적재가 먼저 등록함 → 그 자산을 재사용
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
  if (existing.sha256_source === 'server_verified') {
    return { ok: true, asset_id: existing.id, storage_path: path, sha256, ...size, reused: true };
  }
  if (existing.sha256_source === 'mismatch') return fail('verify', 'SERVER_MISMATCH', existing.id);

  // 5) 기존 서버 검증으로 실제 저장 바이트의 SHA-256·형식·객체 지문 확인 — server_verified 일 때만 성공
  const v = await deps.verify(existing.id);
  if (!v.ok) return fail('verify', v.error, existing.id);
  if (v.sha256_source !== 'server_verified') return fail('verify', 'SERVER_MISMATCH', existing.id);
  return { ok: true, asset_id: existing.id, storage_path: path, sha256, ...size, reused };
}
