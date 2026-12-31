// YouTube 공개 통계: 가상 키·모의 응답(실제 호출 없음)
import { readFileSync } from 'node:fs';
import { createElement as h } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import statsFn, { config } from '../netlify/functions/youtube-stats';
import { OFFICIAL_CHANNEL_ID } from '../netlify/lib/youtube/oauth';
import { YouTubeStatsPanel } from '../src/modules/publishing/YouTubeStatsPanel';
import { YOUTUBE_STATS_ERRORS } from '../src/services/youtubeStatsService';

vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }) }));
const SUPA = 'https://fake.supabase.test', KEY = 'fake-youtube-key', API = 'https://youtube.googleapis.com/youtube/v3/';
const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const V1 = 'aaaaaaaaaa1', V2 = 'aaaaaaaaaa2';
const video = (id: string, at: string, statistics: object, channelId = OFFICIAL_CHANNEL_ID) => ({ id, snippet: { title: `영상 ${id}`, publishedAt: at, channelId }, statistics, status: { privacyStatus: 'public' } });
const channel = (statistics: object, id = OFFICIAL_CHANNEL_ID) => ({ items: [{ id, snippet: { title: '화이트' }, statistics, contentDetails: { relatedPlaylists: { uploads: 'UUx' } } }] });

function world() {
  const w = {
    role: 'admin', calls: [] as { url: URL; init: RequestInit }[],
    channels: () => j(200, channel({ subscriberCount: '1230', viewCount: '45678', videoCount: '2', hiddenSubscriberCount: false })),
    playlistItems: () => j(200, { items: [{ contentDetails: { videoId: V1 } }, { contentDetails: { videoId: V2 } }] }),
    videos: () => j(200, { items: [video(V1, '2026-12-01T00:00:00Z', { viewCount: '10', likeCount: '0' }), video(V2, '2026-12-02T00:00:00Z', { viewCount: '20', likeCount: '3', commentCount: '1' })] }),
  };
  vi.stubGlobal('fetch', async (u: string, init: RequestInit = {}) => {
    if (u === `${SUPA}/rest/v1/rpc/get_my_admin_profile`) return j(200, { user_id: 'u1', role: w.role, is_active: true });
    if (!u.startsWith(API)) throw new Error(`예상하지 않은 호출: ${u}`);
    const url = new URL(u);
    w.calls.push({ url, init });
    return w[url.pathname.split('/').pop() as 'channels' | 'playlistItems' | 'videos']();
  });
  return w;
}
const call = async (auth: string | null = 'Bearer t', method = 'GET') => {
  const res = await statsFn(new Request('https://x.example/api/youtube-stats', { method, headers: auth ? { authorization: auth } : {} }));
  const text = await res.text();
  expect(text).not.toContain(KEY);
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
};
const warn = vi.fn();
beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', SUPA);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-fake');
  vi.stubEnv('YOUTUBE_DATA_API_KEY', KEY);
  vi.spyOn(console, 'warn').mockImplementation(warn);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); warn.mockReset(); });

it('공식 채널만 조회하고 키는 헤더로만 보낸다. 없는 숫자는 0 이 아니라 null, 최신 영상이 먼저', async () => {
  const w = world(), r = await call();
  expect(config).toMatchObject({ path: '/api/youtube-stats', method: 'GET' });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({
    ok: true, channel: { id: OFFICIAL_CHANNEL_ID, title: '화이트', subscribers: 1230, views: 45678, videos: 2 },
    recent: [{ id: V2, views: 20, likes: 3, comments: 1 }, { id: V1, views: 10, likes: 0, comments: null }],
  });
  expect(w.calls.map((c) => Object.fromEntries(c.url.searchParams))).toEqual([
    { part: 'snippet,statistics,contentDetails', id: OFFICIAL_CHANNEL_ID },
    { part: 'contentDetails', playlistId: 'UUx', maxResults: '10' },
    { part: 'snippet,statistics,status', id: `${V1},${V2}` },
  ]);
  for (const c of w.calls) {
    expect(c.url.href).not.toContain(KEY);
    expect(c.init).toMatchObject({ headers: { 'x-goog-api-key': KEY }, redirect: 'error' });
  }
});

it('구독자 숨김은 null, 영상 0개는 목록을 조회하지 않고, 다른 채널 영상은 뺀다', async () => {
  const w = world();
  w.channels = () => j(200, channel({ subscriberCount: '0', hiddenSubscriberCount: true, viewCount: '0', videoCount: '0' }));
  expect((await call()).body).toMatchObject({ channel: { subscribers: null, views: 0, videos: 0 }, recent: [] });
  expect(w.calls).toHaveLength(1);
  const o = world();
  o.videos = () => j(200, { items: [video(V1, '2026-12-01T00:00:00Z', {}, 'UCother'), video('zzzzzzzzzzz', '2026-12-01T00:00:00Z', {})] });
  expect((await call()).body.recent).toEqual([]);
});

