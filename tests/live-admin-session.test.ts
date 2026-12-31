// 실제 supabase-js 클라이언트와 모의 Auth 서버로 AuthProvider 의 로그인 확인을 시험한다(가상 토큰, 네트워크 없음)
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createElement as h, StrictMode } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuth, type AuthState } from '../src/auth/AuthContext';
import { AuthProvider } from '../src/auth/AuthProvider';
import { checkLiveSession, sessionKey } from '../src/auth/liveSession';

const URL_ = 'https://fake.supabase.test';
const ref = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ref.client }));
vi.mock('../src/lib/env', () => ({ envCheck: { ok: true, env: { supabaseUrl: 'https://fake.supabase.test', supabaseAnonKey: 'anon-fake' } } }));

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const make = (sid: string, user = 'u1', n = 0) => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return { access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: user, session_id: sid, exp, n })}.c2ln`, refresh_token: `r-${sid}-${n}`, expires_at: exp, expires_in: 3600, token_type: 'bearer', user: { id: user } };
};
type S = ReturnType<typeof make>;
const j = (s: number, b: unknown) => Response.json(b, { status: s });
const REVOKED = () => j(403, { code: 403, error_code: 'session_not_found', msg: 'Session from session_id claim in JWT does not exist' });
const sidOf = (i?: RequestInit) => (JSON.parse(Buffer.from(new Headers(i?.headers).get('authorization')!.split('.')[1], 'base64url').toString()) as { session_id: string; sub: string });

function world(stored: S | null) {
  const store = new Map<string, string>(stored ? [['k', JSON.stringify(stored)]] : []);
  const w = {
    store, live: new Set(['s1', 's2']), calls: [] as string[], states: [] as AuthState[], next: make('s2'),
    user: null as null | ((i?: RequestInit) => Response | Promise<Response>),
    profile: (() => j(200, { user_id: 'u1', role: 'owner', role_rank: 100, is_active: true })) as () => Response | Promise<Response>,
    logout: (() => new Response(null, { status: 204 })) as () => Response,
    now: () => w.states.at(-1)!,
    saved: () => (store.has('k') ? sidOf({ headers: { authorization: `Bearer ${(JSON.parse(store.get('k')!) as S).access_token}` } }).session_id : null),
  };
  const fetchFn = async (input: string | URL | Request, i?: RequestInit): Promise<Response> => {
    const path = String(input).replace(URL_, '').split('?')[0];
    w.calls.push(path);
    if (path === '/auth/v1/user') return w.user ? w.user(i) : w.live.has(sidOf(i).session_id) ? j(200, { id: sidOf(i).sub }) : REVOKED();
    if (path === '/rest/v1/rpc/get_my_admin_profile') return w.profile(); // 데이터 API 는 폐기된 세션의 JWT 도 받아 준다
    if (path === '/auth/v1/token') return j(200, w.next);
    if (path === '/auth/v1/logout') return w.logout();
    throw new Error(`예상하지 않은 호출: ${path}`);
  };
  vi.stubGlobal('fetch', fetchFn);
  const client = createClient(URL_, 'anon-fake', { global: { fetch: fetchFn }, auth: { storageKey: 'k', autoRefreshToken: false, detectSessionInUrl: false, storage: {
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: (k) => { store.delete(k); },
  } } });
  ref.client = client;
  return Object.assign(w, { client: client as SupabaseClient });
}
type World = ReturnType<typeof world>;
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2)); });
const mounted: { unmount: () => void }[] = [];
async function open(w: World) {
  const Probe = () => { w.states.push(useAuth()); return null; };
  await act(async () => { mounted.push(create(h(StrictMode, null, h(AuthProvider, null, h(Probe))))); });
  await settle();
}
/** 탭으로 돌아올 때 라이브러리가 보내는 SIGNED_IN */
const emit = (w: World, s: S) => act(async () => { await (w.client.auth as unknown as { _notifyAllSubscribers: (e: string, s: S) => Promise<void> })._notifyAllSubscribers('SIGNED_IN', s); });
const gate = () => { let open_!: (r: Response) => void; const p = new Promise<Response>((r) => { open_ = r; }); return { p, open: open_ }; };

beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => { await act(async () => { for (const m of mounted.splice(0)) m.unmount(); }); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each<[string, () => Response, string]>([
  ['살아 있음', () => j(200, { id: 'u1' }), 'valid'],
  ['운영에서 본 오류', REVOKED, 'invalid'],
  ['새 API 형식', () => j(403, { code: 'session_not_found', message: 'x' }), 'invalid'],
  ['잘못된 JWT', () => j(403, { code: 403, error_code: 'bad_jwt' }), 'invalid'],
  ['다른 사용자', () => j(200, { id: 'other' }), 'invalid'],
  ['게이트웨이 401(공개 키 오류)', () => j(401, { message: 'Invalid API key' }), 'unreachable'],
  ['차단 페이지', () => new Response('<html>', { status: 403 }), 'unreachable'],
  ['깨진 200', () => new Response('<html>'), 'unreachable'],
  ['호출 제한', () => j(429, { error_code: 'over_request_rate_limit' }), 'unreachable'],
  ['서버 오류', () => j(503, {}), 'unreachable'],
  ['네트워크 오류', () => { throw new TypeError('x'); }, 'unreachable'],
])('세션 판정: %s', async (_n, reply, want) => {
  const f = vi.fn(async () => reply());
  vi.stubGlobal('fetch', f);
  expect(await checkLiveSession('tok', 'u1')).toBe(want);
  expect(f).toHaveBeenCalledExactlyOnceWith(`${URL_}/auth/v1/user`, expect.objectContaining({ headers: { apikey: 'anon-fake', Authorization: 'Bearer tok' } }));
});

it('같은 로그인 비교: 갱신은 같고, 재로그인·다른 사용자·읽을 수 없는 토큰은 다르다', () => {
  const key = (s: S) => sessionKey(s.access_token, s.user.id);
  expect(key(make('s1'))).toBe(key(make('s1', 'u1', 1)));
  expect(key(make('s1'))).not.toBe(key(make('s2')));
  expect(key(make('s1'))).not.toBe(key(make('s1', 'u2')));
  for (const t of ['', 'a.b.c', `a.${b64({})}.c`]) expect(sessionKey(t, 'u1')).toBeNull();
});

it('살아 있는 로그인만 관리자 화면을 연다', async () => {
  const w = world(make('s1'));
  await open(w);
  expect(w.now()).toMatchObject({ status: 'ready', profile: { role: 'owner' } });
});

it('폐기된 로그인: 프로필을 읽을 수 있어도 화면을 열지 않고, 저장된 로그인을 지우고 안내한다. 재로그인하면 열린다', async () => {
  const w = world(make('s1')); w.live.delete('s1');
  await open(w);
  expect(w.states.some((s) => s.status === 'ready' || s.profile)).toBe(false);
  expect(w.calls).not.toContain('/rest/v1/rpc/get_my_admin_profile');
  expect(w.now()).toMatchObject({ status: 'signed_out', session: null, error: expect.stringContaining('다시 로그인') });
  expect(w.saved()).toBeNull();

  await act(async () => { expect(await w.now().signIn('a@example.com', 'x')).toBeNull(); });
  await settle();
  expect(w.now()).toMatchObject({ status: 'ready', error: null });
  expect(w.saved()).toBe('s2');
  await act(async () => { await w.now().signOut(); });
  await settle();
  expect(w.now()).toMatchObject({ status: 'signed_out', profile: null, error: null }); // 직접 로그아웃은 종료 안내가 없다
});

it('경합: 폐기 확인을 기다리는 동안 새로 로그인하면 새 로그인을 지우지 않는다', async () => {
  const w = world(make('s1')); w.live.delete('s1');
  const g = gate();
  w.user = (i) => (sidOf(i).session_id === 's1' ? g.p : j(200, { id: 'u1' }));
  await open(w);
  await act(async () => { await w.now().signIn('a@example.com', 'x'); });
  await act(async () => { g.open(REVOKED()); });
  await settle();
  expect(w.saved()).toBe('s2');
  expect(w.now().status).toBe('ready');
  expect(w.calls).not.toContain('/auth/v1/logout');
});

it('경합: 이벤트 없이 저장된 로그인만 바뀌었어도 새 로그인을 확인해 연다', async () => {
  const w = world(make('s1'));
  w.user = (i) => { if (sidOf(i).session_id === 's2') return j(200, { id: 'u1' }); w.store.set('k', JSON.stringify(make('s2'))); return REVOKED(); };
  await open(w);
  expect(w.saved()).toBe('s2');
  expect(w.now().status).toBe('ready');
});

it('경합: 늦게 온 프로필이 로그아웃을 덮어쓰지 못한다', async () => {
  const w = world(make('s1')), g = gate();
  w.profile = () => g.p;
  await open(w);
  await act(async () => { await w.now().signOut(); });
  await settle();
  await act(async () => { g.open(j(200, { role: 'owner', is_active: true })); });
  await settle();
  expect(w.now()).toMatchObject({ status: 'signed_out', profile: null });
});

it('탭 복귀: 같은 로그인은 화면을 내리지 않고 다시 확인하며, 장애에는 유지하고 폐기되면 끝낸다', async () => {
  const s = make('s1'), w = world(s);
  await open(w);
  const from = w.states.length;
  await emit(w, s); await settle();
  w.user = () => j(503, {});
  await emit(w, make('s1', 'u1', 1)); await settle();
  expect(w.states.slice(from).every((x) => x.status === 'ready' && x.profile)).toBe(true);
  w.user = null; w.live.delete('s1');
  await emit(w, s); await settle();
  expect(w.now()).toMatchObject({ status: 'signed_out', profile: null });
  expect(w.saved()).toBeNull();
});

it('다른 로그인으로 바뀌면 이전 프로필을 바로 내리고 다시 확인한다', async () => {
  const w = world(make('s1'));
  await open(w);
  const g = gate(); w.user = () => g.p;
  await emit(w, make('s2', 'u2')); await settle();
  expect(w.now()).toMatchObject({ status: 'loading', profile: null });
  await act(async () => { g.open(j(200, { id: 'u2' })); }); await settle();
  expect(w.now().status).toBe('ready');
});

it('첫 확인의 일시 장애: 화면을 열지도 로그인을 지우지도 않고, 다시 확인하면 열린다', async () => {
  const w = world(make('s1')); w.user = () => j(503, {});
  await open(w);
  expect(w.now()).toMatchObject({ status: 'error', profile: null });
  expect(w.saved()).toBe('s1');
  w.user = null;
  await act(async () => { await w.now().refreshProfile(); });
  expect(w.now().status).toBe('ready');
});
