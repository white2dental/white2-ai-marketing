// YouTube 비공개 시험 업로드: 배포되는 함수 진입점(동의 시작·콜백·업로드)을 그대로 호출한다. 가상 키·토큰, 모의 Supabase·Google(실제 호출 없음)
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import callbackFn from '../netlify/functions/youtube-oauth-callback';
import startFn from '../netlify/functions/youtube-oauth-start';
import uploadFn, { config } from '../netlify/functions/youtube-upload';
import { OFFICIAL_CHANNEL_ID, SCOPE, UPLOAD_SCOPES } from '../netlify/lib/youtube/oauth';
import { UPLOAD_ENDPOINT, UPLOAD_SCOPE } from '../netlify/lib/youtube/private-upload';
import { openSecret, sealSecret } from '../netlify/lib/youtube/secret-box';
import type { StateStore } from '../netlify/lib/youtube/state-store';
import { TEST_ASSET, isPlainMp4, loadTestAsset, matchesAsset } from '../netlify/lib/youtube/test-asset';
import type { Outcome, UploadRow, UploadStore } from '../netlify/lib/youtube/upload-store';

const injected = vi.hoisted(() => ({ states: null as StateStore | null, uploads: null as UploadStore | null }));
vi.mock('../netlify/lib/youtube/state-store', () => ({ stateStore: () => injected.states }));
vi.mock('../netlify/lib/youtube/upload-store', () => ({ uploadStore: () => injected.uploads }));

const ORIGIN = 'https://white2-ai-marketing.netlify.app', SUPA = 'https://fake.supabase.test';
const GTOKEN = 'fake-google-access', SECRET = 'fake-client-secret', RAW = 'provider-raw-text', OTHER = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const ID = '11111111-2222-3333-4444-555555555555', VIDEO = 'AbCdEfGhI_1';
const SESSION = `${UPLOAD_ENDPOINT}?uploadType=resumable&upload_id=fake_session-1&part=snippet,status`;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const LOGIN = `${b64({ alg: 'none' })}.${b64({ sub: 'u1', session_id: 's1' })}.sig`;
const ACTOR = { userId: 'u1', sessionId: 's1' };
const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const video = (status: object = {}, extra: object = {}) => ({
  id: VIDEO, snippet: { channelId: OFFICIAL_CHANNEL_ID }, status: { privacyStatus: 'private', uploadStatus: 'uploaded', ...status }, ...extra,
});
const init = (location = SESSION) => new Response(null, { status: 200, headers: { location } });

