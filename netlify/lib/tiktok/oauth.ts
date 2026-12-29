/**
 * TikTok Sandbox Login Kit(웹) — 인증 시작·콜백·상태. 범위는 user.info.basic(계정 확인)뿐이며 업로드·게시는 없다. (docs/TIKTOK.md)
 * 비밀·토큰·인증 코드·state 원문은 응답·로그·DB 에 남기지 않는다. 설정 3개가 모두 유효하기 전에는 TikTok 을 호출하지 않는다.
 * 연결할 계정이 확정되기 전의 로그인은 "계정 확인"이다: 이름·open_id 만 후보로 남기고 토큰은 저장 없이 바로 철회한다. owner 가 확정한 계정만 연결된다.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';
import { bearer, json, serviceRpc, verifyAdmin } from '../worker/server.ts';

export const ORIGIN = 'https://white2-ai-marketing.netlify.app';
/** TikTok 개발자 사이트에 등록할 고정 주소. 함수 config.path 와 같아야 한다(tests/tiktok-oauth.test.ts). */
export const REDIRECT_URI = `${ORIGIN}/api/tiktok-oauth/callback`;
const AUTHORIZE_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const API = 'https://open.tiktokapis.com/v2';
const SCOPE = 'user.info.basic';
const COOKIE = '__Host-w2_tiktok_oauth';
const RANDOM_RE = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TIMEOUT_MS = 8000;

interface Config { clientKey: string; clientSecret: string; encKey: Buffer }
interface RpcResult { ok: boolean; error?: string; in_use?: boolean; purpose?: string; approved_open_id?: string | null }
/** 정해진 코드만 담는 오류(공급사 원문 메시지는 버린다) */
class Fail extends Error {}

const env = (n: string) => (process.env[n] ?? '').trim();
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function tiktokConfig(): Config | null {
  const clientKey = env('TIKTOK_SANDBOX_CLIENT_KEY'), clientSecret = env('TIKTOK_SANDBOX_CLIENT_SECRET');
  const encKey = Buffer.from(env('TIKTOK_TOKEN_ENC_KEY'), 'base64');
  return clientKey && clientSecret && encKey.length === 32 ? { clientKey, clientSecret, encKey } : null;
}

/** v1.<iv>.<암호문>.<인증 태그> (base64url). 용도·계정을 AAD 로 묶어 서로 바꿔 넣으면 복호화되지 않는다. */
export function encryptToken(token: string, key: Buffer, kind: 'access' | 'refresh', openId: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(`tiktok:sandbox:${kind}:${openId}`));
  const data = Buffer.concat([c.update(token, 'utf8'), c.final()]);
  return ['v1', ...[iv, data, c.getAuthTag()].map((b) => b.toString('base64url'))].join('.');
}

/** verifyAdmin 이 서명을 확인한 토큰에서만 사용 */
function sessionId(token: string): string | null {
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { session_id?: unknown };
    return typeof p.session_id === 'string' && UUID_RE.test(p.session_id) ? p.session_id : null;
  } catch {
    return null;
  }
}

const cookie = (value: string, maxAge: number) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

