// Instagram·Facebook 릴스와 공개 확인: 전부 모의 응답, 실제 매체 호출 없음
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendClaimed, type CheckTarget, type Post } from '../netlify/lib/publishing/deliver';
import { metaAdapter, type MetaChannel } from '../netlify/lib/publishing/meta';
import { checkSent } from '../netlify/lib/publishing/send';
import type { Rpc } from '../netlify/lib/worker/engine';
import { canDeny } from '../src/modules/publishing/postView';
import type { PostDelivery } from '../src/services/publishService';

const IG = '17841400249890063', FB = '1421533938069657', TOKEN = 'virtual-meta-token', ID = '11111111-1111-4111-8111-111111111111';
const reel: Post = { delivery_id: 'D', kind: 'video', title: '내부 제목', body: '새해 릴스', media: [{ path: 'p/0.mp4', mime: 'video/mp4', size: 1, width: 1080, height: 1920, duration_ms: 20000, sha256: 'a' }] };
const err = (code: number, status = 400) => Response.json({ error: { code, message: TOKEN } }, { status });
const lost = (): Response => { throw new Error('timeout'); };
const video = (publish: string | null, over: Record<string, unknown> = {}, up = 'complete') => Response.json({ id: '900', from: { id: FB }, permalink_url: '/reel/900/', status: { video_status: up === 'complete' ? 'ready' : 'uploading', uploading_phase: { status: up }, processing_phase: { status: 'complete' }, publishing_phase: publish ? { status: 'complete', publish_status: publish } : { status: 'not_started' }, ...over } });

type Over = Record<string, () => Response>;
function world(over: Over = {}) {
  const posts: { path: string; body: Record<string, string>; auth: string | null; file: string | null }[] = [];
  let finished = false;
  const fetchFn = (async (u: string, i: RequestInit = {}) => {
    const url = new URL(u), h = new Headers(i.headers), body = Object.fromEntries(new URLSearchParams(String(i.body ?? '')));
    const path = url.host === 'rupload.facebook.com' ? url.host + url.pathname : url.pathname.replace(/^\/v[\d.]+/, '');
    expect(url.href + JSON.stringify(body)).not.toContain(TOKEN);
    const key = `${i.method ?? 'GET'} ${path}${body.upload_phase ? ` ${body.upload_phase}` : ''}`;
    if (i.method === 'POST') posts.push({ path: key.slice(5), body, auth: h.get('authorization'), file: h.get('file_url') });
    if (body.upload_phase === 'finish') finished = true;
    if (over[key]) return over[key]();
    switch (key) {
      case 'GET /me': return Response.json({ id: FB, name: '페이지' });
      case 'GET /me/assigned_instagram_accounts': return Response.json({ data: [{ id: IG, username: 'white2dental' }] });
      case `GET /${IG}/content_publishing_limit`: return Response.json({ data: [{ quota_usage: 0, config: { quota_total: 50 } }] });
      case `POST /${FB}/video_reels start`: return Response.json({ video_id: '900', upload_url: 'https://evil.test/x' });
      case 'POST rupload.facebook.com/video-upload/v27.0/900': case `POST /${FB}/video_reels finish`: return Response.json({ success: true });
      case 'GET /900': return video(finished ? 'published' : null);
      case `POST /${IG}/media`: return Response.json({ id: '77' });
      case `POST /${IG}/media_publish`: return Response.json({ id: '78' });
      case 'GET /77': return Response.json({ id: '77', status_code: 'FINISHED' });
      case 'GET /78': return Response.json({ id: '78', username: 'white2dental', permalink: 'https://instagram.test/reel/78' });
    }
    throw new Error(`unexpected ${key}`);
  }) as typeof fetch;
  return { fetchFn, posts };
}
async function send(channel: MetaChannel, over: Over = {}) {
  const w = world(over), calls: [string, Record<string, unknown>][] = [];
  let waited = 0;
  const rpc = { call: async (fn: string, a: Record<string, unknown>) => { calls.push([fn, a]); return 'published'; } } as unknown as Rpc;
  const out = await sendClaimed({ rpc, url: async (x) => `https://s.test/${x}?token=t` }, metaAdapter(channel, { fetchFn: w.fetchFn, pause: async (ms) => { waited += ms; } }), reel);
  expect(JSON.stringify([out, calls])).not.toMatch(/virtual-meta|s\.test/);
  return { out, calls, waited, ...w, args: (fn: string) => calls.find(([f]) => f === fn)?.[1] };
}
beforeEach(() => { for (const k of ['META_UNIFIED_ACCESS_TOKEN', 'FACEBOOK_PAGE_ACCESS_TOKEN', 'THREADS_ACCESS_TOKEN']) vi.stubEnv(k, TOKEN); vi.stubEnv('SUPABASE_URL', 'https://db.test'); vi.stubEnv('SUPABASE_ANON_KEY', 'anon'); });
afterEach(() => { vi.unstubAllEnvs(); });

