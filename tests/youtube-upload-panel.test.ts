import { createElement as h } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthState } from '../src/auth/AuthContext';
import { ROLE_RANK } from '../src/lib/labels';
import { YouTubeUploadPanel } from '../src/modules/settings/YouTubeUploadPanel';
import { youtubeReturnCode } from '../src/modules/settings/youtubeResult';

vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'now' } } }) } }) }));
const refreshProfile = vi.fn(async () => {});
const assign = vi.fn();
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('window', { location: { assign } }); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); assign.mockReset(); refreshProfile.mockClear(); });

const SHA = 'a'.repeat(64), GOOGLE = 'https://accounts.google.com/o/oauth2/v2/auth?x=1';
const base = { ok: true, configured: true, enabled: true, asset: { sha256: SHA, bytes: 19732, label: '합성', valid: true }, grant: { expires_at: '2027-01-01T00:00:00Z' }, grant_stored: true, uploads: [] as object[] };
const row = { id: 'r1', status: 'uncertain', code: 'NO_RESPONSE', video_id: null, created_at: '2026-12-31T00:00:00Z', updated_at: '2026-12-31T00:00:00Z', can_recheck: true };
interface Node { props: { disabled?: boolean; children: unknown; onClick: () => void; onChange: (e: unknown) => void } }

async function show(state: object, reply: () => Response = () => Response.json({}), role: 'editor' | 'admin' = 'admin') {
  const posts: [string, unknown][] = [];
  const fetchFn = vi.fn(async (url: string, i: RequestInit) => {
    if (i.method === 'GET') return Response.json(state);
    posts.push([url, JSON.parse(String(i.body))]);
    return reply();
  });
  vi.stubGlobal('fetch', fetchFn);
  const value = { profile: { role, role_rank: ROLE_RANK[role], is_active: true }, refreshProfile } as unknown as AuthState;
  const box: { r?: { root: { findAllByType: (t: string) => Node[] }; toJSON: () => unknown } } = {};
  await act(async () => { box.r = create(h(AuthContext.Provider, { value }, h(YouTubeUploadPanel, { refresh: 0 }))); });
  const button = (label: string) => box.r!.root.findAllByType('button').find((b) => b.props.children === label);
  return {
    posts, fetchFn, button, text: () => JSON.stringify(box.r!.toJSON()),
    click: (label: string) => act(async () => { button(label)!.props.onClick(); }),
    agree: () => act(async () => { box.r!.root.findAllByType('input')[0].props.onChange({ target: { checked: true } }); }),
  };
}

it('editor 에게는 보이지 않고 조회도 하지 않는다', async () => {
  const p = await show(base, undefined, 'editor');
  expect(p.text()).toBe('null');
  expect(p.fetchFn).not.toHaveBeenCalled();
});

it('열기만 해서는 업로드하지 않고, 확인 표시 뒤 누를 때 한 번만 요청한다(파일·공개 범위 없음)', async () => {
  const p = await show(base, () => Response.json({ ok: true, status: 'uploaded_private', code: 'PRIVATE_VERIFIED', video_id: 'AbCdEfGhI_1', recorded: true }));
  expect(p.posts).toEqual([]);
  expect(p.button('비공개로 업로드')!.props.disabled).toBe(true);
  await p.agree();
  expect(p.button('비공개로 업로드')!.props.disabled).toBe(false);
  await p.click('비공개로 업로드');
  expect(p.posts).toEqual([['/api/youtube-upload', { action: 'upload', asset_sha256: SHA, confirm: true }]]);
  expect(p.text()).toContain('비공개로 올라간 것을 확인했습니다');
  expect(p.button('비공개로 업로드')!.props.disabled).toBe(true);
});

it.each<[string, object, boolean]>([
  ['잠김', { enabled: false }, true], ['설정 없음', { configured: false }, true], ['자산 불일치', { asset: { ...base.asset, valid: false } }, true],
  ['권한 없음', { grant: null }, false], ['기존 기록', { uploads: [row] }, false],
])('업로드 버튼이 막힌다: %s', async (_n, change, consentOff) => {
  const p = await show({ ...base, ...change });
  await p.agree();
  expect(p.button('비공개로 업로드')!.props.disabled).toBe(true);
  expect(p.button('Google 에서 동의')!.props.disabled).toBe(consentOff);
});

it('동의 버튼은 업로드 용도로 시작하고 Google 로만 이동한다', async () => {
  const p = await show({ ...base, grant: null }, () => Response.json({ ok: true, authorize_url: GOOGLE }));
  await p.click('Google 에서 동의');
  expect(p.posts).toEqual([['/api/youtube-oauth/start', { purpose: 'upload' }]]);
  expect(assign.mock.calls).toEqual([[GOOGLE]]);
  expect(youtubeReturnCode('?youtube_oauth=UPLOAD_GRANT_SAVED')).toBeNull();
});

it('저장된 권한 삭제: 만료·잠김이어도 암호문이 남아 있으면 제공한다', async () => {
  const p = await show({ ...base, enabled: false, grant: null }, () => Response.json({ ok: true }));
  await p.click('저장된 권한 삭제');
  expect(p.posts).toEqual([['/api/youtube-upload', { action: 'forget' }]]);
  expect((await show({ ...base, grant: null, grant_stored: false })).button('저장된 권한 삭제')).toBeUndefined();
});

it('불확실 기록은 재조회만 제공하고, 비공개가 아니면 조치를 안내한다', async () => {
  const p = await show({ ...base, uploads: [row] }, () => Response.json({ ok: true, status: 'uncertain', code: 'NOT_PRIVATE', video_id: 'AbCdEfGhI_1', recorded: true }));
  await p.click('재조회');
  expect(p.posts).toEqual([['/api/youtube-upload', { action: 'recheck', upload_id: 'r1' }]]);
  expect(p.text()).toContain('Studio 에서 영상을 비공개로 바꾸십시오');
});

it.each<[string, () => Response, string]>([
  ['중복', () => Response.json({ ok: false, error: 'DUPLICATE' }, { status: 409 }), '다시 올리지 않았습니다'],
  ['다른 채널', () => Response.json({ ok: false, error: 'CHANNEL_NOT_APPROVED' }, { status: 409 }), '공식 채널 하나로 확인하지 못해'],
  ['서버 끊김', () => new Response('<html>', { status: 504 }), 'HTTP 504'],
  ['기록 실패', () => Response.json({ ok: true, status: 'uploaded_private', code: 'PRIVATE_VERIFIED', video_id: null, recorded: false }), '결과 기록에 실패'],
])('실패를 알리고 자동으로 다시 요청하지 않는다: %s', async (_n, reply, text) => {
  const p = await show(base, reply);
  await p.agree();
  await p.click('비공개로 업로드');
  expect(p.text()).toContain(text);
  expect(p.posts).toHaveLength(1);
});
