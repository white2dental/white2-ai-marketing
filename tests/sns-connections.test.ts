// SNS 연결 확인: 모의 응답·가상 토큰만 사용(실제 Meta 연결 시험이 아님)
import { readFileSync } from 'node:fs';
import { createElement as h } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSnsConnection, SNS_CHANNELS, SNS_ENV, type SnsChannel } from '../netlify/lib/publishing/snsConnections';
import { handleSnsConnections } from '../netlify/lib/publishing/snsHandler';
import { SnsConnectionsPage } from '../src/modules/publishing/SnsConnectionsPage';

const m = vi.hoisted(() => ({ role: 'admin', auth: { getSession: async () => ({ data: { session: { access_token: 'user-test' } } }) } }));
// 실제 값은 false. 응답 판정 시험에서만 켠다
const gate = vi.hoisted(() => ({ on: true }));
vi.mock('../netlify/lib/publishing/urlTokenGate', () => ({ get URL_TOKEN_CHECK_ENABLED() { return gate.on; } }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => m }));
vi.mock('../src/auth/AuthContext', () => ({ useAuth: () => ({ profile: { role: m.role } }), hasMinRole: () => m.role === 'admin' }));

const SECRET = 'virtual-sns-token';
const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const apiErr = (code: number, sub?: number, status = 400) => j(status, { error: { message: `bad ${SECRET}`, code, error_subcode: sub } });
type Routes = Record<string, (url: URL) => Response>;
/** 경로 끝이 일치하는 모의 응답. 목록에 없는 호출은 실패 */
function meta(routes: Routes) {
  const calls: { url: URL; method: string; auth: string | null }[] = [];
  const fetchFn = (async (u: string, init: RequestInit = {}) => {
    const url = new URL(u);
    calls.push({ url, method: init.method ?? 'GET', auth: new Headers(init.headers).get('authorization') });
    const key = Object.keys(routes).find((k) => url.pathname.endsWith(k));
    if (!key) throw new TypeError(`unexpected ${u}`);
    return routes[key](url);
  }) as typeof fetch;
  return { fetchFn, calls };
}
const run = async (c: SnsChannel, routes: Routes) => {
  const s = meta(routes), r = await checkSnsConnection(c, s.fetchFn);
  expect(JSON.stringify(r)).not.toContain(SECRET);
  expect(s.calls.every((x) => x.method === 'GET')).toBe(true);
  // 토큰은 헤더로만. URL 에는 debug_token 의 input_token 만 허용
  for (const x of s.calls) {
    expect(x.auth).toBe(`Bearer ${SECRET}`);
    expect([...x.url.searchParams].filter(([, v]) => v === SECRET).map(([k]) => k)).toEqual(x.url.pathname.endsWith('/debug_token') ? ['input_token'] : []);
  }
  return { r, calls: s.calls };
};

const IG_OK: Routes = { '/me': () => j(200, { user_id: '17', username: 'test_ig' }), '/17/content_publishing_limit': () => j(200, { data: [{ quota_usage: 0 }] }) };
const FB_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
/** targets: 권한별 허용 페이지. 없으면 모든 대상 */
const fbDebug = (targets: Record<string, string[]> = {}, x = {}) => () => j(200, { data: {
  is_valid: true, expires_at: 0, scopes: FB_SCOPES,
  granular_scopes: FB_SCOPES.map((scope) => ({ scope, ...(targets[scope] && { target_ids: targets[scope] }) })), ...x,
} });
const PAGE = { id: '55', name: '시험 페이지', tasks: ['CREATE_CONTENT'] };
const FB_OK: Routes = { '/debug_token': fbDebug(), '/me/accounts': () => j(200, { data: [PAGE] }) };
const debug = (x = {}) => () => j(200, { data: { is_valid: true, expires_at: 1_800_000_000, scopes: ['threads_basic', 'threads_content_publish'], ...x } });
const TH_ME = () => j(200, { id: '99', username: 'test_th' });

