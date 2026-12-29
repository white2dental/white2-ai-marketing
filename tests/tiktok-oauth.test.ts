/** TikTok Sandbox 인증 — 모두 모의 응답이며 실제 TikTok·Supabase 를 호출하지 않는다. 값은 전부 가상. */
import { createDecipheriv, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import callback, { config as callbackConfig } from '../netlify/functions/tiktok-oauth-callback';
import { config as startConfig } from '../netlify/functions/tiktok-oauth';
import { encryptToken, handleCallback, handleTikTok, ORIGIN, REDIRECT_URI } from '../netlify/lib/tiktok/oauth';
import { tiktokResult } from '../src/modules/settings/tiktokResult';

const OID1 = '-000Sandbox-Fake-Open-Id-0001', OID2 = '-000Sandbox-Fake-Open-Id-0002';
const KEY = Buffer.alloc(32, 7);
const SESSION = '10000000-0000-0000-0000-000000000001';
const JWT = `h.${Buffer.from(JSON.stringify({ session_id: SESSION })).toString('base64url')}.s`;
const ENV: Record<string, string> = {
  SUPABASE_URL: 'https://p.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'svc-FAKE',
  TIKTOK_SANDBOX_CLIENT_KEY: 'ck', TIKTOK_SANDBOX_CLIENT_SECRET: 'cs-FAKE', TIKTOK_TOKEN_ENC_KEY: KEY.toString('base64'),
};
const SECRETS = ['cs-FAKE', 'svc-FAKE', 'at-FAKE', 'rt-FAKE', 'code-FAKE'];
type Call = { url: string; init: RequestInit };
let calls: Call[];
let role: string;
let replies: Record<string, unknown>;
let logs: string[];

const fetchMock = (async (input: string, init: RequestInit = {}) => {
  const url = String(input);
  calls.push({ url, init });
  if (url.endsWith('/get_my_admin_profile')) return Response.json({ user_id: 'u1', role, is_active: true });
  const key = Object.keys(replies).find((k) => url.includes(k));
  const r = key ? replies[key] : { ok: true };
  if (r instanceof Error) throw r;
  return r instanceof Response ? r : Response.json(r);
}) as unknown as typeof fetch;

const to = (part: string) => calls.filter((c) => c.url.includes(part));
const bodyOf = (part: string) => JSON.parse(String(to(part)[0].init.body)) as Record<string, string>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const api = (method: string, origin = ORIGIN, token = JWT) =>
  handleTikTok(new Request(`${origin}/api/tiktok-oauth`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }), fetchMock);
const STATE = 's'.repeat(43), BINDER = 'b'.repeat(43);
async function back(query: Record<string, string> = { code: 'code-FAKE' }, cookie = `x=1; __Host-w2_tiktok_oauth=${BINDER}`) {
  const res = await handleCallback(new Request(`${REDIRECT_URI}?${new URLSearchParams({ state: STATE, ...query })}`, { headers: { cookie } }), fetchMock);
  expect(res.status).toBe(303);
  expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
  const seen = JSON.stringify([...res.headers]) + (await res.text()) + logs.join();
  for (const s of [...SECRETS, STATE, BINDER]) expect(seen).not.toContain(s);
  const loc = new URL(res.headers.get('location')!);
  expect([loc.origin, loc.pathname, [...loc.searchParams.keys()]]).toEqual([ORIGIN, '/settings', ['tiktok']]);
  return loc.searchParams.get('tiktok');
}

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  [calls, role, logs] = [[], 'admin', []];
  replies = {
    oauth_consume: { ok: true, purpose: 'connect', approved_open_id: OID1 },
    '/oauth/token/': { access_token: 'at-FAKE', refresh_token: 'rt-FAKE', open_id: OID1, scope: 'user.info.basic', expires_in: 86400, refresh_expires_in: 31536000 },
    '/user/info/': { data: { user: { open_id: OID1, display_name: '시험계정' } }, error: { code: 'ok', message: '' } },
  };
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a) => { logs.push(a.join(' ')); });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('등록할 Redirect URI 와 함수 경로가 같고 쿼리가 없다', () => {
  expect(REDIRECT_URI).toBe(ORIGIN + callbackConfig.path);
  expect(new URL(REDIRECT_URI).search).toBe('');
  expect([startConfig.path, callbackConfig.method]).toEqual(['/api/tiktok-oauth', 'GET']);
  expect(typeof callback).toBe('function');
});

