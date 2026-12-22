import { createElement as h, useEffect, useLayoutEffect } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APPROVED_FIXTURES } from '../netlify/lib/studio/ingestFixtures';
import { AuthContext } from '../src/auth/AuthContext';
import { BriefForm } from '../src/modules/studio/BriefForm';
import { StudioDetailPage } from '../src/modules/studio/StudioDetailPage';
import { INGEST_FIXTURE as FX, ingestTestPng } from '../src/services/studioService';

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
const list = (x = {}) => { assets = [{ id: 'A', storage_path: PATH, sha256_source: 'server_verified', mime_type: 'image/png', width: 8, height: 8, ...x }]; };
const reply = (body: unknown, status = 200) => fetchFn.mockImplementation(async () => Response.json(body, { status }));
const pending = () => new Promise((r) => { settle = r; });
const open = (rank = 20) => act(async () => {
  router = createMemoryRouter([{ path: '/:contentId', element: h(StudioDetailPage) }], { initialEntries: ['/c-1'] });
  view = create(h(AuthContext.Provider, { value: { profile: { is_active: true, role_rank: rank } } as never }, h(RouterProvider, { router })));
});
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

it('실제 폼 체크박스 → 시험 의뢰 RPC, fixture = 서버 허용 목록', async () => {
  const onCreated = vi.fn();
  m.rpc.mockResolvedValue({ data: { content_id: 'c-9' } });
  await act(async () => { view = create(h(BriefForm, { onCreated })); });
  const submit = () => act(async () => view.root.findByType('form').props.onSubmit({ preventDefault: vi.fn() }));
  await submit();
  for (const checked of [true, false]) {
    await act(async () => view.root.findAllByProps({ type: 'checkbox' }).at(-1).props.onChange({ target: { checked } }));
    await submit();
  }
  const p_brief = expect.objectContaining({ deliverable: 'ad_image', delivery_formats: ['png', 'svg'] });
  expect(m.rpc.mock.calls).toEqual(['studio_create', 'studio_create_test', 'studio_create'].map((fn) => [fn, { p_brief }]));
  expect(onCreated.mock.calls).toEqual(Array(3).fill(['c-9']));
  expect(APPROVED_FIXTURES[FX.id].sha256).toBe(FX.sha256);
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
  ['다른 의뢰 경로', BAD, () => reply(good({ storage_path: 'x/a.png' }))], ['다른 SHA', BAD, () => reply(good({ sha256: '0' }))],
  ['미검증', BAD, () => reply(good({}, 'client_declared'))], ['빈 응답', BAD, () => reply(null)],
  ['목록에 없음', LIST, () => (assets = [])], ['목록 미검증', LIST, () => list({ sha256_source: 'mismatch' })], ['다른 크기', LIST, () => list({ width: 9 })],
  ['같은 id·다른 경로', LIST, () => list({ storage_path: 'c-1/b.png' })], ['같은 경로·다른 id', LIST, () => list({ id: 'B' })],
  ['서버 거부', '(NOT_TEST_CONTENT)', () => reply({ error: 'NOT_TEST_CONTENT' }, 403)], ['코드 없음', '(500)', () => reply({}, 500)],
  ['비정상 코드', '(502)', () => reply({ error: `Bearer ${TOKEN}` }, 502)], ['연결 실패', '응답 없음', () => fetchFn.mockRejectedValue(new Error(TOKEN))],
  ['로그아웃', '로그인이 필요합니다', () => m.getSession.mockResolvedValue({ data: {} })],
])('적재 실패 표시: %s', async (_n, message, arrange) => {
  arrange();
  await open();
  await click();
  expect([message, OK, TOKEN].map(has)).toEqual([true, false, false]);
  expect(m.download).not.toHaveBeenCalled();
  expect(button().props.disabled).toBe(false);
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

// 검증 재조회 + 머물 때만 새로고침
it.each<[string, number, () => unknown]>([
  ['유지', 2, () => 0], ['탭 전환', 1, () => click('버전 비교')], ['의뢰 전환', 1, () => act(() => router.navigate('/c-2'))], ['종료', 1, () => act(() => view.unmount())],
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