/** GET 상태 / POST 인증 시작 / POST { action: 'confirm', open_id } 후보 계정 확정(owner) — admin 이상 로그인 토큰 필수 */
export async function handleTikTok(req: Request, fetchFn: typeof fetch = fetch): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });
  const user = await verifyAdmin(token, fetchFn);
  if (user === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!user || (user.role !== 'admin' && user.role !== 'owner')) return json(403, { ok: false, error: 'forbidden' });

  const cfg = tiktokConfig();
  const rpc = serviceRpc(fetchFn);
  if (req.method === 'GET') {
    const base = { ok: true, environment: 'sandbox', configured: !!cfg && !!rpc, redirect_uri: REDIRECT_URI };
    // 설정이 불완전하면 저장소를 조회하지 않는다(DB 미적용 환경에서도 "미연동"). 아래 502 는 설정 완료 뒤의 저장소 오류뿐이다.
    if (!cfg || !rpc) return json(200, { ...base, identity: null, connection: null, rejected: null });
    try {
      const r = await rpc.call<{ identity: unknown; connection: unknown; rejected: unknown }>('svc_tiktok_connection_status', {}, { timeoutMs: TIMEOUT_MS });
      return json(200, { ...base, identity: r?.identity ?? null, connection: r?.connection ?? null, rejected: r?.rejected ?? null });
    } catch {
      return json(502, { ok: false, error: 'STORE_UNAVAILABLE' }); // 마이그레이션 미적용 포함
    }
  }

  if (!cfg || !rpc) return json(503, { ok: false, error: 'NOT_CONFIGURED' });
  // 쿠키와 등록된 콜백 주소가 같은 출처여야 한다(배포 미리보기 등에서는 시작하지 않음)
  if (new URL(req.url).origin !== ORIGIN) return json(409, { ok: false, error: 'WRONG_ORIGIN' });
  const session = sessionId(token);
  if (!session) return json(403, { ok: false, error: 'forbidden' });

  const body = (await req.json().catch(() => null)) as { action?: unknown; open_id?: unknown; connected_at?: unknown } | null;
  if (body) {
    if (body.action === 'confirm_revoked') return confirmRevoked(rpc, user.userId, session, body.connected_at);
    if (body.action === 'disconnect') return disconnect(fetchFn, cfg, rpc, user.userId, session, body.connected_at);
    if (body.action !== 'confirm' || typeof body.open_id !== 'string' || !body.open_id) return json(400, { ok: false, error: 'INVALID_INPUT' });
    try {
      const r = await rpc.call<RpcResult>('svc_tiktok_identity_confirm', { p_user: user.userId, p_session: session, p_open_id: body.open_id }, { timeoutMs: TIMEOUT_MS });
      if (r?.ok === true) return json(200, { ok: true });
      return r?.error === 'CANDIDATE_CHANGED' || r?.error === 'IDENTIFY_IN_PROGRESS' ? json(409, { ok: false, error: r.error }) : json(403, { ok: false, error: 'OWNER_ONLY' });
    } catch {
      return json(502, { ok: false, error: 'STORE_UNAVAILABLE' });
    }
  }

  const state = randomBytes(32).toString('base64url'), binder = randomBytes(32).toString('base64url');
  try {
    const r = await rpc.call<RpcResult & { connected_at?: string }>('svc_tiktok_oauth_begin',
      { p_state_hash: sha256(state), p_binder_hash: sha256(binder), p_user: user.userId, p_session: session }, { timeoutMs: TIMEOUT_MS });
    // connected_at: owner 가 직접 해제를 확인(confirm_revoked)할 때 쓰는 연결 버전
    if (r?.error === 'DISCONNECT_IN_PROGRESS' || r?.error === 'REVOKE_UNCONFIRMED') return json(409, { ok: false, error: r.error, connected_at: r.connected_at });
    if (r?.ok !== true) return json(403, { ok: false, error: 'OWNER_ONLY' });
  } catch {
    return json(502, { ok: false, error: 'STORE_UNAVAILABLE' });
  }
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_key: cfg.clientKey, scope: SCOPE, response_type: 'code', redirect_uri: REDIRECT_URI, state, disable_auto_auth: '1',
  }).toString();
  return json(200, { ok: true, authorize_url: url.toString() }, { 'set-cookie': cookie(binder, 600) });
}

interface Begun extends RpcResult { revoked?: boolean; id: string; open_id: string; access_enc: string; refresh_enc: string; access_expired: boolean }

const isVersion = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(v);

/** 철회 미확인으로 막힌 재연결을 푼다: owner 가 TikTok 앱에서 직접 해제했다는 확인만 기록한다(TikTok 호출 없음) */
async function confirmRevoked(rpc: Rpc, user: string, session: string, version: unknown): Promise<Response> {
  if (!isVersion(version)) return json(400, { ok: false, error: 'INVALID_INPUT' });
  const r = await rpc.call<RpcResult>('svc_tiktok_disconnect_manual', { p_user: user, p_session: session, p_version: version }, { timeoutMs: TIMEOUT_MS }).catch(() => null);
  if (!r) return json(502, { ok: false, error: 'STORE_UNAVAILABLE' });
  if (r.ok === true) return json(200, { ok: true });
  return r.error === 'FORBIDDEN' ? json(403, { ok: false, error: 'OWNER_ONLY' }) : json(409, { ok: false, error: r.error });
}

