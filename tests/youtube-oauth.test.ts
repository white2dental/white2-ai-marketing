// YouTube OAuth: 배포되는 두 함수의 진입점을 그대로 호출. 저장소는 두 함수의 공통 주입 지점(state-store)에서만 바꾼다.
// 가상 키·코드·토큰, 모의 Supabase·Google(실제 호출 없음)
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import callbackFn, { config as callbackConfig } from '../netlify/functions/youtube-oauth-callback';
import startFn, { config as startConfig } from '../netlify/functions/youtube-oauth-start';
import { CALLBACK_PATH, COOKIE, OFFICIAL_CHANNEL_ID, REDIRECT_URI, SCOPE, START_PATH, STATE_TTL_MS } from '../netlify/lib/youtube/oauth';
import type { StateStore } from '../netlify/lib/youtube/state-store';
import { signInFresh } from '../src/auth/signInFresh';

const injected = vi.hoisted(() => ({ store: null as StateStore | null }));
vi.mock('../netlify/lib/youtube/state-store', () => ({ stateStore: () => injected.store }));

const ORIGIN = 'https://white2-ai-marketing.netlify.app', SUPA = 'https://fake.supabase.test';
const CODE = 'fake-auth-code', GTOKEN = 'fake-google-access', SECRET = 'fake-client-secret';
const T0 = 1_800_000_000_000;
const OK = 'CHANNEL_VERIFIED_NOT_CONNECTED';
const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
/** 가상 로그인 토큰. n 은 같은 세션의 갱신된 토큰을 흉내 낸다 */
const jwt = (sub: string, session_id?: string, n = 0) => `${b64({ alg: 'none' })}.${b64({ sub, session_id, n })}.sig`;
const LOGIN = jwt('u1', 's1');

type Reply = () => Response | Promise<Response>;
function world() {
  const w = {
    now: T0, role: 'admin', active: true, calls: [] as { url: string; init: RequestInit }[],
    /** Supabase Auth 에 살아 있는 세션(로그아웃하면 삭제) */
    sessions: new Map([['s1', 'u1']]),
    /** 저장소 계약대로: 발급 → 만료 기록, 소모 → 삭제에 성공한 한 번만 true */
    states: new Map<string, number>(),
    auth: null as Reply | null, profile: null as Reply | null, logout: null as Reply | null,
    token: (() => j(200, { access_token: GTOKEN, token_type: 'Bearer', expires_in: 3599, scope: SCOPE })) as Reply,
    channels: (() => j(200, { items: [{ id: OFFICIAL_CHANNEL_ID }] })) as Reply,
  };
  injected.store = {
    issue: async (h) => { w.states.set(h, w.now + STATE_TTL_MS); },
    consume: async (h) => { const exp = w.states.get(h); return w.states.delete(h) && exp! > w.now; },
  };
  const fetchFn = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input), h = Object.fromEntries(new Headers(init.headers));
    w.calls.push({ url, init });
    const claim = () => JSON.parse(Buffer.from(h.authorization.split('.')[1], 'base64url').toString()) as { sub: string; session_id?: string };
    if (url === `${SUPA}/auth/v1/user`) {
      if (w.auth) return w.auth();
      const c = claim();
      return c.session_id && w.sessions.get(c.session_id) !== c.sub ? j(403, { error_code: 'session_not_found' }) : j(200, { id: c.sub });
    }
    if (url === `${SUPA}/rest/v1/rpc/get_my_admin_profile`) return w.profile ? w.profile() : j(200, { user_id: claim().sub, role: w.role, is_active: w.active });
    // 브라우저(supabase-js)의 로그아웃·비밀번호 로그인. 로그아웃은 그 사용자의 세션을 모두 지운다(global)
    if (url === `${SUPA}/auth/v1/logout?scope=global`) {
      if (w.logout) return w.logout();
      const { sub } = claim();
      for (const [sid, uid] of w.sessions) if (uid === sub) w.sessions.delete(sid);
      return new Response(null, { status: 204 });
    }
    if (url === `${SUPA}/auth/v1/token?grant_type=password`) {
      w.sessions.set('s2', 'u2');
      return j(200, { access_token: jwt('u2', 's2'), refresh_token: 'r2', token_type: 'bearer', expires_in: 3600, user: { id: 'u2' } });
    }
    if (url === 'https://oauth2.googleapis.com/token') return w.token();
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels?')) return w.channels();
    throw new Error(`예상하지 않은 호출: ${url}`);
  };
  vi.stubGlobal('fetch', fetchFn);
  vi.spyOn(Date, 'now').mockImplementation(() => w.now);
  return Object.assign(w, { googleCalls: () => w.calls.filter((c) => c.url.includes('googleapis.com')) });
}
type World = ReturnType<typeof world>;

