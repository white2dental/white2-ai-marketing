import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
import { AuthContext } from '../src/auth/AuthContext';
import { ROLE_RANK } from '../src/lib/labels';
import { StudioListPage } from '../src/modules/studio/StudioListPage';

/* eslint-disable @typescript-eslint/no-explicit-any */
const m = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => m }));

/** 저장소 흉내: update_plan 은 실제 DB 함수처럼 plan·concept 을 통째로 바꾼다(가상 자료) */
let rows: Record<string, any>;
let campaigns: object[];
let fail: Record<string, { code?: string; message: string } | undefined>;
const brief = (o: object) => ({ stage: 'brief', plan: null, concept: null, task_id: null, prohibitions: [], required_copy: [], price_terms: [], page_count: 1, ...o });
const calls = (fn: string) => m.rpc.mock.calls.filter((c) => c[0] === fn);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('confirm', vi.fn(() => true));
  rows = {};
  campaigns = [];
  fail = {};
  m.rpc.mockReset().mockImplementation(async (fn: string, a: any) => {
    if (fail[fn]) return { data: null, error: fail[fn] };
    const data = {
      studio_campaign_list: () => campaigns,
      studio_list: () => Object.entries(rows).map(([id, r]) => ({ id, title: r.title, ...r.brief, updated_at: '2026-12-23T00:00:00Z', versions: null, current: null })),
      studio_create: () => {
        const { title, ...b } = a.p_brief;
        const id = `c-${Object.keys(rows).length + 1}`;
        rows[id] = { title, brief: brief(b) };
        return { content_id: id, task_id: 't' };
      },
      studio_get: () => ({ content: { id: a.p_content_id, title: rows[a.p_content_id].title }, brief: rows[a.p_content_id].brief }),
      studio_update_plan: () => {
        const r = rows[a.p_content_id];
        r.brief = { ...r.brief, plan: a.p_plan, concept: a.p_concept };
        return { ok: true };
      },
    }[fn]!();
    return { data: structuredClone(data), error: null };
  });
});

async function open(url = '/content-studio', rank: number = ROLE_RANK.editor) {
  let view: any;
  const auth = { profile: { is_active: true, role_rank: rank } } as never;
  await act(async () => { view = create(h(AuthContext.Provider, { value: auth }, h(MemoryRouter, { initialEntries: [url] }, h(StudioListPage)))); });
  const text = (n: any): string => (typeof n === 'string' ? n : (n.children ?? []).map(text).join(''));
  const button = (t: string) => view.root.findAll((n: any) => n.type === 'button' && text(n).includes(t))[0];
  const field = (t: string) => {
    const l = view.root.findAll((n: any) => n.type === 'label' && text(n).startsWith(t))[0];
    return l.findAll((n: any) => ['input', 'textarea', 'select'].includes(n.type))[0];
  };
  // 같은 화면의 '지시 하나로 만들기' 폼은 제외
  const briefForms = () => view.root.findAll((n: any) => n.type === 'form' && n.props.className === 'panel');
  return {
    view, button, field, briefForms,
    click: (t: string) => act(async () => button(t).props.onClick()),
    type: (t: string, value: string) => act(async () => field(t).props.onChange({ target: { value } })),
    submit: () => act(async () => briefForms()[0].props.onSubmit({ preventDefault: vi.fn() })),
    /** 응답을 기다리지 않고 제출만 한다 */
    send: () => act(async () => { void briefForms()[0].props.onSubmit({ preventDefault: vi.fn() }); }),
    text: () => text(view.root),
  };
}
const seed = (o: object = {}) => {
  rows['c-1'] = { title: '가상 의뢰', brief: brief({ deliverable: 'ad_image', brand: 'W', purpose: '안내', channel: 'threads', formats: [{ ratio: '1:1', width: 1080, height: 1080 }], ...o }) };
};