it.each(['unlisted', 'private', 'unknown', undefined])('공개 상태가 아닌 영상 또는 상태 누락은 제외: %s', async (privacyStatus) => {
  const w = world();
  w.videos = () => j(200, { items: [video(V1, '2026-12-01T00:00:00Z', { viewCount: '10' }), { ...video(V2, '2026-12-02T00:00:00Z', { viewCount: '20' }), status: privacyStatus === undefined ? undefined : { privacyStatus } }] });
  const r = await call();
  expect(r.status).toBe(200);
  expect(r.body.recent).toMatchObject([{ id: V1, views: 10 }]);
  expect(JSON.stringify(r.body)).not.toContain(V2);
});

it.each<[string, string | null, string, string, string | undefined, number, string]>([
  ['토큰 없음', null, 'GET', 'admin', KEY, 401, 'unauthorized'],
  ['editor', 'Bearer t', 'GET', 'editor', KEY, 403, 'forbidden'],
  ['POST', 'Bearer t', 'POST', 'admin', KEY, 405, 'method_not_allowed'],
  ['키 없음', 'Bearer t', 'GET', 'owner', ' ', 503, 'NOT_CONFIGURED'],
])('거부: %s → YouTube 호출 0회', async (_n, auth, method, role, key, status, error) => {
  const w = world();
  w.role = role;
  vi.stubEnv('YOUTUBE_DATA_API_KEY', key);
  expect(await call(auth, method)).toEqual({ status, body: { ok: false, error } });
  expect(w.calls).toHaveLength(0);
});

const err = (reason: string, where: 'details' | 'errors' = 'details') => ({ error: { message: `원문 ${KEY}`, [where]: [{ reason }] } });
it.each<[string, () => Response, string]>([
  ['잘못된 키', () => j(400, err('API_KEY_INVALID')), 'KEY_INVALID'],
  ['API 꺼짐', () => j(403, err('accessNotConfigured', 'errors')), 'API_DISABLED'],
  ['키 제한', () => j(403, err('API_KEY_SERVICE_BLOCKED')), 'KEY_RESTRICTED'],
  ['한도 초과', () => j(403, err('quotaExceeded', 'errors')), 'QUOTA_EXCEEDED'],
  ['서버 오류', () => new Response('<html>', { status: 503 }), 'API_UNAVAILABLE'],
  ['기타 거부', () => j(400, {}), 'API_ERROR'],
  ['네트워크', () => { throw new TypeError(KEY); }, 'API_UNREACHABLE'],
  ['깨진 응답', () => new Response('x'), 'BAD_RESPONSE'],
  ['목록 없음', () => j(200, {}), 'BAD_RESPONSE'],
  ['채널 없음', () => j(200, { items: [] }), 'CHANNEL_NOT_FOUND'],
  ['다른 채널', () => j(200, channel({}, 'UCother')), 'CHANNEL_NOT_FOUND'],
])('YouTube 오류: %s', async (_n, reply, error) => {
  const w = world();
  w.channels = reply;
  expect(await call()).toEqual({ status: 502, body: { ok: false, error } });
  expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
  expect(w.calls).toHaveLength(1);
});

it('서버의 모든 오류 코드에 안내 문구가 있다', () => {
  const src = readFileSync('netlify/lib/youtube/stats.ts', 'utf8');
  const codes = [...src.matchAll(/(?:Fail\(|return |[?:] |error: )'([A-Z][A-Z_]+)'/g)].map((m) => m[1]);
  expect(new Set(codes).size).toBeGreaterThanOrEqual(10);
  for (const c of codes) expect(YOUTUBE_STATS_ERRORS[c], c).toBeTruthy();
});

it('화면: 누르기 전에는 호출하지 않고, 성공·실패를 구분해 표시', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const show = async (reply: Response) => {
    const f = vi.fn(async () => reply);
    vi.stubGlobal('fetch', f);
    const box: { r?: { root: { findByType: (t: string) => { props: { onClick: () => void } } }; toJSON: () => unknown } } = {};
    await act(async () => { box.r = create(h(YouTubeStatsPanel)); });
    expect(f).not.toHaveBeenCalled();
    await act(async () => { box.r!.root.findByType('button').props.onClick(); });
    return JSON.stringify(box.r!.toJSON());
  };
  const ok = await show(Response.json({ ok: true, fetched_at: '2026-12-28T00:00:00Z', channel: { id: 'c', title: '화이트', subscribers: null, views: 45678, videos: 1 },
    recent: [{ id: V1, title: '임플란트 안내', published_at: '2026-12-01T00:00:00Z', views: 10, likes: 0, comments: null }] }));
  for (const s of ['읽기 확인됨', '45,678', '비공개·미제공', '임플란트 안내', `watch?v=${V1}`]) expect(ok).toContain(s);
  const none = await show(Response.json({ ok: false, error: 'NOT_CONFIGURED' }, { status: 503 }));
  expect(none).toContain('미연동');
  expect(none).not.toContain('읽기 확인됨');
  const restricted = await show(Response.json({ ok: false, error: 'KEY_RESTRICTED' }, { status: 502 }));
  expect(restricted).toContain('YouTube Data API v3 전용 제한');
  expect(restricted).toContain('기존 보안 제한은 임의로 해제하지 마십시오');
  expect(restricted).not.toContain('읽기 확인됨');
});
