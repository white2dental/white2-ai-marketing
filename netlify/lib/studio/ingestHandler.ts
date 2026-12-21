/**
 * POST /api/studio-asset-ingest 처리부 — 인증된 관리자(editor 이상)가 비환자 PNG 를 내부 적재한다.
 *
 * 본문(JSON): { content_id, sha256(입력 바이트 SHA-256 소문자 hex), png_base64, role?, non_patient: true }
 * 흐름: 로그인 토큰 확인(get_my_admin_profile) → #26 코어 ingestVerifiedPng(사용자 토큰·RLS 로 업로드·등록)
 *   → verifyAsset(서비스 키, 서버에서 원본 재다운로드·SHA-256 재계산) → asset_id 와 서버 검증 증거 반환.
 * 서비스 키는 이 서버 함수 안에서만 쓰고 응답·로그에 남기지 않는다. 외부 AI·유료 API 호출 없음.
 */
import { ingestVerifiedPng, type IngestResult } from './assetIngest.ts';
import { verifyAsset } from './assetVerify.ts';
import { bearer, json, serviceRpc, supabaseUrl, verifyAdmin } from '../worker/server.ts';

/** 원본 PNG 상한(Netlify 동기 함수 본문 6MB 안: base64 4/3배 + JSON) */
export const MAX_INGEST_BYTES = 4 * 1024 * 1024;
const MAX_BODY_CHARS = Math.ceil(MAX_INGEST_BYTES / 3) * 4 + 4096;
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SHA_RE = /^[0-9a-f]{64}$/;

const STATUS: Record<string, number> = {
  FORBIDDEN: 403, AUTH_UNREACHABLE: 502, STORAGE_UNREACHABLE: 502, REGISTER_UNREACHABLE: 502, CONTENT_NOT_FOUND: 404,
};
const statusOf = (r: Extract<IngestResult, { ok: false }>) => STATUS[r.error] ?? (r.stage === 'input' ? 400 : 409);

export async function handleIngest(req: Request, fetchFn: typeof fetch = fetch): Promise<Response> {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });

  const url = supabaseUrl();
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const rpc = serviceRpc(fetchFn);
  if (!url || !anonKey || !serviceKey || !rpc) {
    return json(503, { ok: false, error: 'NOT_CONFIGURED', message: '연결 미설정: Supabase 서버 환경변수가 없습니다.' });
  }

  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_CHARS) return json(413, { ok: false, error: 'TOO_LARGE' });
  const text = await req.text().catch(() => null);
  if (text === null || text.length > MAX_BODY_CHARS) return json(413, { ok: false, error: 'TOO_LARGE' });
  let body: Record<string, unknown>;
  try {
    const x: unknown = JSON.parse(text);
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error('not object');
    body = x as Record<string, unknown>;
  } catch {
    return json(400, { ok: false, error: 'INVALID_JSON' });
  }
  const b64 = body.png_base64, sha256 = body.sha256;
  if (typeof b64 !== 'string' || !b64 || !B64_RE.test(b64) || typeof sha256 !== 'string' || !SHA_RE.test(sha256)
    || typeof body.content_id !== 'string' || (body.role !== undefined && typeof body.role !== 'string')) {
    return json(400, { ok: false, stage: 'input', error: 'INVALID_INPUT' });
  }
  const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
  if (bytes.length > MAX_INGEST_BYTES) return json(413, { ok: false, error: 'TOO_LARGE' });

  const r = await ingestVerifiedPng({
    fetchFn, supabaseUrl: url, anonKey, userToken: token,
    resolveUser: (t) => verifyAdmin(t, fetchFn),
    verify: (assetId, userId) => verifyAsset({ rpc, fetchFn, supabaseUrl: url, serviceKey }, assetId, userId),
  }, {
    contentId: body.content_id, bytes, sha256, role: body.role as never, nonPatient: body.non_patient as true,
  });
  if (!r.ok) return json(statusOf(r), r);
  // 코어는 verifyAsset 이 같은 asset_id 로 server_verified 를 기록했을 때만 ok 를 돌려준다
  return json(200, { ...r, verification: { sha256_source: 'server_verified', input_sha256: sha256, server_recomputed: true } });
}
