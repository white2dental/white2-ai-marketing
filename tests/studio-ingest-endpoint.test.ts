// /api/studio-asset-ingest: 서버 승인 합성 fixture, 가상 키·토큰(모의 Supabase)
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleIngest } from '../netlify/lib/studio/ingestHandler';
import { ingestPath, readPngSize } from '../netlify/lib/studio/assetIngest';
import { APPROVED_FIXTURES, approvedFixture, buildFixturePng } from '../netlify/lib/studio/ingestFixtures';

const FID = 'w2-synthetic-gray-8x8', PNG = Buffer.from(approvedFixture({ id: FID })!.bytes);
const UNAPPROVED = Buffer.from(buildFixturePng({ width: 8, height: 8, rgb: [91, 90, 90] })); // 합성·미승인
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex'), SHA = sha(PNG);
const id = (d: string) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`, CID = id('1'), AID = id('a'), UID = id('0');
const H = 'https://fake.supabase.test', SVC = 'svc-test-not-a-real-key', USER = 'user-test-jwt', PATH = ingestPath(CID, SHA);
const j = (s: number, b: unknown = {}) => new Response(JSON.stringify(b), { status: s });
const body = (x = {}) => JSON.stringify({ content_id: CID, sha256: SHA, fixture_id: FID, ...x });
const req = (b: string = body(), h: Record<string, string> = { authorization: `Bearer ${USER}` }, method = 'POST') =>
  new Request('https://site.test/api/studio-asset-ingest', { method, headers: h, body: method === 'POST' ? b : undefined });

type Opt = { isTest?: unknown; marker?: number | 'throw'; role?: string; profile?: number; recompute?: (b: Uint8Array) => Uint8Array };
function supa(o: Opt = {}) {
  const calls: { url: string; auth: string; apikey: string }[] = [];
  let stored: Uint8Array | null = null, recorded: Record<string, unknown> | null = null, markerBody = '';
  const fetchFn = (async (u: string, init: RequestInit = {}) => {
    const h = (init.headers ?? {}) as Record<string, string>, p = u.replace(H, '');
    calls.push({ url: p.split('?')[0], auth: h.authorization ?? '', apikey: h.apikey ?? '' });
    if (p === '/rest/v1/rpc/get_my_admin_profile') return o.profile ? j(o.profile) : j(200, { user_id: UID, role: o.role ?? 'editor', is_active: true });
    if (p === '/rest/v1/rpc/studio_is_test') {
      if (o.marker === 'throw') throw new TypeError('network');
      markerBody = String(init.body);
      return o.marker ? j(o.marker, { code: '42501' }) : j(200, 'isTest' in o ? o.isTest : true);
    }
    if (p.startsWith('/rest/v1/studio_briefs')) return j(200, [{ stage: 'production' }]);
    if (p.startsWith('/rest/v1/content_assets')) return j(200, []);
    if (p === `/storage/v1/object/content-studio/${PATH}`) { stored = new Uint8Array(await (init.body as Blob).arrayBuffer()); return j(200); }
    if (p === '/rest/v1/rpc/studio_register_asset') return j(200, { asset_id: AID });
    if (p === '/rest/v1/rpc/svc_studio_asset_target') return j(200, { asset_id: AID, storage_path: PATH, storage_object_id: id('b'),
      storage_etag: '"e1"', file_size: stored!.length, mime_type: 'image/png' });
    if (p === `/storage/v1/object/authenticated/content-studio/${PATH}`) {
      const b = o.recompute ? o.recompute(stored!) : stored!;
      return new Response(new Blob([new Uint8Array(b)]), { status: 200, headers: { etag: '"e1"', 'content-length': String(b.length) } });
    }
    if (p === '/rest/v1/rpc/svc_studio_asset_verified') {
      recorded = JSON.parse(String(init.body)) as Record<string, unknown>;
      return j(200, { asset_id: AID, sha256_source: recorded.p_sha256 === SHA ? 'server_verified' : 'mismatch' });
    }
    return j(500);
  }) as typeof fetch;
  return { fetchFn, calls, get stored() { return stored; }, get recorded() { return recorded; }, get markerBody() { return markerBody; } };
}

beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', H);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', SVC);
});
afterEach(() => vi.unstubAllEnvs());

it('정상: fixture → 적재 → 서버 재검증 → asset_id·증거', async () => {
  const s = supa(), res = await handleIngest(req(), s.fetchFn), text = await res.text();
  expect(res.status).toBe(200);
  expect(JSON.parse(text)).toEqual({ ok: true, asset_id: AID, storage_path: PATH, sha256: SHA, width: 8, height: 8, reused: false,
    verification: { sha256_source: 'server_verified', input_sha256: SHA, server_recomputed: true,
      non_patient_basis: 'server_fixture_allowlist', fixture_id: FID } });
  expect(sha(s.stored!)).toBe(SHA);
  expect(s.recorded).toMatchObject({ p_asset_id: AID, p_user: UID, p_sha256: SHA, p_etag: '"e1"', p_detected_mime: 'image/png' });
  // 사용자 토큰(RLS)·서비스 키(svc_*) 경로 분리, 응답에 서비스 키 없음
  for (const c of s.calls) {
    const svc = c.url.includes('svc_studio') || c.url.includes('/authenticated/');
    expect([c.url, svc ? c.apikey : c.auth]).toEqual([c.url, svc ? SVC : `Bearer ${USER}`]);
  }
  expect(text).not.toContain(SVC);
});

it.each<[string, () => Request, Opt, number, string]>([
  ['토큰 없음', () => req(body(), {}), {}, 401, 'unauthorized'],
  ['viewer', () => req(), { role: 'viewer' }, 403, 'FORBIDDEN'],
  ['JSON 아님', () => req('x'), {}, 400, 'INVALID_JSON'],
  ['base64 아님', () => req(body({ png_base64: '***' })), {}, 400, 'INVALID_INPUT'],
  ['sha 불일치', () => req(body({ sha256: 'f'.repeat(64) })), {}, 400, 'SHA256_MISMATCH'],
  ['fixture·바이트 없음', () => req(body({ fixture_id: undefined })), {}, 400, 'INVALID_INPUT'],
  ['미승인 id', () => req(body({ fixture_id: 'x-ray' })), {}, 403, 'FIXTURE_NOT_APPROVED'],
  ['__proto__', () => req(body({ fixture_id: '__proto__' })), {}, 403, 'FIXTURE_NOT_APPROVED'],
  // 회귀: non_patient:true·올바른 SHA 라도 거부
  ['미승인 PNG', () => req(body({ fixture_id: undefined, non_patient: true, png_base64: UNAPPROVED.toString('base64'), sha256: sha(UNAPPROVED) })), {}, 403, 'FIXTURE_NOT_APPROVED'],
  ['승인 id + 다른 바이트', () => req(body({ png_base64: UNAPPROVED.toString('base64') })), {}, 403, 'FIXTURE_NOT_APPROVED'],
  ['서버 재계산 불일치', () => req(), { recompute: (b) => b.map((x, i) => (i === 50 ? x ^ 1 : x)) }, 409, 'SERVER_MISMATCH'],
  // 공식 시험 의뢰(연결 작업 is_test)만 — 서버가 사용자 토큰으로 재확인, 제목 접두어 무관
  ['시험 의뢰 아님', () => req(), { isTest: false }, 403, 'NOT_TEST_CONTENT'],
  ['표식 응답 비정상', () => req(), { isTest: 'true' }, 403, 'NOT_TEST_CONTENT'],
  ['표식 응답 null', () => req(), { isTest: null }, 403, 'NOT_TEST_CONTENT'],
  ['표식 조회 미인가(401)', () => req(), { marker: 401 }, 403, 'FORBIDDEN'],
  ['표식 조회 권한 없음(403)', () => req(), { marker: 403 }, 403, 'FORBIDDEN'],
  ['표식 조회 서버 오류', () => req(), { marker: 500 }, 502, 'TARGET_CHECK_FAILED'],
  ['표식 조회 네트워크 실패', () => req(), { marker: 'throw' }, 502, 'TARGET_UNREACHABLE'],
  ['크기 초과', () => req(body(), { authorization: `Bearer ${USER}`, 'content-length': String(8e6) }), {}, 413, 'TOO_LARGE'],
])('차단: %s', async (_n, mk, o, status, error) => {
  const s = supa(o), res = await handleIngest(mk(), s.fetchFn), out = await res.json() as Record<string, unknown>;
  expect([res.status, out.ok, out.error]).toEqual([status, false, error]);
  if (status !== 409) expect(s.calls.filter((c) => c.url.includes('storage') || c.url.includes('register'))).toEqual([]);
  if (error === 'FIXTURE_NOT_APPROVED') expect(s.calls).toEqual([]);
  // 표식 단계 차단: 표식 조회 1회 외에 코어(프로필·의뢰·자산·Storage·등록) 호출 0회
  if (o.isTest !== undefined || o.marker !== undefined) {
    expect(s.calls.map((c) => c.url)).toEqual(['/rest/v1/rpc/studio_is_test']);
  }
});

it('표식 조회는 사용자 토큰(RLS)·요청 content_id 로만', async () => {
  const s = supa(), res = await handleIngest(req(), s.fetchFn);
  expect(res.status).toBe(200);
  const m = s.calls.find((c) => c.url === '/rest/v1/rpc/studio_is_test')!;
  expect([m.auth, m.apikey, JSON.parse(s.markerBody)]).toEqual([`Bearer ${USER}`, 'anon-test', { p_content_id: CID }]);
  expect(s.calls.findIndex((c) => c.url === '/rest/v1/rpc/studio_is_test'))
    .toBeLessThan(s.calls.findIndex((c) => c.url.startsWith('/storage/')));
});

it('승인 바이트만(id 없이) → SHA 허용 목록으로 적재', async () => {
  const s = supa(), res = await handleIngest(req(body({ fixture_id: undefined, non_patient: false,
    png_base64: PNG.toString('base64') })), s.fetchFn);
  expect([res.status, ((await res.json()) as { verification: { fixture_id: string } }).verification.fixture_id]).toEqual([200, FID]);
  expect(sha(s.stored!)).toBe(SHA);
});

it('허용 목록 = 고정 SHA·유효 PNG', () => {
  for (const [k, spec] of Object.entries(APPROVED_FIXTURES)) {
    const f = approvedFixture({ id: k })!;
    expect([f.sha256, readPngSize(f.bytes)]).toEqual([spec.sha256, { width: spec.width, height: spec.height }]);
  }
  expect([readPngSize(UNAPPROVED), approvedFixture({ sha256: sha(UNAPPROVED) })]).toEqual([{ width: 8, height: 8 }, null]);
});

it('서버 설정 없음 → 503, 외부 호출 0회', async () => {
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  const s = supa(), res = await handleIngest(req(), s.fetchFn);
  expect([res.status, (await res.json() as { error: string }).error, s.calls]).toEqual([503, 'NOT_CONFIGURED', []]);
});
