import { createElement as h } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext } from '../src/auth/AuthContext';
import { ROLE_RANK } from '../src/lib/labels';
import { newDoc } from '../src/lib/studio/render';
import { StudioDetailPage } from '../src/modules/studio/StudioDetailPage';
import { ingestPath } from '../netlify/lib/studio/assetIngest';
import { INGEST_FIXTURE } from '../src/services/studioIngestService';

/* eslint-disable @typescript-eslint/no-explicit-any */
const m = vi.hoisted(() => ({ rpc: vi.fn(), download: vi.fn(), decode: vi.fn(), storage: { from: () => ({ download: (p: string) => m.download(p) }) } }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => m }));

/** 가상 자료 */
const FORMAT = { ratio: '1:1' as const, width: 1080, height: 1080 };
const asset = (id: string, o: object = {}) => ({
  id, asset_role: 'facility_photo', storage_path: `c1/${id}.png`, mime_type: 'image/png', file_size: 1000, width: 100, height: 80,
  locked: false, sensitivity: 'none', consent_ref: false, is_mock: false, original_name: `${id}.png`, generation_meta: {}, sha256_source: 'server_verified', ...o,
});
let assets: any[];
let versions: any[];
let pages: number;
let getError: { message: string } | null;
let made: number;
let revoked: string[];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  [assets, versions, pages, getError, made, revoked] = [[], [], 1, null, 0, []];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:t/${++made}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => { revoked.push(u); });
  m.download.mockReset().mockImplementation(async () => ({ data: new Blob(['x']), error: null }));
  m.decode.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('Image', class { src = ''; decode() { return m.decode(this.src); } });
  m.rpc.mockReset().mockImplementation(async (fn: string, a: any) => {
    if (fn === 'studio_save_version') {
      versions = [{ id: 'v1', version_no: 1, body: a.p_body, lint: null, has_mock: false, locked_at: null }];
      return { data: { version_id: 'v1', version_no: 1 }, error: null };
    }
    if (getError) return { data: null, error: getError };
    return { error: null, data: structuredClone({
      content: { id: a.p_content_id, title: '가상 의뢰', current_version_id: versions[0]?.id ?? null },
      brief: { stage: 'production', deliverable: pages > 1 ? 'card_news' : 'ad_image', page_count: pages, brand: 'W', channel: 'threads', formats: [FORMAT], required_copy: [], price_terms: [], prohibitions: [], delivery_formats: [], plan: null, concept: null },
      versions, assets, reviews: [], approvals: [], events: [], gate: null,
    }) };
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open() {
  let view: any;
  const auth = { profile: { is_active: true, role_rank: ROLE_RANK.editor } } as never;
  await act(async () => {
    view = create(h(AuthContext.Provider, { value: auth }, h(MemoryRouter, { initialEntries: ['/s/c1'] }, h(Routes, null, h(Route, { path: '/s/:contentId', element: h(StudioDetailPage) })))));
  });
  const text = (n: any): string => (typeof n === 'string' ? n : (n.children ?? []).map(text).join(''));
  const button = (t: string) => view.root.findAll((n: any) => n.type === 'button' && text(n).includes(t))[0];
  const field = (t: string) => view.root.findAll((n: any) => n.type === 'label' && text(n).startsWith(t))[0].findAll((n: any) => ['input', 'textarea', 'select'].includes(n.type))[0];
  return {
    view, button, field,
    click: (t: string) => act(async () => button(t).props.onClick()),
    type: (t: string, value: string) => act(async () => field(t).props.onChange({ target: { value } })),
    text: () => text(view.root),
    svg: () => view.root.findByProps({ className: 'studio-preview-canvas' }).props.dangerouslySetInnerHTML.__html as string,
    large: () => view.root.findByProps({ className: 'studio-pick-large' }).findAllByType('img')[0],
  };
}
const saved = () => m.rpc.mock.calls.filter((c) => c[0] === 'studio_save_version').map((c) => c[1].p_body);

it('검증된 이미지 선택 → 크게 보기 → 배경에 넣기 → 미리보기 → 저장, 빼기', async () => {
  assets = [asset('a1')];
  const p = await open();
  await p.click('a1.png');
  expect(p.large().props.src).toBe('blob:t/1');
  expect(p.svg()).not.toContain('<image');
  await p.click('배경에 넣기');
  expect(p.svg()).toContain('<image href="blob:t/1"');
  expect(p.text()).toContain('배경 사용 중');
  await p.click('배경에서 빼기');
  expect(p.svg()).not.toContain('<image');
  await p.click('사진 칸에 넣기');
  await p.click('새 버전으로 저장');
  expect(saved()).toHaveLength(1);
  expect(saved()[0].pages[0]).toMatchObject({ photo: { asset_id: 'a1' }, background: { asset_id: null } });
  expect(p.svg()).toContain('<image href="blob:t/1"'); // 저장 뒤 다시 읽은 버전에도 반영
  expect(p.text()).toContain('v1 기준으로 편집');
});

it('여러 페이지에서는 보고 있는 페이지에만 넣는다', async () => {
  assets = [asset('a1')];
  pages = 2;
  const p = await open();
  await p.click('2p');
  await p.click('a1.png');
  await p.click('배경에 넣기');
  await p.click('새 버전으로 저장');
  expect(saved()[0].pages.map((x: any) => x.background?.asset_id ?? null)).toEqual([null, 'a1']);
});

it.each([
  ['서버 검증 전', { sha256_source: 'client_declared' }],
  ['서버 검증 불일치', { sha256_source: 'mismatch' }],
  ['동의 근거 없음', { sensitivity: 'patient_identifiable' }],
])('%s 자산은 패널·목록 모두에서 넣을 수 없다', async (why, o) => {
  assets = [asset('a1', o)];
  const p = await open();
  await p.click('a1.png');
  expect(p.text()).toContain(`${why} — 디자인에 넣을 수 없습니다`);
  expect(p.button('배경에 넣기').props.disabled).toBe(true);
  expect(p.button('사진 칸에 넣기').props.disabled).toBe(true);
  for (const f of ['배경 이미지', '사진 칸']) expect(p.field(f).findAllByType('option')[1].props.disabled).toBe(true);
});

it('역할이 맞지 않는 자산은 목록에 없고, 역할별로 가능한 칸만 보인다', async () => {
  assets = [asset('logo1', { asset_role: 'logo' }), asset('ref1', { asset_role: 'reference' }), asset('bg1', { asset_role: 'other' })];
  const p = await open();
  expect(p.button('logo1.png')).toBeUndefined();
  expect(p.button('ref1.png')).toBeUndefined();
  await p.click('bg1.png');
  expect(p.button('배경에 넣기')).toBeDefined();
  expect(p.button('사진 칸에 넣기')).toBeUndefined();
});

it('모의·시험 이미지는 실제 제작물과 구분해 표시하고, 이미지가 없으면 없다고 알린다', async () => {
  let p = await open();
  expect(p.text()).toContain('쓸 수 있는 이미지가 없습니다');
  expect(p.text()).toContain('AI 이미지 생성은 미연동');
  assets = [
    asset('m1', { asset_role: 'ai_background', is_mock: true, storage_path: null, original_name: null, sha256_source: 'client_declared' }),
    asset('t1', { asset_role: 'other', storage_path: ingestPath('c1', INGEST_FIXTURE.sha256), original_name: null }),
    // 일반 업로드는 합성 PNG 와 크기·치수가 같아도 시험으로 단정하지 않는다
    asset('u1', { asset_role: 'other', storage_path: 'c1/00000000-0000-4000-8000-0000000000a1.png', width: INGEST_FIXTURE.width, height: INGEST_FIXTURE.height, file_size: INGEST_FIXTURE.bytes }),
  ];
  p = await open();
  await p.click('u1.png');
  expect(p.text()).not.toContain('시험 이미지 · 실제 제작물 아님');
  await p.click('[시험]');
  expect(p.text()).toContain('시험 이미지 · 실제 제작물 아님');
  await p.click('[모의] AI 배경');
  expect(p.text()).toContain('모의 · 실제 이미지 아님 · 승인 불가');
  await p.click('배경에 넣기');
  expect(p.svg()).toContain('MOCK · 실제 산출물 아님');
  expect(m.download).toHaveBeenCalledTimes(2);
});

/** 이미지 선택 버튼과 드롭다운 모두: 막혔으면 비활성이고, 억지로 선택 이벤트를 보내도 반영되지 않는다 */
async function expectBlocked(p: Awaited<ReturnType<typeof open>>, why: string) {
  for (const [btn, sel] of [['배경에 넣기', '배경 이미지'], ['사진 칸에 넣기', '사진 칸']]) {
    expect(p.button(btn).props.disabled).toBe(true);
    await p.click(btn);
    const o = p.field(sel).findAllByType('option')[1];
    expect(o.props.disabled).toBe(true);
    expect(o.children.join('')).toContain(why);
    await p.type(sel, 'a1');
    expect(p.field(sel).props.value).toBe('');
  }
  expect(p.svg()).not.toContain('<image');
}
async function expectPlaceable(p: Awaited<ReturnType<typeof open>>, url: string) {
  for (const [btn, sel, off] of [['배경에 넣기', '배경 이미지', '배경에서 빼기'], ['사진 칸에 넣기', '사진 칸', '사진 칸에서 빼기']]) {
    expect(p.button(btn).props.disabled).toBe(false);
    expect(p.field(sel).findAllByType('option')[1].props.disabled).toBe(false);
    await p.click(btn);
    expect(p.svg()).toContain(`<image href="${url}"`);
    await p.click(off);
    await p.type(sel, 'a1');
    expect(p.svg()).toContain(`<image href="${url}"`);
    await p.type(sel, '');
    expect(p.svg()).not.toContain('<image');
  }
}

it('내려받는 중·디코딩 중에는 두 선택 경로 모두 막고, 끝나면 허용한다', async () => {
  assets = [asset('a1')];
  let got: (v: unknown) => void = () => {};
  let decoded: (v?: unknown) => void = () => {};
  m.download.mockImplementationOnce(() => new Promise((r) => { got = r; }));
  m.decode.mockImplementationOnce(() => new Promise((r) => { decoded = r; }));
  const p = await open();
  await p.click('a1.png');
  await expectBlocked(p, '불러오는 중');
  await act(async () => got({ data: new Blob(['x']), error: null }));
  expect(m.decode).toHaveBeenCalledWith('blob:t/1');
  await expectBlocked(p, '불러오는 중');
  await act(async () => decoded());
  await expectPlaceable(p, 'blob:t/1');
});

it.each([
  ['내려받기', () => m.download.mockResolvedValue({ data: null, error: { message: 'secret-path' } }), () => m.download.mockResolvedValue({ data: new Blob(['x']), error: null }), 'blob:t/1', []],
  ['디코딩', () => m.decode.mockRejectedValue(new Error('EncodingError')), () => m.decode.mockResolvedValue(undefined), 'blob:t/3', ['blob:t/1', 'blob:t/2']],
])('%s 실패: 두 선택 경로 모두 막고, 재시도가 또 실패하면 계속 막고, 성공한 뒤에만 허용한다', async (_n, breakIt, fixIt, url, dropped) => {
  assets = [asset('a1')];
  breakIt();
  const p = await open();
  await p.click('a1.png');
  expect(p.text()).toContain('이미지를 불러오지 못했습니다');
  expect(p.text()).not.toContain('secret-path');
  await expectBlocked(p, '불러오기 실패');
  await p.click('다시 불러오기');
  await expectBlocked(p, '불러오기 실패');
  fixIt();
  await p.click('다시 불러오기');
  expect(p.text()).not.toContain('이미지를 불러오지 못했습니다');
  expect(revoked).toEqual(dropped); // 열리지 않은 파일의 주소는 해제
  await expectPlaceable(p, url);
});

it('같은 자산의 파일 경로가 바뀌거나 자산이 없어지면 옛 주소를 버린다', async () => {
  assets = [asset('a1')];
  const p = await open();
  await p.click('a1.png');
  await p.click('배경에 넣기');
  assets = [asset('a1', { storage_path: 'c1/moved.png' })];
  await p.click('새로고침');
  expect(revoked).toEqual(['blob:t/1']);
  expect(m.download).toHaveBeenLastCalledWith('c1/moved.png');
  expect(p.svg()).toContain('<image href="blob:t/2"');
  const same = assets;
  assets = [];
  await p.click('새로고침');
  expect(revoked).toEqual(['blob:t/1', 'blob:t/2']);
  expect(p.svg()).not.toContain('<image');
  assets = same;
  await p.click('새로고침');
  expect(p.svg()).toContain('<image href="blob:t/3"');
});

it('자산이 추가돼도 쓰던 주소를 유지하고, 새로고침이 실패해도 편집 내용이 남는다', async () => {
  assets = [asset('a1')];
  const p = await open();
  await p.type('제목', '편집 중 제목');
  await p.click('a1.png');
  await p.click('배경에 넣기');
  assets = [asset('a1'), asset('a2')];
  await p.click('새로고침');
  expect(p.button('a2.png')).toBeDefined();
  expect(revoked).toEqual([]);
  expect(m.download.mock.calls.map((c) => c[0])).toEqual(['c1/a1.png', 'c1/a2.png']);
  getError = { message: 'Failed to fetch' };
  await p.click('새로고침');
  expect(p.text()).toContain('최신 내용을 불러오지 못했습니다');
  expect(p.field('제목').props.value).toBe('편집 중 제목');
  expect(p.svg()).toContain('<image href="blob:t/1"');
  getError = null;
  await p.click('다시 시도');
  expect(p.text()).not.toContain('최신 내용을 불러오지 못했습니다');
  await act(async () => p.view.unmount());
  expect(revoked.sort()).toEqual(['blob:t/1', 'blob:t/2']);
});

it('화면을 떠난 뒤 늦게 도착한 파일은 주소를 바로 해제하고 나머지는 받지 않는다', async () => {
  assets = [asset('a1'), asset('a2')];
  let go: (v: unknown) => void = () => {};
  m.download.mockImplementationOnce(() => new Promise((r) => { go = r; }));
  const p = await open();
  await act(async () => p.view.unmount());
  await act(async () => go({ data: new Blob(['x']), error: null }));
  expect(revoked).toEqual(['blob:t/1']);
  expect(m.download).toHaveBeenCalledTimes(1);
});

it('이미 저장된 미검증 자산은 그대로 보이고 뺄 수 있다', async () => {
  const body = newDoc(FORMAT, 1, 'W');
  body.pages[0].background = { asset_id: 'a1' };
  assets = [asset('a1', { sha256_source: 'client_declared' })];
  versions = [{ id: 'v1', version_no: 1, body, lint: null, has_mock: false, locked_at: null }];
  const p = await open();
  expect(p.svg()).toContain('<image href="blob:t/1"');
  await p.click('a1.png');
  await p.click('배경에서 빼기');
  expect(p.svg()).not.toContain('<image');
});