beforeEach(() => {
  m.role = 'admin';
  gate.on = true;
  for (const c of SNS_CHANNELS) vi.stubEnv(SNS_ENV[c][0], SECRET);
  vi.stubEnv('FACEBOOK_PAGE_ID', '55');
  vi.stubEnv('SUPABASE_URL', 'https://fake.supabase.test');
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-test');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('공식 API 읽기 전용 확인', () => {
  it('토큰 미설정이면 외부 호출 0회', async () => {
    for (const c of SNS_CHANNELS) {
      vi.stubEnv(SNS_ENV[c][0], ' ');
      const { r, calls } = await run(c, {});
      expect([r.status, r.code, calls.length]).toEqual(['not_configured', 'NOT_CONFIGURED', 0]);
    }
  });

  it('Instagram: 계정 + 게시 한도 조회로 권한 확인(객체·배열 응답 모두)', async () => {
    const { r, calls } = await run('instagram', IG_OK);
    expect(r).toMatchObject({ status: 'connected', code: 'OK', account: { id: '17', name: 'test_ig' }, expires_at: null });
    expect(calls.map((c) => c.url.host)).toEqual(['graph.instagram.com', 'graph.instagram.com']);
    expect((await run('instagram', { ...IG_OK, '/me': () => j(200, { data: [{ user_id: '17', username: 'a' }] }) })).r.status).toBe('connected');
  });

  it('Instagram: 만료·무효·게시 권한 없음·깨진 응답은 연결로 보지 않음', async () => {
    expect((await run('instagram', { '/me': () => apiErr(190, 463) })).r).toMatchObject({ status: 'failed', code: 'TOKEN_EXPIRED', api_code: 190 });
    expect((await run('instagram', { '/me': () => apiErr(190) })).r.code).toBe('TOKEN_INVALID');
    expect((await run('instagram', { ...IG_OK, '/17/content_publishing_limit': () => apiErr(10) })).r)
      .toMatchObject({ status: 'failed', code: 'PERMISSION_DENIED', account: { id: '17' }, missing_permissions: ['instagram_business_content_publish'] });
    expect((await run('instagram', { ...IG_OK, '/17/content_publishing_limit': () => j(200, {}) })).r.code).toBe('BAD_RESPONSE');
    expect((await run('instagram', { '/me': () => new Response('<html>') })).r.code).toBe('BAD_RESPONSE');
    expect((await run('instagram', {})).r.code).toBe('API_UNREACHABLE');
    expect((await run('instagram', { '/me': () => apiErr(4) })).r.code).toBe('RATE_LIMITED');
  });

  it('Facebook: 권한·대상 페이지·작성 작업을 확인하고 페이지 토큰은 요청하지 않음', async () => {
    const { r, calls } = await run('facebook', FB_OK);
    expect(r).toMatchObject({ status: 'connected', account: { id: '55', name: '시험 페이지' }, expires_at: 'never' });
    expect(calls[1].url.searchParams.get('fields')).toBe('id,name,tasks');
    expect((await run('facebook', { ...FB_OK, '/debug_token': fbDebug({}, { scopes: ['pages_show_list'] }) })).r)
      .toMatchObject({ code: 'PERMISSION_MISSING', missing_permissions: ['pages_read_engagement', 'pages_manage_posts'] });
    expect((await run('facebook', { ...FB_OK, '/me/accounts': () => j(200, { data: [{ ...PAGE, tasks: ['ANALYZE'] }] }) })).r.code).toBe('PAGE_TASK_MISSING');
    expect((await run('facebook', { ...FB_OK, '/me/accounts': () => j(200, { data: [] }) })).r.code).toBe('NO_PAGES');
    vi.stubEnv('FACEBOOK_PAGE_ID', '56');
    expect((await run('facebook', FB_OK)).r.code).toBe('PAGE_NOT_FOUND');
    vi.stubEnv('FACEBOOK_PAGE_ID', '');
    expect((await run('facebook', FB_OK)).r).toMatchObject({ status: 'failed', code: 'PAGE_NOT_SELECTED', account: null, pages: [{ id: '55', name: '시험 페이지' }] });
  });

  it('Facebook: 권한이 다른 페이지에만 허용되면 연결로 보지 않음', async () => {
    const page = (id: string) => ({ ...PAGE, id });
    const accounts = () => j(200, { data: [page('55'), page('66')] });
    const other = { '/debug_token': fbDebug({ pages_show_list: ['55', '66'], pages_manage_posts: ['66'] }), '/me/accounts': accounts };
    expect((await run('facebook', other)).r)
      .toMatchObject({ status: 'failed', code: 'PAGE_PERMISSION_MISSING', account: { id: '55' }, missing_permissions: ['pages_manage_posts'] });
    vi.stubEnv('FACEBOOK_PAGE_ID', '66');
    expect((await run('facebook', other)).r).toMatchObject({ status: 'connected', account: { id: '66' }, missing_permissions: [] });
    vi.stubEnv('FACEBOOK_PAGE_ID', '');
    expect((await run('facebook', other)).r).toMatchObject({ code: 'PAGE_NOT_SELECTED', pages: [{ id: '66' }] });
    expect((await run('facebook', { ...other, '/debug_token': fbDebug({ pages_manage_posts: [] }) })).r).toMatchObject({ code: 'NO_PUBLISHABLE_PAGE', pages: [] });
    expect((await run('facebook', { ...other, '/debug_token': fbDebug({}, { granular_scopes: undefined }) })).r)
      .toMatchObject({ status: 'failed', code: 'PAGE_PERMISSION_UNKNOWN' });
    expect((await run('facebook', { ...other, '/debug_token': fbDebug({}, { is_valid: false }) })).r.code).toBe('TOKEN_INVALID');
  });

  it('Facebook: 다음 쪽의 페이지도 찾고, 끝까지 못 읽으면 없음으로 판정하지 않음', async () => {
    const other = { ...PAGE, id: '11' };
    const next = (after?: string) => ({ next: `https://evil.test/?access_token=${SECRET}`, cursors: { after } });
    const paged = { ...FB_OK, '/me/accounts': (u: URL) => j(200, u.searchParams.get('after') === 'c1' ? { data: [PAGE], paging: { cursors: { after: 'c2' } } } : { data: [other], paging: next('c1') }) };
    const { r, calls } = await run('facebook', paged);
    expect(r).toMatchObject({ status: 'connected', account: { id: '55' } });
    expect(calls.map((c) => c.url.host)).toEqual(Array(3).fill('graph.facebook.com'));
    vi.stubEnv('FACEBOOK_PAGE_ID', '77');
    expect((await run('facebook', paged)).r.code).toBe('PAGE_NOT_FOUND');
    // 커서 없음·같은 커서 반복·쪽수 상한
    let n = 0;
    for (const [after, count] of [[() => undefined, 1], [() => 'same', 2], [() => `c${n++}`, 10]] as const) {
      const x = await run('facebook', { ...FB_OK, '/me/accounts': () => j(200, { data: [other], paging: next(after()) }) });
      expect([x.r.status, x.r.code, x.calls.length - 1]).toEqual(['failed', 'PAGE_LIST_INCOMPLETE', count]);
    }
    expect((await run('facebook', { ...FB_OK, '/me/accounts': () => j(200, {}) })).r.code).toBe('BAD_RESPONSE');
    expect((await run('facebook', { ...paged, '/me/accounts': (u) => (u.searchParams.has('after') ? apiErr(4) : j(200, { data: [other], paging: next('c1') })) })).r.code).toBe('RATE_LIMITED');
  });

  it('Threads: 토큰 검사로 권한·만료 확인', async () => {
    expect((await run('threads', { '/me': TH_ME, '/debug_token': debug() })).r)
      .toMatchObject({ status: 'connected', account: { id: '99', name: 'test_th' }, expires_at: '2027-01-15T08:00:00.000Z' });
    expect((await run('threads', { '/me': TH_ME, '/debug_token': debug({ scopes: ['threads_basic'] }) })).r)
      .toMatchObject({ status: 'failed', code: 'PERMISSION_MISSING', missing_permissions: ['threads_content_publish'] });
    expect((await run('threads', { '/me': TH_ME, '/debug_token': debug({ is_valid: false }) })).r.code).toBe('TOKEN_INVALID');
  });
});

