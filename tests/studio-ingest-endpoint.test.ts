// /api/studio-asset-ingest 처리부: 비환자 합성 8×8 PNG, 가상 키·토큰만(모의 Supabase)
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleIngest } from '../netlify/lib/studio/ingestHandler';
import { ingestPath } from '../netlify/lib/studio/assetIngest';

const B = (x: string | number[]) => Buffer.from(x as never), u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const ch = (t: string, d: Buffer) => Buffer.concat([u32(d.length), B(t), d, u32(crc32(Buffer.concat([B(t), d])))]);
const PNG = Buffer.concat([B([137, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', B([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0])),
  ch('IDAT', deflateSync(B(Array(8).fill([0, ...Array(24).fill(90)]).flat()))), ch('IEND', B([]))]);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex'), SHA = sha(PNG);
const id = (d: string) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`, CID = id('1'), AID = id('a'), UID = id('0');
const H = 'https://fake.supabase.test', SVC = 'svc-test-not-a-real-key', USER = 'user-test-jwt', PATH = ingestPath(CID, SHA);
const j = (s: number, b: unknown = {}, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status: s, headers: h });
const body = (x = {}) => JSON.stringify({ content_id: CID, sha256: SHA, png_base64: PNG.toString('base64'), non_patient: true, ...x });
const req = (b: string = body(), h: Record<string, string> = { authorization: `Bearer ${USER}` }, method = 'POST') =>
  new Request('https://site.test/api/studio-asset-ingest', { method, headers: h, body: method === 'POST' ? b : undefined });

type Opt = { role?: string; profile?: number; verified?: string; stage?: string; recompute?: (b: Uint8Array) => Uint8Array };
function supa(o: Opt = {}) {
  const calls: { url: string; auth: string; apikey: string }[] = [];
  let stored: Uint8Array | null = null, recorded: Record<string, unknown> | null = null;
  const fetchFn = (async (u: string, init: RequestInit = {}) => {
    const h = (init.headers ?? {}) as Record<string, string>, p = u.replace(H, '');
    calls.push({ url: p.split('?')[0], auth: h.authorization ?? '', apikey: h.apikey ?? '' });
    if (p === '/rest/v1/rpc/get_my_admin_profile') return o.profile ? j(o.profile) : j(200, { user_id: UID, role: o.role ?? 'editor', is_active: true });
    if (p.startsWith('/rest/v1/studio_briefs')) return j(200, [{ stage: o.stage ?? 'production' }]);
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
      return j(200, { asset_id: AID, sha256_source: o.verified ?? (recorded.p_sha256 === SHA ? 'server_verified' : 'mismatch') });
    }
    return j(500);
  }) as typeof fetch;
  return { fetchFn, calls, get stored() { return stored; }, get recorded() { return recorded; } };
}

beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', H);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', SVC);
});
afterEach(() => vi.unstubAllEnvs());

it('정상: 인증 fixture → 적재 → 서버 재다운로드 검증 → asset_id·증거 반환', async () => {
  const s = supa(), res = await handleIngest(req(), s.fetchFn), text = await res.text();
  expect(res.status).toBe(200);
  expect(JSON.parse(text)).toEqual({ ok: true, asset_id: AID, storage_path: PATH, sha256: SHA, width: 8, height: 8, reused: false,
    verification: { sha256_source: 'server_verified', input_sha256: SHA, server_recomputed: true } });
  expect(sha(s.stored!)).toBe(SHA);
  expect(s.recorded).toMatchObject({ p_asset_id: AID, p_user: UID, p_sha256: SHA, p_etag: '"e1"', p_detected_mime: 'image/png' });
  // 사용자 토큰 경로(RLS)와 서비스 키 경로(svc_* 검증)가 분리되고, 서비스 키는 응답에 없다
  for (const c of s.calls) {
    const svc = c.url.includes('svc_studio') || c.url.includes('/authenticated/');
    expect([c.url, svc ? c.apikey : c.auth]).toEqual([c.url, svc ? SVC : `Bearer ${USER}`]);
  }
  expect(text).not.toContain(SVC);
});

it.each<[string, () => Request, Opt, number, string]>([
  ['토큰 없음', () => req(body(), {}), {}, 401, 'unauthorized'],
  ['GET', () => req('', { authorization: `Bearer ${USER}` }, 'GET'), {}, 405, 'method_not_allowed'],
  ['viewer', () => req(), { role: 'viewer' }, 403, 'FORBIDDEN'],
  ['토큰 거부', () => req(), { profile: 401 }, 403, 'FORBIDDEN'],
  ['인증 서버 오류', () => req(), { profile: 500 }, 502, 'AUTH_UNREACHABLE'],
  ['JSON 아님', () => req('x'), {}, 400, 'INVALID_JSON'],
  ['배열', () => req('[]'), {}, 400, 'INVALID_JSON'],
  ['base64 아님', () => req(body({ png_base64: '***' })), {}, 400, 'INVALID_INPUT'],
  ['sha 형식', () => req(body({ sha256: SHA.toUpperCase() })), {}, 400, 'INVALID_INPUT'],
  ['sha 불일치', () => req(body({ sha256: 'f'.repeat(64) })), {}, 400, 'SHA256_MISMATCH'],
  ['비환자 확인 없음', () => req(body({ non_patient: 'true' })), {}, 400, 'NON_PATIENT_REQUIRED'],
  ['PNG 아님', () => req(body({ png_base64: B([255, 216, 255, 0]).toString('base64'), sha256: sha(B([255, 216, 255, 0])) })), {}, 400, 'NOT_PNG'],
  ['content_id', () => req(body({ content_id: 'x' })), {}, 400, 'INVALID_INPUT'],
  ['종료된 의뢰', () => req(), { stage: 'approved' }, 409, 'CONTENT_CLOSED'],
  ['서버 재계산 불일치', () => req(), { recompute: (b) => b.map((x, i) => (i === 50 ? x ^ 1 : x)) }, 409, 'SERVER_MISMATCH'],
  ['크기 초과', () => req(body(), { authorization: `Bearer ${USER}`, 'content-length': String(8e6) }), {}, 413, 'TOO_LARGE'],
])('차단: %s', async (_n, mk, o, status, error) => {
  const s = supa(o), res = await handleIngest(mk(), s.fetchFn), out = await res.json() as Record<string, unknown>;
  expect([res.status, out.ok, out.error]).toEqual([status, false, error]);
  if (status !== 409) expect(s.calls.filter((c) => c.url.includes('storage') || c.url.includes('register'))).toEqual([]);
});

it('서버 설정 없음 → 503, 외부 호출 0회', async () => {
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  const s = supa(), res = await handleIngest(req(), s.fetchFn);
  expect([res.status, (await res.json() as { error: string }).error, s.calls]).toEqual([503, 'NOT_CONFIGURED', []]);
});

it('본문 초과(헤더 없이) → 413', async () => {
  const s = supa(), big = body({ png_base64: 'A'.repeat(6e6) });
  const res = await handleIngest(req(big), s.fetchFn);
  expect([res.status, s.calls.length]).toEqual([413, 0]);
});