it('시작: 해시만 저장하고 쿠키·동의 주소를 돌려준다', async () => {
  const res = await api('POST');
  expect(res.status).toBe(200);
  const text = await res.text();
  const url = new URL(JSON.parse(text).authorize_url);
  const binder = /^__Host-w2_tiktok_oauth=([\w-]{43}); Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/.exec(res.headers.get('set-cookie')!)![1];
  expect(url.origin + url.pathname).toBe('https://www.tiktok.com/v2/auth/authorize/');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_key: 'ck', scope: 'user.info.basic', response_type: 'code', redirect_uri: REDIRECT_URI });
  expect(bodyOf('oauth_begin')).toEqual({ p_state_hash: sha(url.searchParams.get('state')!), p_binder_hash: sha(binder), p_user: 'u1', p_session: SESSION });
  for (const s of [...SECRETS, binder]) expect(text).not.toContain(s);
  expect(to('tiktok')).toHaveLength(1); // DB 함수뿐, 공급사 호출 없음
});

it('시작 차단: 로그인·역할·출처·세션', async () => {
  expect((await api('POST', ORIGIN, '')).status).toBe(401);
  for (role of ['viewer', 'editor']) for (const m of ['GET', 'POST']) expect((await api(m)).status).toBe(403);
  role = 'owner';
  expect((await api('POST', 'https://deploy-preview-1--white2-ai-marketing.netlify.app')).status).toBe(409);
  expect((await api('POST', ORIGIN, 'opaque')).status).toBe(403);
  expect(to('oauth_begin')).toHaveLength(0);
  replies.oauth_begin = { ok: false, error: 'FORBIDDEN' };
  expect((await api('POST')).status).toBe(403);
});

it.each(['TIKTOK_SANDBOX_CLIENT_KEY', 'TIKTOK_SANDBOX_CLIENT_SECRET', 'TIKTOK_TOKEN_ENC_KEY'])('%s 누락: 미연동, 시작·콜백 모두 호출 없음', async (name) => {
  vi.stubEnv(name, name === 'TIKTOK_TOKEN_ENC_KEY' ? 'c2hvcnQ=' : ' ');
  expect((await api('POST')).status).toBe(503);
  replies.connection_status = Response.json({ message: 'function not found' }, { status: 404 }); // DB 미적용
  const res = await api('GET');
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ configured: false, connection: null });
  expect(to('svc_tiktok')).toHaveLength(0);
  calls = [];
  expect(await back()).toBe('not_configured');
  expect(calls).toHaveLength(0);
});

/** 확정된 계정이 없는 상태의 로그인 */
const identify = () => { replies.oauth_consume = { ok: true, purpose: 'identify', approved_open_id: null }; };

it('계정 확인: 이름·open_id 만 남기고 토큰은 저장 없이 철회한다', async () => {
  identify();
  replies['/oauth/revoke/'] = new Response(null, { status: 200 });
  expect(await back()).toBe('identified');
  expect(bodyOf('identity_save')).toEqual({ p_state_hash: sha(STATE), p_open_id: OID1, p_display_name: '시험계정' });
  expect(to('connection_save')).toHaveLength(0);
  expect(new URLSearchParams(String(to('/oauth/revoke/')[0].init.body)).get('token')).toBe('at-FAKE');
  const order = calls.map((c) => c.url);
  expect(order.findIndex((u) => u.includes('/oauth/revoke/'))).toBeLessThan(order.findIndex((u) => u.includes('identity_save')));
  for (const c of to('/rest/v1/rpc/')) expect(String(c.init.body)).not.toMatch(/at-FAKE|rt-FAKE/);
});

it('계정 확인: 용도를 모르면 연결로 처리하지 않는다', async () => {
  replies.oauth_consume = { ok: true };
  replies['/oauth/revoke/'] = {};
  expect(await back()).toBe('identified');
  expect(to('connection_save')).toHaveLength(0);
});

