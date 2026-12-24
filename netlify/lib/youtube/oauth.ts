/**
 * YouTube 공식 채널 OAuth(읽기 전용) 시작/콜백 코어 — 서버 전용. 계약·환경변수·남은 일: docs/YOUTUBE_OAUTH.md
 *
 * 시작(POST, 관리자 토큰) → Google 동의 → 콜백(GET) → 코드 교환 → channels.list(mine=true) → 공식 채널 ID 정확 비교.
 * - state 는 서버 저장소(StateStore)에서 1회만 쓸 수 있다. 저장소가 없으면 시작도 콜백도 거부한다(fail closed).
 * - 시작한 관리자 세션·PKCE 값·만료 시각은 암호화한 HttpOnly 쿠키에만 두고, 콜백에서 관리자 권한을 다시 확인한다.
 * - 코드·Google 토큰은 저장·응답·로그에 남기지 않는다. 성공은 "채널 확인"일 뿐 "연동 완료"가 아니다.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { bearer, json, verifyAdmin } from '../worker/server.ts';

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
const MAX_COOKIE_CHARS = 3800;
const COOKIE_ATTRS = 'Path=/api/youtube-oauth; HttpOnly; Secure; SameSite=Lax';
const CLEAR_COOKIE = `${COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;

/** state 1회 사용 보장. 여러 서버 인스턴스에서도 같은 해시에 한 번만 true 여야 한다(원자적 등록). 원문 state 는 넘기지 않는다. */
export interface StateStore {
  claimOnce(stateHash: string, expiresAt: number): Promise<boolean>;
}
export interface OAuthDeps {
  /** null 이면 미설정 → 거부 */
  store: StateStore | null;
  fetchFn?: typeof fetch;
  now?: () => number;
}
interface Pending { userId: string; adminToken: string; verifier: string; expiresAt: number }

const sha256 = (v: string, enc: 'hex' | 'base64url') => createHash('sha256').update(v).digest(enc);
const isAdmin = (role: string) => role === 'admin' || role === 'owner';

function client(): { id: string; secret: string } | null {
  const id = process.env.YOUTUBE_OAUTH_CLIENT_ID?.trim() ?? '';
  const secret = process.env.YOUTUBE_OAUTH_CLIENT_SECRET?.trim() ?? '';
  return id.endsWith('.apps.googleusercontent.com') && secret ? { id, secret } : null;
}

const cookieKey = (secret: string) => Buffer.from(hkdfSync('sha256', secret, '', 'w2-youtube-oauth-cookie-v1', 32));

