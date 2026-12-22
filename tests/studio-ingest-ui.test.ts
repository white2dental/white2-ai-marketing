import { createElement as h, useEffect, useLayoutEffect } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext } from '../src/auth/AuthContext';
import { StudioDetailPage } from '../src/modules/studio/StudioDetailPage';
import { INGEST_FIXTURE as FX, ingestTestPng } from '../src/services/studioIngestService';

const PATH = 'c-1/a.png', TOKEN = 'user-test-jwt', OK = '재조회 확인', RETRY = '다시 시도', BAD = '증거 부족', LIST = '재조회 결과 불일치';
const m = vi.hoisted(() => ({ rpc: vi.fn(), download: vi.fn(), getSession: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ rpc: m.rpc, storage: { from: () => m }, auth: m }) }));
vi.mock('../src/modules/studio/Editor');
vi.mock('../src/modules/studio/useAssetUrls');
// 실제 패널+순서 기록
let events: string[] = [], onLeave = () => {};
const mark = (x: string) => { events.push(x); };
vi.mock(import('../src/modules/studio/IngestTestPanel'), async (load) => {
  const Real = (await load()).IngestTestPanel;
  return { IngestTestPanel: (p) => {
    useLayoutEffect(() => () => { mark('이탈'); onLeave(); }, []);
    useEffect(() => () => mark('passive'), []);
    return h(Real, { ...p, onChanged: () => { mark('onChanged'); p.onChanged(); } });
  } };
});

const good = (x = {}, source = 'server_verified') => ({ ok: true, asset_id: 'A', storage_path: PATH, sha256: FX.sha256, verification: { fixture_id: FX.id, sha256_source: source }, ...x });
const file = { data: new Blob() }, fetchFn = vi.fn(), log = vi.fn();
vi.stubGlobal('fetch', fetchFn);
let router: ReturnType<typeof createMemoryRouter>, view = null as ReturnType<typeof create>, marker: unknown, stage: string, assets: unknown[], settle: (v: unknown) => void;
const list = (x = {}) => { assets = [{ id: 'A', storage_path: PATH, sha256_source: 'server_verified', is_mock: false, mime_type: 'image/png', file_size: 268, width: 8, height: 8, ...x }]; };
const reply = (body: unknown, status = 200) => fetchFn.mockImplementation(async () => Response.json(body, { status }));
const pending = () => new Promise((r) => { settle = r; });
const open = (rank = 20, token: string | null = TOKEN) => act(async () => {
  router = createMemoryRouter([{ path: '/:contentId', element: h(StudioDetailPage) }], { initialEntries: ['/c-1'] });
  view = create(page(token, rank));
});
const page = (token: string | null = TOKEN, rank = 20) => h(AuthContext.Provider, { value: { profile: { is_active: true, role_rank: rank }, session: token && { access_token: token, user: { id: 'u-1' } } } as never }, h(RouterProvider, { router }));
const button = (label = '합성 PNG') => view.root.findAllByType('button').find((b: { children: string[] }) => b.children.join('').includes(label));
const click = (label?: string, times = 1) => act(async () => { const b = button(label); while (times--) b.props.onClick(); });
const img = () => view.root.findAllByType('img')[0];
const has = (x: string) => JSON.stringify(view.toJSON()).includes(x);

beforeEach(() => {
  [marker, stage] = [true, 'review'];
  list();
  reply(good());
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(log);
  vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:1').mockReturnValue('blob:2');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(mark);
  m.getSession.mockResolvedValue({ data: { session: { access_token: TOKEN } } });
  m.download.mockResolvedValue(file);
  m.rpc.mockImplementation(async (fn: string, a: { p_content_id: string }) => ({ data: fn === 'studio_is_test' ? marker
    : { content: { id: a?.p_content_id }, versions: [], reviews: [], assets, brief: { stage, formats: [{}] } } }));
});
afterEach(() => {
  expect(log.mock.calls.join()).not.toContain(TOKEN);
  vi.resetAllMocks();
});

it('버튼은 편집자 + 표식 true + 열린 단계만', async () => {
  const check = async (shown: boolean, rank: number) => { await open(rank); expect(!!button()).toBe(shown); };
  await check(false, 10);
  for (stage of ['approved', 'rejected', 'cancelled', 'withdrawn']) await check(false, 40);
  for (stage of ['brief', 'plan', 'copy_concept', 'production', 'revision', 'review']) await check(true, 20);
  for (marker of [false, 'true', 1, null]) await check(false, 40);
});