it('계정 확인: 철회가 확인되지 않으면 후보를 남기지 않고, 조회·저장이 실패해도 철회한다', async () => {
  identify();
  for (const r of [new Error('at-FAKE'), Response.json({ error: 'invalid' }, { status: 400 }), { error: { code: 'x' } }]) {
    replies['/oauth/revoke/'] = r;
    expect(await back()).toBe('revoke_unconfirmed');
  }
  expect(to('identity_save')).toHaveLength(0);
  replies['/oauth/revoke/'] = {};
  calls = [];
  replies.identity_save = { ok: false, error: 'ALREADY_CONFIRMED' };
  expect(await back()).toBe('already_confirmed');
  replies.identity_save = { ok: false, error: 'IDENTIFY_IN_PROGRESS' };
  expect(await back()).toBe('identify_in_progress');
  replies['/user/info/'] = new Error('down');
  expect(await back()).toBe('provider_error');
  expect(to('/oauth/revoke/')).toHaveLength(3);
});

it('확정 뒤 돌아온 늦은 계정 확인: 공급사 호출(철회 포함) 0회', async () => {
  replies.oauth_consume = { ok: false, error: 'ALREADY_CONFIRMED' };
  expect(await back()).toBe('already_confirmed');
  expect(to('tiktokapis')).toHaveLength(0);
});

it('확정: 화면에서 본 후보만, 결과 코드를 구분한다', async () => {
  const send = async (body: unknown) => {
    const res = await handleTikTok(new Request(`${ORIGIN}/api/tiktok-oauth`, { method: 'POST', headers: { authorization: `Bearer ${JWT}` }, body: JSON.stringify(body) }), fetchMock);
    return [res.status, ((await res.json()) as { error?: string }).error];
  };
  expect(await send({ action: 'confirm', open_id: OID1 })).toEqual([200, undefined]);
  expect(bodyOf('identity_confirm')).toEqual({ p_user: 'u1', p_session: SESSION, p_open_id: OID1 });
  replies.identity_confirm = { ok: false, error: 'CANDIDATE_CHANGED' };
  expect(await send({ action: 'confirm', open_id: OID1 })).toEqual([409, 'CANDIDATE_CHANGED']);
  replies.identity_confirm = { ok: false, error: 'IDENTIFY_IN_PROGRESS' };
  expect(await send({ action: 'confirm', open_id: OID1 })).toEqual([409, 'IDENTIFY_IN_PROGRESS']);
  replies.identity_confirm = { ok: false, error: 'FORBIDDEN' };
  expect(await send({ action: 'confirm', open_id: OID1 })).toEqual([403, 'OWNER_ONLY']);
  expect(await send({ action: 'confirm' })).toEqual([400, 'INVALID_INPUT']);
  expect(await send({ action: 'x', open_id: OID1 })).toEqual([400, 'INVALID_INPUT']);
  expect(to('oauth_begin')).toHaveLength(0);
  expect(to('tiktokapis')).toHaveLength(0);
});

it('콜백: state 소비 → 코드 교환 → 계정 확인 → 암호문만 저장', async () => {
  expect(await back()).toBe('connected');
  expect(calls.map((c) => new URL(c.url).pathname.split('/').slice(-3).join('/'))).toEqual([
    'v1/rpc/svc_tiktok_oauth_consume', 'oauth/token/', 'info/', 'v1/rpc/svc_tiktok_connection_save',
  ].map((s, i) => (i === 2 ? 'user/info/' : s)));
  expect(bodyOf('oauth_consume')).toEqual({ p_state_hash: sha(STATE), p_binder_hash: sha(BINDER) });
  const form = Object.fromEntries(new URLSearchParams(String(to('/oauth/token/')[0].init.body)));
  expect(form).toEqual({ client_key: 'ck', client_secret: 'cs-FAKE', code: 'code-FAKE', grant_type: 'authorization_code', redirect_uri: REDIRECT_URI });
  expect(to('/user/info/')[0].init.redirect).toBe('error');
  const saved = bodyOf('connection_save');
  for (const s of SECRETS) expect(JSON.stringify(saved)).not.toContain(s);
  expect(saved).toMatchObject({ p_open_id: OID1, p_display_name: '시험계정' });
  const [v, iv, data, tag] = saved.p_access_enc.split('.');
  const open = (kind: string) => {
    const d = createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64url')).setAAD(Buffer.from(`tiktok:sandbox:${kind}:${OID1}`)).setAuthTag(Buffer.from(tag, 'base64url'));
    return d.update(Buffer.from(data, 'base64url')).toString() + d.final().toString();
  };
  expect([v, open('access')]).toEqual(['v1', 'at-FAKE']);
  expect(() => open('refresh')).toThrow();
});