it('인스타그램 릴스: 컨테이너 → 번호 기록 → 공개 1회 → 공식 계정 재조회', async () => {
  const r = await send('instagram');
  expect(r.posts.map((x) => [x.path, x.body])).toEqual([
    [`/${IG}/media`, { media_type: 'REELS', video_url: 'https://s.test/p/0.mp4?token=t', share_to_feed: 'true', caption: '새해 릴스' }], [`/${IG}/media_publish`, { creation_id: '77' }]]);
  expect(r.args('svc_publish_sending')).toEqual({ p_delivery_id: 'D', p_ref: '77' });
  expect(r.args('svc_publish_checked')).toEqual({ p_delivery_id: 'D', p_state: 'public', p_published: true, p_external_id: '78', p_permalink: 'https://instagram.test/reel/78' });
  expect(r.out).toEqual({ status: 'published', permalink: 'https://instagram.test/reel/78', error: null });
  // 재조회가 안 되거나 다른 계정이면 게시 기록은 그대로 두고 공개 확인만 하지 않는다
  for (const f of [() => err(2, 500), () => Response.json({ id: '78', username: 'other', permalink: 'https://x.test' })]) {
    const u = await send('instagram', { 'GET /78': f });
    expect([u.out.status, u.args('svc_publish_checked')!.p_state]).toEqual(['published', 'unknown']);
  }
});

it('인스타그램 릴스: 공개 요청 뒤에는 실패·만료가 확인될 때만 거부로 본다', async () => {
  const pub = `POST /${IG}/media_publish`;
  // 공개 요청 뒤 상태를 읽을 때마다 reads 를 차례로 돌려준다(마지막 값 반복)
  const go = async (answer: () => Response, ...reads: (string | { id?: string; s: string })[]) => {
    let after = false, n = 0;
    const r = await send('instagram', { [pub]: () => { after = true; return answer(); }, 'GET /77': () => {
      const x = after ? reads[Math.min(n++, reads.length - 1)] : 'FINISHED';
      return Response.json(typeof x === 'string' ? { id: '77', status_code: x } : { id: x.id, status_code: x.s });
    } });
    expect(r.posts.filter((x) => x.path.endsWith('media_publish'))).toHaveLength(1);
    return r.out;
  };
  const no = () => err(10, 403);
  for (const s of ['FINISHED', 'IN_PROGRESS']) {
    expect(await go(no, s)).toEqual({ status: 'uncertain', permalink: null, error: 'PERMISSION_DENIED' });
    expect(await go(no, s, s, 'PUBLISHED')).toMatchObject({ status: 'published' });
  }
  for (const s of ['ERROR', 'EXPIRED']) expect(await go(no, s)).toMatchObject({ status: 'rejected', error: 'PERMISSION_DENIED' });
  expect(await go(lost, 'ERROR')).toMatchObject({ status: 'uncertain', error: 'NO_ANSWER' });
  // 다른 컨테이너의 응답이나 번호 없는 응답은 어느 쪽 근거로도 쓰지 않는다
  for (const id of ['99', undefined]) for (const s of ['ERROR', 'PUBLISHED']) expect(await go(no, { id, s })).toMatchObject({ status: 'uncertain' });
});

