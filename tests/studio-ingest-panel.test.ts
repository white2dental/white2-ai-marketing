/** 합성 PNG 적재 패널 단독 회귀: 실제 패널·서비스, 외부(Supabase·fetch)만 모의. 역할·단계·세션 key 등 화면 통합 회귀는 연결 PR 몫 */
import { createElement as h, useEffect, useLayoutEffect } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IngestTestPanel } from '../src/modules/studio/IngestTestPanel';
import { INGEST_FIXTURE as FX, ingestTestPng } from '../src/services/studioIngestService';
import { PATH, TOKEN, good, studio } from './fixtures/ingest';

const OK = '재조회 확인', RETRY = '다시 시도';
const m = vi.hoisted(() => ({ rpc: vi.fn(), download: vi.fn(), getSession: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ rpc: m.rpc, storage: { from: () => m }, auth: m }) }));

let events: string[] = [], onLeave = () => {};
const mark = (x: string) => { events.push(x); };
// 실제 패널 + 이탈 순서 기록
function Host({ id }: { id: string }) {
  useLayoutEffect(() => () => { mark('이탈'); onLeave(); }, []);
  useEffect(() => () => mark('passive'), []);
  return h(IngestTestPanel, { contentId: id, onChanged: () => mark('onChanged') });
}
const page = (id: string | null) => h('main', null, id && h(Host, { id, key: id }));

const file = { data: new Blob() }, fetchFn = vi.fn(), log = vi.fn();
let view = null as ReturnType<typeof create>, marker: unknown, assets: unknown[] | undefined, settle: (v: unknown) => void;
const reply = (body: unknown, status = 200) => fetchFn.mockImplementation(async () => Response.json(body, { status }));
const pending = () => new Promise((r) => { settle = r; });
const open = () => act(async () => { view = create(page('c-1')); });
const go = (id: string | null) => act(async () => view.update(page(id)));
const button = (label = '합성 PNG') => view.root.findAllByType('button').find((b: { children: string[] }) => b.children.join('').includes(label));
const click = (label?: string, times = 1) => act(async () => { const b = button(label); while (times--) b.props.onClick(); });
const img = () => view.root.findAllByType('img')[0];
const has = (x: string) => JSON.stringify(view.toJSON()).includes(x);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchFn);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  [marker, assets, events, onLeave] = [true, undefined, [], () => {}];
  reply(good());
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(log);
  vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:1').mockReturnValue('blob:2');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(mark);
  m.getSession.mockResolvedValue({ data: { session: { access_token: TOKEN } } });
  m.download.mockResolvedValue(file);
  m.rpc.mockImplementation(async (fn: string) => ({ data: fn === 'studio_is_test' ? marker : studio(assets) }));
});
afterEach(async () => {
  expect(log.mock.calls.flat().map(String).join()).not.toContain(TOKEN);
  await act(async () => view.unmount());
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it.each([[true, true], [false, false], ['true', false], [1, false], [null, false]])('시험 표식 %j → 버튼 %s', async (value, shown) => {
  marker = value;
  await open();
  expect(!!button()).toBe(shown);
  expect(fetchFn).not.toHaveBeenCalled();
});

it('표식 조회 실패: 이유를 표시하고 버튼 없음', async () => {
  m.rpc.mockResolvedValue({ error: { code: 'PGRST202' } });
  await open();
  expect([has('시험 의뢰 확인 실패'), has('마이그레이션이 적용되지'), !!button()]).toEqual([true, true, false]);
});

it('연속 클릭 → 요청 1건·재조회 뒤 성공 표시, 완료 후 재요청 가능', async () => {
  await open();
  await click(undefined, 3);
  expect([has(OK), img().props.src, events]).toEqual([true, 'blob:1', ['onChanged']]);
  expect(m.rpc).toHaveBeenLastCalledWith('studio_get', { p_content_id: 'c-1' });
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith('/api/studio-asset-ingest', expect.objectContaining({
    body: JSON.stringify({ content_id: 'c-1', fixture_id: FX.id, sha256: FX.sha256 }), headers: expect.objectContaining({ authorization: `Bearer ${TOKEN}` }) }));
  await click();
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it.each<[string, string, () => unknown]>([
  ['증거 부족', '증거 부족', () => reply(good('client_declared'))], ['목록에 없음', '재조회 결과 불일치', () => (assets = [])],
  ['서버 거부', '적재 실패(NOT_TEST_CONTENT)', () => reply({ error: 'NOT_TEST_CONTENT' }, 403)], ['미등록 오류', '적재 실패(500)', () => reply({ error: TOKEN }, 500)],
  ['연결 실패', '응답 없음', () => fetchFn.mockRejectedValue(new Error(TOKEN))], ['로그아웃', '로그인이 필요합니다', () => m.getSession.mockResolvedValue({ data: {} })],
])('적재 실패 표시: %s', async (_n, message, arrange) => {
  arrange();
  await open();
  await click();
  expect([message, OK, TOKEN].map(has)).toEqual([true, false, false]);
  expect([button().props.disabled, events]).toEqual([false, []]);
  expect(m.download).not.toHaveBeenCalled();
});

it('적재 중 버튼 잠금, 응답 전 세션 변경 → 폐기 안내·onChanged 없음', async () => {
  await open();
  fetchFn.mockReturnValue(pending());
  await click();
  expect([button().props.disabled, has('적재 중…')]).toEqual([true, true]);
  m.getSession.mockResolvedValue({ data: { session: { access_token: 'other' } } });
  await act(async () => settle(Response.json(good())));
  expect([has('세션이 바뀌어'), has(OK), button().props.disabled, events]).toEqual([true, false, false, []]);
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
  expect([img().props.src, events]).toEqual(['blob:2', ['onChanged', 'blob:1']]);
  expect(m.download.mock.calls).toEqual([[PATH], [PATH], [PATH]]);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it('미리보기 재시도 뒤 늦은 blob URL 해제, 이탈 시 표시 중 URL 해제', async () => {
  await open();
  m.download.mockReturnValueOnce(pending());
  await click();
  await click(RETRY);
  await act(async () => settle(file));
  expect([img().props.src, events]).toEqual(['blob:1', ['onChanged', 'blob:2']]);
  events = [];
  await go(null);
  expect(events).toContain('blob:1');
});

it.each([['유지', 'c-1', true], ['의뢰 전환', 'c-2', false], ['종료', null, false]])('적재 중 %s → 늦은 결과 반영 %s', async (_n, to, kept) => {
  await open();
  fetchFn.mockReturnValue(pending());
  await click();
  await go(to);
  events = [];
  await act(async () => settle(Response.json(good())));
  expect([events, has(OK), m.download.mock.calls.length]).toEqual([kept ? ['onChanged'] : [], kept, kept ? 1 : 0]);
  if (to) expect(button().props.disabled).toBe(false);
});

// 이탈 커밋에서 응답이 와도 passive 정리 전에 이미 폐기
it.each([['c-2', '적재'], [null, '적재'], ['c-2', '다운로드'], [null, '다운로드']])('이탈(%s) → %s 처리 → passive', async (to, what) => {
  const post = what === '적재';
  await open();
  (post ? fetchFn : m.download).mockReturnValueOnce(pending());
  await click();
  events = [];
  if (post) void ingestTestPng('c-1').then(() => mark('처리'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  onLeave = () => {
    onLeave = () => {};
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 9);
    settle(post ? { status: 200, json: async () => good() } : file);
  };
  view.update(page(to));
  await vi.waitFor(() => expect(events).toEqual(['이탈', post ? '처리' : 'blob:1', 'passive']));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