it('state·쿠키가 없거나 거부되면 공급사를 호출하지 않는다', async () => {
  expect(await back({ code: 'code-FAKE' }, '')).toBe('state_invalid');
  expect(await back({ code: 'code-FAKE', state: 'x' })).toBe('state_invalid');
  expect(calls).toHaveLength(0);
  replies.oauth_consume = { ok: false, error: 'STATE_INVALID' };
  expect(await back()).toBe('state_invalid');
  replies.oauth_consume = { ok: false, error: 'SESSION_ENDED' };
  expect(await back()).toBe('session_ended');
  replies.oauth_consume = new Error('down');
  expect(await back()).toBe('store_unavailable');
  expect(to('tiktokapis')).toHaveLength(0);
});

it('사용자가 거부하면 state 만 소비하고 끝난다', async () => {
  expect(await back({ error: 'access_denied', error_description: '<b>x</b>' })).toBe('denied');
  expect(to('oauth_consume')).toHaveLength(1);
  expect(to('tiktokapis')).toHaveLength(0);
});

/** 토큰·사용자 조회가 모두 같은 계정을 가리키는 정상 응답 */
function account(openId: string, name: string) {
  replies['/oauth/token/'] = { ...(replies['/oauth/token/'] as object), open_id: openId };
  replies['/user/info/'] = { data: { user: { open_id: openId, display_name: name } }, error: { code: 'ok' } };
}

it('표시 이름이 같아도 승인된 open_id 가 아니면 저장하지 않고 권한을 철회한다', async () => {
  account(OID2, '시험계정');
  replies.account_reject = { ok: true, in_use: false };
  expect(await back()).toBe('account_mismatch');
  expect(to('connection_save')).toHaveLength(0);
  expect(bodyOf('account_reject')).toEqual({ p_state_hash: sha(STATE), p_open_id: OID2, p_display_name: '시험계정' });
  expect(new URLSearchParams(String(to('/oauth/revoke/')[0].init.body)).get('token')).toBe('at-FAKE');
});

it('승인된 계정은 표시 이름이 바뀌어도 저장하고 철회하지 않는다', async () => {
  account(OID1, '바뀐이름');
  expect(await back()).toBe('connected');
  expect(bodyOf('connection_save').p_display_name).toBe('바뀐이름');
  expect(to('/oauth/revoke/')).toHaveLength(0);
});

it('저장된 연결이 쓰는 계정이거나 저장소 오류면 철회하지 않는다', async () => {
  account(OID2, '시험계정');
  replies.account_reject = { ok: true, in_use: true };
  expect(await back()).toBe('account_mismatch');
  replies.account_reject = Response.json({ message: 'at-FAKE' }, { status: 500 });
  expect(await back()).toBe('store_unavailable');
  account(OID1, '시험계정');
  replies.connection_save = Response.json({ message: 'at-FAKE' }, { status: 500 });
  expect(await back()).toBe('store_unavailable');
  expect(to('/oauth/revoke/')).toHaveLength(0);
});

