/* eslint-disable @typescript-eslint/no-explicit-any */
import { execFileSync as ex } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { verifyAsset } from '../../netlify/lib/studio/assetVerify';
import { REVIEW_CRITERIA } from '../../src/lib/studio/types';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const SB = 'http://127.0.0.1:9', [O, E] = ['e1', 'e2'].map((x) => `00000000-0000-0000-0000-0000000000${x}`), V1 = 'w2.publish_plan.v1';
const lit = (v: unknown) => (v == null ? 'null' : `$s$${typeof v === 'object' ? JSON.stringify(v) : v}$s$`);
const q = (u: string, s: string) => sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${u}', false); ${s}`).split('\n').pop()!;
const store = new Map<string, Buffer>(), png = (s: string) => Buffer.from(`iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAD${s}AAAAAElFTkSuQmCC`, 'base64');
let plans = async (s: string) => s;
const pw: any = e2eEnabled ? createRequire(import.meta.url)('playwright') : null;

it.skipIf(!e2eEnabled)('업로드→서버 검증→편집→승인→ZIP, 변경 시 해제', async () => {
  sql(`insert into auth.users (id) values ('${O}'), ('${E}'); update public.ai_agents set is_enabled = true where code = 'gpt-main';
    insert into public.admin_users (user_id, email, role, is_active) values ('${O}', 'o', 'owner', true), ('${E}', 'e', 'editor', true);`);
  const cid = JSON.parse(q(E, `select public.studio_create(${lit({ title: '안내', deliverable: 'card_news', page_count: 2, brand: 'W', purpose: '안내', channel: 'instagram_feed', formats: [{ ratio: '1:1', width: 1080, height: 1080 }] })})::text;`)).content_id;
  const stage = (s: string) => `select public.studio_set_stage('${cid}', '${s}');`;
  q(E, `${stage('plan')} select public.studio_update_plan('${cid}', '{}', '{}'); ${stage('copy_concept')} ${stage('production')}`);
  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 } }), br = await pw.chromium.launch({ env: { ...process.env, LC_ALL: 'C.UTF-8' } });
  await vite.listen();
  const open = async (u: string) => {
    const cx = await br.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: `e.${Buffer.from(JSON.stringify({ sub: u })).toString('base64url')}.s`, refresh_token: 'r', expires_at: 2e9, user: { id: u } }));
    await cx.route(`${SB}/**`, async (r: any) => {
      const rq = r.request(), url = new URL(rq.url()), pn = url.pathname, path = pn.split('/content-studio/')[1];
      if (pn === '/auth/v1/user') return r.fulfill({ body: JSON.stringify({ id: u }) });
      if (pn.startsWith('/rest/v1/rpc/')) {
        const a = Object.entries(rq.postDataJSON() ?? {}).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
        return r.fulfill({ body: q(u, `select coalesce(to_jsonb(public.${pn.slice(13)}(${a})), 'null')::text;`) });
      }
      if (pn.startsWith('/rest/v1/')) return r.fulfill({ body: await plans(q(u, `select jsonb_agg(t)::text from (select ${url.searchParams.get('select')} from public.${pn.slice(9)} where content_id = '${cid}') t;`)) });
      if (rq.method() === 'POST') {
        const f = (await new Response(rq.postDataBuffer(), { headers: rq.headers() }).formData()).get('') as File, b = Buffer.from(await f.arrayBuffer());
        q(u, `insert into storage.objects (bucket_id, name, metadata) values ('content-studio', '${path}', ${lit({ size: b.length, mimetype: f.type, eTag: 'e1' })}); select 1;`);
        return (store.set(path, b), r.fulfill({ body: '{}' }));
      }
      return r.fulfill({ body: store.get(path) ?? '{}' });
    });
    await cx.route('**/api/studio-asset-verify', async (r: any) => {
      const fetchFn = (async (u: string) => new Response(new Uint8Array(store.get(u.split('/content-studio/')[1])!), { headers: { etag: 'e1' } })) as never;
      const res = await verifyAsset({ rpc: pgRpc, fetchFn, supabaseUrl: SB, serviceKey: 'test' }, r.request().postDataJSON().asset_id, u);
      return r.fulfill({ status: res.ok ? 200 : 409, body: JSON.stringify(res) });
    });
    const p = await cx.newPage();
    await p.goto(`${vite.resolvedUrls!.local[0]}content-studio/${cid}`);
    return p;
  };
  const pe = await open(E);
  await pe.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: png('ElEQVR4nGNg2M0AAAF6ALyGe6rn') });
  await pe.getByRole('button', { name: '업로드' }).click();
  await pe.getByText('서버 검증됨').waitFor();
  await pe.getByLabel('배경 이미지').selectOption(sql(`select id from public.content_assets where content_id = '${cid}';`));
  await pe.locator('.studio-editor-preview image').waitFor({ state: 'attached' });
  await pe.getByRole('button', { name: '새 버전으로 저장' }).click();
  await pe.getByText('v1 기준으로 편집').waitFor();
  // 승인 전: 초안 표시 이미지·초안 문구만
  await pe.getByRole('tab', { name: '게시 준비' }).click();
  await pe.getByRole('status').filter({ hasText: '외부 게시 금지 (승인 전)' }).waitFor();
  expect(await pe.getByRole('button', { name: /ZIP 받기/ }).count()).toBe(0);
  const drafts: string[] = [];
  pe.on('download', (x: any) => drafts.push(x.suggestedFilename()));
  await pe.getByRole('button', { name: /초안 이미지 받기/ }).click();
  await pe.getByText('초안 이미지를 내려받았습니다.').waitFor();
  await expect.poll(() => drafts).toEqual(['안내_v1_01_draft.png', '안내_v1_02_draft.png']);
  const cv = `(select current_version_id from public.contents where id = '${cid}')`, sc = lit(Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 95])));
  const approve = () => {
    q(E, `${stage('review')} select 1;`);
    sql(`select set_config('w2.verified_agent', 'gpt-main', false); select public.agent_studio_submit_review('gpt-main', ${cv}, ${sc}, 95, true);`);
    q(O, `select public.studio_submit_review(${cv}, ${sc}, null, true, '[]', '시각'); select public.studio_decide(${cv}, 'approve', '승인', 5);
      select public.studio_save_publish_plan('${cid}', ${lit({ channel: 'instagram_feed', caption: '하루 3번 칫솔질', hashtags: ['치과'], account_ref: '본점', page_order: [2, 1], scheduled_at: '2030-01-02T01:00:00Z' })}); select 1;`);
  };
  const rev = () => (q(O, `${stage('revision')} select 1;`), q(E, `select public.studio_save_version('${cid}', (select body from public.content_versions where id = ${cv})); select 1;`));
  let n = 0;
  const wd = () => q(O, `select public.studio_withdraw('${cid}', '철회'); select 1;`), A = '현 승인본이 아닌 발행 준비', W = '승인·발행 판정 미통과', F = '최종본 · 승인된 v1';
  approve();
  const po = await open(O), st = po.getByRole('status'), zip = po.getByRole('button', { name: /ZIP 받기/ }), again = po.getByRole('button', { name: '다시 확인' });
  const see = (t: string) => st.filter({ hasText: t }).waitFor(), tab = (t = '게시 준비') => po.getByRole('tab', { name: t }).click();
  po.on('download', () => n++);
  await tab();
  await see(F);
  const [dl] = await Promise.all([po.waitForEvent('download'), zip.click()]);
  const f = await dl.path(), un = (...a: string[]) => ex('unzip', a), names = un('-Z1', f).toString().trim().split('\n');
  expect(names.map((n) => n.split('feed')[1])).toEqual(['_01_p2.png', '_02_p1.png', '_post.txt']);
  const [p2, p1, txt] = names.map((n) => un('-p', f, n));
  expect(txt.toString()).toMatch(/^\[최종본][^]*본점 · 예정 2030-01-02T01:00:00\+00:00\n[^]*1\. .*_01_p2\.png\n2\. .*_02_p1\.png[^]*하루 3번 칫솔질\n\n#치과$/);
  const green = (b: Buffer) => po.evaluate(async (s: string) => {
    const x = new OffscreenCanvas(1, 1).getContext('2d')!;
    x.drawImage(await createImageBitmap(await (await fetch(`data:;base64,${s}`)).blob()), -20, -20);
    const [r, g, l] = x.getImageData(0, 0, 1, 1).data;
    return g - r > 80 && g - l > 80;
  }, b.toString('base64'));
  expect([await green(p2), await green(p1)]).toEqual([false, true]);
  await po.getByRole('button', { name: '승인본 게시글 복사' }).click();
  await po.getByText('게시글을 복사했습니다.').waitFor();
  expect(await po.evaluate(() => navigator.clipboard.readText())).toBe('하루 3번 칫솔질\n\n#치과');
  // 글 칸에서 직접 복사(Ctrl+C)해도 확인 뒤 복사된다
  const area = po.getByLabel('승인본 게시글', { exact: true }), clip = () => po.evaluate(() => navigator.clipboard.readText());
  const ctrlC = async () => { await area.focus(); await po.keyboard.press('Control+a'); await po.keyboard.press('Control+c'); };
  await po.evaluate(() => navigator.clipboard.writeText('이전'));
  await ctrlC();
  await po.getByText('선택한 글을 복사했습니다.').waitFor();
  expect(await clip()).toBe('하루 3번 칫솔질\n\n#치과');
  // 다른 채널: 저장 전에는 막히고, 문구를 불러와 저장하면 그 채널 패키지가 나온다
  await po.getByRole('radio', { name: 'Threads' }).check();
  await see('발행 준비 없음');
  expect(await zip.isDisabled()).toBe(true);
  await po.getByRole('button', { name: /저장된 문구 불러오기/ }).click();
  await po.getByRole('button', { name: '발행 준비 저장' }).click();
  await see(F);
  const [td] = await Promise.all([po.waitForEvent('download'), zip.click()]);
  expect(td.suggestedFilename()).toBe('안내_v1_threads.zip');
  if (process.env.W2_SHOT) await po.screenshot({ path: process.env.W2_SHOT, fullPage: true });
  await po.getByRole('radio', { name: '인스타그램 피드' }).check();
  await see(F);
  n = 1;
  const hold = (f = (s: string) => s, k = 0) => {
    let go = () => {}, seen = () => {};
    const g = new Promise<void>((r) => (go = r)), at = new Promise<void>((r) => (seen = r));
    plans = async (s) => (s.includes(V1) && !k-- ? ((plans = async (x) => f(x)), seen(), await g) : 0, s);
    return [at, async () => { const r = po.waitForResponse((r: any) => r.url().includes('_plans')); go(); await r; await po.waitForTimeout(300); plans = async (s) => s; }] as const;
  };
  let [at, late] = hold((x) => x.replaceAll(V1, 'old'));
  await again.click();
  await see('검증 중');
  await at;
  await again.click();
  await see(A);
  await late();
  expect(await st.textContent()).toContain(A);
  await again.click();
  await see(F);
  const key = [...store.keys()][0], orig = store.get(key)!;
  store.set(key, png('ElEQVR4nGPYzcAAAAI1ALxJOPP+'));
  await zip.click();
  await see('SHA-256 불일치');
  expect(await zip.isDisabled()).toBe(true);
  store.set(key, orig);
  await again.click();
  await see(F);
  [at, late] = hold(); // ZIP 확인 중 탭 이탈
  await zip.click();
  await at;
  await tab('이력');
  await late();
  await tab();
  await see(F);
  await po.evaluate(() => navigator.clipboard.writeText('이전'));
  // 자동 복사 실패 → 재시도 안내만 나오고, 실패 직후의 직접 복사도 클립보드를 바꾸지 않는다
  await po.evaluate(() => { (navigator.clipboard as any).writeText = () => Promise.reject(new Error('막힘')); });
  const blocked = po.getByText('클립보드 권한을 허용한 뒤 다시 복사');
  await po.getByRole('button', { name: '승인본 게시글 복사' }).click();
  await blocked.waitFor();
  const rechecked = po.waitForResponse((r: any) => r.url().includes('_plans'));
  await ctrlC();
  await rechecked;
  await blocked.waitFor();
  expect(await clip()).toBe('이전');
  await po.evaluate(() => { delete (navigator.clipboard as any).writeText; }); // 자동 복사 복구
  wd(); // 실패 뒤 다른 세션 철회 → 직접 복사도 막히고 글 칸이 사라진다
  await ctrlC();
  await see(W);
  expect([await clip(), await area.count(), await zip.isDisabled()]).toEqual(['이전', 0, true]);
  // 2차 확인 중 철회+버전 변경
  rev();
  approve();
  await po.reload();
  await tab();
  await see('최종본 · 승인된 v2');
  [at, late] = hold(undefined, 1);
  await zip.click();
  await at;
  wd();
  rev();
  await late();
  await see('화면과 다른 현 버전');
  expect([n, await zip.isDisabled(), await st.textContent()]).toEqual([1, true, expect.stringContaining(W)]);
  await Promise.all([br.close(), vite.close()]);
});
