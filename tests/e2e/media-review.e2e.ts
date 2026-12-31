/* eslint-disable @typescript-eslint/no-explicit-any */
/** 실제 파일 검수: 실제 화면 + 실제 DB + 실제 서버 코드 + 실제 영상·이미지 파일(ffmpeg). Gemini 응답만 가짜. 유료 호출 없음 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { handleReviewRun, startReview, type ReviewDeps } from '../../netlify/lib/publishing/mediaReview';
import { checkMedia } from '../../netlify/lib/publishing/mediaStore';
import { GoogleProvider } from '../../netlify/lib/worker/providers';
import { e2eEnabled, pgRpc, sql, sqlAsync } from './pgRpc';

const SB = 'http://127.0.0.1:9', U = '00000000-0000-0000-0000-0000000000d7', NOW = '2026-12-31T00:00:00Z', SECRET = 'e'.repeat(40);
const lit = (v: unknown): string => (v == null ? 'null' : `$s$${typeof v === 'object' ? JSON.stringify(v) : v}$s$`);
const as = (s: string) => sql(`select set_config('request.jwt.claim.sub', '${U}', false); set role authenticated; ${s}`).split('\n').slice(1).join('\n');
const pw: any = e2eEnabled ? createRequire(import.meta.url)('playwright') : null;
const KEYS = ['picture', 'text', 'sound', 'match', 'patient', 'medical_ad'];

it.skipIf(!e2eEnabled)('담은 영상 → 확정 → 검수하기 → 실제 파일 전달·근거 기록 → 고칠 점 표시 → 글을 고치면 미검수 → 다시 검수', async () => {
  sql(`insert into auth.users (id, email) values ('${U}', 'media@test.local');
    insert into public.admin_users (user_id, email, display_name, role, is_active) values ('${U}', 'media@test.local', '원장', 'owner', true) on conflict (user_id) do update set role = 'owner', is_active = true;
    update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
    update public.system_settings set value = '{"usd_krw_rate":1500,"daily_krw":3000,"per_task_krw":500,"per_call_max_krw":220}' where key = 'budget.limits';
    update public.system_settings set value = '{"total":10000,"by_platform":{"google":10000}}' where key = 'budget.monthly_krw';`);
  const dir = mkdtempSync(join(tmpdir(), 'w2mr-')), files = new Map<string, Buffer>();
  const ff = (name: string, ...a: string[]) => { execFileSync('ffmpeg', ['-loglevel', 'error', ...a, join(dir, name)]); return readFileSync(join(dir, name)); };
  const video = ff('v.mp4', '-f', 'lavfi', '-i', 'testsrc=s=360x640:r=10:d=6', '-f', 'lavfi', '-i', 'sine=frequency=440:d=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest');
  const image = ff('i.jpg', '-f', 'lavfi', '-i', 'color=blue:s=800x1000', '-frames:v', '1');
  let onLoad = () => {};
  const storage = (async (u: string) => { onLoad(); const p = u.split('/publish-media/')[1]; return new Response(new Uint8Array(files.get(p)!), { headers: { etag: `"${p}"` } }); }) as unknown as typeof fetch;
  const store = { fetchFn: storage, supabaseUrl: SB, serviceKey: 'test' };
  const make = async (kind: 'video' | 'image', title: string, b: Buffer) => {
    const id = as(`select public.publish_save(null, '${kind}', '${title}', '새해 인사');`).trim(), path = `${id}/${randomUUID()}.${kind === 'video' ? 'mp4' : 'jpg'}`;
    files.set(path, b);
    as(`insert into storage.objects (bucket_id, name, metadata) values ('publish-media', '${path}', ${lit({ size: b.length, mimetype: kind === 'video' ? 'video/mp4' : 'image/jpeg', eTag: `"${path}"` })});`);
    expect(await checkMedia({ ...store, rpc: pgRpc }, as(`select public.publish_add_media('${id}', '${path}');`).trim(), U)).toEqual({ ok: true, error: null });
    return id;
  };
  const v = await make('video', '새해 영상', video);
  await make('image', '새해 카드', image);

  Object.assign(process.env, { SUPABASE_URL: SB, SUPABASE_ANON_KEY: 'test-anon' });
  // 가짜 Gemini: 받은 파일을 그대로 기록하고 정해 둔 답을 준다
  const got: { mime: string; sha: string }[] = [];
  let problem = true, opened = true;
  const gemini = async (_u: string, i: RequestInit) => {
    const media = JSON.parse(i.body as string).contents[0].parts.filter((x: any) => x.inlineData).map((x: any) => x.inlineData), isVideo = media[0].mimeType === 'video/mp4';
    got.push(...media.map((m: any) => ({ mime: m.mimeType, sha: createHash('sha256').update(Buffer.from(m.data, 'base64')).digest('hex') })));
    const text = JSON.stringify({ scenes: isVideo ? [{ at: 0, to: 4, seen: '시험 화면이 시작됩니다' }, { at: 4, to: 6, seen: '숫자가 5로 바뀝니다' }] : [{ at: 1, seen: '파란 바탕' }], heard: isVideo ? '일정한 음의 소리' : '',
      checks: KEYS.map((key) => ({ key, result: key === 'text' && problem ? 'problem' : key === 'sound' && !isVideo ? 'none' : 'ok', at: key === 'text' && problem ? 5 : null, note: key === 'text' && problem ? '자막이 화면 밖으로 잘립니다. 글자를 줄여 주세요.' : '' })) });
    return Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2500, totalTokenCount: 2900,
      promptTokensDetails: opened ? (isVideo ? [{ modality: 'VIDEO', tokenCount: 1800 }, { modality: 'AUDIO', tokenCount: 190 }] : [{ modality: 'IMAGE', tokenCount: 1100 }]) : [{ modality: 'TEXT', tokenCount: 2500 }] } });
  };
  const deps: ReviewDeps = { rpc: pgRpc, store, provider: () => new GoogleProvider('test', gemini as never) };
  let running: Promise<string> = Promise.resolve('');
  const front = (async (u: string, i: RequestInit) => {
    if (u.includes('get_my_admin_profile')) return Response.json({ user_id: U, role: 'owner', is_active: true });
    running = handleReviewRun(new Request(u, i), { deps, secret: SECRET, now: Date.now() });
    return new Response(null, { status: 202 });
  }) as typeof fetch;

  const vite = await createServer({ configFile: false, plugins: [(await import('@vitejs/plugin-react')).default()], server: { port: 0, host: '127.0.0.1' }, define: { 'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(SB), 'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify('test-anon') }, logLevel: 'error' });
  await vite.listen();
  const browser = await pw.chromium.launch();
  try {
    const cx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: process.env.W2_SHOT ? 2 : 1 });
    await cx.addInitScript(([id, exp]: [string, number]) => localStorage.setItem('sb-127-auth-token', JSON.stringify({ access_token: 'x', refresh_token: 'r', token_type: 'bearer', expires_in: 36000, expires_at: exp, user: { id, aud: 'authenticated', role: 'authenticated', email: 'm@test.local' } })), [U, Math.floor(Date.now() / 1000) + 36000]);
    await cx.route(`${SB}/**`, async (r: any) => {
      const rq = r.request(), pn = new URL(rq.url()).pathname, name = pn.split('/').pop()!;
      if (pn === '/auth/v1/user') return r.fulfill({ json: { id: U } });
      if (name === 'get_my_admin_profile') return r.fulfill({ json: { user_id: U, role: 'owner', is_active: true, email: 'm@test.local', display_name: '원장', role_name: '소유자', created_at: NOW, role_rank: 100 } });
      if (pn.startsWith('/rest/v1/rpc/')) {
        const a = Object.entries(rq.postDataJSON() ?? {}).map(([k, x]) => `${k} => ${lit(x)}`).join(', ');
        return r.fulfill({ contentType: 'application/json', body: as(`select coalesce(to_jsonb(public.${name}(${a})), 'null')::text;`).trim() || 'null' });
      }
      if (pn.startsWith('/rest/v1/')) return r.fulfill({ json: [] });
      return r.fulfill({ body: files.get(pn.split('/publish-media/')[1]) });
    });
    await cx.route('**/api/media-review', async (r: any) => {
      const res = await startReview(new Request('https://site.test/api/media-review', { method: 'POST', headers: { authorization: 'Bearer x' }, body: r.request().postData() }), { rpc: pgRpc, secret: SECRET, fetchFn: front, now: Date.now, deployContext: 'production', keySet: true });
      await running;
      return r.fulfill({ status: res.status, json: await res.json() });
    });
    const p = await cx.newPage();
    await p.goto(`${vite.resolvedUrls!.local[0]}publishing`);
    const card = (title: string) => p.locator('section', { has: p.getByRole('heading', { name: title }) });
    const mine = card('새해 영상'), press = (c: any, name: string) => c.getByRole('button', { name, exact: true }).click();

    const confirm = async (c: any) => { await c.getByRole('checkbox').last().check(); await press(c, '이대로 확정'); await c.getByText('확정됨').waitFor(); };

    // 환자 정보 없음을 확인해 확정하기 전에는 누를 수 없고, 직접 요청해도 거부된다
    await mine.getByText(/^.?미검수$/).waitFor();
    await mine.getByText(/확정하면 검수할 수 있습니다/).waitFor();
    expect(await mine.getByRole('button', { name: '검수하기' }).count()).toBe(0);
    sql(`update public.system_settings set value = value || '{"quality_review":true}' where key = 'automation.switches';`);
    expect(await p.evaluate(async (id: string) => (await (await fetch('/api/media-review', { method: 'POST', body: JSON.stringify({ post_id: id }) })).json()).error, v)).toBe('NOT_CONFIRMED');
    sql(`update public.system_settings set value = value || '{"quality_review":false}' where key = 'automation.switches';`);
    await confirm(mine);

    // 스위치가 꺼져 있으면 부르지 않는다
    await press(mine, '검수하기');
    await mine.getByText(/"품질 검수"가 꺼져 있습니다/).waitFor();
    expect(got).toEqual([]);
    sql(`update public.system_settings set value = value || '{"quality_review":true}' where key = 'automation.switches';`);

    // 파일을 내려받는 사이 확정을 풀면 보내지 않는다. 같은 내용으로 다시 확정해도 앞선 요청은 이어지지 않는다
    onLoad = () => { onLoad = () => {}; as(`select public.publish_close('${v}', 'draft'); select public.publish_confirm('${v}', true);`); };
    await press(mine, '검수하기');
    await mine.getByText(/확정이나 내용이 바뀌어 보내지 않았습니다/).waitFor();
    expect(got).toEqual([]);

    // 파일을 연 근거가 없는 답은 검수가 아니다
    opened = false;
    await press(mine, '다시 검수하기');
    await mine.getByText(/실제로 열었다는 근거가 없어/).waitFor();
    opened = true;

    // 실제 영상이 그대로 전달되고, 고칠 점이 위치와 함께 나온다
    await press(mine, '다시 검수하기');
    await mine.getByText(/고칠 점 있음/).waitFor();
    await mine.getByText(/자막이 화면 밖으로 잘립니다/).waitFor();
    expect(got.at(-1)).toEqual({ mime: 'video/mp4', sha: createHash('sha256').update(video).digest('hex') });
    expect(sql(`select r.files #>> '{0,sha256}' || (r.evidence -> 'tokens')::text || b.status from public.media_reviews r join public.budget_reservations b on b.id = r.reservation_id where r.post_id = '${v}' and r.status = 'done';`))
      .toBe(`${got.at(-1)!.sha}{"AUDIO": 190, "VIDEO": 1800}committed`);
    expect(await mine.getByRole('button', { name: '다시 검수하기' }).count()).toBe(0); // 같은 내용은 다시 부르지 않는다
    await mine.getByText('AI가 실제로 보고 들은 것').click();
    await mine.getByText('일정한 음의 소리').waitFor();
    if (process.env.W2_SHOT) { await mine.screenshot({ path: `${process.env.W2_SHOT}-review.png` }); await p.setViewportSize({ width: 390, height: 844 }); await mine.screenshot({ path: `${process.env.W2_SHOT}-review-m.png` }); await p.setViewportSize({ width: 1280, height: 900 }); }
    expect(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

    // 글을 고치면 지난 검수가 되고, 다시 검수하면 지금 내용에 묶인다
    await press(mine, '확정 풀고 고치기');
    await press(mine, '글 고치기');
    await mine.getByLabel(/^게시글/).fill('고친 새해 인사');
    await press(mine, '글 저장');
    await mine.getByText(/검수 뒤 내용이 바뀜/).waitFor();
    problem = false;
    await confirm(mine);
    await press(mine, '다시 검수하기');
    await mine.getByText(/AI가 찾은 문제 없음/).waitFor();

    // 이미지도 같은 방식으로
    await confirm(card('새해 카드'));
    await press(card('새해 카드'), '검수하기');
    await card('새해 카드').getByText(/AI가 찾은 문제 없음/).waitFor();
    expect(got.at(-1)).toEqual({ mime: 'image/jpeg', sha: createHash('sha256').update(image).digest('hex') });
    expect(got).toHaveLength(4);

    // 두 접속이 겹칠 때: 고치는 중이면 기다렸다가, 바뀐 것을 보고 내용을 내주지 않는다
    const edit = (body: string) => `select public.publish_close('${v}', 'draft'); select public.publish_save('${v}', null, '새해 영상', '${body}'); select public.publish_confirm('${v}', true);`;
    as(edit('겹침 전'));
    const { id } = await pgRpc.call<{ id: string }>('svc_media_review_begin', { p_post_id: v, p_user: U });
    const editing = sqlAsync(`begin; select set_config('request.jwt.claim.sub', '${U}', true); set local role authenticated; ${edit('겹침 뒤')} select pg_sleep(1.5); commit;`);
    await new Promise((r) => setTimeout(r, 700));
    const t0 = Date.now();
    expect(await pgRpc.call('svc_media_review_take', { p_id: id })).toBeNull();
    expect(Date.now() - t0).toBeGreaterThan(400);
    await editing;
    expect(sql(`select error_code from public.media_reviews where id = '${id}';`)).toBe('CHANGED');
  } finally {
    await browser.close();
    await vite.close();
    rmSync(dir, { recursive: true });
  }
}, 120_000);