it('페이스북 릴스: 시작 → 파일 전달 → 공개 1회 → 게시 완료까지 상태만 읽는다', async () => {
  const r = await send('facebook');
  expect(r.posts).toEqual([
    { path: `/${FB}/video_reels start`, body: { upload_phase: 'start' }, auth: `Bearer ${TOKEN}`, file: null },
    { path: 'rupload.facebook.com/video-upload/v27.0/900', body: {}, auth: `OAuth ${TOKEN}`, file: 'https://s.test/p/0.mp4?token=t' },
    { path: `/${FB}/video_reels finish`, body: { video_id: '900', upload_phase: 'finish', video_state: 'PUBLISHED', description: '새해 릴스' }, auth: `Bearer ${TOKEN}`, file: null }]);
  expect(r.args('svc_publish_sending')).toEqual({ p_delivery_id: 'D', p_ref: '900' });
  expect(r.args('svc_publish_checked')).toMatchObject({ p_state: 'public', p_external_id: '900' });
  expect(r.out).toEqual({ status: 'published', permalink: 'https://www.facebook.com/reel/900/', error: null });
});

it('페이스북 릴스: 준비 실패는 안 보냄, 공개 요청 뒤에는 영상 상태로만 판단하고 다시 요청하지 않는다', async () => {
  const up = 'POST rupload.facebook.com/video-upload/v27.0/900', fin = `POST /${FB}/video_reels finish`;
  for (const [over, error] of [[{ [up]: () => err(200, 403) }, 'PERMISSION_DENIED'], [{ [up]: () => Response.json({ success: false }) }, 'MEDIA_FETCH_FAILED'], [{ [up]: lost }, 'NO_ANSWER'],
    [{ 'GET /900': () => video(null, { video_status: 'error' }) }, 'MEDIA_REJECTED'], [{ 'GET /900': () => video(null, {}, 'in_progress') }, 'PROCESSING_TIMEOUT']] as [Over, string][]) {
    const r = await send('facebook', over);
    expect(r.out).toEqual({ status: 'not_sent', permalink: null, error });
    expect(r.posts.some((x) => x.path.endsWith('finish'))).toBe(false);
  }
  const after = async (f: () => Response, then: () => Response) => {
    let done = false;
    const r = await send('facebook', { [fin]: () => { done = true; return f(); }, 'GET /900': () => (done ? then() : video(null)) });
    expect(r.posts.filter((x) => x.path.endsWith('finish'))).toHaveLength(1);
    return r;
  };
  const ok = () => Response.json({ success: true });
  const as = (o: Record<string, unknown>) => Response.json({ id: '900', from: { id: FB }, permalink_url: '/reel/900/', status: { video_status: 'ready', uploading_phase: { status: 'complete' }, publishing_phase: { status: 'complete', publish_status: 'published' } }, ...o });
  expect((await after(lost, () => video('published'))).out).toMatchObject({ status: 'published' });
  expect((await after(lost, () => video(null))).out).toMatchObject({ status: 'uncertain', error: 'NO_ANSWER' });
  // 아래는 모두 공개 요청 뒤의 응답이다. 게시됨이 확인되지 않으면 어떤 표시가 있어도 재전송이 풀리는 상태(rejected·not_sent)가 되지 않는다
  const inner = (o: Record<string, unknown>) => () => video(null, o);
  expect((await inner({ video_status: 'error' })().json()).status).toMatchObject({ video_status: 'error', publishing_phase: { status: 'not_started' } });
  const unsure: [() => Response, () => Response, string][] = [
    [() => err(200, 403), () => video(null), 'NO_ANSWER'], [lost, inner({ video_status: 'error' }), 'MEDIA_ERROR'], [ok, inner({ video_status: 'expired' }), 'MEDIA_ERROR'],
    [ok, inner({ processing_phase: { status: 'error' } }), 'MEDIA_ERROR'], [ok, inner({ uploading_phase: { status: 'error' } }), 'MEDIA_ERROR'], [ok, () => video('error'), 'MEDIA_ERROR'],
    [ok, () => video('published', { video_status: 'error' }), 'MEDIA_ERROR'], [ok, () => video('published', { processing_phase: { status: 'error' } }), 'MEDIA_ERROR'],
    [ok, () => as({ id: '901' }), 'STILL_PROCESSING'], [ok, () => as({ from: { id: '1' } }), 'STILL_PROCESSING'],
  ];
  for (const [answer, then, error] of unsure) expect((await after(answer, then)).out).toEqual({ status: 'uncertain', permalink: null, error });
  // 주인 정보가 없으면 올라간 사실만 기록하고 공개 확인은 하지 않는다
  const nameless = await after(ok, () => as({ from: undefined }));
  expect(nameless.out).toMatchObject({ status: 'published', permalink: null });
  expect(nameless.args('svc_publish_checked')!.p_state).toBe('unknown'); // 확인되지 않은 주소는 보여 주지 않는다
  // 일시 오류 뒤 정상 게시
  let n = 0;
  expect((await after(ok, () => (n++ < 2 ? video(null, { video_status: 'error' }) : video('published')))).out).toMatchObject({ status: 'published', error: null });
  expect((await after(() => err(200, 403), () => video('published'))).out).toMatchObject({ status: 'published' });
  // 거부라고 답했어도 공개 처리가 시작됐으면 거부로 보지 않는다
  expect((await after(() => err(200, 403), () => video(null, { publishing_phase: { status: 'in_progress' } }))).out).toMatchObject({ status: 'uncertain' });
  expect((await after(() => err(200, 403), lost)).out).toMatchObject({ status: 'uncertain' });
  // 초안·예약 상태는 공개가 아니다
  const slow = await after(ok, () => video('draft'));
  expect(slow.out).toMatchObject({ status: 'uncertain', error: 'STILL_PROCESSING' });
  expect(slow.waited).toBe(240_000);
});

