/* eslint-disable @typescript-eslint/no-explicit-any */
/** 업로드 준비: 실제 브라우저 화면 + 실제 DB 함수 + 실제 서버 확인 코드. 저장소와 매체만 흉내 낸다. 실제 매체 호출 없음 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { deliver } from '../../netlify/lib/publishing/deliver';
import { readMedia } from '../../netlify/lib/publishing/mediaInfo';
import { handleReviewRun, startReview } from '../../netlify/lib/publishing/mediaReview';
import { checkMedia } from '../../netlify/lib/publishing/mediaStore';
import { checkSent, runSend, sendApproved, startSend } from '../../netlify/lib/publishing/send';
import { GoogleProvider } from '../../netlify/lib/worker/providers';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const SB = 'http://127.0.0.1:9', U = '00000000-0000-0000-0000-0000000000d1', NOW = '2026-12-31T00:00:00Z';
// 운영 어댑터처럼 DB 오류를 원래 문장만으로 넘긴다
const plainRpc = { call: (fn: string, a: Record<string, unknown>) => pgRpc.call(fn, a).catch((e: Error) => { throw new Error(/ERROR: {2}(.*)/.exec(e.message)?.[1] ?? e.message); }) } as typeof pgRpc;
const lit = (v: unknown): string => (v == null ? 'null' : Array.isArray(v) ? `'{${v.join(',')}}'` : typeof v === 'object' ? `$s$${JSON.stringify(v)}$s$` : `$s$${v}$s$`);
const as = (s: string) => sql(`select set_config('request.jwt.claim.sub', '${U}', false); set role authenticated; ${s}`).split('\n').slice(1).join('\n');
const pw: any = e2eEnabled ? createRequire(import.meta.url)('playwright') : null;
const files = new Map<string, Buffer>();
/** 지금 확정한 내용이 파일 검수를 통과한 것으로 만든다. 실제 검수 흐름은 5)에서 시험한다 */
const pass = (id: string) => sql(`insert into public.media_reviews (post_id, snapshot_sha256, approved_at, files, agent_id, status, verdict, checks, evidence, requested_by, created_at)
  select p.id, p.snapshot_sha256, p.confirmed_at, '[]', a.id, 'done', 'pass', '[]', '{"scenes":[],"heard":"","tokens":{}}', p.created_by, now() - interval '5 minutes' from public.publish_posts p, public.ai_agents a where p.id = '${id}' and a.code = 'gemini-main';`);
const page = (headline: string) => ({ template: 'headline', texts: { headline, body: '본문' } });
const layout = { schema: 'w2.layout.v1', format: { ratio: '4:5', width: 1080, height: 1350 }, brand: { primary: '#6B4E1E', accent: '#8F6A24', ink: '#3A3732', paper: '#FBF6EA', name: '치과' }, pages: [page('첫 장'), page('둘째 장')] };
const png = (color: string, size: string) => execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `color=${color}:s=${size}`, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-']);

