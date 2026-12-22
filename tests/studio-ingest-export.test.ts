/** 실제 의뢰 폼 → 상세 → 적재 → 편집기 → 저장 → 기존 PNG 내려받기(서버·캔버스만 모의) */
import { createElement as h } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { AuthContext } from '../src/auth/AuthContext';
import { downloadBlob, rasterize } from '../src/lib/studio/export';
import { StudioDetailPage } from '../src/modules/studio/StudioDetailPage';
import { StudioListPage } from '../src/modules/studio/StudioListPage';
import { INGEST_FIXTURE as FX } from '../src/services/studioIngestService';

const m = vi.hoisted(() => ({ rpc: vi.fn(), download: vi.fn(), getSession: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ rpc: m.rpc, storage: { from: () => m }, auth: m }) }));
vi.mock(import('../src/lib/studio/export'), async (load) => ({ ...await load(), rasterize: vi.fn(), downloadBlob: vi.fn() }));

it.each([true, false])('목록의 의뢰 폼(공식 시험 %s) → 생성된 상세 → 시험일 때만 적재·배경 선택·저장·PNG 내려받기', async (test) => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ingested');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const asset = { id: 'A', asset_role: 'other', storage_path: 'c-1/a.png', sha256_source: 'server_verified', is_mock: false, sensitivity: 'none', mime_type: FX.mime, file_size: FX.bytes, width: 8, height: 8 };
  const brief = { stage: 'production', brand: '시험', channel: 'instagram', deliverable: 'ad_image', formats: [{ width: 1080, height: 1080, ratio: '1:1' }], page_count: 1, required_copy: [], price_terms: [], prohibitions: [], delivery_formats: ['png'] };
  let assets: unknown[] = [], versions: unknown[] = [], created = '';
  m.getSession.mockResolvedValue({ data: { session: { access_token: 't' } } });
  m.download.mockResolvedValue({ data: new Blob() });
  m.rpc.mockImplementation(async (fn: string, a: { p_body?: unknown }) => {
    if (fn === 'studio_list') return { data: [] };
    if (fn.startsWith('studio_create')) {
      created = fn;
      return { data: { content_id: 'c-1', task_id: 't-1' } };
    }
    if (fn === 'studio_is_test') return { data: created === 'studio_create_test' };
    if (fn === 'studio_save_version') {
      versions = [{ id: 'v-1', version_no: 1, body: a.p_body, locked_at: null, has_mock: false }];
      brief.stage = 'review';
    }
    return { data: { content: { id: 'c-1', title: '시험', current_version_id: versions.length ? 'v-1' : null }, versions, reviews: [], assets, brief: { ...brief } } };
  });
  vi.stubGlobal('fetch', vi.fn(async () => {
    assets = [asset];
    return Response.json({ ok: true, asset_id: 'A', storage_path: 'c-1/a.png', sha256: FX.sha256, verification: { fixture_id: FX.id, sha256_source: 'server_verified' } });
  }));
  const png = new Blob();
  vi.mocked(rasterize).mockResolvedValue(png);
  let view = null as ReturnType<typeof create>;
  const router = createMemoryRouter([{ path: '/content-studio', element: h(StudioListPage) }, { path: '/content-studio/:contentId', element: h(StudioDetailPage) }], { initialEntries: ['/content-studio'] });
  await act(async () => { view = create(h(AuthContext.Provider, { value: { profile: { is_active: true, role_rank: 20 }, session: { access_token: 't' } } as never }, h(RouterProvider, { router }))); });
  const button = (label: string) => view.root.findAllByType('button').find((b: { children: string[] }) => b.children.join('').includes(label));
  const click = (label: string) => act(async () => button(label).props.onClick());
  const background = () => view.root.findAllByType('label').find((l: { children: unknown[] }) => l.children[0] === '배경 이미지').findByType('select');
  const options = () => background().findAllByType('option').map((o: { props: { value: string } }) => o.props.value);

  await click('새 제작 의뢰');
  await act(async () => view.root.findAllByProps({ type: 'checkbox' }).at(-1).props.onChange({ target: { checked: test } }));
  await act(async () => view.root.findByType('form').props.onSubmit({ preventDefault: vi.fn() }));
  expect([created, router.state.location.pathname]).toEqual([test ? 'studio_create_test' : 'studio_create', '/content-studio/c-1']);
  expect(m.rpc).toHaveBeenCalledWith('studio_is_test', { p_content_id: 'c-1' });
  expect(!!button('합성 PNG 적재')).toBe(test);
  expect(options()).toEqual(['']);
  if (!test) return;
  await click('합성 PNG 적재');
  expect(options()).toEqual(['', 'A']);
  await act(async () => background().props.onChange({ target: { value: 'A' } }));
  await click('새 버전으로 저장');
  await click('PNG 내려받기');
  expect(rasterize).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('href="blob:ingested"'), 1080, 1080, 'image/png');
  expect(downloadBlob).toHaveBeenCalledExactlyOnceWith(png, '시험_v1_draft.png');
});
