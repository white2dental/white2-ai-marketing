// Instagram·Facebook·Threads 이미지 올리기: 전부 모의 응답, 실제 매체 호출 없음
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendClaimed, type Post } from '../netlify/lib/publishing/deliver';
import { metaAdapter, type MetaChannel } from '../netlify/lib/publishing/meta';
import { runSend, SEND_SIGNATURE_HEADER, sendApproved, startSend } from '../netlify/lib/publishing/send';
import type { Rpc } from '../netlify/lib/worker/engine';
import { canSend, followUp, inProgress, unclear } from '../src/modules/publishing/postView';
import type { PublishPost } from '../src/services/publishService';

const IG = '17841400249890063', FB = '1421533938069657', TOKEN = 'virtual-meta-token', SECRET = 's'.repeat(40);
const ID = '11111111-1111-4111-8111-111111111111';
const err = (code: number, status = 400, extra = {}) => Response.json({ error: { code, message: TOKEN }, ...extra }, { status });
const media = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `p/${i}.jpg`, mime: 'image/jpeg' as const, size: 1, width: 1080, height: 1350, duration_ms: null, sha256: 'a' }));
const post = (n = 1, over: Partial<Post> = {}): Post => ({ delivery_id: 'D', kind: 'image', title: 't', body: '새해 인사', media: media(n), ...over });

