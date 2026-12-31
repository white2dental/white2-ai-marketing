import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthState } from '../src/auth/AuthContext';
import { ROLE_RANK } from '../src/lib/labels';
import { RoomPage } from '../src/modules/collaboration/RoomPage';
import { config as meetingConfig } from '../netlify/functions/ai-room-meeting';
import { config } from '../netlify/functions/ai-room-run';
import { buildRoomPrompt, mockSpeak, PLAN, runMeeting, splitRequest, type RoomMessage } from '../netlify/lib/room/meeting';
import { handleRoomMeeting, startRoomRun } from '../netlify/lib/room/trigger';
import type { Rpc } from '../netlify/lib/worker/engine';
import { signTrigger } from '../netlify/lib/worker/scheduler';
import { GoogleProvider, parseGoogle, type Provider, type ProviderResult } from '../netlify/lib/worker/providers';

const db = vi.hoisted(() => ({ rooms: [] as object[], messages: [] as object[], made: [] as object[], camps: [] as object[], live: false, error: null as object | null, modeError: null as object | null, works: null as object[] | null, rpc: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({
  requireSupabase: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
    // 맡긴 글 조회는 방을 읽을 때마다 부르므로 따로 답한다. null = DB 미적용
    rpc: (fn: string, args: object) => (fn === 'room_work_list' ? Promise.resolve(db.works ? { data: db.works, error: null } : { data: null, error: { code: 'PGRST202', message: 'x' } }) : db.rpc(fn, ...(args ? [args] : []))),
    from: (t: string) => {
      const r = Promise.resolve({ data: t === 'ai_rooms' ? db.rooms : t === 'ai_room_productions' ? db.made : t === 'studio_campaigns' ? [{ post: { caption: '게시글 본문', hashtags: ['새해'] } }] : t === 'system_settings' ? [{ value: { enabled: db.live } }] : db.messages, error: (t === 'system_settings' && db.modeError) || db.error });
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
  Object.assign(db, { rooms: [], messages: [], made: [], camps: [], live: false, error: null, modeError: null, works: null });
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

function liveWorld(answer: ProviderResult | (() => ProviderResult), reserve: object = {}) {
  const w = world();
  w.begun = { lease: 'L', turn: 0, live: true, messages: [owner()] };
  const base = w.rpc.call.bind(w.rpc);
  const asked: { platform: string; model: string; prompt: string; before: string[] }[] = [];
  w.rpc.call = async <T,>(fn: string, args: Record<string, unknown>) => {
    const out = await base(fn, args);
    if (fn === 'svc_room_settle') return args.p_outcome as T;
    const platform = { gpt: 'openai', gemini: 'google', claude: 'anthropic' }[args.p_speaker as 'gpt'];
    return (fn === 'svc_room_reserve' ? { ok: true, reservation_id: `R${args.p_turn}`, platform, model: `m-${platform}`, max_output_tokens: 900, ...reserve } : out) as T;
  };
  const provider = (platform: string): Provider => ({
    name: platform as 'google',
    complete: async (q) => {
      asked.push({ platform, model: q.model, prompt: q.prompt, before: w.calls.map((c) => c[0]) });
      return typeof answer === 'function' ? answer() : answer;
    },
  });
  return { w, asked, go: (p: ((n: string) => Provider | null) | undefined = provider) => runMeeting(ID, { rpc: w.rpc, speak: async () => { throw new Error('모의 발언 금지'); }, provider: p }) };
}
const good: ProviderResult = { ok: true, text: ' 의견 ', usage: { inputTokens: 10, outputTokens: 5 }, requestId: 'q', incomplete: false, stopReason: null };
const names = (w: { calls: [string, unknown][] }) => w.calls.map((c) => c[0].replace('svc_room_', ''));

it('실제 회의: 발언마다 예약 → 호출 1회 → 정산 → 기록 순서이고, 각자 맡은 AI 를 부른다', async () => {
  const { w, asked, go } = liveWorld(good);
  expect(await go()).toBe('done');
  expect(names(w)).toEqual(['begin', ...Array(4).fill(['reserve', 'settle', 'say']).flat()]);
  expect(asked.map((a) => a.platform)).toEqual(['openai', 'google', 'anthropic', 'openai']);
  expect(asked.map((a) => a.model)).toEqual(['m-openai', 'm-google', 'm-anthropic', 'm-openai']);
  for (const a of asked) expect(a.before.at(-1)).toBe('svc_room_reserve');
  expect(asked[2].prompt).toContain('[Gemini] 의견');
  expect(w.calls.find((c) => c[0] === 'svc_room_settle')![1]).toEqual({ p_reservation_id: 'R1', p_outcome: 'committed', p_input_tokens: 10, p_output_tokens: 5, p_request_id: 'q', p_error_code: null });
  expect(says(w).map((s) => s.p_body)).toEqual(Array(4).fill('의견'));
});
it('실제 회의: 키가 없거나 예산이 거부되면 호출하지 않고 이유를 남긴다. 모의 답으로 바꾸지 않는다', async () => {
  const noKey = liveWorld(good);
  expect(await noKey.go(() => null)).toBe('failed');
  expect(names(noKey.w)).toEqual(['begin', 'fail']);
  expect(noKey.w.calls.at(-1)![1].p_code).toBe('KEY_MISSING');
  const denied = liveWorld(good, { ok: false, error: 'MEETING_LIMIT' });
  expect(await denied.go()).toBe('failed');
  expect(denied.asked).toHaveLength(0);
  expect(denied.w.calls.at(-1)![1].p_code).toBe('MEETING_LIMIT');
  const wrong = liveWorld(good, { platform: 'other' });
  expect(await wrong.go()).toBe('failed');
  expect(wrong.asked).toHaveLength(0);
  expect(wrong.w.calls.find((c) => c[0] === 'svc_room_settle')![1].p_outcome).toBe('released');
});
it('실제 회의: 실패한 호출은 다시 부르지 않고, 사용량을 모르면 과금 불확실로 정산한다', async () => {
  const lost = liveWorld({ ok: false, billing: 'uncertain', retryable: false, code: 'TIMEOUT', message: 'secret', httpStatus: null, requestId: null });
  expect(await lost.go()).toBe('failed');
  expect(lost.asked).toHaveLength(1);
  expect(names(lost.w)).toEqual(['begin', 'reserve', 'settle', 'fail']);
  expect(lost.w.calls[2][1]).toMatchObject({ p_outcome: 'uncertain', p_error_code: 'TIMEOUT' });
  expect(JSON.stringify(lost.w.calls)).not.toContain('secret');
  const refused = liveWorld({ ok: false, billing: 'billed', retryable: false, code: 'REFUSAL', message: 'x', httpStatus: 200, requestId: null, usage: { inputTokens: 3, outputTokens: 0 } });
  expect(await refused.go()).toBe('failed');
  expect(refused.w.calls[2][1]).toMatchObject({ p_outcome: 'committed', p_input_tokens: 3 });
});
const MARKED = '채택한 안입니다.\n\n제작요청: {"make":true,"title":"제목","channel":"threads","pages":3}';
it('결론의 제작 요청 줄: 화면에서는 떼고, 만들라고 한 회의만 제작을 1번 시작한다', async () => {
  expect(splitRequest(MARKED)).toEqual({ body: '채택한 안입니다.', request: { make: true, title: '제목', channel: 'threads', pages: 3 } });
  expect(splitRequest('결론\n```\n제작요청: {"make":true}\n```')).toEqual({ body: '결론', request: { make: true } });
  expect(splitRequest('결론\n제작요청: {"make":false,"title":"송년 인사","pages":1}')).toEqual({ body: '결론', request: { make: false, title: '송년 인사', pages: 1 } });
  for (const x of ['{"make":"true"}', '{"make":tr', '', 'null']) expect(splitRequest(`결론\n제작요청: ${x}`)).toEqual({ body: '결론', request: null });
  expect(splitRequest('결론')).toEqual({ body: '결론', request: null });
  const made = (w: ReturnType<typeof world>) => w.calls.filter((c) => c[0] === 'svc_room_produce').map((c) => c[1]);
  const yes = liveWorld({ ...good, text: MARKED } as ProviderResult);
  expect(await yes.go()).toBe('done');
  expect(made(yes.w)).toEqual([{ p_room_id: ID, p_round: 1, p_request: { make: true, title: '제목', channel: 'threads', pages: 3 } }]);
  expect(names(yes.w).at(-1)).toBe('produce');
  expect(says(yes.w)[3].p_body).toBe('채택한 안입니다.');
  const no = liveWorld(good);
  await no.go();
  expect(made(no.w)).toEqual([]);
  // 마지막 순간에 관리자가 끼어들면 제작하지 않는다
  const cut = liveWorld({ ...good, text: MARKED } as ProviderResult);
  cut.w.say = (n) => n < 4;
  expect(await cut.go()).toBe('stopped');
  expect(made(cut.w)).toEqual([]);
  // 제작 연결이 실패해도 회의는 끝난 것이고 실패로 바꾸지 않는다
  const broken = liveWorld({ ...good, text: MARKED } as ProviderResult);
  const call = broken.w.rpc.call;
  broken.w.rpc.call = async (fn, args) => { if (fn === 'svc_room_produce') throw new Error('x'); return call(fn, args); };
  expect(await broken.go()).toBe('done');
  expect(names(broken.w)).not.toContain('fail');
});
it('실제 회의: 중지된 뒤에는 다음 AI 를 부르지 않는다', async () => {
  const s = liveWorld(good);
  s.w.say = () => false;
  expect(await s.go()).toBe('stopped');
  expect(s.asked).toHaveLength(1);
});
it('회의 지시문: 순서별 할 일을 담고, 대화가 길어도 원장의 이번 말은 남는다', () => {
  const p = (i: number, m = [owner()]) => buildRoomPrompt(PLAN[i], m).prompt;
  for (const x of ['기획', '제안', '개선안']) expect(p(0)).toContain(x);
  for (const x of ['비판', '제안', '수정안']) expect(p(1)).toContain(x);
  for (const x of ['보완', '제안', '의료광고']) expect(p(2)).toContain(x);
  const long = p(2, [owner('이번 말'), { round: 1, speaker: 'gpt', kind: 'plan', body: '가'.repeat(7900) }, { round: 1, speaker: 'gemini', kind: 'critique', body: '나'.repeat(7900) }]);
  expect(long).toContain('이번 말');
  expect(long.length).toBeLessThan(15_000);
});
it('Gemini 연결: 키는 헤더로만 보내고, 생각 토큰까지 출력으로 정산한다', async () => {
  const seen: [string, RequestInit][] = [];
  const ok = { candidates: [{ content: { parts: [{ text: '속생각', thought: true }, { text: '비판' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 50 }, responseId: 'g1' };
  const g = new GoogleProvider('SECRET', async (u, i) => { seen.push([u, i]); return Response.json(ok); });
  expect(await g.complete({ model: 'gemini-x', system: 's', prompt: 'p', maxOutputTokens: 100, timeoutMs: 1000 }))
    .toEqual({ ok: true, text: '비판', usage: { inputTokens: 10, outputTokens: 40 }, requestId: 'g1', incomplete: false, stopReason: 'STOP' });
  expect(seen[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent');
  expect((seen[0][1].headers as Record<string, string>)['x-goog-api-key']).toBe('SECRET');
  expect(JSON.parse(seen[0][1].body as string).generationConfig).toEqual({ maxOutputTokens: 100, thinkingConfig: { thinkingLevel: 'low' } });
  const u = { promptTokenCount: 10, totalTokenCount: 12 };
  expect(parseGoogle({ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'MAX_TOKENS' }], usageMetadata: u }, null)).toMatchObject({ ok: true, incomplete: true });
  expect(parseGoogle({ candidates: [{ finishReason: 'SAFETY' }], usageMetadata: u }, null)).toMatchObject({ ok: false, code: 'REFUSAL', billing: 'billed' });
  expect(parseGoogle({ promptFeedback: { blockReason: 'OTHER' }, usageMetadata: u }, null)).toMatchObject({ code: 'REFUSAL' });
  expect(parseGoogle({ candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: u }, null)).toMatchObject({ code: 'EMPTY_RESPONSE' });
  expect(parseGoogle({ candidates: [] }, null)).toMatchObject({ billing: 'uncertain', code: 'MALFORMED_RESPONSE' });
});

const SECRET = 's'.repeat(32);
/** 브라우저 → 시작 함수 → (로그인 헤더 없이) 백그라운드 함수 */
const run = async (role: string | null, o: { body?: unknown; token?: string | null; secret?: string | null; meeting?: number } = {}) => {
  const w = world();
  const sent: Request[] = [];
  const fetchFn = (async (u: string, i: RequestInit) => {
    if (u.includes('/rpc/get_my_admin_profile')) return role === 'down' ? Promise.reject(new Error('x')) : role ? Response.json({ user_id: 'u', role, is_active: true }) : new Response('', { status: 401 });
    sent.push(new Request(u, i));
    return new Response(null, { status: o.meeting ?? 202 });
  }) as typeof fetch;
  const token = o.token === undefined ? 't' : o.token;
  const secret = o.secret === undefined ? SECRET : o.secret;
  const req = new Request('https://x.example/api/ai-room-run', { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify('body' in o ? o.body : { room_id: ID }) });
  const res = await startRoomRun(req, { secret, fetchFn, now: () => 1000 });
  return { status: res.status, sent, w };
};
const meet = (w: ReturnType<typeof world>, req: Request, now = 1000, secret: string | null = SECRET) => handleRoomMeeting(req, w.rpc, { speak: mockSpeak }, secret, now);

it('편집자 이상이 시작하면 로그인 정보 없이도 서명만으로 회의가 끝까지 진행된다', async () => {
  for (const r of ['editor', 'admin', 'owner']) {
    const { status, sent, w } = await run(r);
    expect([status, sent.length]).toEqual([202, 1]);
    expect(sent[0].url).toBe('https://x.example/api/ai-room-meeting');
    expect(sent[0].headers.get('authorization')).toBeNull();
    expect(await meet(w, sent[0])).toBe('done');
    expect(w.calls).toHaveLength(5);
  }
  expect(config).toMatchObject({ path: '/api/ai-room-run', method: 'POST' });
  expect(config).not.toHaveProperty('background');
  expect(meetingConfig).toMatchObject({ path: '/api/ai-room-meeting', background: true, method: 'POST' });
  for (const c of [config, meetingConfig]) expect(c).not.toHaveProperty('schedule');
});
it('권한이 없거나 설정이 빠지면 이유를 돌려주고 회의를 부르지 않는다', async () => {
  const got = async (...a: Parameters<typeof run>) => { const r = await run(...a); return [r.status, r.sent.length]; };
  expect(await got('viewer')).toEqual([403, 0]);
  expect(await got(null)).toEqual([401, 0]);
  expect(await got('down')).toEqual([502, 0]);
  expect(await got('owner', { token: null })).toEqual([401, 0]);
  expect(await got('owner', { secret: null })).toEqual([503, 0]);
  for (const body of [null, {}, { room_id: 1 }, { room_id: "x' or 1=1" }]) expect(await got('owner', { body })).toEqual([400, 0]);
  expect(await got('owner', { meeting: 500 })).toEqual([502, 1]);
});
it('회의 함수는 서명이 없거나 다르거나 오래된 요청을 거부하고 DB 를 건드리지 않는다', async () => {
  const { sent, w } = await run('owner');
  const sig = { 'x-w2-room-signature': sent[0].headers.get('x-w2-room-signature')! };
  const body = await sent[0].clone().text();
  const req = (b: string, headers: Record<string, string>) => new Request('https://x.example/api/ai-room-meeting', { method: 'POST', headers, body: b });
  expect(await meet(w, req(body, { authorization: 'Bearer t' }))).toBe('BAD_SIGNATURE');
  expect(await meet(w, req(body.replace('1111', '2222'), sig))).toBe('BAD_SIGNATURE');
  expect(await meet(w, req(body, { 'x-w2-room-signature': signTrigger(SECRET, body) }))).toBe('BAD_SIGNATURE'); // 다른 용도의 서명
  expect(await meet(w, req(body, sig), 1000 + 300_001)).toBe('STALE');
  expect(await meet(w, req(body, sig), 1000, null)).toBe('NOT_CONFIGURED');
  expect(w.calls).toHaveLength(0);
});

interface Node { type: string; props: Record<string, (e?: unknown) => void> & { children?: unknown } }
interface Tree { root: { findAllByType: (t: string) => Node[] }; toJSON: () => unknown; unmount: () => void }
async function open(role: 'viewer' | 'editor' | 'admin', path: string | object = `/collaboration/room?id=${ID}`): Promise<Tree> {
  const value = { profile: { role, role_rank: ROLE_RANK[role], is_active: true } } as unknown as AuthState;
  const box: { t?: Tree } = {};
  await act(async () => { box.t = create(h(AuthContext.Provider, { value }, h(MemoryRouter, { initialEntries: [path as string] }, h(RoomPage)))); });
  return box.t!;
}
const text = (t: Tree) => JSON.stringify(t.toJSON());
const button = (t: Tree, name: string) => t.root.findAllByType('button').find((b) => b.props.children === (name as unknown));
const room = (o: object = {}) => ({ id: ID, title: '1월 안건', status: 'idle', round: 1, turn: 4, speaking: null, is_live: false, error_code: null, updated_at: new Date().toISOString(), ...o });
const said = (turn: number, speaker: string, kind: string, is_mock = true) => ({ round: 1, turn, speaker, kind, body: `본문${turn}`, is_mock, created_at: '2026-12-31T00:00:00Z' });

it('화면: 미연동·모의를 밝히고, 진행 중에는 말할 차례와 중지가 보이며 끼어들 수 있다', async () => {
  db.rooms = [room({ status: 'running', turn: 1, speaking: 'gemini' })];
  db.messages = [said(0, 'owner', 'directive', false), said(1, 'gpt', 'plan')];
  const t = await open('editor');
  const s = text(t);
  for (const x of ['미연동', 'Gemini가 정리 중…', '본문0', '본문1', '모의']) expect(s).toContain(x);
  expect(button(t, '회의 중지')).toBeTruthy();
  expect(new Set((t.root.findAllByType('img') as unknown as { props: { src: string } }[]).map((i) => i.props.src)).size).toBe(3); // AI 마다 다른 로고
  expect(button(t, '이어하기')).toBeUndefined();
  expect(t.root.findAllByType('textarea')[0].props.disabled).toBeFalsy();
  t.unmount();
});
it('화면: 첫 화면에서 넘어온 시작 실패 이유는 회의가 대기 중일 때만 보인다', async () => {
  for (const [status, shown] of [['queued', true], ['idle', false]] as const) {
    db.rooms = [room({ status })];
    const t = await open('editor', { pathname: '/collaboration/room', search: `?id=${ID}`, state: { startError: '시작 실패 HTTP 503' } });
    expect(text(t).includes('시작 실패 HTTP 503')).toBe(shown);
    t.unmount();
  }
});
it('화면: 실제 회의가 켜지면 비용을 알리고, 멈춘 이유를 알기 쉽게 보여준다', async () => {
  db.live = true;
  db.rooms = [room({ status: 'failed', is_live: true, turn: 1, speaking: 'gemini', error_code: 'KEY_MISSING' })];
  const t = await open('editor');
  const s = text(t);
  for (const x of ['비용이 발생', '이어하기를 누르면 대화가 외부 AI로 전송', 'Gemini 차례에서', '키가 등록되지 않았습니다']) expect(s).toContain(x);
  expect(s).not.toContain('미연동');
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
  expect(db.rpc.mock.calls).toEqual([['room_send', { p_body: '새 안건', p_live: false, p_room_id: null }]]);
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
it('화면: 모드를 확인하지 못하면 보낼 수 없고, 다시 확인하면 풀린다', async () => {
  db.modeError = { code: '500', message: 'x' };
  const t = await open('editor', '/collaboration/room');
  await act(async () => t.root.findAllByType('textarea')[0].props.onChange({ target: { value: '안건' } }));
  expect(text(t)).toContain('확인하지 못해 보낼 수 없습니다');
  expect(button(t, '회의 시작')!.props.disabled).toBe(true);
  await act(async () => t.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
  expect(db.rpc).not.toHaveBeenCalled();
  db.modeError = null;
  await act(async () => button(t, '다시 확인')!.props.onClick());
  expect(button(t, '회의 시작')!.props.disabled).toBe(false);
  t.unmount();
});
it('화면: 모의로 본 뒤 실제로 바뀌었으면 시작하지 않고, 비용 안내를 보여준 뒤 다시 보내게 한다', async () => {
  const fetchFn = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchFn);
  const t = await open('editor', '/collaboration/room');
  await act(async () => t.root.findAllByType('textarea')[0].props.onChange({ target: { value: '안건' } }));
  db.live = true;
  db.rpc.mockResolvedValueOnce({ data: null, error: { code: '55000', message: 'room mode changed' } }).mockResolvedValue({ data: ID, error: null });
  const submit = () => act(async () => t.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
  await submit();
  expect(fetchFn).not.toHaveBeenCalled();
  expect(t.root.findAllByType('textarea')[0].props.value).toBe('안건');
  expect(text(t)).toContain('최대 4번');
  await submit();
  expect(db.rpc.mock.calls.map((c) => c[1].p_live)).toEqual([false, true]);
  expect(fetchFn).toHaveBeenCalledTimes(1);
  t.unmount();
});
it('화면: 결론 아래에 제작 시작 버튼과 이어진 제작의 상태가 보인다', async () => {
  const last = said(4, 'gpt', 'conclusion', false);
  const fetchFn = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchFn);
  const camp = { id: 'C', content_id: 'K', title: '시린 이 안내', channel: 'threads', stage: 'brief', status: 'producing', round: 1, auto_approve: true, blocked_reason: null, created_at: '', updated_at: '', tasks: { cards: { id: 'x', status: 'in_progress' } } };
  db.rpc.mockImplementation(async (fn: string) => ({ data: fn === 'studio_campaign_list' ? db.camps : null, error: null }));
  const see = async (role: string, made: object[], camps: object[] = [], messages: object[] = [last]) => {
    Object.assign(db, { rooms: [room({ status: 'idle', is_live: true, turn: 4 })], messages, made, camps });
    const t = await open(role as 'editor');
    return { t, s: text(t), go: button(t, 'OK, 바로 제작') };
  };
  const none = await see('editor', []);
  expect(none.s).toContain('실제 업로드는 하지 않습니다');
  await act(async () => none.go!.props.onClick());
  expect(db.rpc.mock.calls).toContainEqual(['room_produce', { p_room_id: ID, p_round: 1 }]);
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith('/api/studio-kick', expect.objectContaining({ method: 'POST' }));
  none.t.unmount();
  // "오케이"라고 답하면 다시 회의하지 않고 제작한다. 다른 말이 섞이거나 이미 시작했으면 회의로 보낸다
  const sent = async (made: object[], value: string) => {
    db.rpc.mockClear();
    const x = await see('editor', made);
    await act(async () => x.t.root.findAllByType('textarea')[0].props.onChange({ target: { value } }));
    await act(async () => x.t.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
    x.t.unmount();
    return db.rpc.mock.calls.map((c) => c[0]).filter((f) => f.startsWith('room_'));
  };
  expect(await sent([], '오케이!')).toEqual(['room_produce']);
  expect(await sent([{ round: 1, status: 'ready', campaign_id: null, error: null, edits: [], confirmed_at: null }], '바로 제작해줘')).toEqual(['room_produce']);
  expect(await sent([], '오케이 근데 3장으로')).toEqual(['room_send']);
  expect(await sent([{ round: 1, status: 'started', campaign_id: null, error: null, edits: [], confirmed_at: null }], '오케이')).toEqual(['room_send']);
  for (const [role, messages] of [['viewer', [last]], ['editor', [{ ...last, is_mock: true }]]] as const) {
    const x = await see(role, [], [], [...messages]);
    expect(x.go).toBeUndefined();
    x.t.unmount();
  }
  const failed = await see('editor', [{ round: 1, status: 'failed', campaign_id: null, error: '이유', edits: [], confirmed_at: null }]);
  for (const x of ['제작을 시작하지 못했습니다', '이유']) expect(failed.s).toContain(x);
  expect(failed.go).toBeTruthy();
  failed.t.unmount();
  const started = [{ round: 1, status: 'started', campaign_id: 'C', error: null, edits: [], confirmed_at: null }];
  const going = await see('editor', started, [camp]);
  for (const x of ['시린 이 안내', '제작 중', '카드 문구(GPT): 작성 중']) expect(going.s).toContain(x);
  expect(going.go).toBeUndefined();
  going.t.unmount();
  const stuck = await see('viewer', started, [{ ...camp, status: 'blocked', blocked_reason: '비용 확인이 필요합니다' }]);
  for (const x of ['확인 필요', '비용 확인이 필요합니다', '답변하기']) expect(stuck.s).toContain(x);
  stuck.t.unmount();
});

it('화면: 초안이 단톡방에 보이고, 답하면 그 부분을 고치고, 확정은 관리자만 한다', async () => {
  const fetchFn = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchFn);
  const body = { schema: 'w2.layout.v1', format: { ratio: '4:5', width: 1080, height: 1350 }, brand: { primary: '#0B3B60', accent: '#2BB3A3' }, pages: [{ template: 'postcard', texts: { headline: '감사합니다' } }] };
  db.rpc.mockImplementation(async (fn: string) => ({ data: fn === 'studio_campaign_list' ? db.camps : fn === 'studio_get' ? { content: { current_version_id: 'V' }, versions: [{ id: 'V', body }] } : ID, error: null }));
  const see = async (role: 'viewer' | 'editor' | 'admin', o: { made?: object; camp?: object } = {}) => {
    Object.assign(db, {
      live: true, rooms: [room({ is_live: true })], messages: [said(4, 'gpt', 'conclusion', false)],
      made: [{ round: 1, status: 'started', campaign_id: 'C', error: null, edits: [], confirmed_at: null, ...o.made }],
      camps: [{ id: 'C', content_id: 'K', title: '송년 인사', channel: 'threads', stage: 'approved', status: 'ready', round: 1, auto_approve: true, blocked_reason: null, created_at: '', updated_at: '', tasks: {}, ...o.camp }],
    });
    db.rpc.mockClear();
    const t = await open(role);
    const say = async (value: string) => {
      await act(async () => t.root.findAllByType('textarea')[0].props.onChange({ target: { value } }));
      await act(async () => t.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
    };
    return { t, say, calls: () => db.rpc.mock.calls.filter((c) => (c[0] as string).startsWith('room_')) };
  };
  const a = await see('admin');
  for (const x of ['초안 · 확인해 주세요', '감사합니다</tspan>', '게시글 본문', '#새해', '이대로 확정', '초안 고치기']) expect(text(a.t)).toContain(x);
  await a.say('금빛으로 바꿔줘');
  expect(a.calls()).toEqual([['room_revise', { p_room_id: ID, p_round: 1, p_note: '금빛으로 바꿔줘' }]]);
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith('/api/studio-kick', expect.objectContaining({ method: 'POST' }));
  a.t.unmount();
  for (const say of ['확정', '오케이', '이대로 해줘', '좋아요!']) {
    const x = await see('admin');
    await x.say(say);
    expect(x.calls()).toEqual([['room_confirm', { p_room_id: ID, p_round: 1 }]]);
    x.t.unmount();
  }
  // 편집자의 "오케이"는 비용이 드는 수정으로 잘못 보내지 않는다
  const e = await see('editor');
  expect(button(e.t, '이대로 확정')).toBeUndefined();
  await e.say('오케이');
  expect(e.calls()).toEqual([]);
  expect(text(e.t)).toContain('확정은 관리자만');
  e.t.unmount();
  // 새 주제는 골라서 새 회의로 보낸다. 확정한 뒤에는 새 회의가 기본이다
  const n = await see('admin');
  await act(async () => button(n.t, '새로 회의하기')!.props.onClick());
  await n.say('새 주제');
  expect(n.calls().map((c) => c[0])).toEqual(['room_send']);
  n.t.unmount();
  const done = await see('admin', { made: { confirmed_at: '2026-12-31T00:00:00Z', edits: [{ text: '금빛으로', at: '' }] } });
  for (const x of ['확정 (업로드 미연동)', '금빛으로']) expect(text(done.t)).toContain(x);
  expect(button(done.t, '이대로 확정')).toBeUndefined();
  await done.say('다음 안건');
  expect(done.calls().map((c) => c[0])).toEqual(['room_send']);
  done.t.unmount();
  // 만드는 중에는 고칠 수 없고, 멈춘 건은 답하면 이어서 만든다
  const going = await see('admin', { camp: { status: 'producing', stage: 'revision' } });
  expect(button(going.t, '초안 고치기')).toBeUndefined();
  going.t.unmount();
  const stuck = await see('admin', { camp: { status: 'blocked', stage: 'review', blocked_reason: '확인 필요' } });
  await stuck.say('오케이');
  expect(stuck.calls().map((c) => c[0])).toEqual(['room_revise']);
  stuck.t.unmount();
  const v = await see('viewer');
  expect(text(v.t)).toContain('감사합니다</tspan>');
  expect(button(v.t, '이대로 확정')).toBeUndefined();
  v.t.unmount();
});
it('화면: 결론 아래에서 글을 골라 OK 할 때만 맡기고, 맡긴 글의 검수와 결과가 보인다', async () => {
  const fetchFn = vi.fn(async () => new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetchFn);
  const type = (code: string, label: string, agent: string) => ({ code, label, agent, picked_by: 'default', stats: null });
  const options = {
    enabled: true, worker_ready: true,
    agents: [{ code: 'gpt-main', name: 'G', blocker: null }, { code: 'gemini-main', name: 'M', blocker: 'AGENT_DISABLED' }, { code: 'claude-main', name: 'C', blocker: null }],
    types: [type('analysis', '자료 분석', 'gemini-main'), type('strategy', '전략 기획', 'gemini-main'), type('long_form', '긴 글', 'claude-main'), type('revise', '글 수정', 'claude-main')],
  };
  const done = { round: 1, type: 'long_form', agent: 'claude-main', picked_by: 'default', task_id: 'T1', task_status: 'awaiting_approval', attempt_count: 2, max_attempts: 3, problem: null, text: '완성 글', incomplete: false, review: { agent: 'gpt-main', score: 91, passed: true, comment: '좋음' } };
  let start: object = { data: 1, error: null };
  db.works = [];
  db.rpc.mockImplementation(async (fn: string) => (fn === 'room_work_options' ? { data: options, error: null } : fn === 'room_work_start' ? start : { data: null, error: null }));
  const see = (role: string, mock = false) => {
    Object.assign(db, { rooms: [room({ status: 'idle', is_live: !mock, turn: 4 })], messages: [said(4, 'gpt', 'conclusion', mock)] });
    return open(role as 'editor');
  };
  const press = (t: Awaited<ReturnType<typeof see>>, name: string) => act(async () => button(t, name)!.props.onClick());
  const started = () => db.rpc.mock.calls.filter((c) => c[0] === 'room_work_start');

  const t = await see('editor');
  await press(t, '분석·전략·긴 글 맡기기');
  expect(button(t, 'OK, 글 쓰기')!.props.disabled).toBe(true);
  await press(t, '전략 기획');
  expect(text(t)).toContain('협업 참여가 꺼져 있습니다');
  expect(button(t, 'OK, 글 쓰기')!.props.disabled).toBe(true);
  await act(async () => t.root.findAllByType('select')[0].props.onChange({ target: { value: 'gpt-main' } }));
  await press(t, '긴 글');
  expect(started()).toEqual([]);
  await press(t, 'OK, 글 쓰기');
  expect(started()).toEqual([['room_work_start', { p_room_id: ID, p_round: 1, p_works: [{ type: 'strategy', agent: 'gpt-main' }, { type: 'long_form' }] }]]);
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith('/api/studio-kick', expect.objectContaining({ method: 'POST' }));
  start = { data: null, error: { code: '55000', message: 'room work blocked: BILLING_UNCERTAIN' } };
  await press(t, 'OK, 글 쓰기');
  expect(text(t)).toContain('비용을 확인하지 못한 호출');
  expect(fetchFn).toHaveBeenCalledTimes(1);
  t.unmount();

  db.works = [done];
  const k = await see('editor');
  for (const s of ['완성 글', '91점', '좋음', '확인하고 승인', '/collaboration/T1']) expect(text(k)).toContain(s);
  await press(k, '분석·전략·긴 글 맡기기');
  expect(button(k, '글 수정')).toBeTruthy();
  expect(button(k, '긴 글')).toBeUndefined(); // 이미 맡긴 업무
  k.unmount();
  // 보기 전용·모의 회의·DB 미적용이면 맡길 수 없다
  for (const [role, mock, list] of [['viewer', false, []], ['editor', true, []], ['editor', false, null]] as const) {
    db.works = list && [...list];
    const x = await see(role, mock);
    expect(button(x, '분석·전략·긴 글 맡기기')).toBeUndefined();
    x.unmount();
  }
});
