// 실제 App 라우팅 시험: /publishing 이 어떤 화면이든 SNS 연결 확인으로 갈 수 있어야 한다(#13 병합 후에도 유지). 모의 로그인·모의 응답만 사용
import { createElement as h, type ReactNode } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../src/App';

const m = vi.hoisted(() => ({ path: '/', auth: { getSession: async () => ({ data: { session: { access_token: 'user-test' } } }) } }));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  BrowserRouter: ({ children }: { children: ReactNode }) => h(MemoryRouter, { initialEntries: [m.path] }, children),
}));
vi.mock('../src/lib/env', () => ({ envCheck: { ok: true, env: {} } }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => m }));
vi.mock('../src/auth/AuthProvider', () => ({ AuthProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('../src/auth/AuthContext', () => ({ useAuth: () => ({ status: 'ready', profile: { role: 'admin' } }), hasMinRole: () => true }));

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type View = ReturnType<typeof create>;
const text = (v: View) => JSON.stringify(v.toJSON());
const onConnections = (v: View) => text(v).includes('공식 API 계정 연결 확인');
async function open(path: string): Promise<View> {
  m.path = path;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, channels: [] }))));
  let view: View = null;
  await act(async () => { view = create(h(App)); });
  await settle(view);
  return view;
}
/** 지연 로딩 화면이 나올 때까지 대기 */
const settle = (v: View) => vi.waitFor(async () => {
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(v.root.findAllByProps({ className: 'page' }).length).toBeGreaterThan(0);
}, { timeout: 10_000 });

it('/publishing/connections 는 연결 확인 화면', async () => {
  expect(onConnections(await open('/publishing/connections'))).toBe(true);
});

it('/publishing 은 연결 확인 화면이거나, 링크를 누르면 그 화면으로 이동', async () => {
  const view = await open('/publishing');
  if (!onConnections(view)) {
    const link = view.root.findAll((n: { type: unknown; props: { href?: string } }) => n.type === 'a' && n.props.href === '/publishing/connections')[0];
    expect(link, '발행 준비 화면에 /publishing/connections 링크가 필요합니다').toBeDefined();
    await act(async () => link.props.onClick({ button: 0, defaultPrevented: false, preventDefault() {} }));
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
      expect(onConnections(view)).toBe(true);
    }, { timeout: 10_000 });
  }
  expect(onConnections(view)).toBe(true);
});
