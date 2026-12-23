import { createElement as h } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
import type { RenderAssets } from '../src/lib/studio/render';
import type { StudioDetail } from '../src/lib/studio/types';
import { ChannelPrepTab } from '../src/modules/studio/ChannelPrepTab';
import { channelStatus, defaultChannel, draftCopy, textLength } from '../src/modules/studio/channelPrep';

const m = vi.hoisted(() => ({ getStudio: vi.fn(), fetchPlanLinks: vi.fn(), downloadAsset: vi.fn(), zip: vi.fn(), pages: vi.fn(), blob: vi.fn(), copy: vi.fn() }));
vi.mock('../src/services/studioService', () => ({ ...m, cancelPublishPlan: vi.fn(), savePublishPlan: vi.fn(), withdrawApproval: vi.fn() }));
vi.mock('../src/lib/studio/postPackage', async (orig) => ({ ...(await orig<object>()), packageZip: m.zip }));
vi.mock('../src/lib/studio/export', async (orig) => ({ ...(await orig<object>()), downloadPages: m.pages, downloadBlob: m.blob, copyText: m.copy }));

const body = { schema: 'w2.layout.v1', format: { ratio: '4:5', width: 1080, height: 1350 }, brand: { primary: '#000', accent: '#111' },
  pages: [{ template: 'cover', texts: { headline: '겨울 시린 이' } }, { template: 'list', texts: { cta: '검진 예약' }, items: ['칫솔질'] }] };
const plan = (id: string, channel: string, caption: string) => ({ id, channel, caption, status: 'draft', hashtags: ['치과'], cta: null, link_url: null, page_order: [1, 2], account_ref: null, scheduled_at: null, warnings: [], created_at: '2026-12-23T01:00:00Z' });
const detail = (stage: string, plans: object[] = [], over: object = {}) => ({
  content: { id: 'c', title: '안내', current_version_id: 'v' }, brief: { stage, channel: 'facebook_page' }, assets: [], reviews: [], approvals: [], events: [], gate: null,
  versions: [{ id: 'v', version_no: 3, body, locked_at: stage === 'approved' || stage === 'withdrawn' ? 't' : null, has_mock: false }],
  manifests: [{ id: 'm', version_id: 'v', manifest_sha256: 'h'.repeat(64), page_count: 2, asset_count: 0, revoked_at: null, created_at: '2026-12-23T00:00:00Z' }],
  publish_check: { ok: stage === 'approved', reasons: [] }, publish_plans: plans, ...over,
}) as unknown as StudioDetail;
const links = (plans: ReturnType<typeof plan>[]) => Object.fromEntries(plans.map((p) => [p.id, { manifest_id: 'm', assets: [],
  snapshot: { ...p, schema: 'w2.publish_plan.v1', manifest_id: 'm', manifest_sha256: 'h'.repeat(64), version_id: 'v' } }]));

let view: ReturnType<typeof create>;
const text = () => JSON.stringify(view.toJSON());
const btn = (t: string) => view.root.findAll((n: { type: unknown; children: unknown[] }) => n.type === 'button' && n.children.join('').includes(t))[0];
const click = (t: string) => act(async () => btn(t).props.onClick());
const area = () => view.root.findAllByProps({ 'aria-label': '승인본 게시글' })[0];
/** 글 칸에서 직접 복사. 브라우저 기본 복사가 막혔으면 true */
const nativeCopy = async (from = 0, to?: number) => {
  const preventDefault = vi.fn(), { value, onCopy } = area().props;
  await act(async () => onCopy({ preventDefault, currentTarget: { value, selectionStart: from, selectionEnd: to ?? value.length } }));
  return preventDefault.mock.calls.length > 0;
};
const pick = (i: number) => act(async () => view.root.findAllByProps({ type: 'radio' })[i].props.onChange());
const open = (d: StudioDetail, assets: RenderAssets = { url: () => null, isMock: () => false }) => act(async () => { view = create(h(ChannelPrepTab, { d, assets, canEdit: true, canAdmin: true, onChanged: vi.fn() })); });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.values(m).forEach((f) => f.mockReset());
  m.zip.mockImplementation(async () => new Blob(['z']));
  m.copy.mockResolvedValue(true);
});

