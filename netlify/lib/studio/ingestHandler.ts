/**
 * POST /api/studio-asset-ingest — editor 이상이 본문 { content_id, sha256, fixture_id?, png_base64?, role? } 로 비환자 PNG 적재.
 * 비환자 근거는 요청 값이 아닌 서버 허용 목록(ingestFixtures.ts): 서버 생성 바이트만 적재, 아니면 403(코어·Storage·등록 0회).
 * 대상 의뢰는 공식 시험 의뢰만(studio_is_test: 연결 작업 is_test, 사용자 토큰·RLS로 조회). 아니면 403 NOT_TEST_CONTENT.
 * 흐름: 허용 목록 → 시험 의뢰 확인 → #26 코어(사용자 토큰·RLS 업로드·등록) → verifyAsset(서비스 키 재다운로드·재계산) → asset_id·증거.
 */
import { ingestVerifiedPng, type IngestResult } from './assetIngest.ts';
import { verifyAsset } from './assetVerify.ts';
import { approvedFixture } from './ingestFixtures.ts';
import { createHash } from 'node:crypto';
import { bearer, json, serviceRpc, supabaseUrl, verifyAdmin } from '../worker/server.ts';

export const MAX_INGEST_BYTES = 256 * 1024;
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
  let body: Record<string, unknown> | null = null;
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* 아래에서 400 */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { ok: false, error: 'INVALID_JSON' });
  const b64 = body.png_base64, sha256 = body.sha256, fid = body.fixture_id;
  if ((b64 !== undefined && (typeof b64 !== 'string' || !b64 || !B64_RE.test(b64))) || (fid !== undefined && typeof fid !== 'string')
    || (b64 === undefined && fid === undefined) || typeof sha256 !== 'string' || !SHA_RE.test(sha256)
    || typeof body.content_id !== 'string' || (body.role !== undefined && typeof body.role !== 'string')) {
    return json(400, { ok: false, stage: 'input', error: 'INVALID_INPUT' });
  }
  const uploaded = typeof b64 === 'string' ? new Uint8Array(Buffer.from(b64, 'base64')) : null;
  if (uploaded && uploaded.length > MAX_INGEST_BYTES) return json(413, { ok: false, error: 'TOO_LARGE' });
  const upSha = uploaded && createHash('sha256').update(uploaded).digest('hex');
  const fixture = approvedFixture(fid !== undefined ? { id: fid } : { sha256: upSha ?? '' });
  if (!fixture || (upSha !== null && upSha !== fixture.sha256)) {
    return json(403, { ok: false, stage: 'input', error: 'FIXTURE_NOT_APPROVED' });
  }
  if (sha256 !== fixture.sha256) return json(400, { ok: false, stage: 'input', error: 'SHA256_MISMATCH' });

  const target = await fetchFn(`${url}/rest/v1/rpc/studio_is_test`, {
    method: 'POST', headers: { apikey: anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_content_id: body.content_id }),
  }).then(async (t) => (t.ok ? ((await t.json().catch(() => null)) === true ? 'test' : 'not_test') : t.status), () => 'unreachable');
  // 표식 조회 실패·미인가·일반 의뢰는 모두 적재(코어·Storage·등록) 전에 차단. 정확히 true 일 때만 통과.
  if (target === 'unreachable') return json(502, { ok: false, stage: 'target', error: 'TARGET_UNREACHABLE' });
  if (target === 401 || target === 403) return json(403, { ok: false, stage: 'target', error: 'FORBIDDEN' });
  if (typeof target === 'number') return json(502, { ok: false, stage: 'target', error: 'TARGET_CHECK_FAILED' });
  if (target !== 'test') return json(403, { ok: false, stage: 'target', error: 'NOT_TEST_CONTENT' });

  const r = await ingestVerifiedPng({
    fetchFn, supabaseUrl: url, anonKey, userToken: token,
    resolveUser: (t) => verifyAdmin(t, fetchFn),
    verify: (assetId, userId) => verifyAsset({ rpc, fetchFn, supabaseUrl: url, serviceKey }, assetId, userId),
  }, {
    contentId: body.content_id, bytes: fixture.bytes, sha256, role: body.role as never, nonPatient: true,
  });
  if (!r.ok) return json(statusOf(r), r);
  return json(200, { ...r, verification: {
    sha256_source: 'server_verified', input_sha256: sha256, server_recomputed: true,
    non_patient_basis: 'server_fixture_allowlist', fixture_id: fixture.id,
  } });
}