describe('토큰이 주소에 들어가는 확인 차단', () => {
  it('저장소의 스위치는 꺼져 있음', async () => {
    const real = await vi.importActual<{ URL_TOKEN_CHECK_ENABLED: boolean }>('../netlify/lib/publishing/urlTokenGate');
    expect(real.URL_TOKEN_CHECK_ENABLED).toBe(false);
  });

  it('꺼져 있으면 Facebook·Threads 는 외부 호출 0회, Instagram 은 정상 확인', async () => {
    gate.on = false;
    for (const [c, routes] of [['facebook', FB_OK], ['threads', { '/me': TH_ME, '/debug_token': debug() }]] as const) {
      const { r, calls } = await run(c, routes);
      expect([r.status, r.code, r.account, calls.length]).toEqual(['blocked', 'URL_TOKEN_BLOCKED', null, 0]);
    }
    expect((await run('instagram', IG_OK)).r.status).toBe('connected');
  });
});

describe('/api/sns-connections', () => {
  const req = (method: string, body?: unknown, auth = 'Bearer user-test') =>
    new Request('https://site.test/api/sns-connections', { method, headers: auth ? { authorization: auth } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const profile = (role: string) => ({ '/get_my_admin_profile': () => j(200, { user_id: 'u', role, is_active: true }) });

  it('비로그인·admin 미만·모르는 채널은 공식 API 호출 전에 거부', async () => {
    const none = meta({});
    expect((await handleSnsConnections(req('GET', undefined, ''), none.fetchFn)).status).toBe(401);
    expect((await handleSnsConnections(req('DELETE'), none.fetchFn)).status).toBe(405);
    expect(none.calls).toHaveLength(0);
    for (const role of ['viewer', 'editor']) {
      const s = meta(profile(role));
      expect((await handleSnsConnections(req('POST', { channel: 'instagram' }), s.fetchFn)).status).toBe(403);
      expect(s.calls).toHaveLength(1);
    }
    const s = meta(profile('admin'));
    expect((await handleSnsConnections(req('POST', { channel: 'tiktok' }), s.fetchFn)).status).toBe(400);
    expect(s.calls).toHaveLength(1);
  });

  it('차단된 채널은 화면을 거치지 않고 POST 해도 Meta 를 호출하지 않음', async () => {
    gate.on = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const channel of ['facebook', 'threads']) {
      const s = meta({ ...profile('owner'), ...FB_OK, '/me': TH_ME });
      const body = await (await handleSnsConnections(req('POST', { channel }), s.fetchFn)).json();
      expect(body.result).toMatchObject({ status: 'blocked', code: 'URL_TOKEN_BLOCKED' });
      expect(s.calls.map((c) => c.url.host)).toEqual(['fake.supabase.test']);
    }
    const listed = await (await handleSnsConnections(req('GET'), meta(profile('owner')).fetchFn)).json();
    expect(listed.channels.map((c: { blocked: boolean }) => c.blocked)).toEqual([false, true, true]);
  });

  it('GET 은 설정 여부만, POST 는 1개 채널 확인. 응답·로그에 토큰 없음', async () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('THREADS_ACCESS_TOKEN', '');
    const s = meta({ ...profile('owner'), ...IG_OK });
    const listed = await (await handleSnsConnections(req('GET'), s.fetchFn)).text();
    expect(JSON.parse(listed).channels.map((c: { configured: boolean }) => c.configured)).toEqual([true, true, false]);
    expect(s.calls).toHaveLength(1);
    const checked = await (await handleSnsConnections(req('POST', { channel: 'instagram' }), s.fetchFn)).text();
    expect(JSON.parse(checked).result.status).toBe('connected');
    expect(listed + checked + JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(log.mock.calls)).not.toContain('test_ig');
  });
});

describe('화면', () => {
  const text = (v: ReturnType<typeof create>) => JSON.stringify(v.toJSON());
  const mount = async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let view = null as ReturnType<typeof create>;
    await act(async () => { view = create(h(SnsConnectionsPage)); });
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
    expect(text(view)).not.toContain('연결 확인됨');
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

  it('브라우저 소스에 서버 환경변수 이름이 없음', () => {
    const src = ['src/modules/publishing/SnsConnectionsPage.tsx', 'src/modules/publishing/snsLogic.ts', 'src/services/snsConnectionService.ts'].map((f) => readFileSync(f, 'utf8')).join('');
    for (const name of Object.values(SNS_ENV).flat()) expect(src).not.toContain(name);
  });
});
