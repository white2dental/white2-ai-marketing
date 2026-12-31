import { readFileSync } from 'node:fs';
import { createElement as h, StrictMode } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthState } from '../src/auth/AuthContext';
import { ROLE_RANK } from '../src/lib/labels';
import { YouTubePanel } from '../src/modules/settings/YouTubePanel';
import { youtubeMessage, youtubeReturnCode } from '../src/modules/settings/youtubeResult';

const login = vi.hoisted(() => ({ token: 'now' as string | null }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ auth: { getSession: async () => ({ data: { session: login.token && { access_token: login.token } } }) } }) }));
const VERIFIED = 'CHANNEL_VERIFIED_NOT_CONNECTED';
const GOOGLE = 'https://accounts.google.com/o/oauth2/v2/auth?x=1';
const refreshProfile = vi.fn(async () => {});
const assign = vi.fn(), replaceState = vi.fn();
beforeEach(() => { login.token = 'now'; vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); assign.mockReset(); refreshProfile.mockClear(); replaceState.mockReset(); });

async function show(search: string, reply: () => Response = () => Response.json({}), role: 'editor' | 'admin' = 'admin') {
  const fetchFn = vi.fn(async () => reply());
  vi.stubGlobal('fetch', fetchFn);
  vi.stubGlobal('window', { location: { search, href: `https://x.example/settings${search}`, assign }, history: { state: null, replaceState } });
  const value = { profile: { role, role_rank: ROLE_RANK[role], is_active: true }, refreshProfile } as unknown as AuthState;
  const box: { r?: { root: { findAllByType: (t: string) => { props: { onClick: () => void } }[] }; toJSON: () => unknown } } = {};
  await act(async () => { box.r = create(h(StrictMode, null, h(AuthContext.Provider, { value }, h(YouTubePanel)))); });
  return { fetchFn, text: () => JSON.stringify(box.r!.toJSON()), click: () => act(async () => { box.r!.root.findAllByType('button')[0].props.onClick(); }) };
}

it('editor 에게는 보이지 않고 마무리 요청도 하지 않는다', async () => {
  const p = await show('?youtube_oauth=CONFIRM_REQUIRED', undefined, 'editor');
  expect(p.text()).toBe('null');
  expect(p.fetchFn).not.toHaveBeenCalled();
});

it('동의 후 돌아오면 현재 로그인 토큰으로 정확히 한 번 마무리하고, 성공해도 미연동으로 표시', async () => {
  const p = await show('?a=1&youtube_oauth=CONFIRM_REQUIRED', () => Response.json({ ok: true, result: VERIFIED }));
  expect(p.fetchFn.mock.calls as unknown).toEqual([['/api/youtube-oauth/callback', { method: 'POST', headers: { Authorization: 'Bearer now' } }]]);
  expect(String(replaceState.mock.calls[0][2])).toBe('https://x.example/settings?a=1');
  for (const s of ['이번 확인: 공식 채널', '미연동', '채널 확인 시작']) expect(p.text()).toContain(s);
});

it('서버가 로그인 세션을 거부하면 로그인 상태를 다시 확인한다', async () => {
  const p = await show('?youtube_oauth=CONFIRM_REQUIRED', () => Response.json({ ok: false, result: 'ADMIN_SESSION_INVALID' }, { status: 409 }));
  expect(refreshProfile).toHaveBeenCalledOnce();
  expect(p.text()).toContain('지금 로그인이 다릅니다');
});

it('주소의 성공 값·등록되지 않은 값은 무시하고, 실패 값은 안내만 한다', async () => {
  for (const c of [VERIFIED, '<script>', 'constructor']) {
    const p = await show(`?youtube_oauth=${c}`);
    expect(p.text()).not.toMatch(/이번 확인|script|role":"status/);
    expect(p.fetchFn).not.toHaveBeenCalled();
  }
  const p = await show('?youtube_oauth=CONSENT_DENIED');
  expect(p.text()).toContain('거부되었습니다');
  expect(p.fetchFn).not.toHaveBeenCalled();
});

it.each<[string, () => Response, string]>([
  ['채널 없음', () => Response.json({ ok: false, result: 'CHANNEL_EMPTY' }, { status: 409 }), '소유한 YouTube 채널이 조회되지 않았습니다'],
  ['복수 채널', () => Response.json({ ok: false, result: 'CHANNEL_MULTIPLE' }, { status: 409 }), '여러 채널을 반환'],
  ['추가 페이지', () => Response.json({ ok: false, result: 'CHANNEL_PAGINATED' }, { status: 409 }), '추가 채널 페이지'],
  ['형식 오류', () => Response.json({ ok: false, result: 'CHANNEL_RESPONSE_INVALID' }, { status: 409 }), '응답 형식이 올바르지 않아'],
  ['다른 채널', () => Response.json({ ok: false, result: 'CHANNEL_NOT_APPROVED' }, { status: 409 }), '공식 채널(@white_e)이 아닙니다'],
  ['모르는 코드', () => Response.json({ ok: false, result: 'NEW' }, { status: 409 }), '확인에 실패했습니다'],
  ['깨진 응답', () => new Response('<html>', { status: 502 }), 'HTTP 502'],
])('마무리 실패: %s', async (_n, reply, text) => {
  const p = await show('?youtube_oauth=CONFIRM_REQUIRED', reply);
  expect(p.text()).toContain(text);
  expect(p.text()).toContain('채널 확인 시작');
  expect(p.text()).not.toContain('이번 확인');
});

it('시작: Google 주소로만 이동하고, 미설정·로그아웃·다른 주소는 이동하지 않는다', async () => {
  const ok = await show('', () => Response.json({ ok: true, authorize_url: GOOGLE }));
  await ok.click();
  expect(assign.mock.calls).toEqual([[GOOGLE]]);
  assign.mockReset();
  for (const [body, text] of [[{ ok: false, error: 'NOT_CONFIGURED' }, '서버 설정이 없습니다'], [{ ok: true, authorize_url: 'https://evil.example/' }, '올바르지 않습니다']] as const) {
    const p = await show('', () => Response.json(body));
    await p.click();
    expect(p.text()).toContain(text);
  }
  login.token = null;
  const out = await show('');
  await out.click();
  expect(out.text()).toContain('로그인이 필요합니다');
  expect(out.fetchFn).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
});

it('서버의 모든 결과 코드에 안내 문구가 있다', () => {
  const type = /export type CallbackResult =([\s\S]*?);/.exec(readFileSync('netlify/lib/youtube/oauth.ts', 'utf8'))![1];
  const codes = [...type.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
  expect(codes.length).toBeGreaterThan(10);
  for (const c of codes) expect(youtubeMessage(c), c).toBeTruthy();
  expect(youtubeReturnCode(`?youtube_oauth=${VERIFIED}`)).toBeNull();
});