const check = (channel: MetaChannel, t: Partial<CheckTarget>, over: Over) => {
  const w = world(over);
  return metaAdapter(channel, { fetchFn: w.fetchFn, pause: async () => {} }).check!({ kind: 'video', ref: '77', external_id: null, ...t }).then((r) => { expect(w.posts).toEqual([]); return r; });
};
it('재조회(인스타그램): 비슷한 게시물을 찾아 짐작하지 않는다. 실패·만료만 안 올라간 근거다', async () => {
  // 계정의 게시물 목록은 아예 읽지 않는다(읽으면 가짜 서버가 던진다). 같은 글·빈 글·목록 누락과 상관없이 번호를 지어내지 않는다
  const st = (s: string) => ({ 'GET /77': () => Response.json({ id: '77', status_code: s }) });
  expect(await check('instagram', {}, st('PUBLISHED'))).toEqual({ published: true, state: 'unknown', external_id: 'container:77' });
  expect(await check('instagram', { ref: null, external_id: 'container:77' }, st('PUBLISHED'))).toEqual({ published: true, state: 'unknown', external_id: 'container:77' });
  for (const id of ['99', undefined]) for (const s of ['ERROR', 'PUBLISHED']) expect(await check('instagram', {}, { 'GET /77': () => Response.json({ id, status_code: s }) })).toEqual({ published: false, state: 'unknown' });
  for (const s of ['FINISHED', 'IN_PROGRESS']) expect(await check('instagram', {}, st(s))).toEqual({ published: false, state: 'unknown' });
  for (const s of ['ERROR', 'EXPIRED']) expect(await check('instagram', {}, st(s))).toEqual({ published: false, state: 'not_public' });
  expect(await check('instagram', { ref: null }, {})).toEqual({ published: false, state: 'unknown' });
  expect(await check('instagram', { external_id: '78' }, { 'GET /78': () => err(100) })).toMatchObject({ published: true, state: 'not_public' });
});