/** AES-256-GCM. state 를 인증 데이터로 묶어 다른 state 의 쿠키와 섞어 쓸 수 없다. */
function seal(p: Pending, state: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', cookieKey(secret), iv).setAAD(Buffer.from(state));
  const data = Buffer.concat([c.update(JSON.stringify(p), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64url');
}

function unseal(value: string, state: string, secret: string): Pending | null {
  try {
    const raw = Buffer.from(value, 'base64url');
    if (raw.length < 29) return null;
    const d = createDecipheriv('aes-256-gcm', cookieKey(secret), raw.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(state)).setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')) as Pending;
  } catch {
    return null;
  }
}

function readCookie(req: Request): string | null {
  const found = (req.headers.get('cookie') ?? '').split(';').map((c) => c.trim()).filter((c) => c.startsWith(`${COOKIE}=`));
  return found.length === 1 ? found[0].slice(COOKIE.length + 1) : null;
}

/** POST /api/youtube-oauth/start (Authorization: Bearer <관리자 토큰>) → { ok, authorize_url } + 쿠키 */
export async function handleStart(req: Request, deps: OAuthDeps): Promise<Response> {
  const { store, fetchFn = fetch, now = Date.now } = deps;
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const adminToken = bearer(req);
  if (!adminToken) return json(401, { ok: false, error: 'unauthorized' });
  const user = await verifyAdmin(adminToken, fetchFn);
  if (user === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!user || !isAdmin(user.role)) return json(403, { ok: false, error: 'forbidden' });

  const google = client();
  if (!google) return json(503, { ok: false, error: 'NOT_CONFIGURED', message: '미연동: YouTube OAuth 클라이언트가 설정되지 않았습니다.' });
  if (!store) return json(503, { ok: false, error: 'STATE_STORE_NOT_CONFIGURED', message: '미연동: OAuth state 1회 사용 저장소가 없습니다.' });
  // 쿠키는 콜백과 같은 호스트에서만 돌아온다(미리보기 배포 등에서는 시작하지 않는다)
  if (new URL(req.url).origin !== SITE_ORIGIN) return json(409, { ok: false, error: 'WRONG_HOST' });

  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const sealed = seal({ userId: user.userId, adminToken, verifier, expiresAt: now() + STATE_TTL_MS }, state, google.secret);
  if (sealed.length > MAX_COOKIE_CHARS) return json(409, { ok: false, error: 'SESSION_TOO_LARGE' });

  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: google.id, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE, state,
    code_challenge: sha256(verifier, 'base64url'), code_challenge_method: 'S256',
    access_type: 'online', prompt: 'select_account consent',
  }).toString();
  return json(200, { ok: true, authorize_url: url.toString() },
    { 'set-cookie': `${COOKIE}=${sealed}; ${COOKIE_ATTRS}; Max-Age=${STATE_TTL_MS / 1000}` });
}

export type CallbackResult =
  | 'CHANNEL_VERIFIED_NOT_CONNECTED' | 'NOT_CONFIGURED' | 'STATE_STORE_NOT_CONFIGURED' | 'STATE_STORE_UNREACHABLE'
  | 'STATE_INVALID' | 'STATE_EXPIRED' | 'STATE_ALREADY_USED' | 'ADMIN_SESSION_INVALID' | 'ADMIN_CHECK_UNREACHABLE'
  | 'CONSENT_DENIED' | 'CODE_INVALID' | 'TOKEN_EXCHANGE_FAILED' | 'SCOPE_MISMATCH' | 'CHANNEL_LOOKUP_FAILED' | 'CHANNEL_NOT_APPROVED';

/** GET /api/youtube-oauth/callback → 항상 쿠키를 지우고 코드 없는 주소로 303. 결과 코드만 넘긴다. */
export async function handleCallback(req: Request, deps: OAuthDeps): Promise<Response> {
  if (req.method !== 'GET') return json(405, { ok: false, error: 'method_not_allowed' });
  const result = await runCallback(req, deps);
  return new Response(null, {
    status: 303,
    headers: { location: `/?youtube_oauth=${result}`, 'set-cookie': CLEAR_COOKIE, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

async function runCallback(req: Request, { store, fetchFn = fetch, now = Date.now }: OAuthDeps): Promise<CallbackResult> {
  const google = client();
  if (!google) return 'NOT_CONFIGURED';
  if (!store) return 'STATE_STORE_NOT_CONFIGURED';

  const q = new URL(req.url).searchParams;
  const state = q.getAll('state');
  const cookie = readCookie(req);
  if (state.length !== 1 || !STATE_RE.test(state[0]) || !cookie) return 'STATE_INVALID';
  const pending = unseal(cookie, state[0], google.secret);
  if (!pending) return 'STATE_INVALID';
  if (!(now() < pending.expiresAt)) return 'STATE_EXPIRED';

  // 거부·실패로 끝나더라도 state 는 여기서 소모된다
  try {
    if ((await store.claimOnce(sha256(state[0], 'hex'), pending.expiresAt)) !== true) return 'STATE_ALREADY_USED';
  } catch {
    return 'STATE_STORE_UNREACHABLE';
  }

  const user = await verifyAdmin(pending.adminToken, fetchFn);
  if (user === 'unreachable') return 'ADMIN_CHECK_UNREACHABLE';
  if (!user || user.userId !== pending.userId || !isAdmin(user.role)) return 'ADMIN_SESSION_INVALID';

  if (q.has('error')) return 'CONSENT_DENIED';
  const code = q.getAll('code');
  if (code.length !== 1 || !code[0]) return 'CODE_INVALID';

  const token = await googleJson(fetchFn, TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: code[0], redirect_uri: REDIRECT_URI,
      client_id: google.id, client_secret: google.secret, code_verifier: pending.verifier,
    }).toString(),
  });
  if (typeof token?.access_token !== 'string' || !token.access_token) return 'TOKEN_EXCHANGE_FAILED';
  if (token.scope !== SCOPE) return 'SCOPE_MISMATCH'; // 더 넓은 권한도 거부

  const channels = await googleJson(fetchFn, CHANNELS_URL, { headers: { authorization: `Bearer ${token.access_token}` } });
  if (!channels) return 'CHANNEL_LOOKUP_FAILED';
  const items = channels.items as { id?: unknown }[] | undefined;
  return Array.isArray(items) && items.length === 1 && items[0]?.id === OFFICIAL_CHANNEL_ID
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