it.each([
  ['토큰 오류 응답', '/oauth/token/', { error: 'invalid_grant', error_description: 'code-FAKE' }, 'provider_error'],
  ['토큰 연결 실패', '/oauth/token/', new Error('at-FAKE'), 'provider_error'],
  ['만료 값 누락', '/oauth/token/', { access_token: 'at-FAKE', refresh_token: 'rt-FAKE', open_id: OID1, scope: 'user.info.basic' }, 'provider_error'],
  ['권한 미허용', '/oauth/token/', { access_token: 'at-FAKE', refresh_token: 'rt-FAKE', open_id: OID1, scope: '', expires_in: 1, refresh_expires_in: 1 }, 'scope_missing'],
  ['요청하지 않은 권한', '/oauth/token/', { access_token: 'at-FAKE', refresh_token: 'rt-FAKE', open_id: OID1, scope: 'user.info.basic,video.publish', expires_in: 1, refresh_expires_in: 1 }, 'scope_excess'],
  ['계정 조회 오류', '/user/info/', { data: {}, error: { code: 'access_token_invalid' } }, 'provider_error'],
  ['open_id 불일치', '/user/info/', { data: { user: { open_id: OID2, display_name: '시험계정' } }, error: { code: 'ok' } }, 'provider_error'],
])('%s: 저장하지 않는다', async (_n, path, reply, want) => {
  replies[path] = reply;
  expect(await back()).toBe(want);
  expect(to('connection_save')).toHaveLength(0);
});

it('상태: 저장소 오류를 미연동으로 숨기지 않는다', async () => {
  replies.connection_status = Response.json({ message: 'x' }, { status: 404 });
  const res = await api('GET');
  expect([res.status, (await res.json()).error]).toEqual([502, 'STORE_UNAVAILABLE']);
  replies.connection_status = { identity: null, connection: null, rejected: null };
  expect(await (await api('GET')).json()).toMatchObject({ configured: true, connection: null });
  expect(JSON.parse(String(to('connection_status')[1].init.body))).toEqual({});
});

it('화면 문구는 등록된 결과만 표시하고 서버가 보내는 모든 코드를 안다', () => {
  expect(tiktokResult('?tiktok=<script>')).toBeNull();
  expect(tiktokResult('?tiktok=constructor')).toBeNull();
  const src = readFileSync('netlify/lib/tiktok/oauth.ts', 'utf8');
  const codes = [...src.matchAll(/new Fail\('(\w+)'\)/g)].map((x) => x[1]).concat('connected', 'session_ended', 'identified', 'already_confirmed', 'identify_in_progress');
  for (const c of codes) expect(tiktokResult(`?tiktok=${c}`), c).toBeTruthy();
});