/** 연결 해제(owner): 화면에서 본 연결만 DB 에서 먼저 지우고 철회를 1회 시도한다. 철회가 확인된 때만 ok */
async function disconnect(fetchFn: typeof fetch, cfg: Config, rpc: Rpc, user: string, session: string, version: unknown): Promise<Response> {
  if (!isVersion(version)) return json(400, { ok: false, error: 'INVALID_INPUT' });
  const done = (revoked: boolean) => (revoked ? json(200, { ok: true, local: 'deleted', remote: 'revoked' })
    : json(502, { ok: false, error: 'REVOKE_UNCONFIRMED', local: 'deleted', remote: 'unconfirmed', manual_revoke: true }));
  const r = await rpc.call<Begun>('svc_tiktok_disconnect_begin', { p_user: user, p_session: session, p_version: version }, { timeoutMs: TIMEOUT_MS }).catch(() => null);
  if (!r) return json(502, { ok: false, error: 'STORE_UNAVAILABLE' }); // 지워졌는지 모름: 같은 요청을 다시 보내면 결과만 준다
  if (r.error === 'ALREADY_DISCONNECTED') return done(r.revoked === true);
  if (r.ok !== true) return r.error === 'FORBIDDEN' ? json(403, { ok: false, error: 'OWNER_ONLY' }) : json(409, { ok: false, error: r.error });
  const open = (enc: string, kind: string) => { // encryptToken 의 역. 키·용도·계정이 다르면 예외
    const [iv, data, tag] = enc.split('.').slice(1).map((x) => Buffer.from(x, 'base64url'));
    const d = createDecipheriv('aes-256-gcm', cfg.encKey, iv, { authTagLength: 16 }).setAAD(Buffer.from(`tiktok:sandbox:${kind}:${r.open_id}`)).setAuthTag(tag);
    return d.update(data).toString('utf8') + d.final('utf8');
  };
  let revoked = false;
  try {
    let access: string | null;
    if (r.access_expired) { // 만료된 토큰은 1회만 갱신해 철회한다(새 토큰은 저장하지 않음)
      const t = await call(fetchFn, '/oauth/token/', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_key: cfg.clientKey, client_secret: cfg.clientSecret, grant_type: 'refresh_token', refresh_token: open(r.refresh_enc, 'refresh') }).toString(),
      });
      access = t.open_id === r.open_id ? str(t.access_token) : null;
    } else access = open(r.access_enc, 'access');
    revoked = !!access && await revokeToken(fetchFn, cfg, access);
  } catch { /* 미확인 */ }
  const saved = await rpc.call<RpcResult>('svc_tiktok_disconnect_finish', { p_id: r.id, p_revoked: revoked }, { timeoutMs: TIMEOUT_MS }).catch(() => null);
  return done(revoked && saved?.ok === true); // 기록 실패도 미확인
}

/** GET 콜백 — 결과 코드만 붙여 설정 화면으로 돌려보낸다(code·state 가 주소창·Referer 에 남지 않게 303) */
export async function handleCallback(req: Request, fetchFn: typeof fetch = fetch): Promise<Response> {
  if (req.method !== 'GET') return json(405, { ok: false, error: 'method_not_allowed' });
  let result: string;
  try {
    result = await connect(req, fetchFn);
  } catch (e) {
    result = e instanceof Fail ? e.message : 'failed';
    console.warn(`[tiktok-oauth] result=${result}`);
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: `${ORIGIN}/settings?tiktok=${result}`, 'set-cookie': cookie('', 0),
      'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    },
  });
}