const startReq = (o: { auth?: string | null; origin?: string; method?: string } = {}) => new Request(`${o.origin ?? ORIGIN}${START_PATH}`, {
  method: o.method ?? 'POST', headers: o.auth === null ? {} : { authorization: `Bearer ${o.auth ?? LOGIN}` },
});
const cbReq = (query: Record<string, string> | string, cookie: string | null) =>
  new Request(`${ORIGIN}${CALLBACK_PATH}?${typeof query === 'string' ? query : new URLSearchParams(query)}`, { headers: cookie ? { cookie } : {} });
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0];

async function begin() {
  const res = await startFn(startReq());
  expect(res.status).toBe(200);
  const url = new URL(((await res.json()) as { authorize_url: string }).authorize_url);
  return { url, state: url.searchParams.get('state')!, setCookie: res.headers.get('set-cookie')!, cookie: cookieOf(res) };
}
/** 응답 어디에도 코드·토큰·비밀이 평문으로 없음(쿠키는 디코딩해서도 확인) */
async function noLeak(res: Response) {
  const text = await res.clone().text();
  const all = JSON.stringify([...res.headers]) + text + Buffer.from(cookieOf(res).slice(COOKIE.length + 1), 'base64url').toString('latin1');
  for (const s of [CODE, GTOKEN, SECRET, LOGIN]) expect(all).not.toContain(s);
  expect(res.headers.get('cache-control')).toBe('no-store');
}
/** 콜백 GET: 항상 303, 결과 코드만. 계속할 때만 새 쿠키, 그 밖에는 삭제 */
async function receive(req: Request) {
  const res = await callbackFn(req);
  expect(res.status).toBe(303);
  await noLeak(res);
  const result = /^\/\?youtube_oauth=([A-Z_]+)$/.exec(res.headers.get('location')!)![1];
  if (result !== 'CONFIRM_REQUIRED') expect(res.headers.get('set-cookie')).toMatch(new RegExp(`^${COOKIE}=;.*Max-Age=0$`));
  return { result, cookie: cookieOf(res), setCookie: res.headers.get('set-cookie')! };
}
/** 콜백 POST: 브라우저의 현재 로그인 토큰으로 마무리 */
async function complete(cookie: string | null, login: string | null = LOGIN) {
  const headers = { ...(cookie && { cookie }), ...(login && { authorization: `Bearer ${login}` }) };
  const res = await callbackFn(new Request(`${ORIGIN}${CALLBACK_PATH}`, { method: 'POST', headers }));
  await noLeak(res);
  expect(res.headers.get('set-cookie')).toMatch(new RegExp(`^${COOKIE}=;.*Max-Age=0$`));
  const body = (await res.json()) as { ok: boolean; result: string };
  expect([res.status, body.ok]).toEqual(body.result === OK ? [200, true] : [409, false]);
  return body.result;
}
/** 시작 → 동의 → 콜백 GET 까지. 마무리(POST)에 쓸 쿠키를 돌려준다 */
async function consented() {
  const s = await begin(), r = await receive(cbReq({ state: s.state, code: CODE }, s.cookie));
  expect(r.result).toBe('CONFIRM_REQUIRED');
  return { ...s, received: r.cookie, receivedSetCookie: r.setCookie };
}

beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', SUPA);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-fake');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_ID', 'fake.apps.googleusercontent.com');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', SECRET);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('함수 경로·메서드', () => {
  expect([startConfig.path, startConfig.method]).toEqual([START_PATH, 'POST']);
  expect([callbackConfig.path, callbackConfig.method]).toEqual([CALLBACK_PATH, ['GET', 'POST']]);
});

