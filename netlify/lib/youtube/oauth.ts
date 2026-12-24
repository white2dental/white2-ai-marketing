/**
 * YouTube 공식 채널 OAuth(읽기 전용) 시작/콜백 코어 — 서버 전용. 계약·환경변수·남은 일: docs/YOUTUBE_OAUTH.md
 *
 * 시작(POST, 관리자 토큰) → Google 동의 → 콜백 GET(코드를 암호화 쿠키로 보관, Google 호출 없음)
 *   → 콜백 POST(브라우저의 현재 로그인 토큰) → 코드 교환 → channels.list(mine=true) → 공식 채널 ID 정확 비교.
 * - Google 이 보내는 GET 에는 현재 로그인 정보가 없으므로, 교환은 현재 세션이 시작 세션과 같다고 확인되는 POST 에서만 한다.
 * - state 는 서버 저장소(StateStore)에서 1회만 쓸 수 있다. 저장소가 없으면 시작도 콜백도 거부한다(fail closed).
 * - 코드·Google 토큰·로그인 토큰은 평문으로 저장·응답·로그에 남기지 않는다. 성공은 "채널 확인"일 뿐 "연동 완료"가 아니다.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { bearer, json, serviceRpc, supabaseUrl, verifyAdmin } from '../worker/server.ts';

export const OFFICIAL_CHANNEL_ID = 'UCb6Q3lR-8TW-d5q9PvKJ8Bw';
export const START_PATH = '/api/youtube-oauth/start';
export const CALLBACK_PATH = '/api/youtube-oauth/callback';
const SITE_ORIGIN = 'https://white2-ai-marketing.netlify.app';
/** Google 콘솔에 등록할 값과 글자 단위로 같아야 한다 */
export const REDIRECT_URI = `${SITE_ORIGIN}${CALLBACK_PATH}`;
export const SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
export const COOKIE = '__Secure-w2_yt_oauth';
export const STATE_TTL_MS = 10 * 60 * 1000;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CHANNELS_URL = 'https://www.googleapis.com/youtube/v3/channels?part=id&mine=true&maxResults=50';
const GOOGLE_TIMEOUT_MS = 8000;
const STORE_TIMEOUT_MS = 5000;
const MAX_CODE_CHARS = 1024; // 암호화 쿠키 한도(4KB) 안
const COOKIE_ATTRS = 'Path=/api/youtube-oauth; HttpOnly; Secure; SameSite=Lax';
const CLEAR_COOKIE = `${COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
/** 코드를 받은 뒤의 쿠키에 묶는 값. state(43자)와 겹치지 않아 단계가 다른 쿠키를 서로 바꿔 쓸 수 없다 */
const RECEIVED = 'code-received';

/** state 1회 사용 보장. consume 은 발급된 해시에 대해 전체 서버에서 한 번만 true 여야 한다(원자적). 원문 state 는 넘기지 않는다. */
export interface StateStore {
  issue(stateHash: string): Promise<void>;
  consume(stateHash: string): Promise<boolean>;
}

/** 배포 함수 두 곳이 함께 쓰는 저장소(DB 함수, service_role). 서버 키가 없으면 null → 거부 */
export function stateStoreFromEnv(): StateStore | null {
  const rpc = serviceRpc();
  if (!rpc) return null;
  const call = (fn: string, hash: string) => rpc.call<boolean>(fn, { p_hash: hash }, { timeoutMs: STORE_TIMEOUT_MS });
  return {
    issue: async (hash) => {
      if ((await call('svc_youtube_oauth_state_issue', hash)) !== true) throw new Error('state not issued');
    },
    consume: async (hash) => (await call('svc_youtube_oauth_state_consume', hash)) === true,
  };
}

export interface OAuthDeps {
  /** null 이면 미설정 → 거부 */
  store: StateStore | null;
  fetchFn?: typeof fetch;
  now?: () => number;
}
interface Pending { userId: string; sessionId: string; verifier: string; expiresAt: number }
interface Received extends Pending { stateHash: string; code: string }

const sha256 = (v: string, enc: 'hex' | 'base64url') => createHash('sha256').update(v).digest(enc);
const isAdmin = (role: string) => role === 'admin' || role === 'owner';

function client(): { id: string; secret: string } | null {
  const id = process.env.YOUTUBE_OAUTH_CLIENT_ID?.trim() ?? '';
  const secret = process.env.YOUTUBE_OAUTH_CLIENT_SECRET?.trim() ?? '';
  return id.endsWith('.apps.googleusercontent.com') && secret ? { id, secret } : null;
}

const cookieKey = (secret: string) => Buffer.from(hkdfSync('sha256', secret, '', 'w2-youtube-oauth-cookie-v1', 32));

/** AES-256-GCM. aad(state 또는 RECEIVED)를 묶어 다른 흐름·다른 단계의 쿠키와 섞어 쓸 수 없다. */
function seal(p: Pending, aad: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', cookieKey(secret), iv).setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(JSON.stringify(p), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64url');
}

function unseal<T extends Pending>(value: string, aad: string, secret: string): T | null {
  try {
    const raw = Buffer.from(value, 'base64url');
    if (raw.length < 29) return null;
    const d = createDecipheriv('aes-256-gcm', cookieKey(secret), raw.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(aad)).setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')) as T;
  } catch {
    return null;
  }
}

function readCookie(req: Request): string | null {
  const found = (req.headers.get('cookie') ?? '').split(';').map((c) => c.trim()).filter((c) => c.startsWith(`${COOKIE}=`));
  return found.length === 1 ? found[0].slice(COOKIE.length + 1) : null;
}

const setCookie = (value: string, maxAgeMs: number) => `${COOKIE}=${value}; ${COOKIE_ATTRS}; Max-Age=${Math.floor(maxAgeMs / 1000)}`;

/**
 * 로그인 토큰 → 지금 살아 있는 세션. Supabase Auth 의 /user 는 로그아웃으로 지워진 세션이면 만료 전 토큰도 거부한다(403 session_not_found).
 * session_id 는 토큰이 자동 갱신돼도 그대로이고, 다시 로그인하거나 계정을 바꾸면 달라진다.
 */
async function liveSession(token: string, fetchFn: typeof fetch): Promise<{ userId: string; sessionId: string } | 'unreachable' | null> {
  const url = supabaseUrl();
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anon) return 'unreachable';
  try {
    const res = await fetchFn(`${url}/auth/v1/user`, { headers: { apikey: anon, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(STORE_TIMEOUT_MS) });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) return 'unreachable';
    const user = (await res.json()) as { id?: unknown } | null;
    // 서명은 위에서 Auth 서버가 확인했으므로 여기서는 내용만 읽는다
    const c = claims(token);
    if (typeof user?.id !== 'string' || c?.sub !== user.id || typeof c.session_id !== 'string' || !c.session_id) return null;
    return { userId: user.id, sessionId: c.session_id };
  } catch {
    return 'unreachable';
  }
}

function claims(token: string): { sub?: unknown; session_id?: unknown } | null {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown; session_id?: unknown } | null;
  } catch {
    return null;
  }
}

/** 살아 있는 세션 + 활성 admin 이상 */
async function adminSession(token: string, fetchFn: typeof fetch): Promise<{ userId: string; sessionId: string } | 'unreachable' | null> {
  const session = await liveSession(token, fetchFn);
  if (!session || session === 'unreachable') return session;
  const user = await verifyAdmin(token, fetchFn);
  if (!user || user === 'unreachable') return user;
  return user.userId === session.userId && isAdmin(user.role) ? session : null;
}

/** POST /api/youtube-oauth/start (Authorization: Bearer <관리자 토큰>) → { ok, authorize_url } + 쿠키 */
export async function handleStart(req: Request, deps: OAuthDeps): Promise<Response> {
  const { store, fetchFn = fetch, now = Date.now } = deps;
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const adminToken = bearer(req);
  if (!adminToken) return json(401, { ok: false, error: 'unauthorized' });
  const session = await adminSession(adminToken, fetchFn);
  if (session === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!session) return json(403, { ok: false, error: 'forbidden' });

  const google = client();
  if (!google) return json(503, { ok: false, error: 'NOT_CONFIGURED', message: '미연동: YouTube OAuth 클라이언트가 설정되지 않았습니다.' });
  if (!store) return json(503, { ok: false, error: 'STATE_STORE_NOT_CONFIGURED', message: '미연동: OAuth state 1회 사용 저장소가 없습니다.' });
  // 쿠키는 콜백과 같은 호스트에서만 돌아온다(미리보기 배포 등에서는 시작하지 않는다)
  if (new URL(req.url).origin !== SITE_ORIGIN) return json(409, { ok: false, error: 'WRONG_HOST' });

  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  try {
    await store.issue(sha256(state, 'hex'));
  } catch {
    return json(503, { ok: false, error: 'STATE_STORE_UNREACHABLE' });
  }
  const sealed = seal({ ...session, verifier, expiresAt: now() + STATE_TTL_MS }, state, google.secret);

  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: google.id, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE, state,
    code_challenge: sha256(verifier, 'base64url'), code_challenge_method: 'S256',
    access_type: 'online', prompt: 'select_account consent',
  }).toString();
  return json(200, { ok: true, authorize_url: url.toString() },
    { 'set-cookie': setCookie(sealed, STATE_TTL_MS) });
}

export type CallbackResult =
  | 'CHANNEL_VERIFIED_NOT_CONNECTED' | 'NOT_CONFIGURED' | 'STATE_STORE_NOT_CONFIGURED' | 'STATE_STORE_UNREACHABLE'
  | 'STATE_INVALID' | 'STATE_EXPIRED' | 'STATE_ALREADY_USED' | 'ADMIN_SESSION_INVALID' | 'ADMIN_CHECK_UNREACHABLE'
  | 'CONFIRM_REQUIRED' | 'CONSENT_DENIED' | 'CODE_INVALID' | 'TOKEN_EXCHANGE_FAILED' | 'SCOPE_MISMATCH' | 'CHANNEL_LOOKUP_FAILED' | 'CHANNEL_NOT_APPROVED';

/**
 * GET: Google 이 돌려보내는 주소. 코드 없는 주소로 303, 결과 코드만 넘긴다. 정상이면 CONFIRM_REQUIRED.
 * POST(Authorization: Bearer <현재 로그인 토큰>): 시작 세션과 대조한 뒤에만 Google 을 호출한다. { ok, result }
 */
export async function handleCallback(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method === 'POST') {
    const result = await complete(req, deps);
    const ok = result === 'CHANNEL_VERIFIED_NOT_CONNECTED';
    return json(ok ? 200 : 409, { ok, result }, { 'set-cookie': CLEAR_COOKIE });
  }
  if (req.method !== 'GET') return json(405, { ok: false, error: 'method_not_allowed' });
  const { result, cookie = CLEAR_COOKIE } = await receive(req, deps);
  return new Response(null, {
    status: 303,
    headers: { location: `/?youtube_oauth=${result}`, 'set-cookie': cookie, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

/** null 이면 처음 사용(계속 진행) */
async function consumeState(store: StateStore, stateHash: string): Promise<CallbackResult | null> {
  try {
    return (await store.consume(stateHash)) === true ? null : 'STATE_ALREADY_USED';
  } catch {
    return 'STATE_STORE_UNREACHABLE';
  }
}

/** 콜백 GET: state·쿠키를 확인하고 코드를 암호화 쿠키에 옮긴다. 거부·잘못된 코드는 여기서 state 를 소모하고 끝낸다 */
async function receive(req: Request, { store, now = Date.now }: OAuthDeps): Promise<{ result: CallbackResult; cookie?: string }> {
  const google = client();
  if (!google) return { result: 'NOT_CONFIGURED' };
  if (!store) return { result: 'STATE_STORE_NOT_CONFIGURED' };

  const q = new URL(req.url).searchParams;
  const state = q.getAll('state');
  const cookie = readCookie(req);
  if (state.length !== 1 || !STATE_RE.test(state[0]) || !cookie) return { result: 'STATE_INVALID' };
  const pending = unseal<Pending>(cookie, state[0], google.secret);
  if (!pending) return { result: 'STATE_INVALID' };
  const left = pending.expiresAt - now();
  if (!(left > 0)) return { result: 'STATE_EXPIRED' };

  const stateHash = sha256(state[0], 'hex');
  const code = q.getAll('code');
  const denied = q.has('error');
  if (denied || code.length !== 1 || !code[0] || code[0].length > MAX_CODE_CHARS) {
    return { result: (await consumeState(store, stateHash)) ?? (denied ? 'CONSENT_DENIED' : 'CODE_INVALID') };
  }
  const received: Received = { ...pending, stateHash, code: code[0] };
  return { result: 'CONFIRM_REQUIRED', cookie: setCookie(seal(received, RECEIVED, google.secret), left) };
}

/** 콜백 POST: state 1회 소모 → 현재 세션이 시작 세션인지 확인 → 교환·채널 확인 */
async function complete(req: Request, { store, fetchFn = fetch, now = Date.now }: OAuthDeps): Promise<CallbackResult> {
  const google = client();
  if (!google) return 'NOT_CONFIGURED';
  if (!store) return 'STATE_STORE_NOT_CONFIGURED';
  const cookie = readCookie(req);
  const pending = cookie ? unseal<Received>(cookie, RECEIVED, google.secret) : null;
  if (!pending) return 'STATE_INVALID';
  if (!(now() < pending.expiresAt)) return 'STATE_EXPIRED';

  // 아래에서 거부·실패로 끝나더라도 state 는 여기서 소모된다
  const used = await consumeState(store, pending.stateHash);
  if (used) return used;

  const loginToken = bearer(req);
  const session = loginToken ? await adminSession(loginToken, fetchFn) : null;
  if (session === 'unreachable') return 'ADMIN_CHECK_UNREACHABLE';
  if (!session || session.userId !== pending.userId || session.sessionId !== pending.sessionId) return 'ADMIN_SESSION_INVALID';

  const token = await googleJson(fetchFn, TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: pending.code, redirect_uri: REDIRECT_URI,
      client_id: google.id, client_secret: google.secret, code_verifier: pending.verifier,
    }).toString(),
  });
  if (typeof token?.access_token !== 'string' || !token.access_token) return 'TOKEN_EXCHANGE_FAILED';
  if (token.scope !== SCOPE) return 'SCOPE_MISMATCH'; // 더 넓은 권한도 거부

  const channels = await googleJson(fetchFn, CHANNELS_URL, { headers: { authorization: `Bearer ${token.access_token}` } });
  if (!channels) return 'CHANNEL_LOOKUP_FAILED';
  const items = channels.items as { id?: unknown }[] | undefined;
  // 다음 페이지가 있으면 채널이 하나라고 확정할 수 없다
  return !channels.nextPageToken && Array.isArray(items) && items.length === 1 && items[0]?.id === OFFICIAL_CHANNEL_ID
    ? 'CHANNEL_VERIFIED_NOT_CONNECTED' : 'CHANNEL_NOT_APPROVED';
}

/** 오류 본문·예외에는 코드·토큰이 섞일 수 있어 내용을 버리고 null 만 돌려준다 */
async function googleJson(fetchFn: typeof fetch, url: string, init: RequestInit): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchFn(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