it('연속 클릭 → 요청 1건, 완료 후 재요청 가능', async () => {
  await open();
  await click(undefined, 3);
  expect(has(OK)).toBe(true);
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith('/api/studio-asset-ingest', expect.objectContaining({
    body: JSON.stringify({ content_id: 'c-1', fixture_id: FX.id, sha256: FX.sha256 }), headers: expect.objectContaining({ authorization: `Bearer ${TOKEN}` }) }));
  await click();
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it.each<[string, string, () => unknown]>([
  ['증거 부족', BAD, () => reply(good({}, 'client_declared'))], ['목록에 없음', LIST, () => (assets = [])],
  ['서버 거부', '적재 실패(NOT_TEST_CONTENT)', () => reply({ error: 'NOT_TEST_CONTENT' }, 403)], ['연결 실패', '응답 없음', () => fetchFn.mockRejectedValue(new Error(TOKEN))],
  ['로그아웃', '로그인이 필요합니다', () => m.getSession.mockResolvedValue({ data: {} })],
])('적재 실패 표시: %s', async (_n, message, arrange) => {
  arrange();
  await open();
  await click();
  expect([message, OK, TOKEN].map(has)).toEqual([true, false, false]);
  expect(m.download).not.toHaveBeenCalled();
  expect(button().props.disabled).toBe(false);
});

it('표식 조회 실패: 이유를 표시하고 버튼 없음', async () => {
  const get = m.rpc.getMockImplementation()!;
  m.rpc.mockImplementation(async (fn, a) => (fn === 'studio_is_test' ? { error: { code: 'PGRST202' } } : get(fn, a)));
  await open();
  expect([has('시험 의뢰 확인 실패'), has('마이그레이션이 적용되지'), !!button()]).toEqual([true, true, false]);
});

it('적재 응답 전 세션 토큰 변경 → 폐기 안내, 새로고침·미리보기 없음', async () => {
  await open();
  fetchFn.mockReturnValue(pending());
  await click();
  expect([button().props.disabled, has('적재 중…')]).toEqual([true, true]);
  m.getSession.mockResolvedValue({ data: { session: { access_token: 'other' } } });
  events = [];
  await act(async () => settle(Response.json(good())));
  expect([has('세션이 바뀌어'), has(OK), button().props.disabled, events]).toEqual([true, false, false, []]);
  expect(m.download).not.toHaveBeenCalled();
});

it('URL 조회 실패 → 이미지 실패 → 성공: 적재는 1건', async () => {
  await open();
  m.download.mockResolvedValueOnce({});
  await click();
  expect(has(OK) && has('주소 조회 실패')).toBe(true);
  await click(RETRY);
  await act(async () => img().props.onError());
  expect(has('이미지 표시 실패')).toBe(true);
  await click(RETRY);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
  expect(img().props.src).toBe('blob:2');
  expect(m.download.mock.calls).toEqual([[PATH], [PATH], [PATH]]);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it('미리보기 재시도·이탈 → 늦은 blob URL 해제', async () => {
  const revoked = vi.mocked(URL.revokeObjectURL).mock.calls;
  const late = async (label: string) => {
    m.download.mockReturnValueOnce(pending());
    await click();
    await click(label);
    await act(async () => settle(file));
  };
  await open();
  await late(RETRY);
  expect([img().props.src, ...revoked.flat()]).toEqual(['blob:1', 'blob:2']);
  await late('버전 비교');
  expect(revoked.flat()).toEqual(['blob:2', 'blob:1', 'blob:2']);
  await click('제작');
  expect(img()).toBeUndefined();
});

it.each([['토큰 변경', 'other'], ['로그아웃', null]])('같은 사용자 %s → 대기 중·표시된 미리보기 모두 폐기', async (_n, token) => {
  await open();
  await click();
  expect(img().props.src).toBe('blob:1');
  events = [];
  await act(() => view.update(page(token)));
  expect([img(), has(OK), events.includes('blob:1'), !!button()]).toEqual([undefined, false, true, !!token]);
  await act(() => view.update(page()));
  m.download.mockReturnValueOnce(pending());
  await click();
  expect([has(OK), has('불러오는 중')]).toEqual([true, true]);
  await act(() => view.update(page(token)));
  events = [];
  await act(async () => settle(file));
  expect([img(), has(OK), events, !!button()]).toEqual([undefined, false, ['blob:2'], !!token]);
});

it('편집자 프로필·표식 true 라도 세션이 없으면 버튼·표식 조회 없음, 로그인하면 표시', async () => {
  await open(20, null);
  expect([!!button(), m.rpc.mock.calls.some(([fn]) => fn === 'studio_is_test')]).toEqual([false, false]);
  await act(() => view.update(page()));
  expect(!!button()).toBe(true);
});

// 검증 재조회 + 머물 때만 새로고침
it.each<[string, number, () => unknown]>([
  ['유지', 2, () => 0], ['탭 전환', 1, () => click('버전 비교')], ['의뢰 전환', 1, () => act(() => router.navigate('/c-2'))], ['같은 사용자 토큰 변경', 1, () => act(() => view.update(page('other')))], ['로그아웃', 1, () => act(() => view.update(page(null)))], ['종료', 1, () => act(() => view.unmount())],
])('적재 중 %s → 조회 %i회', async (_n, gets, leave) => {
  await open();
  fetchFn.mockReturnValue(pending());
  await click();
  await leave();
  m.rpc.mockClear();
  await act(async () => settle(Response.json(good())));
  expect(m.rpc.mock.calls).toEqual(Array(gets).fill(['studio_get', { p_content_id: 'c-1' }]));
  expect(m.download).toHaveBeenCalledTimes(gets - 1);
});

// 이탈 커밋에서 응답, 시계 넘겨 passive 전 양보
it.each([['탭', '적재'], ['의뢰', '적재'], ['탭', '다운로드'], ['의뢰', '다운로드']])('%s 이탈 → %s 처리 → passive', async (to, what) => {
  const post = what === '적재';
  await open();
  (post ? fetchFn : m.download).mockReturnValueOnce(pending());
  await click();
  events = [];
  if (post) void ingestTestPng('c-1').then(() => mark('처리'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  onLeave = () => {
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 9);
    settle(post ? { status: 200, json: async () => good() } : file);
  };
  void (to === '탭' ? button('버전 비교').props.onClick() : router.navigate('/c-2'));
  await vi.waitFor(() => expect(events).toEqual(['이탈', post ? '처리' : 'blob:1', 'passive']));
});