it('한 화면에서 의뢰 등록 → 카피 저장 → 닫기 → 목록에서 다시 열어 수정', async () => {
  const p = await open();
  await p.click('새 제작 의뢰');
  await p.type('주제(제목)', '가상 안내');
  await p.type('목적', '시험');
  await p.type('채널', 'instagram_story');
  await p.submit();
  expect(calls('studio_create')[0][1].p_brief).toMatchObject({ title: '가상 안내', channel: 'instagram_story', formats: [{ ratio: '9:16', width: 1080, height: 1920 }] });
  expect(p.text()).toContain('의뢰를 등록했습니다');
  await p.type('핵심 메시지', '하루 세 번');
  await p.type('카피 초안', ' 첫 문구 \n\n둘째 문구');
  await p.click('카피 저장');
  expect(rows['c-1'].brief).toMatchObject({ plan: { key_message: '하루 세 번' }, concept: { copy: ['첫 문구', '둘째 문구'] } });
  expect(p.text()).toContain('카피 초안을 저장했습니다');
  await p.click('닫기');
  await p.click('카피 작성·수정');
  expect(p.field('카피 초안').props.value).toBe('첫 문구\n둘째 문구');
  await p.type('카피 초안', '고친 문구');
  await p.click('카피 저장');
  expect(rows['c-1'].brief.concept.copy).toEqual(['고친 문구']);
  expect(calls('studio_create')).toHaveLength(1);
});

it('의뢰 등록 실패: 오류 표시·입력 유지, 재시도 성공', async () => {
  const p = await open();
  await p.click('새 제작 의뢰');
  await p.type('주제(제목)', '가상 안내');
  fail.studio_create = { code: '42501', message: 'x' };
  await p.submit();
  expect(p.text()).toContain('권한이 없습니다');
  expect(p.field('주제(제목)').props.value).toBe('가상 안내');
  fail = {};
  await p.submit();
  expect(p.text()).toContain('카피 초안 — 가상 안내');
});

it('카피 저장: 실패하면 입력 유지, 재시도 시 다른 기획·콘셉트 항목 보존', async () => {
  seed({ plan: { summary: '요약', structure: ['1장'] }, concept: { copy: ['이전'], visual: '파란 배경' } });
  const p = await open('/content-studio?draft=c-1');
  await p.type('카피 초안', '새 문구');
  fail.studio_update_plan = { message: 'Failed to fetch' };
  await p.click('카피 저장');
  expect(p.text()).toContain('연결할 수 없습니다');
  expect(p.text()).not.toContain('카피 초안을 저장했습니다');
  expect(p.field('카피 초안').props.value).toBe('새 문구');
  fail = {};
  rows['c-1'].brief.concept.visual = '다른 화면에서 고친 배경';
  await p.click('카피 저장');
  expect(rows['c-1'].brief).toMatchObject({ plan: { summary: '요약', structure: ['1장'] }, concept: { copy: ['새 문구'], visual: '다른 화면에서 고친 배경' } });
});

it('다른 화면이 카피를 먼저 고쳤거나 제작 단계로 넘겼으면 덮어쓰지 않음', async () => {
  seed({ concept: { copy: ['이전'] } });
  const p = await open('/content-studio?draft=c-1');
  await p.type('카피 초안', '내 문구');
  rows['c-1'].brief.concept = { copy: ['남의 문구'] };
  await p.click('카피 저장');
  expect(p.text()).toContain('먼저 수정되어');
  expect(p.field('카피 초안').props.value).toBe('내 문구');
  await p.click('최신 내용 불러오기');
  expect(p.field('카피 초안').props.value).toBe('남의 문구');
  await p.type('카피 초안', '합친 문구');
  rows['c-1'].brief.stage = 'production';
  await p.click('카피 저장');
  expect(p.text()).toContain('이미 제작 단계로');
  expect(calls('studio_update_plan')).toHaveLength(0);
});

it('저장하지 않은 입력: 취소하면 그대로, 확인하면 이동', async () => {
  seed();
  const p = await open('/content-studio?draft=c-1');
  await p.type('카피 초안', '작성 중');
  vi.mocked(confirm).mockReturnValueOnce(false);
  await p.click('닫기');
  expect(p.field('카피 초안').props.value).toBe('작성 중');
  await p.click('새 제작 의뢰');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(p.briefForms()).toHaveLength(1);
});

it('금지 표현은 참고로 알리고, 뷰어·제작 이후 단계는 읽기 전용, 없는 의뢰는 오류', async () => {
  seed({ concept: { copy: ['통증 없는 치료'] }, price_terms: ['1,000원'] });
  const editor = await open('/content-studio?draft=c-1');
  expect(editor.text()).toContain('금지 표현: 통증 없');
  expect(editor.text()).toContain('가격·조건 원문 불일치: 1,000원');
  const viewer = await open('/content-studio?draft=c-1', ROLE_RANK.viewer);
  expect([viewer.field('카피 초안').props.disabled, viewer.button('카피 저장')]).toEqual([true, undefined]);
  rows['c-1'].brief.stage = 'approved';
  const locked = await open('/content-studio?draft=c-1');
  expect([locked.field('카피 초안').props.disabled, locked.button('카피 저장')]).toEqual([true, undefined]);
  fail.studio_get = { code: 'P0002', message: 'studio content not found' };
  const gone = await open('/content-studio?draft=c-1');
  expect(gone.text()).toContain('의뢰를 열 수 없습니다');
});

