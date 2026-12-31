// 공식 API 읽기 전용: 전부 모의 응답, 실제 계정 호출 없음.
import { readFileSync } from 'node:fs';
import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SnsConnectionsPage } from '../src/modules/publishing/SnsConnectionsPage';
const m = vi.hoisted(() => ({ role: 'admin', auth: { getSession: async () => ({ data: { session: { access_token: 'user-test' } } }) } }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => m }));
vi.mock('../src/auth/AuthContext', () => ({ useAuth: () => ({ profile: { role: m.role } }), hasMinRole: () => m.role === 'admin' }));
import { checkSnsConnection, SNS_CHANNELS, SNS_ENV, type SnsChannel } from '../netlify/lib/publishing/snsConnections';
import { handleSnsConnections } from '../netlify/lib/publishing/snsHandler';
const SECRET = 'virtual-sns-token';
const IG = '17841400249890063', FB = '1421533938069657', AD = '1148308119117100';
const FB_POST = '1421533938069657_1203601132019282', TH_POST = '18157188082532037';
const j = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
type Routes = Record<string, () => Response>;
const routes: Routes = {
  '/me/assigned_instagram_accounts': () => j(200, { data: [{ id: IG, username: 'white2dental' }] }),
  '/facebook/me': () => j(200, { id: FB, name: 'test page' }),
  '/threads/me': () => j(200, { id: '17', username: 'white2dental' }),
  [`/${IG}/content_publishing_limit`]: () => j(200, { data: [{ quota_usage: 1, config: { quota_total: 50 } }] }),
  '/17/threads_publishing_limit': () => j(200, { data: [{ quota_usage: 0, config: { quota_total: 250 } }] }),
  ['/' + FB_POST]: () => j(200, { id: FB_POST }),
  ['/' + TH_POST]: () => j(200, { id: TH_POST, username: 'white2dental' }),
  ['/act_' + AD]: () => j(200, { id: 'act_' + AD, account_id: AD, name: 'test ads', account_status: 1 }),
};
function mockMeta(overrides: Routes = {}) {
  const calls: { url: URL; method: string; auth: string | null; redirect?: RequestRedirect }[] = [];
  const fetchFn = (async (u: string, i: RequestInit = {}) => {
    const url = new URL(u);
    calls.push({ url, method: i.method ?? 'GET', auth: new Headers(i.headers).get('authorization'), redirect: i.redirect });
    const route = url.pathname.endsWith('/get_my_admin_profile') ? '/get_my_admin_profile' : url.pathname.endsWith('/me') ? (url.host === 'graph.threads.net' ? '/threads/me' : '/facebook/me') : url.pathname.replace(/^\/v[\d.]+/, '');
    const fn = overrides[route] ?? routes[route];
    if (!fn) throw new Error(SECRET);
    return fn();
  }) as typeof fetch;
  return { fetchFn, calls };
}
beforeEach(() => {
  m.role = 'admin';
  for (const c of SNS_CHANNELS) vi.stubEnv(SNS_ENV[c][0], SECRET);
  vi.stubEnv('SUPABASE_URL', 'https://fake.supabase.test');
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-test');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const check = async (channel: SnsChannel, overrides: Routes = {}) => {
  const m = mockMeta(overrides);
  const r = await checkSnsConnection(channel, m.fetchFn);
  expect(JSON.stringify(r)).not.toContain(SECRET);
  for (const c of m.calls) {
    expect(c.method).toBe('GET');
    expect(c.auth).toBe('Bearer ' + SECRET);
    expect(c.redirect).toBe('error');
    expect(c.url.href).not.toContain(SECRET);
    expect(c.url.pathname).not.toContain('debug_token');
  }
  return { r, calls: m.calls };
};
it('기존 운영 키에 맞고 미설정이면 호출하지 않음', async () => {
  expect(SNS_ENV).toEqual({ instagram: ['META_UNIFIED_ACCESS_TOKEN'], facebook: ['FACEBOOK_PAGE_ACCESS_TOKEN'], threads: ['THREADS_ACCESS_TOKEN'], ads: ['META_UNIFIED_ACCESS_TOKEN'] });
  for (const c of SNS_CHANNELS) {
    vi.stubEnv(SNS_ENV[c][0], '');
    const { r, calls } = await check(c);
    expect(r.status).toBe('not_configured');
    expect(calls).toHaveLength(0);
    vi.stubEnv(SNS_ENV[c][0], SECRET);
  }
});
it('게시 권한이 없거나 한도를 다 쓰면 계정 읽기와 구분해 알린다', async () => {
  const path = `/${IG}/content_publishing_limit`;
  expect((await check('instagram', { [path]: () => j(400, { error: { code: 10 } }) })).r).toMatchObject({ status: 'connected', publish_code: 'PERMISSION_DENIED' });
  expect((await check('instagram', { [path]: () => j(200, { data: [{ quota_usage: 50, config: { quota_total: 50 } }] }) })).r.publish_code).toBe('QUOTA_REACHED');
  expect((await check('threads', { '/17/threads_publishing_limit': () => j(200, {}) })).r.publish_code).toBe('BAD_RESPONSE');
});
it('네 채널 승인 대상 읽기만, 계정과 기존 게시물·광고 상태 구분', async () => {
  for (const c of SNS_CHANNELS) {
    const { r, calls } = await check(c);
    expect(r).toMatchObject({ status: 'connected', code: 'READ_VERIFIED', expires_at: null, missing_permissions: [] });
    if (c === 'facebook' || c === 'threads') {
      expect(r.historical_post_code).toBe('READ_VERIFIED');
      expect(calls).toHaveLength(c === 'threads' ? 3 : 2);
    } else expect(calls).toHaveLength(c === 'instagram' ? 2 : 1);
    expect(r.publish_code).toBe(c === 'instagram' || c === 'threads' ? 'PUBLISH_READY' : undefined);
    if (c === 'ads') expect(r.account_status).toBe(1);
  }
  expect((await check('instagram')).calls[0].url.host).toBe('graph.facebook.com');
});
it('타 계정은 실패하고 게시물 조회 금지, 광고 계정 비활성은 별도로 표시', async () => {
  const bad: [SnsChannel, Routes][] = [
    ['instagram', { '/me/assigned_instagram_accounts': () => j(200, { data: [{ id: '2', username: 'white2dental' }] }) }],
    ['facebook', { '/facebook/me': () => j(200, { id: '2', name: 'other' }) }],
    ['threads', { '/threads/me': () => j(200, { id: '2', username: 'other' }) }],
    ['ads', { ['/act_' + AD]: () => j(200, { id: 'act_2', account_id: '2', name: 'other', account_status: 1 }) }],
  ];
  for (const [c, o] of bad) {
    const { r, calls } = await check(c, o);
    expect(r).toMatchObject({ status: 'failed', code: 'ACCOUNT_MISMATCH', account: null });
    expect(calls).toHaveLength(1);
  }
  const disabled = await check('ads', { ['/act_' + AD]: () => j(200, { id: 'act_' + AD, account_id: AD, name: 'test', account_status: 2 }) });
  expect(disabled.r).toMatchObject({ status: 'connected', account_status: 2 });
});
it('목록 next는 따라가지 않고 불완전 표시', async () => {
  const { r, calls } = await check('instagram', { '/me/assigned_instagram_accounts': () => j(200, { data: [], paging: { next: 'https://evil.test/?secret=' + SECRET } }) });
  expect(r.code).toBe('ACCOUNT_LIST_INCOMPLETE');
  expect(calls).toHaveLength(1);
});
it('기존 게시물 조회 실패와 계정 성공 구분', async () => {
  const { r } = await check('facebook', { ['/' + FB_POST]: () => j(400, { error: { code: 10, message: SECRET } }) });
  expect(r).toMatchObject({ code: 'READ_VERIFIED', historical_post_code: 'PERMISSION_DENIED' });
});
it('만료·권한·호출한도·응답 오류와 비밀 노출 방지', async () => {
  for (const [code, sub, want] of [[190, 463, 'TOKEN_EXPIRED'], [190, 0, 'TOKEN_INVALID'], [10, 0, 'PERMISSION_DENIED'], [4, 0, 'RATE_LIMITED']] as const) {
    const { r } = await check('instagram', { '/me/assigned_instagram_accounts': () => j(400, { error: { code, error_subcode: sub, message: SECRET } }) });
    expect(r.code).toBe(want);
  }
  expect((await check('instagram', { '/me/assigned_instagram_accounts': () => new Response('<html>') })).r.code).toBe('BAD_RESPONSE');
  expect((await check('facebook', { '/facebook/me': () => j(200, { id: FB, name: SECRET }) })).r.code).toBe('BAD_RESPONSE');
  expect((await check('threads', { '/threads/me': () => { throw new Error(SECRET); } })).r.code).toBe('API_UNREACHABLE');
});
it('서버 엔드포인트는 관리자 이상, GET은 설정 확인만, 잘못된 채널·메서드 거부', async () => {
  const request = (method: string, body?: unknown, auth = 'Bearer user-test') => new Request('https://site.test/api/sns-connections', { method, headers: auth ? { authorization: auth } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const profile = (role: string) => ({ '/rpc/get_my_admin_profile': () => j(200, { user_id: 'u', role, is_active: true }), '/get_my_admin_profile': () => j(200, { user_id: 'u', role, is_active: true }) });
  const m = mockMeta();
  expect((await handleSnsConnections(request('GET', undefined, ''), m.fetchFn)).status).toBe(401);
  expect((await handleSnsConnections(request('DELETE'), m.fetchFn)).status).toBe(405);
  expect(m.calls).toHaveLength(0);
  for (const role of ['viewer', 'editor']) {
    const s = mockMeta(profile(role));
    expect((await handleSnsConnections(request('POST', { channel: 'ads' }), s.fetchFn)).status).toBe(403);
    expect(s.calls).toHaveLength(1);
  }
  const s = mockMeta(profile('owner'));
  const list = await (await handleSnsConnections(request('GET'), s.fetchFn)).text();
  expect(JSON.parse(list).channels).toHaveLength(4);
  expect(s.calls).toHaveLength(1);
  expect(list).not.toContain(SECRET);
  expect((await handleSnsConnections(request('POST', { channel: 'tiktok' }), s.fetchFn)).status).toBe(400);
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const checked = await (await handleSnsConnections(request('POST', { channel: 'ads' }), s.fetchFn)).text();
  expect(JSON.parse(checked).result.code).toBe('READ_VERIFIED');
  expect(checked + JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  expect(JSON.stringify(log.mock.calls)).not.toContain('test ads');
});
it('서버 변수 이름은 브라우저 번들에 하드코딩하지 않음', () => {
  const src = ['src/modules/publishing/SnsConnectionsPage.tsx', 'src/modules/publishing/snsLogic.ts', 'src/services/snsConnectionService.ts'].map(f => readFileSync(f, 'utf8')).join('');
  for (const name of Object.values(SNS_ENV).flat()) expect(src).not.toContain(name);
});

describe('화면', () => {
  const text = (v: ReturnType<typeof create>) => JSON.stringify(v.toJSON());
  const mount = async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let view = null as ReturnType<typeof create>;
    await act(async () => { view = create(h(MemoryRouter, null, h(SnsConnectionsPage))); });
    return view;
  };

  it('확인 전에는 연결로 표시하지 않고, 서버 결과를 그대로 표시', async () => {
    const result = { channel: 'instagram', status: 'failed', code: 'TOKEN_EXPIRED', api_code: 190, account: null, missing_permissions: [], expires_at: null };
    const fetchMock = vi.fn(async (_u: string, i: RequestInit) => j(200, i.method === 'GET'
      ? { ok: true, channels: [{ channel: 'instagram', configured: true, blocked: false, env: ['X_ENV'] }, { channel: 'facebook', configured: true, blocked: true, env: ['Z_ENV'] }, { channel: 'threads', configured: false, blocked: true, env: ['Y_ENV'] }] }
      : { ok: true, checked_at: '2026-12-23T00:00:00Z', result }));
    vi.stubGlobal('fetch', fetchMock);
    const view = await mount();
    expect(text(view)).toContain('연결 미확인');
    expect(text(view)).toContain('Y_ENV');
    expect(text(view)).not.toContain('읽기 연결 확인됨');
    // 이미 등록된 채널에는 새 토큰 발급 안내를 먼저 보이지 않는다. 차단된 채널은 등록돼 있어도 누를 수 없다
    expect(text(view)).not.toContain('X_ENV');
    expect(text(view).split('연결 확인을 막아 두었습니다')).toHaveLength(3);
    const [ig, fb, th] = view.root.findAllByType('button');
    expect([ig.props.disabled, fb.props.disabled, th.props.disabled]).toEqual([false, true, true]);
    await act(async () => ig.props.onClick());
    expect(fetchMock.mock.calls.at(-1)![1].body).toBe('{"channel":"instagram"}');
    expect(text(view)).toContain('확인 실패');
    expect(text(view)).toContain('토큰이 만료되었습니다');
    expect(text(view)).toContain('X_ENV');
  });

  it('admin 미만은 서버를 호출하지 않음', async () => {
    m.role = 'editor';
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    expect(text(await mount())).toContain('관리자(admin) 이상만');
    expect(f).not.toHaveBeenCalled();
  });

});