type Reply = () => Response | Promise<Response>;
function world() {
  const w = {
    role: 'admin', calls: [] as { url: string; init: RequestInit }[], order: [] as string[],
    token: (() => j(200, { access_token: GTOKEN, expires_in: 3599, scope: `${UPLOAD_SCOPE} ${SCOPE}` })) as Reply,
    channels: (() => j(200, { items: [{ id: OFFICIAL_CHANNEL_ID }] })) as Reply,
    init: (() => init()) as Reply, put: (() => j(200, video())) as Reply, videos: (() => j(200, { items: [video()] })) as Reply,
    tokenEnc: null as string | null, row: null as (Outcome & { sessionEnc: string | null }) | { status: 'starting' | 'sending'; code: string; video_id: null; sessionEnc: string | null } | null,
    resolved: [] as Outcome[],
  };
  const states = new Set<string>();
  injected.states = { issue: async (h) => { states.add(h); }, consume: async (h) => states.delete(h) };
  // DB 함수의 계약만 흉내 낸다. 실제 SQL 은 supabase/tests/youtube_upload_test.sql
  injected.uploads = {
    status: vi.fn(async () => ({ grant: w.tokenEnc ? { expires_at: '2027-01-01T00:00:00Z' } : null, grant_stored: !!w.tokenEnc, uploads: [] as UploadRow[] })),
    saveGrant: vi.fn(async (_a, _c, enc) => { w.tokenEnc = enc; return { ok: true as const }; }),
    grant: vi.fn(async () => w.tokenEnc),
    deleteGrant: vi.fn(async () => { w.tokenEnc = null; return { ok: true as const }; }),
    begin: vi.fn(async () => {
      if (w.row && w.row.status !== 'not_sent') return { ok: false as const, error: 'DUPLICATE' };
      w.row = { status: 'starting', code: 'STARTING', video_id: null, sessionEnc: null };
      return { ok: true as const, id: ID };
    }),
    saveSession: vi.fn(async (_id, enc) => { w.order.push('save'); w.row = { status: 'sending', code: 'SENDING', video_id: null, sessionEnc: enc }; return true; }),
    finish: vi.fn(async (_id, o) => { w.row = { ...o, sessionEnc: w.row!.sessionEnc }; return o.status; }),
    recheck: vi.fn(async () => (w.row?.status === 'uncertain'
      ? { ok: true as const, session_enc: w.row.sessionEnc!, bytes: TEST_ASSET.bytes, video_id: w.row.video_id } : { ok: false as const, error: 'NOT_RECHECKABLE' })),
    resolve: vi.fn(async (_a, _id, o) => { w.resolved.push(o); w.row = { ...o, sessionEnc: w.row!.sessionEnc }; return { ok: true as const, ...o }; }),
  };
  vi.stubGlobal('fetch', async (input: string | URL | Request, i: RequestInit = {}) => {
    const url = String(input);
    w.calls.push({ url, init: i });
    if (url === `${SUPA}/auth/v1/user`) return j(200, { id: 'u1' });
    if (url === `${SUPA}/rest/v1/rpc/get_my_admin_profile`) return j(200, { user_id: 'u1', role: w.role, is_active: true });
    if (url === 'https://oauth2.googleapis.com/token') return w.token();
    if (url.startsWith('https://youtube.googleapis.com/youtube/v3/channels?')) return w.channels();
    if (url.startsWith('https://youtube.googleapis.com/youtube/v3/videos?')) return w.videos();
    if (url.startsWith(UPLOAD_ENDPOINT)) { w.order.push(i.method!); return i.method === 'POST' ? w.init() : w.put(); }
    throw new Error(`예상하지 않은 호출: ${url}`);
  });
  return Object.assign(w, {
    google: () => w.calls.filter((c) => c.url.includes('googleapis.com')),
    grant: () => { w.tokenEnc = sealSecret(JSON.stringify({ accessToken: GTOKEN, scope: UPLOAD_SCOPES.join(' ') }), `upload-token:${OFFICIAL_CHANNEL_ID}`, SECRET); },
  });
}