async function connect(req: Request, fetchFn: typeof fetch): Promise<string> {
  const cfg = tiktokConfig();
  const rpc = serviceRpc(fetchFn);
  if (!cfg || !rpc) throw new Fail('not_configured');

  const q = new URL(req.url).searchParams;
  const state = q.get('state') ?? '';
  const binder = (req.headers.get('cookie') ?? '').split(';').map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
  if (!RANDOM_RE.test(state) || !RANDOM_RE.test(binder)) throw new Fail('state_invalid');
  const store = async (fn: string, args: Record<string, unknown>) => {
    const r = await rpc.call<RpcResult>(fn, args, { timeoutMs: TIMEOUT_MS }).catch(() => { throw new Fail('store_unavailable'); });
    if (r?.ok !== true) {
      const known: Record<string, string> = { STATE_INVALID: 'state_invalid', SESSION_ENDED: 'session_ended', ACCOUNT_MISMATCH: 'account_mismatch', ALREADY_CONFIRMED: 'already_confirmed', IDENTIFY_IN_PROGRESS: 'identify_in_progress' };
      throw new Fail(known[r?.error ?? ''] ?? 'failed');
    }
    return r;
  };
  // 거부·오류 응답이어도 state 는 먼저 소비한다
  const begun = await store('svc_tiktok_oauth_consume', { p_state_hash: sha256(state), p_binder_hash: sha256(binder) });
  if (q.has('error')) throw new Fail('denied');
  const code = q.get('code');
  if (!code) throw new Fail('failed');

  const post = (path: string, body: Record<string, string>) => call(fetchFn, path, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: cfg.clientKey, client_secret: cfg.clientSecret, ...body }).toString(),
  });
  const t = await post('/oauth/token/', { code, grant_type: 'authorization_code', redirect_uri: REDIRECT_URI });
  const access = str(t.access_token);
  if (!access) throw new Fail('provider_error');
  const revoke = () => revokeToken(fetchFn, cfg, access);

  if (begun.purpose !== 'connect') {
    // 계정 확인: 성공·실패와 관계없이 받은 권한을 철회한다. 토큰은 저장 함수에 넘기지 않는다.
    // 철회가 확인된 뒤에만 후보를 남긴다(후보 확정·연결 뒤에 늦은 철회가 오지 않게).
    let who: Awaited<ReturnType<typeof account>>;
    let revoked = false;
    try {
      who = await account(fetchFn, t, access);
    } finally {
      revoked = await revoke();
    }
    if (!revoked) throw new Fail('revoke_unconfirmed');
    await store('svc_tiktok_identity_save', { p_state_hash: sha256(state), p_open_id: who.openId, p_display_name: who.name });
    return 'identified';
  }

  const refresh = str(t.refresh_token);
  if (!refresh || !seconds(t.expires_in) || !seconds(t.refresh_expires_in)) throw new Fail('provider_error');
  const { openId, name, scopes } = await account(fetchFn, t, access);

  // 승인 판정은 open_id 로만 한다(표시 이름은 바뀔 수 있고 고유하지 않다)
  if (openId !== begun.approved_open_id) {
    const r = await store('svc_tiktok_account_reject', { p_state_hash: sha256(state), p_open_id: openId, p_display_name: name });
    // 승인되지 않은 계정의 권한만 철회한다. 저장된 연결이 쓰는 계정이거나 확인하지 못했으면 그 연결이 끊기지 않게 둔다.
    if (r.in_use === false) await revoke();
    throw new Fail('account_mismatch');
  }
  await store('svc_tiktok_connection_save', {
    p_state_hash: sha256(state), p_open_id: openId, p_display_name: name, p_scopes: scopes,
    p_access_enc: encryptToken(access, cfg.encKey, 'access', openId), p_refresh_enc: encryptToken(refresh, cfg.encKey, 'refresh', openId),
    p_access_expires_in: t.expires_in, p_refresh_expires_in: t.refresh_expires_in,
  });
  return 'connected';
}

/** 토큰 응답과 계정 조회가 같은 계정을 가리키는지 확인 */
async function account(fetchFn: typeof fetch, t: Record<string, unknown>, access: string): Promise<{ openId: string; name: string; scopes: string[] }> {
  const openId = str(t.open_id);
  const scopes = (str(t.scope) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!scopes.includes(SCOPE)) throw new Fail('scope_missing');
  if (scopes.some((s) => s !== SCOPE)) throw new Fail('scope_excess'); // 요청하지 않은 권한이 붙은 토큰은 쓰지 않는다
  const info = await call(fetchFn, '/user/info/?fields=open_id,display_name', { headers: { authorization: `Bearer ${access}` } });
  const user = (info.data as { user?: Record<string, unknown> } | undefined)?.user;
  const name = str(user?.display_name);
  if (!openId || !name || user?.open_id !== openId) throw new Fail('provider_error');
  return { openId, name, scopes };
}

/** 권한 철회. 200 이고 본문이 0바이트이거나 빈 JSON 객체일 때만 성공(공백만 있는 본문은 실패) */
async function revokeToken(fetchFn: typeof fetch, cfg: Config, access: string): Promise<boolean> {
  try {
    const res = await fetchFn(`${API}/oauth/revoke/`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      body: new URLSearchParams({ client_key: cfg.clientKey, client_secret: cfg.clientSecret, token: access }).toString(),
    });
    const raw = Buffer.from(await res.arrayBuffer());
    return res.status === 200 && (raw.length === 0 || JSON.stringify(JSON.parse(raw.toString('utf8'))) === '{}');
  } catch {
    return false;
  }
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const seconds = (v: unknown) => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 2_000_000_000;

async function call(fetchFn: typeof fetch, path: string, init: RequestInit): Promise<Record<string, unknown>> {
  try {
    const res = await fetchFn(`${API}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = (await res.json()) as Record<string, unknown> | null;
    const err = body?.error as { code?: unknown } | string | undefined;
    if (res.ok && body && (!err || (typeof err === 'object' && err.code === 'ok'))) return body;
  } catch { /* 원문은 버린다 */ }
  throw new Fail('provider_error');
}