it('채널 상태·규격 경고', () => {
  const p = [plan('p', 'threads', '글')], d = detail('approved', p);
  expect([defaultChannel(d), defaultChannel(detail('review')), defaultChannel(detail('review', [], { brief: { stage: 'review', channel: 'other' } }))]).toEqual(['threads', 'facebook_page', 'instagram_feed']);
  expect(channelStatus(d, 'threads').label).toBe('승인본 · 게시글 저장됨');
  const old = [{ ...p[0], created_at: '2026-12-22T23:00:00Z' }], stale = '이전 승인본의 게시글 · 다시 저장 필요';
  expect(channelStatus(detail('approved', old), 'threads').label).toBe(stale);
  expect(channelStatus(detail('approved', p, { manifests: [{ ...d.manifests![0], revoked_at: 't' }] }), 'threads').label).toBe(stale);
  expect(channelStatus(d, 'facebook_page')).toEqual({ label: '승인본 · 게시글 저장 필요', tone: 'info', warnings: [] });
  expect(channelStatus(d, 'instagram_story').warnings).toEqual(['권장 비율 아님(현재 4:5)', '이미지 2장 — 한 게시물 1장 초과']);
  expect(channelStatus(d, 'threads', '가'.repeat(500)).warnings).toEqual([]);
  expect(channelStatus(d, 'threads', '가'.repeat(501)).warnings).toEqual(['게시글 501자 — 500자 초과']);
  expect(channelStatus(detail('approved', p, { publish_check: { ok: false, reasons: [] } }), 'threads').label).toBe('발행 불가');
  for (const s of ['production', 'review', 'withdrawn']) expect(channelStatus(detail(s, p), 'threads').label).toBe('초안(승인 전)');
  expect(textLength('가a😀')).toBe(6);
});

it.each(['production', 'review', 'withdrawn'])('%s: 초안 표시 이미지·초안 문구만 나가고 최종본 경로는 없다', async (stage) => {
  await open(detail(stage));
  expect(btn('ZIP 받기')).toBeUndefined();
  expect(btn('승인본 게시글 복사')).toBeUndefined();
  await click('초안 이미지 받기');
  expect(m.pages.mock.calls.map((c) => [c[0].id, c[3], c[4]])).toEqual([['v', false, 'png']]);
  await click('초안 문구 복사');
  expect(m.copy).toHaveBeenCalledWith(draftCopy(body as never));
  expect(draftCopy(body as never)).toBe('[내부 초안 · 승인 전 게시 금지]\n\n1쪽\n겨울 시린 이\n\n2쪽\n검진 예약\n칫솔질');
  expect(m.zip).not.toHaveBeenCalled();
});

it('불러오지 못한 이미지가 있으면 초안 이미지도 받을 수 없다', async () => {
  const d = detail('review');
  d.versions[0].body = { ...d.versions[0].body, pages: [{ template: 'cover', texts: {}, photo: { asset_id: 'a' } }] };
  await open(d);
  expect(btn('초안 이미지 받기').props.disabled).toBe(true);
  await open(d, { url: () => 'blob:a', isMock: () => false });
  expect(btn('초안 이미지 받기').props.disabled).toBe(false);
});

it('승인본: 고른 채널의 게시글·패키지만 나가고, 저장 전 채널은 막힌다', async () => {
  const p = [plan('p1', 'threads', '스레드 글'), plan('p2', 'instagram_feed', '인스타 글')], d = detail('approved', p);
  m.getStudio.mockResolvedValue(d);
  m.fetchPlanLinks.mockResolvedValue(links(p));
  await open(d);
  await click('승인본 게시글 복사');
  await pick(0);
  await click('승인본 게시글 복사');
  expect(m.copy.mock.calls).toEqual([['스레드 글\n\n#치과'], ['인스타 글\n\n#치과']]);
  await click('ZIP 받기');
  expect(m.blob.mock.calls.map((c) => c[1])).toEqual(['안내_v3_instagram_feed.zip']);
  await pick(2);
  expect(text()).toContain('발행 준비 없음');
  expect([btn('ZIP 받기').props.disabled, btn('승인본 게시글 복사').props.disabled]).toEqual([true, true]);
});

