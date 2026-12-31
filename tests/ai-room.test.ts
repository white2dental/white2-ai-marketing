import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthState } from '../src/auth/AuthContext';
import { ROLE_RANK } from '../src/lib/labels';
import { RoomPage } from '../src/modules/collaboration/RoomPage';
import { config } from '../netlify/functions/ai-room-run';
import { handleRoomRun, mockSpeak, PLAN, runMeeting, type RoomMessage } from '../netlify/lib/room/meeting';
import type { Rpc } from '../netlify/lib/worker/engine';

const db = vi.hoisted(() => ({ rooms: [] as object[], messages: [] as object[], error: null as object | null, rpc: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({
  requireSupabase: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
    rpc: db.rpc,
    from: (t: string) => {
      const r = Promise.resolve({ data: t === 'ai_rooms' ? db.rooms : db.messages, error: db.error });
      const q = Object.assign(r, { select: () => q, eq: () => q, order: () => q, limit: () => q });
      return q;
    },
  }),
}));

const ID = '11111111-2222-3333-4444-555555555555';
const owner = (body = '1월 안건', round = 1): RoomMessage => ({ round, speaker: 'owner', kind: 'directive', body });
function world(turn = 0, messages: RoomMessage[] = [owner()]) {
  const calls: [string, Record<string, unknown>][] = [];
  const w = { calls, begun: { lease: 'L', turn, messages } as unknown, say: ((): unknown => true) as (n: number) => unknown };
  const rpc: Rpc = {
    call: async <T,>(fn: string, args: Record<string, unknown>) => {
      calls.push([fn, args]);
      return (fn === 'svc_room_begin' ? w.begun : fn === 'svc_room_say' ? w.say(calls.filter((c) => c[0] === fn).length) : true) as T;
    },
  };
  return Object.assign(w, { rpc });
}
const says = (w: { calls: [string, Record<string, unknown>][] }) => w.calls.filter((c) => c[0] === 'svc_room_say').map((c) => c[1]);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubEnv('SUPABASE_URL', 'https://fake.supabase.test');
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(db, { rooms: [], messages: [], error: null });
  db.rpc.mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('지시 1건에 GPT→Gemini→Claude→GPT 결론 4번만 말하고, 앞 발언을 모두 넘겨받는다', async () => {
  const w = world();
  const seen: number[] = [];
  expect(await runMeeting(ID, { rpc: w.rpc, speak: async (s, m) => { seen.push(m.length); return mockSpeak(s, m); } })).toBe('done');
  expect(says(w).map((s) => [s.p_turn, s.p_speaker, s.p_kind, s.p_next])).toEqual([
    [1, 'gpt', 'plan', 'gemini'], [2, 'gemini', 'critique', 'claude'], [3, 'claude', 'improve', 'gpt'], [4, 'gpt', 'conclusion', null],
  ]);
  expect(seen).toEqual([1, 2, 3, 4]);
  for (const s of says(w)) expect(s.p_body).toMatch(/^\[모의 응답\] 안건 “1월 안건”/);
});
it('끊긴 회의는 다음 발언부터 잇고, 진행권이 없거나 중지되면 더 말하지 않는다', async () => {
  const resumed = world(3, [owner(), ...PLAN.slice(0, 3).map((s) => ({ round: 1, ...s, body: 'x' }))]);
  expect(await runMeeting(ID, { rpc: resumed.rpc, speak: mockSpeak })).toBe('done');
  expect(says(resumed).map((s) => s.p_turn)).toEqual([4]);

  const taken = world();
  taken.begun = null;
  expect(await runMeeting(ID, { rpc: taken.rpc, speak: mockSpeak })).toBe('not_started');
  expect(taken.calls).toHaveLength(1);

  const stopped = world();
  stopped.say = (n) => n < 2;
  expect(await runMeeting(ID, { rpc: stopped.rpc, speak: mockSpeak })).toBe('stopped');
  expect(says(stopped)).toHaveLength(2);
});
it('발언이 실패하면 정해진 코드만 남기고 멈춘다', async () => {
  const w = world();
  expect(await runMeeting(ID, { rpc: w.rpc, speak: async () => { throw new Error('secret detail'); } })).toBe('failed');
  expect(w.calls.at(-1)).toEqual(['svc_room_fail', { p_room_id: ID, p_lease: 'L', p_code: 'TURN_FAILED' }]);
});

const run = (role: string | null, body: unknown = { room_id: ID }, token: string | null = 't') => {
  const w = world();
  const profile = async () => (role === 'down' ? Promise.reject(new Error('x')) : role ? Response.json({ user_id: 'u', role, is_active: true }) : new Response('', { status: 401 }));
  const req = new Request('https://x.example/api/ai-room-run', { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });
  return handleRoomRun(req, w.rpc, { speak: mockSpeak }, profile as typeof fetch).then((r) => [r, w.calls.length]);
};
it('편집자 이상만 회의를 진행시키고, 거부되면 DB 를 건드리지 않는다', async () => {
  for (const r of ['editor', 'admin', 'owner']) expect(await run(r)).toEqual(['done', 5]);
  expect(await run('viewer')).toEqual(['forbidden', 0]);
  expect(await run(null)).toEqual(['forbidden', 0]);
  expect(await run('down')).toEqual(['AUTH_UNREACHABLE', 0]);
  expect(await run('owner', { room_id: ID }, null)).toEqual(['unauthorized', 0]);
  for (const b of [null, {}, { room_id: 1 }, { room_id: "x' or 1=1" }]) expect(await run('owner', b)).toEqual(['invalid_room', 0]);
  expect(config).toMatchObject({ path: '/api/ai-room-run', background: true, method: 'POST' });
  expect(config).not.toHaveProperty('schedule');
});