it('재조회(페이스북): 우리 페이지의 공개 영상·게시물만 공개로 본다', async () => {
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => video('published') })).toMatchObject({ published: true, state: 'public', permalink: 'https://www.facebook.com/reel/900/' });
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => video(null) })).toEqual({ published: false, state: 'processing' });
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => video('error') })).toEqual({ published: false, state: 'unknown' });
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => video('published', { video_status: 'error' }) })).toEqual({ published: false, state: 'unknown' });
  // 상태는 맞지만 주인 조회가 다른 영상을 돌려주면 올라간 것으로 보지 않는다
  let q = 0;
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => (q++ ? Response.json({ id: '901', from: { id: FB }, permalink_url: '/reel/901/' }) : video('published')) })).toEqual({ published: false, state: 'unknown' });
  expect(await check('facebook', { ref: '901' }, { 'GET /901': () => video('published') })).toEqual({ published: false, state: 'unknown' });
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => Response.json({ id: '900', status: { video_status: 'ready', publishing_phase: { publish_status: 'published' } } }) })).toMatchObject({ published: true, state: 'unknown', external_id: '900', permalink: null });
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => err(100) })).toEqual({ published: false, state: 'unknown' });
  expect(await check('facebook', { ref: '900' }, { 'GET /900': () => Response.json({ id: '900', from: { id: '1' }, status: { video_status: 'ready', publishing_phase: { publish_status: 'published' } } }) })).toEqual({ published: false, state: 'unknown' });
  expect(await check('facebook', { kind: 'image', ref: null, external_id: `${FB}_9` }, { [`GET /${FB}_9`]: () => Response.json({ id: `${FB}_9`, is_published: true, permalink_url: 'https://f.test/9' }) })).toMatchObject({ state: 'public' });
  expect(await check('facebook', { kind: 'image', ref: null }, {})).toEqual({ published: false, state: 'unknown' });
});

it('다시 확인 요청: 관리자만, 대상이 있을 때만, 응답에 내부 값이 없다', async () => {
  const go = async (role: string, target: unknown = { channel: 'facebook', kind: 'video', ref: '900', external_id: null }, id: unknown = ID) => {
    const w = world({ 'GET /900': () => video('published') }), calls: string[] = [];
    const rpc = { call: async (fn: string) => { calls.push(fn); if (target instanceof Error) throw target; return fn.endsWith('target') ? target : 'published'; } } as unknown as Rpc;
    const fetchFn = ((u: string, i: RequestInit) => (u.includes('get_my_admin_profile') ? Promise.resolve(Response.json({ user_id: 'U', role, is_active: true })) : w.fetchFn(u, i))) as typeof fetch;
    const res = await checkSent(new Request('https://site.test/x', { method: 'POST', headers: { authorization: 'Bearer u' }, body: JSON.stringify({ delivery_id: id }) }), { rpc, fetchFn, pause: async () => {} });
    return { status: res.status, body: await res.json(), calls };
  };
  expect(await go('admin')).toEqual({ status: 200, body: { status: 'published', state: 'public', permalink: 'https://www.facebook.com/reel/900/' }, calls: ['svc_publish_check_target', 'svc_publish_checked'] });
  expect(await go('editor')).toMatchObject({ status: 403, calls: [] });
  expect(await go('admin', undefined, 'x')).toMatchObject({ status: 400, calls: [] });
  expect(await go('admin', new Error('nothing to check'))).toMatchObject({ status: 409 });
  expect(await go('admin', { channel: 'youtube' })).toMatchObject({ status: 409, body: { error: 'UNSUPPORTED' } });
});

it('화면: 다시 읽을 번호가 있으면 매체가 실패를 알려 준 뒤에만 "올라가지 않음"을 누를 수 있다', () => {
  const d = (o: Partial<PostDelivery>) => canDeny({ status: 'uncertain', tracked: true, error: 'STILL_PROCESSING', ...o } as PostDelivery);
  expect([d({}), d({ public_state: 'processing' }), d({ public_state: 'unknown' }), d({ error: 'NO_ANSWER', public_state: 'unknown' }), d({ public_state: 'not_public' }), d({ tracked: false })]).toEqual([false, false, false, false, true, true]);
});