it('시작: 최소 권한·고정 redirect URI·PKCE, 비밀·세션은 암호화 쿠키 밖으로 나가지 않음', async () => {
  const w = world(), s = await begin();
  expect(s.url.origin + s.url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(Object.fromEntries(s.url.searchParams)).toEqual({
    client_id: 'fake.apps.googleusercontent.com', redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE, state: s.state,
    code_challenge: expect.stringMatching(/^[\w-]{43}$/), code_challenge_method: 'S256', access_type: 'online', prompt: 'select_account consent',
  });
  expect(REDIRECT_URI).toBe('https://white2-ai-marketing.netlify.app/api/youtube-oauth/callback');
  expect(s.setCookie).toMatch(/; Path=\/api\/youtube-oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  const raw = Buffer.from(s.cookie.slice(COOKIE.length + 1), 'base64url').toString('latin1');
  for (const x of [LOGIN, SECRET, 'userId']) expect(s.url.href + s.cookie + raw).not.toContain(x);
  // 저장소에는 state 해시만
  expect([...w.states.keys()]).toEqual([hash(s.state)]);
  expect(JSON.stringify(w.calls)).not.toContain(s.state);
  expect(w.googleCalls()).toHaveLength(0);
});

it('모의 성공: GET 은 Google 을 부르지 않고, POST 에서 교환·채널 조회(PKCE 일치)', async () => {
  const w = world(), s = await consented();
  expect(w.googleCalls()).toHaveLength(0);
  expect(s.receivedSetCookie).toMatch(/; Path=\/api\/youtube-oauth; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  expect(await complete(s.received)).toBe(OK);
  const [ex, ch] = w.googleCalls();
  const form = Object.fromEntries(new URLSearchParams(String(ex.init.body)));
  expect(form).toEqual({ grant_type: 'authorization_code', code: CODE, redirect_uri: REDIRECT_URI,
    client_id: 'fake.apps.googleusercontent.com', client_secret: SECRET, code_verifier: expect.any(String) });
  expect(createHash('sha256').update(form.code_verifier).digest('base64url')).toBe(s.url.searchParams.get('code_challenge'));
  expect(Object.fromEntries(new URL(ch.url).searchParams)).toEqual({ part: 'id', mine: 'true', maxResults: '50' });
  expect(ch.init.headers).toEqual({ authorization: `Bearer ${GTOKEN}` });
  expect(w.states.size).toBe(0);
});

it('state 1회: 동시 요청·재전송·콜백 주소 재방문은 한 번만 통과', async () => {
  const w = world(), s = await consented();
  const r = await Promise.all([complete(s.received), complete(s.received)]);
  expect(r.sort()).toEqual([OK, 'STATE_ALREADY_USED']);
  expect(await complete(s.received)).toBe('STATE_ALREADY_USED');
  const again = await receive(cbReq({ state: s.state, code: CODE }, s.cookie));
  expect(await complete(again.cookie)).toBe('STATE_ALREADY_USED');
  expect(w.googleCalls()).toHaveLength(2);
});

it('사용자 거부도 state 를 소모', async () => {
  const w = world(), s = await begin();
  expect((await receive(cbReq({ state: s.state, error: 'access_denied' }, s.cookie))).result).toBe('CONSENT_DENIED');
  const r = await receive(cbReq({ state: s.state, code: CODE }, s.cookie));
  expect(await complete(r.cookie)).toBe('STATE_ALREADY_USED');
  expect(w.googleCalls()).toHaveLength(0);
});

it('state·쿠키 결합: 누락·변조·다른 흐름·중복·다른 단계·만료는 Google 호출 전에 거부', async () => {
  const w = world(), a = await begin(), b = await begin();
  const i = COOKIE.length + 40, bad = a.cookie.slice(0, i) + (a.cookie[i] === 'A' ? 'B' : 'A') + a.cookie.slice(i + 1);
  for (const q of [
    cbReq({ code: CODE }, a.cookie), cbReq({ state: a.state, code: CODE }, null), cbReq({ state: 'x', code: CODE }, a.cookie),
    cbReq({ state: b.state, code: CODE }, a.cookie), cbReq({ state: a.state, code: CODE }, bad), cbReq({ state: a.state, code: CODE }, `${COOKIE}=AAAA`),
    cbReq(`state=${a.state}&state=${a.state}&code=${CODE}`, a.cookie), cbReq({ state: a.state, code: CODE }, `${a.cookie}; ${b.cookie}`),
  ]) expect((await receive(q)).result).toBe('STATE_INVALID');
  const { cookie: received } = await receive(cbReq({ state: a.state, code: CODE }, a.cookie));
  expect((await receive(cbReq({ state: a.state, code: CODE }, received))).result).toBe('STATE_INVALID');
  for (const c of [null, a.cookie, `${COOKIE}=AAAA`]) expect(await complete(c)).toBe('STATE_INVALID');
  w.now = T0 + STATE_TTL_MS;
  expect((await receive(cbReq({ state: a.state, code: CODE }, a.cookie))).result).toBe('STATE_EXPIRED');
  expect(await complete(received)).toBe('STATE_EXPIRED');
  expect(w.googleCalls()).toHaveLength(0);
  w.now = T0 + STATE_TTL_MS - 1;
  expect(await complete(received)).toBe(OK);
});

// 시작 토큰(LOGIN)은 아래 모든 경우에 만료 전이고 관리자 프로필 조회도 통과한다
it.each<[string, (w: World) => void, string | null]>([
  ['로그아웃(토큰은 만료 전)', (w) => { w.sessions.delete('s1'); }, LOGIN],
  ['로그아웃 뒤 토큰 없음', (w) => { w.sessions.delete('s1'); }, null],
  ['다른 관리자 계정으로 전환(시작 세션은 살아 있음)', (w) => { w.sessions.set('s2', 'u2'); }, jwt('u2', 's2')],
  ['같은 계정으로 다시 로그인(세션 교체)', (w) => { w.sessions.delete('s1'); w.sessions.set('s3', 'u1'); }, jwt('u1', 's3')],
  ['세션 번호 없는 토큰', () => {}, jwt('u1')],
  ['권한 강등', (w) => { w.role = 'editor'; }, LOGIN],
  ['비활성', (w) => { w.active = false; }, LOGIN],
])('현재 세션 결합: %s → Google 호출 없이 거부하고 state 소모', async (_n, change, login) => {
  const w = world(), s = await consented();
  change(w);
  expect(await complete(s.received, login)).toBe('ADMIN_SESSION_INVALID');
  expect(await complete(s.received)).toBe('STATE_ALREADY_USED');
  expect(w.googleCalls()).toHaveLength(0);
});

/** 시작 계정(u1)으로 로그인해 둔 브라우저. 앱과 같은 supabase-js 를 쓴다 */
function browser(w: World) {
  const key = 'sb-test', data = new Map([[key, JSON.stringify({
    access_token: LOGIN, refresh_token: 'r1', token_type: 'bearer', expires_in: 3600, expires_at: w.now / 1000 + 3600, user: { id: 'u1' },
  })]]);
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
  const { auth } = createClient(SUPA, 'anon-fake', { auth: { storage, storageKey: key, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false } });
  return { auth, current: async () => (await auth.getSession()).data.session?.access_token };
}

it('계정 전환 뒤 이전 토큰: 앱 로그인이 이전 세션을 폐기하므로 관리자 권한이 남아 있어도 Google 호출 0회', async () => {
  const w = world(), s = await consented(), b = browser(w);
  expect(await b.current()).toBe(LOGIN);
  expect(await signInFresh(b.auth, 'second@example.test', 'fake-password')).toBeNull();
  expect(await b.current()).toBe(jwt('u2', 's2'));
  expect([...w.sessions]).toEqual([['s2', 'u2']]);
  expect(await complete(s.received, LOGIN)).toBe('ADMIN_SESSION_INVALID');
  expect(await complete(s.received, LOGIN)).toBe('STATE_ALREADY_USED');
  expect(w.googleCalls()).toHaveLength(0);
});

it('이전 세션 폐기에 실패하면 계정을 바꾸지 않고, 다시 시도하면 폐기 후 전환', async () => {
  const w = world(), b = browser(w);
  w.logout = () => j(500, {});
  expect(await signInFresh(b.auth, 'second@example.test', 'fake-password')).not.toBeNull();
  expect(await b.current()).toBe(LOGIN);
  expect(w.calls.some((c) => c.url.includes('grant_type=password'))).toBe(false);
  w.logout = null;
  expect(await signInFresh(b.auth, 'second@example.test', 'fake-password')).toBeNull();
  expect([...w.sessions.keys()]).toEqual(['s2']);
});

it('실제 주입 지점은 운영 저장소 연결 전까지 null(미연동 → 두 함수 모두 거부)', async () => {
  const real = await vi.importActual<typeof import('../netlify/lib/youtube/state-store')>('../netlify/lib/youtube/state-store');
  expect(real.stateStore()).toBeNull();
});

it('같은 세션의 갱신된 로그인 토큰은 통과', async () => {
  world();
  const s = await consented();
  expect(await complete(s.received, jwt('u1', 's1', 1))).toBe(OK);
});

it.each<[string, (w: World) => void, string]>([
  ['세션 확인 불가', (w) => { w.auth = () => j(500, {}); }, 'ADMIN_CHECK_UNREACHABLE'],
  ['프로필 확인 불가', (w) => { w.profile = () => j(500, {}); }, 'ADMIN_CHECK_UNREACHABLE'],
  ['저장소 오류', () => { injected.store!.consume = async () => { throw new Error('x'); }; }, 'STATE_STORE_UNREACHABLE'],
  ['저장소가 true 가 아닌 값', () => { injected.store!.consume = async () => 'true' as never; }, 'STATE_ALREADY_USED'],
  ['저장소 없음', () => { injected.store = null; }, 'STATE_STORE_NOT_CONFIGURED'],
  ['클라이언트 미설정', () => { vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', ''); }, 'NOT_CONFIGURED'],
])('마무리 거부: %s → Google 호출 없음', async (_n, change, expected) => {
  const w = world(), s = await consented();
  change(w);
  expect(await complete(s.received)).toBe(expected);
  expect(w.googleCalls()).toHaveLength(0);
});

it('콜백 GET 도 미설정이면 거부', async () => {
  world();
  const s = await begin(), q = () => cbReq({ state: s.state, code: CODE }, s.cookie);
  injected.store = null;
  expect((await receive(q())).result).toBe('STATE_STORE_NOT_CONFIGURED');
  vi.stubEnv('YOUTUBE_OAUTH_CLIENT_SECRET', '');
  expect((await receive(q())).result).toBe('NOT_CONFIGURED');
});

it.each(['', `code=&`, `code=${CODE}&code=other&`, `code=${'a'.repeat(1025)}&`])('code 누락·빈 값·중복·과대 거부 (%#)', async (q) => {
  const w = world(), s = await begin();
  expect((await receive(cbReq(`${q}state=${s.state}`, s.cookie))).result).toBe('CODE_INVALID');
  expect(w.states.size).toBe(0);
  expect(w.googleCalls()).toHaveLength(0);
});

it('최대 길이 코드도 쿠키 한도(4096바이트) 안', async () => {
  world();
  const s = await begin();
  expect((await receive(cbReq({ state: s.state, code: 'a'.repeat(1024) }, s.cookie))).setCookie.length).toBeLessThan(4096);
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
  ['공식 채널 1건 + 다음 페이지', chan({ items: [{ id: OFFICIAL_CHANNEL_ID }], nextPageToken: 'p2' }), 'CHANNEL_NOT_APPROVED', 2],
])('Google 응답: %s', async (_n, change, expected, calls) => {
  const w = world(), s = await consented();
  change(w);
  expect(await complete(s.received)).toBe(expected);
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
  ['저장소 없음', () => { injected.store = null; return startReq(); }, 503, 'STATE_STORE_NOT_CONFIGURED'],
  ['저장소 오류', () => { injected.store!.issue = async () => { throw new Error('x'); }; return startReq(); }, 503, 'STATE_STORE_UNREACHABLE'],
  ['로그아웃된 세션', (w) => { w.sessions.clear(); return startReq(); }, 403, 'forbidden'],
  ['다른 호스트', () => startReq({ origin: 'https://deploy-preview-1--x.netlify.app' }), 409, 'WRONG_HOST'],
])('시작 거부: %s', async (_n, make, status, error) => {
  const w = world(), req = make(w), res = await startFn(req);
  expect(res.status).toBe(status);
  expect(await res.json()).toMatchObject({ ok: false, error });
  expect(res.headers.get('set-cookie')).toBeNull();
});
