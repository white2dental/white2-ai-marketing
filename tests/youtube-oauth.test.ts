// YouTube OAuth 코어: 가상 키·코드·토큰, 모의 Supabase·Google(실제 호출 없음)
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import callbackFn, { config as callbackConfig } from '../netlify/functions/youtube-oauth-callback';
import startFn, { config as startConfig } from '../netlify/functions/youtube-oauth-start';
import {
  CALLBACK_PATH, COOKIE, OFFICIAL_CHANNEL_ID, REDIRECT_URI, SCOPE, START_PATH, STATE_TTL_MS, handleCallback, handleStart, type StateStore,
} from '../netlify/lib/youtube/oauth';

const ORIGIN = 'https://white2-ai-marketing.netlify.app', SUPA = 'https://fake.supabase.test';
const JWT = 'admin-session-fake', CODE = 'fake-auth-code', GTOKEN = 'fake-google-access', SECRET = 'fake-client-secret';
const T0 = 1_800_000_000_000;
const OK = 'CHANNEL_VERIFIED_NOT_CONNECTED';
const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });

type Reply = () => Response | Promise<Response>;
function world() {
  const w = {
    now: T0, role: 'admin', userId: 'u1', active: true, calls: [] as { url: string; init: RequestInit }[],
    profile: null as Reply | null,
    token: (() => j(200, { access_token: GTOKEN, token_type: 'Bearer', expires_in: 3599, scope: SCOPE })) as Reply,
    channels: (() => j(200, { items: [{ id: OFFICIAL_CHANNEL_ID }] })) as Reply,
    used: new Map<string, number>(),
  };
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    w.calls.push({ url, init });
    if (url === `${SUPA}/rest/v1/rpc/get_my_admin_profile`) return w.profile ? w.profile() : j(200, { user_id: w.userId, role: w.role, is_active: w.active });
    if (url === 'https://oauth2.googleapis.com/token') return w.token();
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels?')) return w.channels();
    throw new Error(`예상하지 않은 호출: ${url}`);
  }) as typeof fetch;
  const store: StateStore = {
    claimOnce: async (h, exp) => { if (w.used.has(h)) return false; w.used.set(h, exp); return true; },
  };
  const deps = { store: store as StateStore | null, fetchFn, now: () => w.now };
  return Object.assign(w, { deps, googleCalls: () => w.calls.filter((c) => c.url.includes('googleapis.com')) });
}
type World = ReturnType<typeof world>;

const startReq = (o: { auth?: string | null; origin?: string; method?: string } = {}) => new Request(`${o.origin ?? ORIGIN}${START_PATH}`, {
  method: o.method ?? 'POST', headers: o.auth === null ? {} : { authorization: `Bearer ${o.auth ?? JWT}` },
});
const cbReq = (query: Record<string, string> | string, cookie: string | null) =>
  new Request(`${ORIGIN}${CALLBACK_PATH}?${typeof query === 'string' ? query : new URLSearchParams(query)}`, { headers: cookie ? { cookie } : {} });
async function begin(w: World) {
  const res = await handleStart(startReq(), w.deps);
  expect(res.status).toBe(200);
  const url = new URL(((await res.json()) as { authorize_url: string }).authorize_url);
  const setCookie = res.headers.get('set-cookie')!;
  return { url, state: url.searchParams.get('state')!, setCookie, cookie: setCookie.split(';')[0] };
}
/** 콜백 응답은 어떤 경우에도 코드·토큰·비밀 없이 쿠키를 지우는 303 */
async function finish(w: World, req: Request) {
  const res = await handleCallback(req, w.deps);
  expect(res.status).toBe(303);
  expect(res.headers.get('set-cookie')).toMatch(new RegExp(`^${COOKIE}=;.*Max-Age=0$`));
  expect(res.headers.get('cache-control')).toBe('no-store');
  const all = JSON.stringify([...res.headers]) + (await res.text());
  for (const s of [CODE, GTOKEN, SECRET, JWT]) expect(all).not.toContain(s);
  const m = /^\/\?youtube_oauth=([A-Z_]+)$/.exec(res.headers.get('location')!);
  expect(m).not.toBeNull();
  return m![1];
}

beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', SUPA);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-fake');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_ID', 'fake.apps.googleusercontent.com');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', SECRET);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('시작: 최소 권한·고정 redirect URI·PKCE, 비밀·세션은 암호화 쿠키 밖으로 나가지 않음', async () => {
  const w = world(), s = await begin(w);
  expect(s.url.origin + s.url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(Object.fromEntries(s.url.searchParams)).toEqual({
    client_id: 'fake.apps.googleusercontent.com', redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE, state: s.state,
    code_challenge: expect.stringMatching(/^[\w-]{43}$/), code_challenge_method: 'S256', access_type: 'online', prompt: 'select_account consent',
  });
  expect(REDIRECT_URI).toBe('https://white2-ai-marketing.netlify.app/api/youtube-oauth/callback');
  expect(s.setCookie).toMatch(/; Path=\/api\/youtube-oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  const raw = Buffer.from(s.cookie.slice(COOKIE.length + 1), 'base64url').toString('latin1');
  for (const x of [JWT, SECRET, 'userId']) expect(s.url.href + s.cookie + raw).not.toContain(x);
  expect(w.googleCalls()).toHaveLength(0);
});

it('콜백: 교환·채널 조회 계약, PKCE 일치, 공식 채널이면 확인(연동 아님)', async () => {
  const w = world(), s = await begin(w);
  expect(await finish(w, cbReq({ state: s.state, code: CODE }, s.cookie))).toBe(OK);
  const [ex, ch] = w.googleCalls();
  const form = Object.fromEntries(new URLSearchParams(String(ex.init.body)));
  expect(form).toEqual({ grant_type: 'authorization_code', code: CODE, redirect_uri: REDIRECT_URI,
    client_id: 'fake.apps.googleusercontent.com', client_secret: SECRET, code_verifier: expect.any(String) });
  expect(createHash('sha256').update(form.code_verifier).digest('base64url')).toBe(s.url.searchParams.get('code_challenge'));
  expect(Object.fromEntries(new URL(ch.url).searchParams)).toEqual({ part: 'id', mine: 'true', maxResults: '50' });
  expect(ch.init.headers).toEqual({ authorization: `Bearer ${GTOKEN}` });
  // 저장소에는 state 해시와 만료 시각만
  expect([...w.used]).toEqual([[createHash('sha256').update(s.state).digest('hex'), T0 + STATE_TTL_MS]]);
});

it('state 1회: 같은 콜백 재전송·동시 요청은 한 번만 통과', async () => {
  const w = world(), s = await begin(w), q = { state: s.state, code: CODE };
  const r = await Promise.all([finish(w, cbReq(q, s.cookie)), finish(w, cbReq(q, s.cookie))]);
  expect(r.sort()).toEqual([OK, 'STATE_ALREADY_USED']);
  expect(await finish(w, cbReq(q, s.cookie))).toBe('STATE_ALREADY_USED');
  expect(w.googleCalls()).toHaveLength(2);
});

it('사용자 거부도 state 를 소모', async () => {
  const w = world(), s = await begin(w);
  expect(await finish(w, cbReq({ state: s.state, error: 'access_denied' }, s.cookie))).toBe('CONSENT_DENIED');
  expect(await finish(w, cbReq({ state: s.state, code: CODE }, s.cookie))).toBe('STATE_ALREADY_USED');
  expect(w.googleCalls()).toHaveLength(0);
});

it('state·쿠키 결합: 누락·변조·다른 흐름·중복·만료는 Google 호출 전에 거부', async () => {
  const w = world(), a = await begin(w), b = await begin(w);
  const i = COOKIE.length + 40, bad = a.cookie.slice(0, i) + (a.cookie[i] === 'A' ? 'B' : 'A') + a.cookie.slice(i + 1);
  for (const r of [
    cbReq({ code: CODE }, a.cookie), cbReq({ state: a.state, code: CODE }, null), cbReq({ state: 'x', code: CODE }, a.cookie),
    cbReq({ state: b.state, code: CODE }, a.cookie), cbReq({ state: a.state, code: CODE }, bad), cbReq({ state: a.state, code: CODE }, `${COOKIE}=AAAA`),
    cbReq(`state=${a.state}&state=${a.state}&code=${CODE}`, a.cookie), cbReq({ state: a.state, code: CODE }, `${a.cookie}; ${b.cookie}`),
  ]) expect(await finish(w, r)).toBe('STATE_INVALID');
  w.now = T0 + STATE_TTL_MS;
  expect(await finish(w, cbReq({ state: a.state, code: CODE }, a.cookie))).toBe('STATE_EXPIRED');
  expect(w.googleCalls()).toHaveLength(0);
  w.now = T0 + STATE_TTL_MS - 1;
  expect(await finish(w, cbReq({ state: a.state, code: CODE }, a.cookie))).toBe(OK);
});

it.each<[string, (w: World) => void, string]>([
  ['다른 사용자', (w) => { w.userId = 'u2'; }, 'ADMIN_SESSION_INVALID'],
  ['권한 강등', (w) => { w.role = 'editor'; }, 'ADMIN_SESSION_INVALID'],
  ['비활성', (w) => { w.active = false; }, 'ADMIN_SESSION_INVALID'],
  ['세션 만료', (w) => { w.profile = () => j(401, {}); }, 'ADMIN_SESSION_INVALID'],
  ['확인 불가', (w) => { w.profile = () => j(500, {}); }, 'ADMIN_CHECK_UNREACHABLE'],
  ['저장소 오류', (w) => { w.deps.store = { claimOnce: () => Promise.reject(new Error('down')) }; }, 'STATE_STORE_UNREACHABLE'],
])('콜백 시점 재확인: %s → Google 호출 없음', async (_n, change, expected) => {
  const w = world(), s = await begin(w);
  change(w);
  expect(await finish(w, cbReq({ state: s.state, code: CODE }, s.cookie))).toBe(expected);
  expect(w.googleCalls()).toHaveLength(0);
});

it.each(['', `code=&`, `code=${CODE}&code=other&`])('code 누락·빈 값·중복 거부 (%s)', async (q) => {
  const w = world(), s = await begin(w);
  expect(await finish(w, cbReq(`${q}state=${s.state}`, s.cookie))).toBe('CODE_INVALID');
  expect(w.googleCalls()).toHaveLength(0);
});

const tok = (x: object) => (w: World) => { w.token = () => j(200, { access_token: GTOKEN, scope: SCOPE, ...x }); };
const chan = (b: unknown) => (w: World) => { w.channels = () => j(200, b); };
it.each<[string, (w: World) => void, string, number]>([
  ['교환 거부(본문에 코드)', (w) => { w.token = () => j(400, { error: 'invalid_grant', error_description: CODE }); }, 'TOKEN_EXCHANGE_FAILED', 1],
  ['교환 네트워크 오류', (w) => { w.token = () => { throw new TypeError(CODE); }; }, 'TOKEN_EXCHANGE_FAILED', 1],
  ['교환 깨진 응답', (w) => { w.token = () => new Response('{"x'); }, 'TOKEN_EXCHANGE_FAILED', 1],
  ['토큰 없음', tok({ access_token: undefined }), 'TOKEN_EXCHANGE_FAILED', 1],
  ['권한 없음', tok({ scope: undefined }), 'SCOPE_MISMATCH', 1],
  ['더 넓은 권한', tok({ scope: `${SCOPE} https://www.googleapis.com/auth/youtube.upload` }), 'SCOPE_MISMATCH', 1],
  ['채널 조회 거부', (w) => { w.channels = () => j(403, { error: GTOKEN }); }, 'CHANNEL_LOOKUP_FAILED', 2],
  ['채널 없음', chan({ items: [] }), 'CHANNEL_NOT_APPROVED', 2],
  ['items 누락', chan({}), 'CHANNEL_NOT_APPROVED', 2],
  ['다른 채널', chan({ items: [{ id: 'UCaaaaaaaaaaaaaaaaaaaaaa' }] }), 'CHANNEL_NOT_APPROVED', 2],
  ['대소문자만 다른 ID', chan({ items: [{ id: OFFICIAL_CHANNEL_ID.toLowerCase() }] }), 'CHANNEL_NOT_APPROVED', 2],
  ['공식 채널 + 다른 채널', chan({ items: [{ id: OFFICIAL_CHANNEL_ID }, { id: 'UCb' }] }), 'CHANNEL_NOT_APPROVED', 2],
])('Google 응답: %s', async (_n, change, expected, calls) => {
  const w = world(), s = await begin(w);
  change(w);
  expect(await finish(w, cbReq({ state: s.state, code: CODE }, s.cookie))).toBe(expected);
  expect(w.googleCalls()).toHaveLength(calls);
});

it.each<[string, (w: World) => Request, number, string]>([
  ['GET', () => startReq({ method: 'GET' }), 405, 'method_not_allowed'],
  ['토큰 없음', () => startReq({ auth: null }), 401, 'unauthorized'],
  ['editor', (w) => { w.role = 'editor'; return startReq(); }, 403, 'forbidden'],
  ['비활성', (w) => { w.active = false; return startReq(); }, 403, 'forbidden'],
  ['Supabase 오류', (w) => { w.profile = () => j(500, {}); return startReq(); }, 502, 'upstream_unreachable'],
  ['ID 미설정', () => { vi.stubEnv('YOUTUBE_OAUTH_CLIENT_ID', ''); return startReq(); }, 503, 'NOT_CONFIGURED'],
  ['비밀 미설정', () => { vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', ' '); return startReq(); }, 503, 'NOT_CONFIGURED'],
  ['저장소 없음', (w) => { w.deps.store = null; return startReq(); }, 503, 'STATE_STORE_NOT_CONFIGURED'],
  ['다른 호스트', () => startReq({ origin: 'https://deploy-preview-1--x.netlify.app' }), 409, 'WRONG_HOST'],
  ['쿠키 한도 초과', () => startReq({ auth: 'a'.repeat(4000) }), 409, 'SESSION_TOO_LARGE'],
])('시작 거부: %s', async (_n, make, status, error) => {
  const w = world(), req = make(w), res = await handleStart(req, w.deps);
  expect(res.status).toBe(status);
  expect(await res.json()).toMatchObject({ ok: false, error });
  expect(res.headers.get('set-cookie')).toBeNull();
});

it('배포 함수: 경로 일치, state 저장소 연결 전에는 시작·콜백 모두 거부', async () => {
  expect([startConfig.path, startConfig.method]).toEqual([START_PATH, 'POST']);
  expect([callbackConfig.path, callbackConfig.method]).toEqual([CALLBACK_PATH, 'GET']);
  const w = world(), s = await begin(w);
  vi.stubGlobal('fetch', w.deps.fetchFn);
  expect(await (await startFn(startReq())).json()).toMatchObject({ error: 'STATE_STORE_NOT_CONFIGURED' });
  expect((await callbackFn(cbReq({ state: s.state, code: CODE }, s.cookie))).headers.get('location')).toBe('/?youtube_oauth=STATE_STORE_NOT_CONFIGURED');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', '');
  expect((await callbackFn(cbReq({ state: s.state, code: CODE }, s.cookie))).headers.get('location')).toBe('/?youtube_oauth=NOT_CONFIGURED');
  expect(w.googleCalls()).toHaveLength(0);
});