interface Node { type: string; props: Record<string, (e?: unknown) => void> & { children?: unknown } }
interface Tree { root: { findAllByType: (t: string) => Node[] }; toJSON: () => unknown; unmount: () => void }
async function open(role: 'viewer' | 'editor', path = `/collaboration/room?id=${ID}`): Promise<Tree> {
  const value = { profile: { role, role_rank: ROLE_RANK[role], is_active: true } } as unknown as AuthState;
  const box: { t?: Tree } = {};
  await act(async () => { box.t = create(h(AuthContext.Provider, { value }, h(MemoryRouter, { initialEntries: [path] }, h(RoomPage)))); });
  return box.t!;
}
const text = (t: Tree) => JSON.stringify(t.toJSON());
const button = (t: Tree, name: string) => t.root.findAllByType('button').find((b) => b.props.children === (name as unknown));
const room = (o: object = {}) => ({ id: ID, title: '1월 안건', status: 'idle', round: 1, turn: 4, speaking: null, error_code: null, updated_at: new Date().toISOString(), ...o });
const said = (turn: number, speaker: string, kind: string, is_mock = true) => ({ round: 1, turn, speaker, kind, body: `본문${turn}`, is_mock, created_at: '2026-12-31T00:00:00Z' });

it('화면: 미연동·모의를 밝히고, 진행 중에는 말할 차례와 중지만 보인다', async () => {
  db.rooms = [room({ status: 'running', turn: 1, speaking: 'gemini' })];
  db.messages = [said(0, 'owner', 'directive', false), said(1, 'gpt', 'plan')];
  const t = await open('editor');
  const s = text(t);
  for (const x of ['미연동', 'Gemini가 정리 중…', '본문0', '본문1', '모의']) expect(s).toContain(x);
  expect(button(t, '회의 중지')).toBeTruthy();
  expect(button(t, '이어하기')).toBeUndefined();
  expect(t.root.findAllByType('textarea')[0].props.disabled).toBe(true);
  t.unmount();
});
it('화면: 멈춘 회의만 이어하기가 보이고, 보기 전용은 말할 수 없다', async () => {
  for (const o of [{ status: 'failed', error_code: 'TURN_FAILED' }, { status: 'queued', updated_at: '2026-12-01T00:00:00Z' }, { status: 'running', updated_at: '2026-12-01T00:00:00Z' }]) {
    db.rooms = [room(o)];
    const t = await open('editor');
    expect(button(t, '이어하기')).toBeTruthy();
    t.unmount();
    const v = await open('viewer');
    expect(button(v, '이어하기')).toBeUndefined();
    expect(v.root.findAllByType('textarea')).toHaveLength(0);
    v.unmount();
  }
});
it('화면: Enter 로 1번만 보내고 서버에 진행을 맡긴다. 한글 조합·Shift+Enter 는 보내지 않는다', async () => {
  db.rpc.mockResolvedValue({ data: ID, error: null });
  const fetchFn = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchFn);
  const t = await open('editor', '/collaboration/room');
  const area = () => t.root.findAllByType('textarea')[0].props;
  await act(async () => area().onChange({ target: { value: ' 새 안건 ' } }));
  const key = (o: object, isComposing = false) => act(async () => area().onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing }, preventDefault() {}, ...o }));
  await key({}, true);
  await key({ shiftKey: true });
  expect(db.rpc).not.toHaveBeenCalled();
  await key({});
  expect(db.rpc.mock.calls).toEqual([['room_send', { p_body: '새 안건', p_room_id: null }]]);
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith('/api/ai-room-run', expect.objectContaining({ method: 'POST', body: JSON.stringify({ room_id: ID }) }));
  t.unmount();
});
it('화면: 개인정보 거부와 DB 미적용을 알기 쉽게 알린다', async () => {
  db.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'personal data or secret detected' } });
  const fetchFn = vi.fn();
  vi.stubGlobal('fetch', fetchFn);
  const t = await open('editor', '/collaboration/room');
  await act(async () => t.root.findAllByType('textarea')[0].props.onChange({ target: { value: '010-1234-5678' } }));
  await act(async () => t.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
  expect(text(t)).toContain('환자 정보는 적지 마십시오');
  expect(t.root.findAllByType('textarea')[0].props.value).toBe('010-1234-5678');
  expect(fetchFn).not.toHaveBeenCalled();
  t.unmount();
  db.error = { code: 'PGRST205', message: 'x' };
  const m = await open('editor');
  expect(text(m)).toContain('아직 적용되지 않았습니다');
  m.unmount();
});