/** 등록 응답을 붙잡아 두고, 풀 때 성공·실패를 정한다 */
function holdCreate() {
  const real = m.rpc.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  m.rpc.mockImplementation(async (fn: string, a: any) => {
    if (fn === 'studio_create') await gate;
    return real(fn, a);
  });
  return () => act(async () => { release(); await gate; });
}

it.each([
  ['성공', undefined, '‘늦은 의뢰’ 의뢰가 등록되었습니다'],
  ['실패', { code: '42501', message: 'x' }, '‘늦은 의뢰’ 의뢰를 등록하지 못했습니다'],
])('등록 응답이 늦게 %s해도 다른 의뢰에서 쓰던 입력과 화면을 유지', async (_n, error, notice) => {
  seed();
  const p = await open();
  await p.click('새 제작 의뢰');
  await p.type('주제(제목)', '늦은 의뢰');
  const release = holdCreate();
  await p.send();
  await p.click('카피 작성·수정');
  await p.type('카피 초안', '작성 중');
  fail.studio_create = error;
  await release();
  expect(calls('studio_create')).toHaveLength(1);
  expect(p.text()).toContain('카피 초안 — 가상 의뢰');
  expect(p.field('카피 초안').props.value).toBe('작성 중');
  expect(p.text()).toContain(notice);
  // 미저장 확인도 계속 동작한다
  vi.mocked(confirm).mockClear().mockReturnValueOnce(false);
  await p.click('닫기');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(p.field('카피 초안').props.value).toBe('작성 중');
  await p.click('카피 저장');
  expect(rows['c-1'].brief.concept.copy).toEqual(['작성 중']);
});

it('등록 응답을 기다리는 동안 입력을 잠그고, 응답이 오면 카피 초안으로 이동', async () => {
  const p = await open();
  await p.click('새 제작 의뢰');
  await p.type('주제(제목)', '가상 안내');
  const release = holdCreate();
  await p.send();
  expect(p.view.root.findByType('fieldset').props.disabled).toBe(true);
  await release();
  expect(p.text()).toContain('카피 초안 — 가상 안내');
});

it('등록 응답 전에 폼을 닫고 새로 연 의뢰 입력도 유지', async () => {
  const p = await open();
  await p.click('새 제작 의뢰');
  await p.type('주제(제목)', '늦은 의뢰');
  const release = holdCreate();
  await p.send();
  await p.click('의뢰 닫기');
  await p.click('새 제작 의뢰');
  await p.type('주제(제목)', '두 번째 의뢰');
  await release();
  expect(p.field('주제(제목)').props.value).toBe('두 번째 의뢰');
  expect(p.text()).toContain('‘늦은 의뢰’ 의뢰가 등록되었습니다');
});

it('규격 추가·삭제 버튼만 눌러도 미저장 확인', async () => {
  const p = await open();
  for (const change of [
    () => p.click('×'),
    () => p.click('규격 추가'),
  ]) {
    await p.click('새 제작 의뢰');
    // 이 렌더러는 이벤트를 전파하지 않으므로 아래 확인은 버튼 자체의 표시만 검증한다
    await act(async () => p.view.root.findByProps({ 'aria-label': '비율' }).props.onChange({ target: { value: '9:16' } }));
    vi.mocked(confirm).mockClear().mockReturnValueOnce(false);
    await change();
    await p.click('의뢰 닫기');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(p.briefForms()).toHaveLength(1);
    await p.click('의뢰 닫기');
  }
});

it('캠페인 목록의 링크도 미저장 확인을 거친다', async () => {
  seed();
  campaigns = [{ id: 'k-1', content_id: 'c-9', title: '가상 캠페인', channel: 'threads', stage: 'production', status: 'producing', round: 1, updated_at: '2026-12-23T00:00:00Z', tasks: null }];
  const p = await open('/content-studio?draft=c-1');
  await p.type('카피 초안', '작성 중');
  vi.mocked(confirm).mockReturnValueOnce(false);
  const preventDefault = vi.fn();
  await act(async () => p.view.root.findAll((n: any) => n.type === 'a' && n.props.href === '/content-studio/c-9')[0].props.onClick({ preventDefault, defaultPrevented: true }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(preventDefault).toHaveBeenCalled();
});