it('복사 직전에 다른 화면에서 철회·문구 변경되면 복사하지 않고 최종본 표시를 내린다', async () => {
  const p = [plan('p1', 'threads', '글')], d = detail('approved', p), p2 = [plan('p9', 'threads', '바뀐 글')];
  for (const go of [() => click('승인본 게시글 복사'), async () => expect(await nativeCopy()).toBe(true)]) for (const [next, l, why] of [[detail('withdrawn'), {}, '승인·발행 판정 미통과'], [detail('approved', p2), links(p2), '확인 중 상태 변경']] as const) {
    m.getStudio.mockResolvedValue(d);
    m.fetchPlanLinks.mockResolvedValue(links(p));
    await open(d);
    expect(text()).toContain('최종본');
    m.getStudio.mockResolvedValue(next);
    m.fetchPlanLinks.mockResolvedValue(l);
    await go();
    expect(text()).toContain(why);
    expect(area()).toBeUndefined();
    expect(btn('승인본 게시글 복사').props.disabled).toBe(true);
  }
  expect(m.copy).not.toHaveBeenCalled();
});

it('자동 복사가 실패해도 직접 복사는 매번 승인 상태를 다시 확인한다', async () => {
  const p = [plan('p1', 'threads', '글')];
  m.getStudio.mockResolvedValue(detail('approved', p));
  m.fetchPlanLinks.mockResolvedValue(links(p));
  m.copy.mockResolvedValue(false);
  await open(detail('approved', p));
  await click('승인본 게시글 복사');
  expect(text()).toContain('클립보드 권한을 허용한 뒤 다시 복사');
  // 실패 직후의 직접 복사도 기본 복사는 막고 재확인을 거친다
  const before = m.getStudio.mock.calls.length;
  expect(await nativeCopy()).toBe(true);
  expect(m.getStudio.mock.calls.length).toBe(before + 1);
  expect(m.copy).toHaveBeenCalledTimes(2);
  expect(text()).toContain('클립보드 권한을 허용한 뒤 다시 복사');
  // 권한을 허용하면 재시도로 복사된다
  m.copy.mockResolvedValue(true);
  await click('승인본 게시글 복사');
  expect(text()).toContain('게시글을 복사했습니다.');
});

it.each(['직접 복사', '버튼'])('자동 복사 실패 뒤 철회되면 %s 재시도는 클립보드에 쓰지 않는다', async (how) => {
  const p = [plan('p1', 'threads', '글')];
  m.getStudio.mockResolvedValue(detail('approved', p));
  m.fetchPlanLinks.mockResolvedValue(links(p));
  m.copy.mockResolvedValue(false);
  await open(detail('approved', p));
  await click('승인본 게시글 복사');
  m.copy.mockReset().mockResolvedValue(true);
  m.getStudio.mockResolvedValue(detail('withdrawn'));
  if (how === '버튼') await click('승인본 게시글 복사');
  else expect(await nativeCopy()).toBe(true);
  expect(m.copy).not.toHaveBeenCalled();
  expect(area()).toBeUndefined();
  expect(text()).toContain('승인·발행 판정 미통과');
});

it('승인이 유효하면 글 칸에서 선택한 부분만 확인 뒤 복사한다', async () => {
  const p = [plan('p1', 'threads', '스레드 글')];
  m.getStudio.mockResolvedValue(detail('approved', p));
  m.fetchPlanLinks.mockResolvedValue(links(p));
  await open(detail('approved', p));
  const before = m.getStudio.mock.calls.length;
  expect(await nativeCopy(0, 3)).toBe(true);
  expect(m.getStudio.mock.calls.length).toBe(before + 1);
  expect(m.copy.mock.calls).toEqual([['스레드']]);
  expect(text()).toContain('선택한 글을 복사했습니다.');
});

it('저장된 문구를 다른 채널 발행 준비로 불러온다', async () => {
  const p = [plan('p1', 'threads', '같이 쓸 글')], d = detail('approved', p);
  m.getStudio.mockResolvedValue(d);
  m.fetchPlanLinks.mockResolvedValue(links(p));
  await open(d);
  await pick(2);
  await click('저장된 문구 불러오기');
  expect(view.root.findAllByType('textarea').some((t: { props: { value: string } }) => t.props.value === '같이 쓸 글')).toBe(true);
  expect(view.root.findByType('select').props.value).toBe('facebook_page');
});