it.skipIf(!e2eEnabled)('단톡방 확정 → 업로드 준비 확정, 직접 담기 → 순서·빼기·고치기 → 확정 → 1회 전송 → 화면에서 올리기(가짜 매체)', async () => {
  sql(`insert into auth.users (id) values ('${U}'); insert into public.admin_users (user_id, email, role, is_active) values ('${U}', 'o', 'owner', true);`);
  const room = sql(`insert into public.ai_rooms (title, status, turn, is_live, created_by) values ('송년', 'idle', 4, true, '${U}') returning id;`);
  sql(`insert into public.ai_room_productions (room_id, round, status) values ('${room}', 1, 'started');`);
  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 }, logLevel: 'error' }), br = await pw.chromium.launch();
  await vite.listen();
  try {
    const cx = await br.newContext();
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: `e.${Buffer.from(JSON.stringify({ sub: U })).toString('base64url')}.s`, refresh_token: 'r', expires_at: 2e9, user: { id: U } }));
    const camp = { id: 'C', content_id: 'K', title: '송년 인사', channel: 'instagram_feed', stage: 'approved', status: 'ready', round: 1, auto_approve: true, blocked_reason: null, created_at: NOW, updated_at: NOW, tasks: {} };
    // 단톡방 쪽 자료는 고정값, 업로드 준비(publish_*)는 모두 실제 DB
    const fixed: Record<string, () => unknown> = {
      ai_rooms: () => [{ id: room, title: '송년', status: 'idle', round: 1, turn: 4, speaking: null, is_live: true, error_code: null, updated_at: NOW }],
      ai_room_messages: () => [{ round: 1, turn: 4, speaker: 'gpt', kind: 'conclusion', body: '두 장으로 만듭니다', is_mock: false, created_at: NOW }],
      ai_room_productions: () => [{ round: 1, status: 'started', campaign_id: 'C', error: null, edits: [], confirmed_at: sql(`select confirmed_at from public.ai_room_productions where room_id = '${room}';`) || null }],
      system_settings: () => [{ value: { enabled: true, ...JSON.parse(sql(`select value from public.system_settings where key = 'automation.switches';`)) } }], studio_campaigns: () => [{ post: { caption: '감사합니다', cta: '새해 복 많이 받으세요', hashtags: ['송년'] } }],
      studio_campaign_list: () => [camp], studio_get: () => ({ content: { current_version_id: 'V' }, versions: [{ id: 'V', body: layout }] }),
      room_confirm: () => (sql(`update public.ai_room_productions set confirmed_at = now() where room_id = '${room}';`), null),
    };
    let checks = true;
    await cx.route(`${SB}/**`, async (r: any) => {
      const rq = r.request(), pn = new URL(rq.url()).pathname, name = pn.split('/').pop()!, path = pn.split('/publish-media/')[1];
      if (pn === '/auth/v1/user') return r.fulfill({ json: { id: U } });
      if (fixed[name]) return r.fulfill({ json: fixed[name]() });
      if (pn.startsWith('/rest/v1/rpc/')) {
        const a = Object.entries(rq.postDataJSON() ?? {}).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
        try {
          return await r.fulfill({ contentType: 'application/json', body: as(`select coalesce(to_jsonb(public.${name}(${a})), 'null')::text;`).trim() || 'null' });
        } catch (e) {
          return r.fulfill({ status: 400, json: { message: /ERROR: {2}(.*)/.exec(String((e as Error).message))?.[1] ?? 'x' } });
        }
      }
      if (rq.method() === 'POST') {
        const f = (await new Response(rq.postDataBuffer(), { headers: rq.headers() }).formData()).get('') as File, b = Buffer.from(await f.arrayBuffer());
        as(`insert into storage.objects (bucket_id, name, metadata) values ('publish-media', '${path}', ${lit({ size: b.length, mimetype: f.type, eTag: `"${path}"` })});`);
        files.set(path, b);
        return r.fulfill({ json: {} });
      }
      if (rq.method() === 'DELETE') {
        for (const p of rq.postDataJSON().prefixes) { as(`delete from storage.objects where name = '${p}';`); files.delete(p); }
        return r.fulfill({ json: [] });
      }
      return r.fulfill({ body: files.get(path) });
    });
    await cx.route('**/api/publish-media-check', async (r: any) => {
      if (!checks) return r.fulfill({ status: 502, json: {} });
      const fetchFn = (async (u: string) => { const p = u.split('/publish-media/')[1]; return new Response(new Uint8Array(files.get(p)!), { headers: { etag: `"${p}"` } }); }) as never;
      const res = await checkMedia({ rpc: pgRpc, fetchFn, supabaseUrl: SB, serviceKey: 'test' }, r.request().postDataJSON().media_id, U);
      return r.fulfill({ status: res.ok ? 200 : 409, json: res });
    });
    const p = await cx.newPage(), base = vite.resolvedUrls!.local[0], button = (name: string | RegExp) => p.getByRole('button', { name, exact: typeof name === 'string' });
    const one = (q: string) => sql(`select ${q} from public.publish_posts where source_room_id = '${room}' and status <> 'cancelled';`);

    // 1) 단톡방에서 확정. 파일 확인 서버가 한 번 실패해도 확정은 남고, 버튼으로 이어서 마친다
    checks = false;
    await p.goto(`${base}collaboration/room?id=${room}`);
    await button('이대로 확정').click();
    await p.getByText(/확정했습니다. 다만 업로드 준비로 옮기지 못했습니다/).waitFor();
    expect(one('status')).toBe('draft');
    checks = true;
    await button('업로드 준비 열기').click();
    await p.getByRole('heading', { name: '송년 인사' }).waitFor();
    expect(one('status || body')).toBe('confirmed감사합니다\n\n새해 복 많이 받으세요\n\n#송년');
    expect(sql(`select string_agg(position || check_status || width || 'x' || height, ',' order by position) from public.publish_media;`)).toBe('1verified1080x1350,2verified1080x1350');
    expect([files.size, sql(`select count(*) from storage.objects where bucket_id = 'publish-media';`)]).toEqual([2, '2']);
    expect(await p.getByText('검수를 통과하면 올릴 수 있음').count()).toBe(3);
    expect(await button('선택한 매체에 올리기').count()).toBe(0); // 업로드 스위치가 꺼져 있다
    // 이미지는 너비 1440 이하 JPG 로 저장되고 실제 글자 카드가 그려져 있다
    const [c1, c2] = [...files.values()];
    for (const b of [c1, c2]) expect(readMedia(b, 'image/jpeg')).toEqual({ width: 1080, height: 1350 });
    expect(c1.equals(c2)).toBe(false);
    if (process.env.W2_SHOT) writeFileSync(`${process.env.W2_SHOT}-c.jpg`, c1);

    // 2) 다른 곳에서 만든 이미지를 직접 담는다
    await p.locator('input[type=file]').first().setInputFiles([{ name: 'a.png', mimeType: 'image/png', buffer: png('red', '2000x2500') }, { name: 'b.png', mimeType: 'image/png', buffer: png('blue', '800x800') }]);
    await p.getByLabel(/^제목/).fill('직접 담기');
    await p.getByLabel(/^게시글/).fill('문의 010-1234-5678');
    await button('업로드 준비에 담기').click();
    await p.getByText(/휴대폰 번호·주민등록번호/).waitFor();
    await p.getByLabel(/^게시글/).fill('새해 인사');
    await button('업로드 준비에 담기').click();
    const mine = p.locator('section', { has: p.getByRole('heading', { name: '직접 담기' }) });
    await mine.getByRole('checkbox').waitFor();
    const sizes = () => sql(`select string_agg(m.width || 'x' || m.height, ',' order by m.position) from public.publish_media m join public.publish_posts p on p.id = m.post_id where p.title = '직접 담기';`);
    expect(sizes()).toBe('1440x1800,800x800');
    await mine.getByRole('button', { name: '2번째를 앞으로' }).click();
    await expect.poll(sizes).toBe('800x800,1440x1800');
    // 목록이 새로 올 때까지는 잠겨 있다(옛 순서를 보고 누르면 다른 파일이 빠진다). Playwright 는 처음 찾은 버튼을 붙잡으므로 풀린 뒤 다시 찾는다
    expect(await mine.getByRole('button', { name: '1번째 빼기' }).isEnabled()).toBe(false);
    await expect.poll(() => mine.getByRole('button', { name: '1번째 빼기' }).isEnabled()).toBe(true);
    await mine.getByRole('button', { name: '1번째 빼기' }).click();
    await expect.poll(sizes).toBe('1440x1800');
    await expect.poll(() => files.size).toBe(3);
    await mine.getByRole('button', { name: '글 고치기' }).click();
    await mine.getByLabel(/^게시글/).fill('고친 글');
    await mine.getByRole('button', { name: '글 저장' }).click();
    await mine.getByRole('checkbox').check();
    if (process.env.W2_SHOT) { await p.screenshot({ path: `${process.env.W2_SHOT}-d.png`, fullPage: true }); await p.setViewportSize({ width: 390, height: 844 }); await p.screenshot({ path: `${process.env.W2_SHOT}-m.png`, fullPage: true }); }
    expect(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await mine.getByRole('button', { name: '이대로 확정' }).click();
    await mine.getByText('확정됨').waitFor();

    // 3) 전송 절차(가짜 매체): 동시에 눌러도 한 번만 나가고, 다시 보낼 수 없다
    const id = one('id');
    let sent = 0;
    const fake = { channel: 'facebook' as const, prepare: async (x: { media: { path: string }[] }, url: (s: string) => Promise<string>) => url(x.media[0].path), publish: async () => ({ external_id: `F${++sent}`, permalink: 'https://facebook.test/1' }) };
    const go = () => deliver({ rpc: pgRpc, url: async (s) => s }, fake, id, U);
    await expect(go()).rejects.toThrow(/publishing is off/);
    sql(`update public.system_settings set value = value || '{"publishing":true}' where key = 'automation.switches';`);
    await expect(go()).rejects.toThrow(/not reviewed/);
    pass(id);
    const both = await Promise.all([go(), go(), go()]);
    expect(both.map((x) => x.status).sort()).toEqual(['blocked', 'blocked', 'published']);
    expect(await go()).toEqual({ status: 'blocked', by: 'published' });
    expect(sent).toBe(1);

    // 4) 화면에서 올리기: 실제 시작·서명·실행 코드 + 실제 DB, Meta 만 가짜. 스레드는 권한 없음, 인스타그램은 공개 요청의 답이 없음
    Object.assign(process.env, { META_UNIFIED_ACCESS_TOKEN: 'fake', FACEBOOK_PAGE_ACCESS_TOKEN: 'fake', THREADS_ACCESS_TOKEN: 'fake', SUPABASE_URL: SB, SUPABASE_ANON_KEY: 'test-anon' });
    const IG = '17841400249890063', FB = '1421533938069657', publicPosts: string[] = [];
    const metaFetch = (async (u: string, i: RequestInit = {}) => {
      const { host, pathname } = new URL(u), path = pathname.replace(/^\/v[\d.]+/, ''), th = host === 'graph.threads.net';
      if (i.method === 'POST' && /feed$|publish$/.test(path)) publicPosts.push(path);
      if (path.endsWith('media_publish')) throw new Error('timeout');
      if (path === '/me') return Response.json(th ? { id: '17', username: 'white2dental' } : { id: FB, name: '페이지' });
      if (path.endsWith('assigned_instagram_accounts')) return Response.json({ data: [{ id: IG, username: 'white2dental' }] });
      if (path.endsWith('threads_publishing_limit')) return Response.json({ error: { code: 10 } }, { status: 403 });
      if (path.endsWith('content_publishing_limit')) return Response.json({ data: [{ quota_usage: 0, config: { quota_total: 50 } }] });
      if (i.method === 'POST') return Response.json({ id: path.endsWith('feed') ? `${FB}_7` : '55' });
      return Response.json({ status_code: container, permalink_url: 'https://facebook.test/7' });
    }) as typeof fetch;
    const admin = (async () => Response.json({ user_id: U, role: 'owner', is_active: true })) as typeof fetch;
    let reader = metaFetch, container = 'FINISHED';
    await cx.route('**/api/publish-recheck', async (r: any) => {
      const fetchFn = ((u: string, i: RequestInit) => (u.includes('get_my_admin_profile') ? admin(u) : reader(u, i))) as typeof fetch;
      const res = await checkSent(new Request('https://site.test/api/publish-recheck', { method: 'POST', headers: { authorization: 'Bearer u' }, body: r.request().postData() }), { rpc: pgRpc, fetchFn, pause: async () => {} });
      return r.fulfill({ status: res.status, json: await res.json() });
    });
    const running: Promise<string>[] = [], secret = 's'.repeat(40);
    await cx.route('**/api/publish-send', async (r: any) => {
      const fetchFn = (async (u: string, i: RequestInit) => {
        if (u.includes('get_my_admin_profile')) return Response.json({ user_id: U, role: 'owner', is_active: true });
        running.push(runSend(new Request(u, i), { send: { rpc: pgRpc, url: async (x) => `https://s.test/${x}` }, secret, now: Date.now(), fetchFn: metaFetch, pause: async () => {} }));
        return new Response(null, { status: 202 });
      }) as typeof fetch;
      const q = r.request(), res = await startSend(new Request('https://site.test/api/publish-send', { method: 'POST', headers: { authorization: 'Bearer u' }, body: q.postData() }), { rpc: plainRpc, secret, fetchFn, now: Date.now, deployContext: 'production' });
      return r.fulfill({ status: res.status, json: await res.json() });
    });
    p.on('dialog', (d: any) => void d.accept());
    await p.setViewportSize({ width: 1280, height: 900 });
    await p.reload();
    // 직접 담은 것은 아직 검수하지 않아 올리기 버튼이 없고, 직접 요청해도 거부된다
    await mine.getByText('실제 파일 검수를 통과하면 올릴 수 있습니다.').waitFor();
    expect(await mine.getByRole('button', { name: '선택한 매체에 올리기' }).count()).toBe(0);
    const mineId = sql(`select id from public.publish_posts where title = '직접 담기';`), confirmId = sql(`select confirm_id from public.publish_posts where id = '${mineId}';`);
    expect(await p.evaluate(async (b: string) => (await (await fetch('/api/publish-send', { method: 'POST', body: b })).json()).error, JSON.stringify({ post_id: mineId, channel: 'facebook', confirm_id: confirmId }))).toBe('NOT_REVIEWED');
    pass(mineId);
    await p.reload();
    await mine.getByRole('button', { name: '선택한 매체에 올리기' }).waitFor();
    if (process.env.W2_SHOT) await mine.screenshot({ path: `${process.env.W2_SHOT}-s1.png` });
    await mine.getByRole('button', { name: '선택한 매체에 올리기' }).click();
    await mine.getByRole('link', { name: '게시물 보기' }).waitFor({ timeout: 15_000 });
    await mine.getByText(/인스타그램에 올라갔는지 확실하지 않습니다/).waitFor({ timeout: 15_000 });
    await mine.getByText(/지난번에는 올라가지 않았습니다: 권한이 없어/).waitFor();
    expect((await Promise.all(running)).sort()).toEqual(['facebook published', 'instagram uncertain NO_ANSWER', 'threads not_sent PERMISSION_DENIED']);
    expect(publicPosts.sort()).toEqual([`/${IG}/media_publish`, `/${FB}/feed`].sort());
    expect(await mine.getByRole('button', { name: '확정 풀고 고치기' }).count()).toBe(0);
    if (process.env.W2_SHOT) await mine.screenshot({ path: `${process.env.W2_SHOT}-s2.png` });
    // 올라간 페이스북과 불확실한 인스타그램은 고를 수 없고, 직접 확인한 뒤에만 다시 고를 수 있다
    expect(await mine.getByRole('checkbox').count()).toBe(1);
    // 매체가 실패를 알려 주기 전에는 '올라가지 않음'을 누를 수 없다
    const deny = mine.getByRole('button', { name: '올라가지 않음' }), again = () => mine.locator('.alert').getByRole('button', { name: '매체에서 다시 확인' }).click();
    expect(await deny.count()).toBe(0);
    await again();
    await mine.getByText(/NO_ANSWER.*공개 상태를 확인하지 못했습니다/).waitFor();
    expect(await deny.count()).toBe(0);
    container = 'ERROR';
    await again();
    await deny.click();
    await expect.poll(() => mine.getByRole('checkbox').count()).toBe(2);
    await p.setViewportSize({ width: 390, height: 844 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

    // 5) 영상: 확정하면서 매체를 고르면 실제 파일을 검수하고, 통과하면 서버가 릴스로 올린다. 고칠 점이 나오면 올리지 않는다. 인스타그램은 답이 없어 불확실 → 공식 계정에서 다시 읽어 정리. 공개 요청은 매체마다 1회
    const mp4 = join(mkdtempSync(join(tmpdir(), 'w2reel-')), 'r.mp4');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=green:s=1080x1920:d=4:r=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', mp4]);
    const pub: string[] = [];
    let live = false, dialogs = 0;
    p.on('dialog', () => { dialogs++; });
    const reels = (async (u: string, i: RequestInit = {}) => {
      const { host, pathname } = new URL(u), path = pathname.replace(/^\/v[\d.]+/, ''), b = Object.fromEntries(new URLSearchParams(String(i.body ?? '')));
      if (host === 'rupload.facebook.com') return Response.json({ success: true });
      if (path === '/me') return Response.json({ id: FB, name: '페이지' });
      if (path.endsWith('assigned_instagram_accounts')) return Response.json({ data: [{ id: IG, username: 'white2dental' }] });
      if (path.endsWith('content_publishing_limit')) return Response.json({ data: [{ quota_usage: 0, config: { quota_total: 50 } }] });
      if (b.upload_phase === 'start') return Response.json({ video_id: '900' });
      if (b.upload_phase === 'finish') { pub.push('facebook'); return Response.json({ success: true }); }
      if (path.endsWith('media_publish')) { pub.push('instagram'); throw new Error('timeout'); }
      if (path === '/900') return Response.json({ id: '900', from: { id: FB }, permalink_url: '/reel/900/', status: { video_status: 'ready', uploading_phase: { status: 'complete' }, publishing_phase: pub.includes('facebook') ? { status: 'complete', publish_status: 'published' } : { status: 'not_started' } } });
      if (path === `/${IG}/media` && i.method === 'POST') { expect(b).toMatchObject({ media_type: 'REELS', caption: expect.stringMatching(/^새해 릴스 [나2]$/) }); return Response.json({ id: '77' }); }
      if (path === '/77') { if (pub.includes('instagram') && !live) throw new Error('timeout'); return Response.json({ id: '77', status_code: live ? 'PUBLISHED' : 'FINISHED' }); }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;
    await cx.unroute('**/api/publish-send');
    reader = reels;
    const runs: Promise<string>[] = [];
    let onSend = () => {};
    await cx.route('**/api/publish-send', async (r: any) => {
      const fetchFn = (async (u: string, i: RequestInit) => {
        if (u.includes('get_my_admin_profile')) return admin(u);
        onSend();
        runs.push(runSend(new Request(u, i), { send: { rpc: pgRpc, url: async (x) => `https://s.test/${x}` }, secret, now: Date.now(), fetchFn: reels, pause: async () => {} }));
        return new Response(null, { status: 202 });
      }) as typeof fetch;
      const res = await startSend(new Request('https://site.test/api/publish-send', { method: 'POST', headers: { authorization: 'Bearer u' }, body: r.request().postData() }), { rpc: plainRpc, secret, fetchFn, now: Date.now, deployContext: 'production' });
      return r.fulfill({ status: res.status, json: await res.json() });
    });
    sql(`update public.system_settings set value = value || '{"quality_review":true}' where key = 'automation.switches';
      update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
      update public.system_settings set value = '{"usd_krw_rate":1500,"daily_krw":3000,"per_task_krw":500,"per_call_max_krw":220}' where key = 'budget.limits';
      update public.system_settings set value = '{"total":10000,"by_platform":{"google":10000}}' where key = 'budget.monthly_krw';`);
    // 가짜 Gemini(첫 답은 고칠 점 있음) + 실제 검수·이어서 올리기 코드
    let reviews = 0, onGemini = () => {}, onLaunch = () => {}, onCached = () => {};
    const review = (on: boolean) => sql(`update public.system_settings set value = value || '{"quality_review":${on}}' where key = 'automation.switches';`);
    const gemini = (async () => {
      onGemini();
      const bad = ++reviews === 1;
      const checks = ['picture', 'text', 'sound', 'match', 'patient', 'medical_ad'].map((key) => ({ key, result: key === 'text' && bad ? 'problem' : key === 'sound' ? 'none' : 'ok', at: null, note: key === 'text' && bad ? '자막이 잘립니다' : '' }));
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ scenes: [{ at: 0, to: 4, seen: '초록 바탕' }], heard: '', checks }) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2500, totalTokenCount: 2900, promptTokensDetails: [{ modality: 'VIDEO', tokenCount: 1800 }] } });
    }) as never;
    const after: Promise<string>[] = [];
    await cx.route('**/api/media-review', async (r: any) => {
      const sends = (async (u: string, i: RequestInit) => {
        onLaunch();
        runs.push(runSend(new Request(u, i), { send: { rpc: pgRpc, url: async (x) => `https://s.test/${x}` }, secret, now: Date.now(), fetchFn: reels, pause: async () => {} }));
        return new Response(null, { status: 202 });
      }) as typeof fetch;
      const store = { supabaseUrl: SB, serviceKey: 'test', fetchFn: (async (u: string) => new Response(new Uint8Array(files.get(u.split('/publish-media/')[1])!), { headers: { etag: '"x"' } })) as never };
      const fetchFn = (async (u: string, i: RequestInit) => {
        if (u.includes('get_my_admin_profile')) return admin(u);
        after.push(handleReviewRun(new Request(u, i), { deps: { rpc: pgRpc, store, provider: () => new GoogleProvider('test', gemini) }, secret, now: Date.now(), onPass: (x) => sendApproved(x, u, { rpc: plainRpc, secret, fetchFn: sends, now: Date.now }) }));
        return new Response(null, { status: 202 });
      }) as typeof fetch;
      const res = await startReview(new Request('https://site.test/api/media-review', { method: 'POST', headers: { authorization: 'Bearer u' }, body: r.request().postData() }), { rpc: pgRpc, secret, fetchFn, now: Date.now, deployContext: 'production', keySet: true });
      const out = await res.json();
      if (out.error === 'ALREADY_REVIEWED') onCached();
      return r.fulfill({ status: res.status, json: out });
    });
    await p.setViewportSize({ width: 1280, height: 900 });
    await p.reload();
    await p.locator('input[type=file]').first().setInputFiles({ name: 'r.mp4', mimeType: 'video/mp4', buffer: readFileSync(mp4) });
    await p.getByLabel(/^제목/).fill('릴스 시험');
    await p.getByLabel(/^게시글/).fill('새해 릴스');
    await button('업로드 준비에 담기').click();
    const reel = p.locator('section', { has: p.getByRole('heading', { name: '릴스 시험' }) });
    await reel.getByLabel('환자 사진이나 환자 정보가 없습니다').check();
    expect(await reel.getByLabel('스레드에 올리기').count()).toBe(0);
    const goBoth = async () => {
      await reel.getByLabel('환자 사진이나 환자 정보가 없습니다').check();
      await reel.getByLabel('인스타그램에 올리기').check();
      await reel.getByLabel('페이스북에 올리기').check();
    };
    await goBoth();
    if (process.env.W2_SHOT) await reel.screenshot({ path: `${process.env.W2_SHOT}-r1.png` });
    const confirmGo = () => reel.getByRole('button', { name: '확정하고 검수 통과하면 공개로 올리기' }).click();
    await confirmGo();
    await reel.getByText('자막이 잘립니다').waitFor({ timeout: 15_000 });
    await reel.getByText(/검수에서 확인할 점이 나와 올릴 수 없습니다/).waitFor();
    if (process.env.W2_SHOT) await reel.screenshot({ path: `${process.env.W2_SHOT}-r1b.png` });
    expect([await Promise.all(after), runs.length, pub.length]).toEqual([['done fix'], 0, 0]);
    // 그대로 다시 확정해도 새로 부르지 않고 올리지도 않는다
    await reel.getByRole('button', { name: '확정 풀고 고치기' }).click();
    await goBoth();
    await confirmGo();
    await p.getByText(/실제 파일 검수를 통과하지 않아 올릴 수 없습니다/).waitFor();
    expect([reviews, runs.length]).toEqual([1, 0]);
    // 검수가 도는 사이 또는 선점한 뒤에 "품질 검수"를 끄면, 통과해도 공개 요청은 나가지 않는다
    const edit = async (body: string) => {
      await reel.getByRole('button', { name: '확정 풀고 고치기' }).click();
      await reel.getByRole('button', { name: '글 고치기' }).click();
      await reel.getByLabel(/^게시글/).fill(body);
      await reel.getByRole('button', { name: '글 저장' }).click();
      await goBoth();
      await confirmGo();
      await reel.getByText(/AI가 찾은 문제 없음/).waitFor({ timeout: 15_000 });
    };
    onGemini = () => { onGemini = () => {}; review(false); };
    await edit('새해 릴스 가');
    expect([(await Promise.all(after)).at(-1), runs.length, pub.length]).toEqual(['done pass → instagram review is off, facebook review is off', 0, 0]);
    review(true);
    await p.reload();
    onLaunch = () => { onLaunch = () => {}; review(false); };
    await edit('새해 릴스 나');
    expect((await Promise.all(after)).at(-1)).toBe('done pass → instagram started, facebook review is off');
    expect([await Promise.all(runs), pub.length]).toEqual([['instagram not_sent NOT_RECORDED'], 0]);
    runs.length = 0;
    // 전에 통과한 같은 내용을 다시 확정하면 새로 검수하지 않고 이어서 올린다. 이 길도 그사이 "품질 검수"를 끄면 공개하지 않는다
    const again2 = async () => {
      review(true);
      await p.reload();
      await reel.getByRole('button', { name: '확정 풀고 고치기' }).click();
      await goBoth();
      await confirmGo();
    };
    const spent = reviews;
    onCached = () => { onCached = () => {}; review(false); };
    await again2();
    await p.getByText(/"품질 검수"가 꺼져 있어 이어서 올리지 않았습니다/).waitFor();
    expect([reviews, runs.length, pub.length]).toEqual([spent, 0, 0]);
    onSend = () => { onSend = () => {}; review(false); };
    await again2();
    // 두 매체는 동시에 시작하므로 끄기 전에 하나 또는 둘이 선점된다. 선점된 것은 모두 공개 전에 멈춘다
    await expect.poll(() => runs.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await p.waitForLoadState('networkidle');
    const stopped = await Promise.all(runs);
    expect(stopped.length).toBeGreaterThan(0);
    for (const x of stopped) expect(x).toMatch(/not_sent NOT_RECORDED$/);
    expect([reviews, pub.length, sql(`select count(*) from public.publish_deliveries d join public.publish_posts x on x.id = d.post_id where x.title = '릴스 시험' and d.status <> 'not_sent';`)]).toEqual([spent, 0, '0']);
    runs.length = 0;
    review(true);
    await p.reload();
    // 고쳐서 다시 확정하면 검수 뒤 이어서 올라간다. 사람이 더 누르는 것은 없다
    await reel.getByRole('button', { name: '확정 풀고 고치기' }).click();
    await reel.getByRole('button', { name: '글 고치기' }).click();
    await reel.getByLabel(/^게시글/).fill('새해 릴스 2');
    await reel.getByRole('button', { name: '글 저장' }).click();
    await goBoth();
    await confirmGo();
    await reel.getByText(/인스타그램에 올라갔는지 확실하지 않습니다/).waitFor({ timeout: 15_000 });
    await reel.getByText('공식 계정에서 공개 확인됨').waitFor({ timeout: 15_000 });
    expect((await Promise.all(after)).at(-1)).toBe('done pass → instagram started, facebook started');
    expect((await Promise.all(runs)).sort()).toEqual(['facebook published', 'instagram uncertain NO_ANSWER']);
    expect(sql(`select array_to_string(approved_channels, ',') from public.publish_posts where title = '릴스 시험';`)).toBe('instagram,facebook');
    if (process.env.W2_SHOT) await reel.screenshot({ path: `${process.env.W2_SHOT}-r2.png` });
    live = true;
    await reel.locator('.alert').getByRole('button', { name: '매체에서 다시 확인' }).click();
    // 올라간 사실은 확인됐지만 게시물 번호를 모르므로 공개 확인·링크는 만들지 않는다
    await reel.getByText('공개 상태를 확인하지 못했습니다').waitFor();
    expect(sql(`select string_agg(d.channel || d.status || d.public_state || d.external_id, ',' order by d.channel) from public.publish_deliveries d join public.publish_posts x on x.id = d.post_id where x.title = '릴스 시험';`)).toBe('facebookpublishedpublic900,instagrampublishedunknowncontainer:77');
    expect(await reel.getByRole('link', { name: '게시물 보기' }).evaluateAll((a: any[]) => a.map((x) => x.href))).toEqual(['https://www.facebook.com/reel/900/']);
    expect([pub.sort(), dialogs]).toEqual([['facebook', 'instagram'], 0]);
    // 6) 화면을 열어 둔 사이 다른 관리자가 풀고 고쳐 다시 확정하면, 옛 화면의 올리기는 새 판에 쓰이지 않는다
    const old = sql(`insert into public.publish_posts (kind, title, body, created_by) values ('image', '경합 시험', 'A가 본 글', '${U}') returning id;`), obj = `${old}/${crypto.randomUUID()}.jpg`;
    files.set(obj, c1);
    as(`insert into storage.objects (bucket_id, name, metadata) values ('publish-media', '${obj}', ${lit({ size: c1.length, mimetype: 'image/jpeg', eTag: `"${obj}"` })});`);
    const mid = as(`select public.publish_add_media('${old}', '${obj}');`).trim();
    sql(`select public.svc_publish_media_checked('${mid}', '${U}', '"${obj}"', ${c1.length}, '{"sha256":"${'a'.repeat(64)}","width":1080,"height":1350}');`);
    as(`select public.publish_confirm('${old}', true, '{facebook}');`);
    pass(old);
    await p.reload();
    const race = p.locator('section', { has: p.getByRole('heading', { name: '경합 시험' }) });
    await race.getByRole('button', { name: '선택한 매체에 올리기' }).waitFor();
    as(`select public.publish_close('${old}', 'draft');`); as(`select public.publish_save('${old}', null, '경합 시험', 'B가 고친 글');`); as(`select public.publish_confirm('${old}', true, '{facebook}');`);
    for (const n of ['인스타그램', '스레드']) await race.getByLabel(n).uncheck();
    await race.getByRole('button', { name: '선택한 매체에 올리기' }).click();
    await p.getByText(/그사이 내용이나 상태가 바뀌었습니다/).waitFor();
    expect([sql(`select count(*) from public.publish_deliveries where post_id = '${old}';`), pub.length]).toEqual(['0', 2]);
    await p.setViewportSize({ width: 390, height: 844 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    if (process.env.W2_SHOT) await reel.screenshot({ path: `${process.env.W2_SHOT}-r3.png` });
  } finally {
    await br.close();
    await vite.close();
  }
}, 120_000);

it('영상 미리보기에 필요한 CSP 가 있다', () => {
  expect(readFileSync('netlify.toml', 'utf8')).toContain("media-src 'self' blob:");
});
