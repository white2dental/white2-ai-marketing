import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthState } from '../src/auth/AuthContext';
import { Sidebar } from '../src/components/layout/Sidebar';
import { ROLE_RANK } from '../src/lib/labels';
import { HomePage } from '../src/modules/home/HomePage';
import { MODULES } from '../src/modules/registry';

const m = vi.hoisted(() => ({ rpc: vi.fn(), go: vi.fn() }));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => m.go }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ rpc: m.rpc, from: () => { const q = Object.assign(Promise.resolve(setting()), { select: () => q, eq: () => q, limit: () => q }); return q; }, auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }) }));

const task = (id: string, status: string) => ({ id, title: `작업-${id}`, status, updated_at: '2026-12-31T00:00:00Z', assigned_agent_name: null });
const setting = () => (live === null ? { data: null, error: { message: 'x' } } : { data: [{ value: { enabled: live } }], error: null });
let live: boolean | null = false;
let tasks: object[] = [];
let sent: object = { data: 'ROOM', error: null };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  live = false;
  tasks = [];
  sent = { data: 'ROOM', error: null };
  m.go.mockReset();
  m.rpc.mockReset().mockImplementation(async (fn: string) => (fn === 'room_send' ? sent : { data: tasks, error: null }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function open(role: 'viewer' | 'editor') {
  const value = { profile: { role, role_rank: ROLE_RANK[role], is_active: true } } as unknown as AuthState;
  const box: { t?: ReturnType<typeof create> } = {};
  await act(async () => { box.t = create(h(AuthContext.Provider, { value }, h(MemoryRouter, null, h(HomePage)))); });
  return box.t;
}
const text = (t: { toJSON: () => unknown }) => JSON.stringify(t.toJSON());

it('첫 화면: 승인 대기부터 보여주고, 시험 작업은 부르지 않는다', async () => {
  tasks = [task('hold', 'on_hold'), task('approve', 'awaiting_approval'), task('run', 'in_progress')];
  const s = text(await open('editor'));
  expect(s.indexOf('작업-approve')).toBeLessThan(s.indexOf('작업-hold'));
  expect(s.indexOf('작업-hold')).toBeLessThan(s.indexOf('작업-run'));
  expect(m.rpc.mock.calls[0][1]).toMatchObject({ p_include_test: false });
  const none = await (async () => { tasks = []; return text(await open('editor')); })();
  expect(none).toContain('지금 확인할 일이 없습니다');
});
it('첫 화면: 지시 1건이 단톡방 회의 1건이 된다. 시작 요청이 실패해도 이유를 들고 방으로 간다', async () => {
  const fetchFn = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetchFn);
  const t = await open('editor');
  await act(async () => t.root.findByType('textarea').props.onChange({ target: { value: ' 새 지시 ' } }));
  await act(async () => t.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  expect(m.rpc.mock.calls.filter((c) => c[0] === 'room_send')).toEqual([['room_send', { p_body: '새 지시', p_live: false, p_room_id: null }]]);
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(m.go).toHaveBeenCalledExactlyOnceWith('/collaboration/room?id=ROOM', { state: { startError: expect.stringContaining('HTTP 503') } });
});
it('첫 화면: 단톡방 DB 가 없으면 이유를 알리고 적은 말을 남긴다. 조회자는 지시할 수 없다', async () => {
  sent = { data: null, error: { code: 'PGRST202', message: 'x' } };
  const t = await open('editor');
  await act(async () => t.root.findByType('textarea').props.onChange({ target: { value: '지시' } }));
  await act(async () => t.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  expect(text(t)).toContain('아직 적용되지 않았습니다');
  expect(t.root.findByType('textarea').props.value).toBe('지시');
  expect(m.go).not.toHaveBeenCalled();
  expect((await open('viewer')).root.findAllByType('textarea')).toHaveLength(0);
});
it('첫 화면: 실제 회의면 비용을 알리고 그 모드로 보낸다. 모드가 바뀌었거나 확인이 안 되면 시작하지 않는다', async () => {
  const fetchFn = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchFn);
  const submit = async (t: Awaited<ReturnType<typeof open>>) => {
    await act(async () => t.root.findByType('textarea').props.onChange({ target: { value: '지시' } }));
    await act(async () => t.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  };
  const sends = () => m.rpc.mock.calls.filter((c) => c[0] === 'room_send').map((c) => c[1].p_live);
  live = null;
  const failed = await open('editor');
  await submit(failed);
  expect(text(failed)).toContain('확인하지 못해 보낼 수 없습니다');
  expect(sends()).toEqual([]);
  live = false;
  const t = await open('editor');
  expect(text(t)).toContain('비용이 없습니다');
  live = true;
  sent = { data: null, error: { code: '55000', message: 'room mode changed' } };
  await submit(t);
  expect(text(t)).toContain('최대 4번');
  expect(m.go).not.toHaveBeenCalled();
  expect(fetchFn).not.toHaveBeenCalled();
  sent = { data: 'ROOM', error: null };
  await submit(t);
  expect(sends()).toEqual([false, true]);
  expect(m.go).toHaveBeenCalledTimes(1);
});
it('메뉴: 모든 화면에 갈 수 있고 이름은 "AI 마케팅 운영센터"다', async () => {
  const box: { t?: ReturnType<typeof create> } = {};
  await act(async () => { box.t = create(h(MemoryRouter, null, h(Sidebar, { open: false, onNavigate: () => {} }))); });
  const links = box.t.root.findAllByType('a').map((a: { props: { href: string } }) => a.props.href);
  for (const mod of MODULES) expect(links).toContain(mod.path);
  expect(text(box.t)).toContain('AI 마케팅 운영센터');
});