const logs: { mock: { calls: unknown[][] } }[] = [];
beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', SUPA);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-fake');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_ID', 'fake.apps.googleusercontent.com');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', SECRET);
  vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', 'true');
  logs.splice(0, 9, ...(['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {})));
});
afterEach(() => {
  expect(logs.flatMap((l) => l.mock.calls)).toEqual([]);
  vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const post = (body: unknown, o: { origin?: string; auth?: boolean; method?: string } = {}) => uploadFn(new Request(`${o.origin ?? ORIGIN}/api/youtube-upload`, {
  method: o.method ?? 'POST', headers: o.auth === false ? {} : { authorization: `Bearer ${LOGIN}` }, ...(o.method === 'GET' || o.method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
}));
const UPLOAD = { action: 'upload', asset_sha256: TEST_ASSET.sha256, confirm: true }, RECHECK = { action: 'recheck', upload_id: ID };
/** 응답 본문. 토큰·세션 주소·비밀·원문·다른 채널 ID 는 어떤 응답에도 없어야 한다 */
async function read(res: Response) {
  const text = await res.text();
  for (const s of [GTOKEN, SECRET, 'fake_session', RAW, OTHER, LOGIN]) expect(text).not.toContain(s);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return { status: res.status, ...(JSON.parse(text) as Record<string, unknown>), http: res.status } as Record<string, unknown>;
}

// ---- 시험 자산 ----
it('시험 영상: 고정된 길이·SHA-256·MP4 구조가 모두 맞고, 하나라도 다르면 거부', () => {
  const b = loadTestAsset()!;
  expect(b.length).toBe(TEST_ASSET.bytes);
  expect(b.length).toBeLessThan(64 * 1024);
  for (const i of [0, 5, 100, b.length - 1]) { const x = b.slice(); x[i] ^= 1; expect(matchesAsset(x)).toBe(false); }
  expect(matchesAsset(b.slice(0, -1))).toBe(false);
  expect(isPlainMp4(b.slice(0, -1))).toBe(false);
  expect(isPlainMp4(new Uint8Array(64))).toBe(false);
  expect(isPlainMp4(new Uint8Array([...b, 0]))).toBe(false);
});

it('암호화: 매번 다르고, 다른 용도·다른 키·변조는 열리지 않는다', () => {
  const a = sealSecret(GTOKEN, 'x', SECRET);
  expect(a).toMatch(/^v1(\.[A-Za-z0-9_-]+){3}$/);
  expect(a).not.toBe(sealSecret(GTOKEN, 'x', SECRET));
  expect(openSecret(a, 'x', SECRET)).toBe(GTOKEN);
  const p = a.split('.'), changed = [p[0], p[1], (p[2][0] === 'A' ? 'B' : 'A') + p[2].slice(1), p[3]].join('.');
  for (const [v, aad, k] of [[a, 'y', SECRET], [a, 'x', 'other'], [changed, 'x', SECRET], [`${a}.z`, 'x', SECRET], ['', 'x', SECRET]]) expect(openSecret(v, aad, k)).toBeNull();
});

// ---- 업로드 권한 동의 ----
const startReq = (body?: string) => startFn(new Request(`${ORIGIN}/api/youtube-oauth/start`, { method: 'POST', headers: { authorization: `Bearer ${LOGIN}` }, body }));
const cookieOf = (r: Response) => r.headers.get('set-cookie')!.split(';')[0];
async function consent(body = '{"purpose":"upload"}') {
  const s = await startReq(body);
  expect(s.status).toBe(200);
  const url = new URL(((await s.json()) as { authorize_url: string }).authorize_url);
  const got = await callbackFn(new Request(`${ORIGIN}/api/youtube-oauth/callback?${new URLSearchParams({ state: url.searchParams.get('state')!, code: 'c' })}`, { headers: { cookie: cookieOf(s) } }));
  const finish = async () => read(await callbackFn(new Request(`${ORIGIN}/api/youtube-oauth/callback`, { method: 'POST', headers: { cookie: cookieOf(got), authorization: `Bearer ${LOGIN}` } })));
  return { url, finish };
}

it('동의: 업로드+읽기 권한만 요청하고, 공식 채널이면 암호문만 저장한다', async () => {
  expect([...UPLOAD_SCOPES].sort()).toEqual([SCOPE, UPLOAD_SCOPE].sort());
  const w = world(), c = await consent();
  expect(c.url.searchParams.get('scope')).toBe(UPLOAD_SCOPES.join(' '));
  expect(c.url.searchParams.get('access_type')).toBe('online');
  expect(await c.finish()).toMatchObject({ http: 200, ok: true, result: 'UPLOAD_GRANT_SAVED' });
  expect(injected.uploads!.saveGrant).toHaveBeenCalledExactlyOnceWith(ACTOR, OFFICIAL_CHANNEL_ID, expect.any(String), 3599);
  expect(w.tokenEnc).not.toContain(GTOKEN);
  expect(JSON.parse(openSecret(w.tokenEnc!, `upload-token:${OFFICIAL_CHANNEL_ID}`, SECRET)!)).toEqual({ accessToken: GTOKEN, scope: `${UPLOAD_SCOPE} ${SCOPE}` });
  expect(w.order).toEqual([]); // 동의만으로는 아무것도 올리지 않는다
});

it.each<[string, (w: ReturnType<typeof world>) => void, string]>([
  ['다른 채널', (w) => { w.channels = () => j(200, { items: [{ id: OTHER }] }); }, 'CHANNEL_NOT_APPROVED'],
  ['복수 채널', (w) => { w.channels = () => j(200, { items: [{ id: OFFICIAL_CHANNEL_ID }, { id: OTHER }] }); }, 'CHANNEL_MULTIPLE'],
  ['채널 없음', (w) => { w.channels = () => j(200, { items: [] }); }, 'CHANNEL_EMPTY'],
  ['업로드 권한만 허용', (w) => { w.token = () => j(200, { access_token: GTOKEN, expires_in: 9, scope: UPLOAD_SCOPE }); }, 'SCOPE_MISMATCH'],
  ['읽기만 허용', (w) => { w.token = () => j(200, { access_token: GTOKEN, expires_in: 9, scope: SCOPE }); }, 'SCOPE_MISMATCH'],
  ['더 넓은 권한', (w) => { w.token = () => j(200, { access_token: GTOKEN, expires_in: 9, scope: `${UPLOAD_SCOPES.join(' ')} https://www.googleapis.com/auth/youtube` }); }, 'SCOPE_MISMATCH'],
  ['그 사이 잠금', () => { vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', ''); }, 'UPLOAD_LOCKED'],
])('동의 거부(%s): 토큰을 저장하지 않는다', async (_n, change, result) => {
  const w = world(), c = await consent();
  change(w);
  expect(await c.finish()).toMatchObject({ http: 409, ok: false, result });
  expect(injected.uploads!.saveGrant).not.toHaveBeenCalled();
});

it('동의: 저장 실패는 성공으로 보이지 않고, 채널 확인 흐름은 토큰을 저장하지 않는다', async () => {
  const w = world(), c = await consent();
  injected.uploads!.saveGrant = async () => { throw new Error(GTOKEN); };
  expect(await c.finish()).toMatchObject({ ok: false, result: 'UPLOAD_GRANT_NOT_SAVED' });
  const v = world(), verify = await consent('');
  v.token = () => j(200, { access_token: GTOKEN, scope: SCOPE });
  expect(await verify.finish()).toMatchObject({ ok: true, result: 'CHANNEL_VERIFIED_NOT_CONNECTED' });
  expect(injected.uploads!.saveGrant).not.toHaveBeenCalled();
  expect(w.tokenEnc).toBeNull();
});

it('동의 시작 거부: 잠김·저장소 없음·저장소 오류·모르는 용도', async () => {
  world();
  for (const v of ['', 'false', 'TRUE', '1']) {
    vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', v);
    expect(await read(await startReq('{"purpose":"upload"}'))).toMatchObject({ http: 503, error: 'UPLOAD_LOCKED' });
  }
  expect((await startReq()).status).toBe(200); // 채널 확인은 잠금과 무관
  vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', 'true');
  expect(await read(await startReq('{"purpose":"publish"}'))).toMatchObject({ http: 400, error: 'INVALID_INPUT' });
  injected.uploads!.status = async () => { throw new Error('PGRST202'); };
  expect(await read(await startReq('{"purpose":"upload"}'))).toMatchObject({ http: 503, error: 'UPLOAD_STORE_UNREACHABLE' });
  injected.uploads = null;
  expect(await read(await startReq('{"purpose":"upload"}'))).toMatchObject({ http: 503, error: 'UPLOAD_STORE_UNREACHABLE' });
});

// ---- 업로드 ----
it('전체 흐름: 동의 → 업로드. 고정 영상·비공개·알림 없음으로 한 번만 보내고, 다시 누르면 거부', async () => {
  const w = world();
  await (await consent()).finish();
  w.calls.length = 0;
  expect(await read(await post({ ...UPLOAD, privacyStatus: 'public', title: 'x', publishAt: '2030-01-01T00:00:00Z' }))).toMatchObject({
    http: 200, ok: true, upload_id: ID, status: 'uploaded_private', code: 'PRIVATE_VERIFIED', video_id: VIDEO, recorded: true,
  });
  expect(w.order).toEqual(['POST', 'save', 'PUT']);
  const [channel, start, put] = w.google();
  expect(channel.url).toContain('/channels?part=id&mine=true');
  expect(start.url).toContain('notifySubscribers=false');
  expect(JSON.parse(String(start.init.body))).toEqual({
    snippet: { title: '[비공개 시험] 마케팅센터 업로드 확인 11111111', description: expect.stringContaining('합성 영상') }, status: { privacyStatus: 'private' },
  });
  expect(matchesAsset(put.init.body as unknown as Uint8Array)).toBe(true);
  // 저장된 세션 주소는 이 기록에만 묶인 암호문
  const enc = vi.mocked(injected.uploads!.saveSession).mock.calls[0][1];
  expect(enc).not.toContain('fake_session');
  expect(openSecret(enc, `upload-session:${ID}`, SECRET)).toBe(SESSION);
  expect(openSecret(enc, 'upload-session:other', SECRET)).toBeNull();

  expect(await read(await post(UPLOAD))).toMatchObject({ http: 409, error: 'DUPLICATE' });
  expect(w.order).toEqual(['POST', 'save', 'PUT']);
});

it('동시에 두 번 눌러도 한 번만 보낸다', async () => {
  const w = world(); w.grant();
  const r = await Promise.all([post(UPLOAD).then(read), post(UPLOAD).then(read)]);
  expect(r.map((x) => x.http).sort()).toEqual([200, 409]);
  expect(w.order).toEqual(['POST', 'save', 'PUT']);
});

it.each<[string, (w: ReturnType<typeof world>) => void, unknown, object, number, string]>([
  ['로그인 없음', () => {}, UPLOAD, { auth: false }, 401, 'unauthorized'],
  ['editor', (w) => { w.role = 'editor'; }, UPLOAD, {}, 403, 'forbidden'],
  ['잠김', () => { vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', ''); }, UPLOAD, {}, 503, 'UPLOAD_LOCKED'],
  ['설정 없음', () => { vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', ''); }, UPLOAD, {}, 503, 'NOT_CONFIGURED'],
  ['저장소 없음', () => { injected.uploads = null; }, UPLOAD, {}, 503, 'NOT_CONFIGURED'],
  ['미리보기 배포', () => {}, UPLOAD, { origin: 'https://deploy-preview-1--x.netlify.app' }, 409, 'WRONG_HOST'],
  ['확인 표시 없음', () => {}, { ...UPLOAD, confirm: 'true' }, {}, 400, 'INVALID_INPUT'],
  ['다른 자산', () => {}, { ...UPLOAD, asset_sha256: '0'.repeat(64) }, {}, 400, 'INVALID_INPUT'],
  ['빈 요청', () => {}, null, {}, 400, 'INVALID_INPUT'],
  ['잘못된 재조회 번호', () => {}, { action: 'recheck', upload_id: 'x' }, {}, 400, 'INVALID_INPUT'],
  ['DELETE', () => {}, null, { method: 'DELETE' }, 405, 'method_not_allowed'],
  ['동의 없음·만료', (w) => { w.tokenEnc = null; }, UPLOAD, {}, 409, 'CONSENT_REQUIRED'],
  ['다른 키로 암호화된 토큰', (w) => { w.tokenEnc = sealSecret('{}', `upload-token:${OFFICIAL_CHANNEL_ID}`, 'old'); }, UPLOAD, {}, 409, 'CONSENT_REQUIRED'],
  ['저장소 오류', () => { injected.uploads!.grant = async () => { throw new Error(RAW); }; }, UPLOAD, {}, 502, 'UPLOAD_STORE_UNREACHABLE'],
  ['시작 기록 실패', () => { injected.uploads!.begin = async () => { throw new Error(RAW); }; }, UPLOAD, {}, 502, 'UPLOAD_STORE_UNREACHABLE'],
  ['업로드 직전 채널 불일치', (w) => { w.channels = () => j(200, { items: [{ id: OTHER }] }); }, UPLOAD, {}, 409, 'CHANNEL_NOT_APPROVED'],
  ['권한 철회됨', (w) => { w.channels = () => j(401, { error: RAW }); }, UPLOAD, {}, 409, 'CHANNEL_LOOKUP_FAILED'],
])('업로드 거부: %s → 업로드 요청 0회', async (_n, change, body, o, http, error) => {
  const w = world(); w.grant();
  change(w);
  expect(await read(await post(body, o))).toMatchObject({ http, ok: false, error });
  expect(w.order).toEqual([]);
});

it('보내지 않은 실패는 not_sent 로 기록해 다시 시도할 수 있고, 세션 주소는 이름만 알려준다', async () => {
  const w = world(); w.grant();
  w.init = () => j(403, { error: RAW });
  expect(await read(await post(UPLOAD))).toMatchObject({ status: 'not_sent', code: 'PERMISSION_OR_QUOTA' });
  w.init = () => init(`${SESSION}&upload_protocol=resumable&9bad=${RAW}`);
  expect(await read(await post(UPLOAD))).toMatchObject({
    status: 'not_sent', code: 'SESSION_URL_REJECTED', session_shape: { host: 'www.googleapis.com', same_path: true, params: ['uploadType', 'upload_id', 'part', 'upload_protocol', 'other'] },
  });
  injected.uploads!.saveSession = async () => false;
  w.init = () => init();
  expect(await read(await post(UPLOAD))).toMatchObject({ status: 'not_sent', code: 'SESSION_NOT_SAVED' });
  expect(w.order).toEqual(['POST', 'POST', 'POST']);
});

it('보낸 뒤의 실패는 uncertain 이며 다시 올릴 수 없다. 기록 실패도 숨기지 않는다', async () => {
  const w = world(); w.grant();
  w.put = () => { throw new Error(RAW); };
  expect(await read(await post(UPLOAD))).toMatchObject({ status: 'uncertain', code: 'NO_RESPONSE', recorded: true });
  expect(await read(await post(UPLOAD))).toMatchObject({ http: 409, error: 'DUPLICATE' });
  const x = world(); x.grant();
  injected.uploads!.finish = async () => { throw new Error(RAW); };
  expect(await read(await post(UPLOAD))).toMatchObject({ status: 'uploaded_private', recorded: false });
  expect(x.row!.status).toBe('sending');
});

// ---- 재조회 ----
const unsure = (w: ReturnType<typeof world>, video_id: string | null = null) => {
  w.grant();
  w.row = { status: 'uncertain', code: 'NO_RESPONSE', video_id, sessionEnc: sealSecret(SESSION, `upload-session:${ID}`, SECRET) };
};
it.each<[string, Reply, Outcome]>([
  ['완료됨', () => j(201, video()), { status: 'uploaded_private', code: 'PRIVATE_VERIFIED', video_id: VIDEO }],
  ['아무것도 못 받음', () => new Response(null, { status: 308 }), { status: 'uncertain', code: 'UPLOAD_INCOMPLETE', video_id: null }],
  ['일부만 받음', () => new Response(null, { status: 308, headers: { range: 'bytes=0-99' } }), { status: 'uncertain', code: 'UPLOAD_INCOMPLETE', video_id: null }],
  ['모두 받고 처리 중', () => new Response(null, { status: 308, headers: { range: `bytes=0-${TEST_ASSET.bytes - 1}` } }), { status: 'uncertain', code: 'UPLOAD_INCOMPLETE', video_id: null }],
  ['알 수 없는 범위', () => new Response(null, { status: 308, headers: { range: RAW } }), { status: 'uncertain', code: 'UPLOAD_INCOMPLETE', video_id: null }],
  ['세션 만료', () => j(404, { error: RAW }), { status: 'uncertain', code: 'SESSION_GONE', video_id: null }],
  ['서버 오류', () => j(503, {}), { status: 'uncertain', code: 'CHECK_REJECTED', video_id: null }],
  ['응답 없음', () => { throw new Error(RAW); }, { status: 'uncertain', code: 'CHECK_NO_RESPONSE', video_id: null }],
])('재조회(%s): 같은 세션에 상태만 묻고 파일은 보내지 않는다', async (_n, put, expected) => {
  const w = world(); unsure(w); w.put = put;
  vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', ''); // 잠근 뒤에도 확인은 할 수 있다
  expect(await read(await post(RECHECK))).toMatchObject({ http: 200, ok: true, recorded: true, ...expected });
  expect(w.resolved).toEqual([expected]);
  expect(w.order).toEqual(['PUT']);
  const q = w.google().at(-1)!;
  expect(q).toMatchObject({ url: SESSION, init: { redirect: 'manual', headers: { 'content-range': `bytes */${TEST_ASSET.bytes}` } } });
  expect(q.init.body).toBeUndefined();
  // 확인 결과가 무엇이든 새 업로드는 열리지 않는다
  vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', 'true');
  w.order.length = 0;
  expect(await read(await post(UPLOAD))).toMatchObject({ http: 409, error: 'DUPLICATE' });
  expect(w.order).toEqual([]);
});

it('영상 ID 를 아는 불확실 기록은 그 영상을 읽어 확인한다', async () => {
  const w = world(); unsure(w, VIDEO);
  w.videos = () => j(200, { items: [] });
  expect(await read(await post(RECHECK))).toMatchObject({ status: 'uncertain', code: 'VIDEO_NOT_FOUND', video_id: VIDEO });
  w.videos = () => j(200, { items: [video()] });
  expect(await read(await post(RECHECK))).toMatchObject({ status: 'uploaded_private', video_id: VIDEO });
  expect(w.order).toEqual([]);
  expect(new URL(w.google().at(-1)!.url).searchParams.get('id')).toBe(VIDEO);
});

it('재조회 거부: 대상 아님·동의 없음·공식 채널 아님·열 수 없는 세션', async () => {
  const w = world(); w.grant();
  expect(await read(await post(RECHECK))).toMatchObject({ http: 409, error: 'NOT_RECHECKABLE' });
  unsure(w); w.tokenEnc = null;
  expect(await read(await post(RECHECK))).toMatchObject({ http: 409, error: 'CONSENT_REQUIRED' });
  unsure(w); w.channels = () => j(200, { items: [{ id: OTHER }] });
  expect(await read(await post(RECHECK))).toMatchObject({ http: 409, error: 'CHANNEL_NOT_APPROVED' });
  w.channels = () => j(200, { items: [{ id: OFFICIAL_CHANNEL_ID }] });
  w.row!.sessionEnc = 'v1.a.b.c';
  expect(await read(await post(RECHECK))).toMatchObject({ status: 'uncertain', code: 'SESSION_UNREADABLE' });
  expect(w.order).toEqual([]);
});

it.each<[string, object]>([
  ['정상', video()], ['공개', video({ privacyStatus: 'public' })], ['공개 상태 누락', video({ privacyStatus: undefined })], ['예약', video({ publishAt: '2030-01-01T00:00:00Z' })],
  ['다른 채널', video({}, { snippet: { channelId: OTHER } })], ['거부됨', video({ uploadStatus: 'rejected' })], ['오류 포함', video({}, { error: {} })], ['ID 이상', video({}, { id: RAW })],
])('재조회 판정은 승인된 코어의 판정과 같다: %s', async (_n, body) => {
  const w = world(); w.grant(); w.put = () => j(200, body);
  const pick = ({ status, code, video_id }: Record<string, unknown>) => ({ status, code, video_id });
  const core = pick(await read(await post(UPLOAD)));
  unsure(w);
  expect(pick(await read(await post(RECHECK)))).toEqual(core);
});

it('세션 저장 응답만 유실되면 DB 가 돌려준 uncertain 을 그대로 알린다', async () => {
  const w = world(); w.grant();
  injected.uploads!.saveSession = async () => { throw new Error(RAW); };
  injected.uploads!.finish = async () => 'uncertain';
  expect(await read(await post(UPLOAD))).toMatchObject({ status: 'uncertain', code: 'SESSION_NOT_SAVED', recorded: true });
  expect(w.order).toEqual(['POST']);
});

it('저장 토큰 삭제: 잠김·OAuth 미설정이어도 되고, 원장은 남으며 Google 을 부르지 않는다', async () => {
  const w = world(); unsure(w);
  vi.stubEnv('YOUTUBE_PRIVATE_UPLOAD_ENABLED', '');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', '');
  w.role = 'editor';
  expect(await read(await post({ action: 'forget' }))).toMatchObject({ http: 403 });
  expect(w.tokenEnc).not.toBeNull();
  w.role = 'admin';
  expect(await read(await post({ action: 'forget' }))).toEqual({ status: 200, http: 200, ok: true });
  expect(injected.uploads!.deleteGrant).toHaveBeenCalledExactlyOnceWith(ACTOR);
  expect(w.tokenEnc).toBeNull();
  expect(w.row!.status).toBe('uncertain');
  expect(w.google()).toHaveLength(0);
  // 다시 동의하면 같은 기록을 재조회할 수 있다
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', SECRET);
  expect(await read(await post(RECHECK))).toMatchObject({ http: 409, error: 'CONSENT_REQUIRED' });
  w.grant();
  expect(await read(await post(RECHECK))).toMatchObject({ http: 200, status: 'uploaded_private' });
});

// ---- 상태·경로·DB 계약 ----
it('상태 조회: 잠금·설정·자산만 알려주고 Google 을 부르지 않는다', async () => {
  const w = world(); w.grant();
  expect(await read(await post(null, { method: 'GET' }))).toMatchObject({ http: 200, configured: true, enabled: true, asset: { sha256: TEST_ASSET.sha256, valid: true }, grant: {}, uploads: [] });
  injected.uploads!.status = async () => { throw new Error(RAW); };
  expect(await read(await post(null, { method: 'GET' }))).toMatchObject({ http: 502, error: 'UPLOAD_STORE_UNREACHABLE' });
  injected.uploads = null;
  expect(await read(await post(null, { method: 'GET' }))).toMatchObject({ http: 200, configured: false, grant: null });
  expect(w.google()).toHaveLength(0);
  expect([config.path, config.method]).toEqual(['/api/youtube-upload', ['GET', 'POST']]);
});

it('저장소가 보내는 함수·인자 이름은 마이그레이션과 같고, 참이 아닌 응답은 저장 실패다', async () => {
  const { uploadStore } = await vi.importActual<typeof import('../netlify/lib/youtube/upload-store')>('../netlify/lib/youtube/upload-store');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  expect(uploadStore()).toBeNull();
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-fake');
  const sent: Record<string, string[]> = {};
  vi.stubGlobal('fetch', async (url: string, i: RequestInit) => { sent[url.split('/rpc/')[1]] = Object.keys(JSON.parse(String(i.body)) as object).sort(); return j(200, 'true'); });
  const s = uploadStore()!, o: Outcome = { status: 'uncertain', code: 'X', video_id: null };
  await s.status(); await s.saveGrant(ACTOR, 'c', 'e', 1); await s.grant(1); await s.begin(ACTOR, 'h', 1); await s.recheck(ACTOR, ID); await s.resolve(ACTOR, ID, { ...o, status: 'uncertain' }); await s.deleteGrant(ACTOR); await s.finish(ID, o);
  expect(await s.saveSession(ID, 'e')).toBe(false);
  const sql = readFileSync('supabase/migrations/20261231000200_youtube_upload.sql', 'utf8');
  const defined = Object.fromEntries([...sql.matchAll(/create function public\.(\w+)\(([^)]*)\)/g)].map((m) => [m[1], [...m[2].matchAll(/(p_\w+)/g)].map((x) => x[1]).sort()]));
  expect(sent).toEqual(defined);
  expect(sql).toContain(`'${OFFICIAL_CHANNEL_ID}'`);
});