it('연결 해제: 먼저 지우고 1회 철회, 빈 응답만 성공. 그 밖은 재시도 없이 미확인', async () => {
  role = 'owner';
  const v = '2026-12-29T01:02:03.123456+00:00';
  const send = async (connected_at: unknown = v, action = 'disconnect') => {
    calls = [];
    const res = await handleTikTok(new Request(`${ORIGIN}/api/tiktok-oauth`, { method: 'POST', headers: { authorization: `Bearer ${JWT}` }, body: JSON.stringify({ action, connected_at }) }), fetchMock);
    const text = await res.text();
    for (const s of [...SECRETS, OID1, 'v1.']) expect(text + logs.join()).not.toContain(s);
    return [res.status, JSON.parse(text)];
  };
  const revoked = [200, { ok: true, local: 'deleted', remote: 'revoked' }];
  const unconfirmed = [502, { ok: false, error: 'REVOKE_UNCONFIRMED', local: 'deleted', remote: 'unconfirmed', manual_revoke: true }];
  const enc = (t: string, kind: 'access' | 'refresh', key = KEY) => encryptToken(t, key, kind, OID1);
  const begun = { ok: true, id: 'i1', open_id: OID1, access_expired: false, access_enc: enc('at-FAKE', 'access'), refresh_enc: enc('rt-FAKE', 'refresh') };
  const revokedToken = () => to('/oauth/revoke/').map((c) => new URLSearchParams(String(c.init.body)).get('token'));
  replies.disconnect_begin = begun;
  for (const ok of [() => new Response(null), () => Response.json({})]) {
    replies['/oauth/revoke/'] = ok();
    expect(await send()).toEqual(revoked);
    expect(calls.slice(1).map((c) => c.url.split('/').filter(Boolean).pop())).toEqual(['svc_tiktok_disconnect_begin', 'revoke', 'svc_tiktok_disconnect_finish']);
    expect([bodyOf('disconnect_begin'), revokedToken(), bodyOf('disconnect_finish')]).toEqual([{ p_user: 'u1', p_session: SESSION, p_version: v }, ['at-FAKE'], { p_id: 'i1', p_revoked: true }]);
  }
  for (const bad of [{ error: 'at-FAKE' }, { error: { code: 'ok' } }, { data: {} }, [], new Response('null'), new Response(' '), new Response('\r\n\t'), new Response('\uFEFF'), new Response('<html>'), Response.json({}, { status: 400 }), new Response(null, { status: 204 }), new DOMException('at-FAKE', 'TimeoutError')]) {
    replies['/oauth/revoke/'] = bad;
    expect(await send()).toEqual(unconfirmed);
    expect([revokedToken().length, bodyOf('disconnect_finish').p_revoked]).toEqual([1, false]);
  }
  replies['/oauth/revoke/'] = {};
  replies.disconnect_finish = new Error('down');
  expect(await send()).toEqual(unconfirmed);
  replies.disconnect_finish = { ok: true };
  // 만료: 갱신한 토큰으로 철회. 갱신 실패·다른 계정·복호화 실패면 철회 요청 없음
  replies.disconnect_begin = { ...begun, access_expired: true };
  for (const [t, want, used] of [[{ access_token: 'new', open_id: OID1 }, revoked, ['new']], [{ access_token: 'new', open_id: OID2 }, unconfirmed, []], [{ error: 'x' }, unconfirmed, []]]) {
    replies['/oauth/token/'] = t;
    expect([await send(), revokedToken(), to('/oauth/token/').length]).toEqual([want, used, 1]);
  }
  for (const access_enc of [enc('at-FAKE', 'access', Buffer.alloc(32, 8)), enc('at-FAKE', 'refresh')]) {
    replies.disconnect_begin = { ...begun, access_enc };
    expect([await send(), to('tiktokapis')]).toEqual([unconfirmed, []]);
  }
  for (const [r, want] of [
    [{ ok: false, error: 'FORBIDDEN' }, [403, { ok: false, error: 'OWNER_ONLY' }]], [new Error('v1.'), [502, { ok: false, error: 'STORE_UNAVAILABLE' }]],
    ...['CONNECT_IN_PROGRESS', 'CONNECTION_CHANGED', 'ACCOUNT_MISMATCH', 'DISCONNECT_IN_PROGRESS'].map((error) => [{ ok: false, error }, [409, { ok: false, error }]]),
    [{ ok: false, error: 'ALREADY_DISCONNECTED', revoked: true }, revoked], [{ ok: false, error: 'ALREADY_DISCONNECTED', revoked: false }, unconfirmed],
  ]) {
    replies.disconnect_begin = r;
    expect([await send(), to('tiktokapis')]).toEqual([want, []]);
  }
  expect([(await send(null))[0], (await send('now'))[0], to('disconnect_begin').length]).toEqual([400, 400, 0]);
  // 철회 타임아웃 → 재연결 시도: 인증 주소·쿠키 없이 거부 → owner 의 직접 해제 확인
  replies.disconnect_begin = begun;
  replies['/oauth/revoke/'] = new DOMException('at-FAKE', 'TimeoutError');
  expect(await send()).toEqual(unconfirmed);
  for (const error of ['DISCONNECT_IN_PROGRESS', 'REVOKE_UNCONFIRMED']) {
    replies.oauth_begin = { ok: false, error, connected_at: v };
    const res = await api('POST');
    expect([res.status, await res.json(), res.headers.get('set-cookie')]).toEqual([409, { ok: false, error, connected_at: v }, null]);
  }
  for (const [r, want] of [
    [{ ok: true }, [200, { ok: true }]], [{ ok: false, error: 'FORBIDDEN' }, [403, { ok: false, error: 'OWNER_ONLY' }]], [new Error('v1.'), [502, { ok: false, error: 'STORE_UNAVAILABLE' }]],
    ...['CONNECTION_CHANGED', 'DISCONNECT_IN_PROGRESS'].map((error) => [{ ok: false, error }, [409, { ok: false, error }]]),
  ]) {
    replies.disconnect_manual = r;
    expect([await send(v, 'confirm_revoked'), to('tiktokapis')]).toEqual([want, []]);
    expect(bodyOf('disconnect_manual')).toEqual({ p_user: 'u1', p_session: SESSION, p_version: v });
  }
  expect([(await send('now', 'confirm_revoked'))[0], to('disconnect_manual').length]).toEqual([400, 0]);
});