/** 가짜 Meta. over 는 "METHOD 경로" → 응답. 기록은 보낸 순서대로 */
function meta(over: Record<string, () => Response | Promise<Response>> = {}) {
  let n = 100;
  const posts: [string, Record<string, string>][] = [], hosts = new Set<string>();
  const base: Record<string, () => unknown> = {
    'GET /me/assigned_instagram_accounts': () => ({ data: [{ id: IG, username: 'white2dental' }] }),
    [`GET /${IG}/content_publishing_limit`]: () => ({ data: [{ quota_usage: 0, config: { quota_total: 50 } }] }),
    'GET /17/threads_publishing_limit': () => ({ data: [{ quota_usage: 0, config: { quota_total: 250 } }] }),
    [`POST /${FB}/feed`]: () => ({ id: `${FB}_9` }),
  };
  const fetchFn = (async (u: string, i: RequestInit = {}) => {
    const url = new URL(u), key = `${i.method ?? 'GET'} ${url.pathname.replace(/^\/v[\d.]+/, '')}`;
    expect(new Headers(i.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(url.href).not.toContain(TOKEN);
    hosts.add(url.host);
    if (i.method === 'POST') posts.push([key.slice(5), Object.fromEntries(new URLSearchParams(String(i.body)))]);
    if (over[key]) return over[key]();
    if (key === 'GET /me') return Response.json(url.host === 'graph.threads.net' ? { id: '17', username: 'white2dental' } : { id: FB, name: '페이지' });
    if (base[key]) return Response.json(base[key]());
    if (i.method === 'POST') return Response.json({ id: String(n++) });
    return Response.json({ id: url.pathname.split('/').pop(), status_code: 'FINISHED', status: 'FINISHED', permalink: 'https://m.test/p', permalink_url: 'https://m.test/f' });
  }) as typeof fetch;
  return { fetchFn, posts, hosts };
}
async function send(channel: MetaChannel, p: Post, over = {}) {
  const m = meta(over), done: Record<string, unknown>[] = [], waited: number[] = [];
  const rpc = { call: async (fn: string, a: Record<string, unknown>) => { if (fn === 'svc_publish_finish') done.push(a); return null; } } as unknown as Rpc;
  const out = await sendClaimed({ rpc, url: async (x) => `https://s.test/${x}?token=t` }, metaAdapter(channel, { fetchFn: m.fetchFn, pause: async (ms) => { waited.push(ms); } }), p);
  expect(JSON.stringify([out, done])).not.toMatch(/virtual-meta|s\.test/);
  return { out, done, waited, ...m };
}
beforeEach(() => { for (const k of ['META_UNIFIED_ACCESS_TOKEN', 'FACEBOOK_PAGE_ACCESS_TOKEN', 'THREADS_ACCESS_TOKEN']) vi.stubEnv(k, TOKEN); vi.stubEnv('SUPABASE_URL', 'https://db.test'); vi.stubEnv('SUPABASE_ANON_KEY', 'anon'); });
afterEach(() => { vi.unstubAllEnvs(); });

it('인스타그램: 한 장은 바로, 여러 장은 낱장 → 묶음 → 공개 1회', async () => {
  const one = await send('instagram', post());
  expect(one.out).toEqual({ status: 'published', permalink: 'https://m.test/p', error: null });
  expect(one.posts).toEqual([[`/${IG}/media`, { image_url: 'https://s.test/p/0.jpg?token=t', caption: '새해 인사' }], [`/${IG}/media_publish`, { creation_id: '100' }]]);
  const two = await send('instagram', post(2));
  expect(two.posts).toEqual([
    [`/${IG}/media`, { image_url: 'https://s.test/p/0.jpg?token=t', is_carousel_item: 'true' }], [`/${IG}/media`, { image_url: 'https://s.test/p/1.jpg?token=t', is_carousel_item: 'true' }],
    [`/${IG}/media`, { media_type: 'CAROUSEL', children: '100,101', caption: '새해 인사' }], [`/${IG}/media_publish`, { creation_id: '102' }]]);
  expect(two.done).toEqual([{ p_delivery_id: 'D', p_status: 'published', p_external_id: '103', p_permalink: 'https://m.test/p', p_error: null }]);
  expect([...two.hosts]).toEqual(['graph.facebook.com']);
});

it('스레드·페이스북: 각 매체 형식으로 보내고 글이 없으면 글 항목을 넣지 않는다', async () => {
  const t = await send('threads', post(2));
  expect(t.posts.map((x) => x[0])).toEqual(['/17/threads', '/17/threads', '/17/threads', '/17/threads_publish']);
  expect([t.posts[0][1], t.posts[2][1]]).toEqual([{ media_type: 'IMAGE', image_url: 'https://s.test/p/0.jpg?token=t', is_carousel_item: 'true' }, { media_type: 'CAROUSEL', children: '100,101', text: '새해 인사' }]);
  expect([...t.hosts]).toEqual(['graph.threads.net']);
  expect((await send('threads', post(1, { body: '' }))).posts[0][1]).toEqual({ media_type: 'IMAGE', image_url: 'https://s.test/p/0.jpg?token=t' });
  const f = await send('facebook', post(2));
  expect(f.posts).toEqual([
    [`/${FB}/photos`, { url: 'https://s.test/p/0.jpg?token=t', published: 'false' }], [`/${FB}/photos`, { url: 'https://s.test/p/1.jpg?token=t', published: 'false' }],
    [`/${FB}/feed`, { message: '새해 인사', 'attached_media[0]': '{"media_fbid":"100"}', 'attached_media[1]': '{"media_fbid":"101"}' }]]);
  expect(f.out).toEqual({ status: 'published', permalink: 'https://m.test/f', error: null });
});

it('권한·한도·계정이 맞지 않거나 준비에 실패하면 공개 요청을 하지 않는다', async () => {
  const no = async (c: MetaChannel, over: Record<string, () => Response>, code: string, p = post()) => {
    const r = await send(c, p, over);
    expect(r.out).toEqual({ status: 'not_sent', permalink: null, error: code });
    expect(r.posts.some(([k]) => /publish$|feed$/.test(k))).toBe(false);
    return r;
  };
  expect((await no('instagram', { [`GET /${IG}/content_publishing_limit`]: () => err(10) }, 'PERMISSION_DENIED')).posts).toEqual([]);
  await no('threads', { 'GET /17/threads_publishing_limit': () => Response.json({ data: [{ quota_usage: 250, config: { quota_total: 250 } }] }) }, 'QUOTA_REACHED');
  await no('facebook', { 'GET /me': () => Response.json({ id: '1', name: '다른 페이지' }) }, 'ACCOUNT_MISMATCH');
  await no('facebook', { [`POST /${FB}/photos`]: () => err(200, 403) }, 'PERMISSION_DENIED');
  await no('instagram', { [`POST /${IG}/media`]: () => err(9004) }, 'MEDIA_FETCH_FAILED');
  await no('instagram', { 'GET /100': () => Response.json({ status_code: 'ERROR' }) }, 'MEDIA_REJECTED');
  await no('threads', {}, 'UNSUPPORTED', post(1, { kind: 'video' }));
  await no('facebook', {}, 'UNSUPPORTED', post(2, { kind: 'video' }));
  const slow = await no('threads', { 'GET /100': () => Response.json({ status: 'IN_PROGRESS' }) }, 'PROCESSING_TIMEOUT');
  expect(slow.waited.reduce((a, b) => a + b, 0)).toBe(300_000);
});

it('공개 요청의 답이 없으면 다시 보내지 않고 상태만 읽어 판단한다', async () => {
  const pub = `POST /${IG}/media_publish`;
  const lost = () => { throw new Error('timeout'); };
  let reads = 0;
  const after = (s: string) => () => Response.json({ status_code: reads++ ? s : 'FINISHED' });
  const go = async (a: () => Response, s: string) => { reads = 0; const r = await send('instagram', post(), { [pub]: a, 'GET /100': after(s) }); expect(r.posts.filter(([k]) => k.endsWith('publish'))).toHaveLength(1); return r; };
  const ok = await go(lost, 'PUBLISHED');
  expect(ok.done[0]).toMatchObject({ p_status: 'published', p_external_id: 'container:100' });
  expect((await go(lost, 'FINISHED')).out).toMatchObject({ status: 'uncertain', error: 'NO_ANSWER' });
  // 거부 응답이어도 실제로 올라갔으면 올라간 것으로 본다
  expect((await go(() => err(4, 403), 'PUBLISHED')).out).toMatchObject({ status: 'published' });
  expect((await go(() => err(4, 403), 'FINISHED')).out).toMatchObject({ status: 'rejected', error: 'RATE_LIMITED' });
  expect((await go(() => err(2, 500), 'FINISHED')).out).toMatchObject({ status: 'uncertain' });
  const feed = (a: () => Response) => send('facebook', post(), { [`POST /${FB}/feed`]: a }).then((r) => r.out);
  expect(await feed(() => err(190, 401))).toMatchObject({ status: 'rejected', error: 'TOKEN_INVALID' });
  expect(await feed(() => err(100, 400, { id: '1' }))).toMatchObject({ status: 'uncertain' });
  expect(await feed(() => Response.json({ id: '999_1' }))).toMatchObject({ status: 'uncertain' });
  expect(await feed(lost)).toMatchObject({ status: 'uncertain' });
});

const start = async (o: { role?: string; claim?: unknown; run?: number; body?: unknown; ctx?: string | null; finish?: Error } = {}) => {
  const calls: string[] = [];
  let sent: Request | null = null;
  const rpc = { call: async (fn: string, a: Record<string, unknown>) => {
    calls.push(fn + (a.p_error ? `:${a.p_error}` : ''));
    if (fn === 'svc_publish_claim') { expect(a).toMatchObject({ p_confirm_id: ID, p_approved: true }); if (o.claim instanceof Error) throw o.claim; return o.claim ?? post(); }
    if (o.finish) throw o.finish;
    return null;
  } } as unknown as Rpc;
  const fetchFn = (async (u: string, i: RequestInit) => {
    if (u.includes('get_my_admin_profile')) return Response.json({ user_id: 'U', role: o.role ?? 'admin', is_active: true });
    sent = new Request(u, i);
    return new Response(null, { status: o.run ?? 202 });
  }) as typeof fetch;
  const req = new Request('https://site.test/api/publish-send', { method: 'POST', headers: { authorization: 'Bearer u' }, body: JSON.stringify(o.body ?? { post_id: ID, channel: 'facebook', confirm_id: ID, approved: true }) });
  const res = await startSend(req, { rpc, secret: SECRET, fetchFn, now: () => 1000, deployContext: o.ctx === undefined ? 'production' : o.ctx });
  return { status: res.status, body: await res.json(), calls, sent: sent as Request | null };
};

it('시작: 관리자·운영 배포·연결된 매체만, 올릴 수 없는 이유는 바로 알린다', async () => {
  expect(await start()).toMatchObject({ status: 202, calls: ['svc_publish_claim'] });
  for (const [o, status, error] of [
    [{ role: 'editor' }, 403, 'forbidden'], [{ ctx: 'deploy-preview' }, 409, 'NOT_PRODUCTION'], [{ ctx: null }, 409, 'NOT_PRODUCTION'], [{ body: { post_id: ID, channel: 'youtube' } }, 400, 'INVALID_INPUT'], [{ body: { post_id: ID, channel: 'facebook' } }, 409, 'CHANGED'], [{ body: { post_id: 'x', channel: 'facebook' } }, 400, 'INVALID_INPUT'],
  ] as const) expect(await start(o)).toMatchObject({ status, body: { error }, calls: [], sent: null });
  for (const [claim, error] of [[new Error('publishing is off'), 'SWITCH_OFF'], [new Error('not reviewed'), 'NOT_REVIEWED'], [new Error('review is off'), 'REVIEW_OFF'], [new Error('not fit: 글이 500자를 넘습니다'), 'NOT_READY'], [new Error('post is draft'), 'CHANGED'], [new Error('content changed after confirm'), 'CHANGED'], [new Error('content changed: channel not approved'), 'CHANGED'], [{ blocked: 'published' }, 'ALREADY_SENT']] as const) {
    expect(await start({ claim })).toMatchObject({ status: 409, body: { error }, sent: null });
  }
  vi.stubEnv('FACEBOOK_PAGE_ACCESS_TOKEN', '');
  expect(await start()).toMatchObject({ status: 503, calls: [] });
});

it('시작 요청이 실패하면 안 보낸 것으로 정리하고, 이미 진행 중이면 그대로 둔다', async () => {
  expect(await start({ run: 500 })).toMatchObject({ status: 502, body: { error: 'START_FAILED' }, calls: ['svc_publish_claim', 'svc_publish_finish:START_FAILED'] });
  expect(await start({ run: 500, finish: new Error('invalid delivery transition') })).toMatchObject({ status: 202 });
});

it('실행: 서명이 맞고 새 요청일 때만 보낸다', async () => {
  const { sent } = await start(), body = await sent!.text(), sig = sent!.headers.get(SEND_SIGNATURE_HEADER)!;
  const go = async (b: string, s: string, now = 1000) => {
    const m = meta(), rpc = { call: async () => null } as unknown as Rpc;
    const r = await runSend(new Request('https://site.test/x', { method: 'POST', headers: { [SEND_SIGNATURE_HEADER]: s }, body: b }), { send: { rpc, url: async (x) => x }, secret: SECRET, now, fetchFn: m.fetchFn, pause: async () => {} });
    return [r, m.posts.length];
  };
  expect(await go(body, sig)).toEqual(['facebook published', 2]);
  expect(await go(body.replace('새해', '헌해'), sig)).toEqual(['BAD_SIGNATURE', 0]);
  expect(await go(body, '')).toEqual(['BAD_SIGNATURE', 0]);
  expect(await go(body, sig, 400_000)).toEqual(['STALE', 0]);
});

it('화면: 올릴 수 있는 매체와 사람이 확인할 기록을 가린다', () => {
  const now = Date.parse('2027-01-01T01:00:00Z');
  const p = (status: string | null, at = '00:59', over = {}) => ({ kind: 'image', status: 'confirmed', issues: { common: [], channels: { facebook: [], youtube: [] } }, deliveries: status ? [{ id: 'D', channel: 'facebook', status, started_at: `2027-01-01T${at}:00Z` }] : [], ...over }) as unknown as PublishPost;
  expect([null, 'not_sent', 'rejected', 'preparing', 'sending', 'published', 'uncertain'].map((s) => canSend(p(s), 'facebook', now))).toEqual([true, true, true, false, false, false, false]);
  expect([canSend(p('preparing', '00:30'), 'facebook', now), canSend(p('sending', '00:30'), 'facebook', now)]).toEqual([true, false]);
  expect([canSend(p(null), 'youtube', now), canSend(p(null, '', { kind: 'video', issues: { common: [], channels: { threads: [] } } }), 'threads', now), canSend(p(null, '', { status: 'draft' }), 'facebook', now)]).toEqual([false, false, false]);
  expect([unclear(p('uncertain'), now).length, unclear(p('sending', '00:30'), now).length, unclear(p('sending'), now).length]).toEqual([1, 1, 0]);
  expect([inProgress(p('sending'), now), inProgress(p('sending', '00:30'), now)]).toEqual([true, false]);
});

it('검수 통과 뒤: 승인한 매체만 자동 전송용 선점으로 시작하고, 한 곳이 막혀도 나머지는 시작한다. 다시 시도하지 않는다', async () => {
  const go = async (channels: string[] | null, run = 202) => {
    const calls: unknown[] = [];
    let launched = 0;
    const rpc = { call: async (fn: string, a: Record<string, unknown>) => {
      if (fn === 'svc_publish_approved') return channels && { post_id: ID, confirm_id: 'C', user_id: 'U', channels };
      calls.push([fn, a.p_channel ?? a.p_status]);
      if (a.p_channel) expect(a).toMatchObject({ p_post_id: ID, p_user: 'U', p_confirm_id: 'C' });
      if (a.p_channel === 'instagram') throw new Error('not fit: 글이 깁니다');
      return fn === 'svc_publish_claim_automatic' ? post() : null;
    } } as unknown as Rpc;
    const fetchFn = (async () => { launched++; return new Response(null, { status: run }); }) as unknown as typeof fetch;
    return { out: await sendApproved('R', 'https://site.test/x', { rpc, secret: SECRET, fetchFn, now: () => 1000 }), calls, launched };
  };
  expect(await go(null)).toEqual({ out: 'not_approved', calls: [], launched: 0 });
  expect(await go(['facebook', 'instagram', 'tiktok'])).toEqual({ out: 'instagram not fit: 글이 깁니다, facebook started', calls: [['svc_publish_claim_automatic', 'instagram'], ['svc_publish_claim_automatic', 'facebook']], launched: 1 });
  expect(await go(['facebook'], 500)).toEqual({ out: 'facebook START_FAILED', calls: [['svc_publish_claim_automatic', 'facebook'], ['svc_publish_finish', 'not_sent']], launched: 1 });
  vi.stubEnv('FACEBOOK_PAGE_ACCESS_TOKEN', '');
  expect(await go(['facebook'])).toEqual({ out: 'facebook NOT_CONFIGURED', calls: [], launched: 0 });
});

it('통과 직후에는 승인한 매체의 새 기록이 보일 때까지 다시 읽는다. 예전에 안 올라간 기록은 새 기록이 아니다', () => {
  const now = Date.parse('2027-01-01T01:00:20Z'), r = { verdict: 'pass', current: true, at: '2027-01-01T01:00:00Z' };
  const p = (started: string | null) => ({ status: 'confirmed', approved_channels: ['facebook'], deliveries: started ? [{ channel: 'facebook', status: 'not_sent', started_at: started }] : [] }) as unknown as PublishPost;
  expect([followUp(p(null), r, now), followUp(p('2027-01-01T00:50:00Z'), r, now), followUp(p('2027-01-01T01:00:01Z'), r, now), followUp(p(null), r, now + 60_000), followUp(p(null), { ...r, verdict: 'fix' }, now)]).toEqual([true, true, false, false, false]);
});
