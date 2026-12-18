/* eslint-disable @typescript-eslint/no-explicit-any */ // 실제 UI 흐름: 로컬 DB·메모리 저장소·Chromium(필수)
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
const store = new Map<string, Buffer>(), png = (s: string) => Buffer.from(`iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAD${s}AAAAAElFTkSuQmCC`, 'base64'); // 1×1 녹·적
let plans = async (s: string) => s; // 발행 준비 응답 보류·변조
const pw: any = e2eEnabled ? createRequire(import.meta.url)('playwright') : null; // 미설치면 실패

it.skipIf(!e2eEnabled)('업로드→서버 검증→편집→승인→ZIP, 변경 시 해제', async () => {
  sql(`insert into auth.users (id) values ('${O}'), ('${E}'); update public.ai_agents set is_enabled = true where code = 'gpt-main';
    insert into public.admin_users (user_id, email, role, is_active) values ('${O}', 'o', 'owner', true), ('${E}', 'e', 'editor', true);`);
  const cid = JSON.parse(q(E, `select public.studio_create(${lit({ title: '안내', deliverable: 'card_news', page_count: 2, brand: 'W', purpose: '안내', channel: 'instagram_feed', formats: [{ ratio: '1:1', width: 1080, height: 1080 }] })})::text;`)).content_id;
  const stage = (s: string) => `select public.studio_set_stage('${cid}', '${s}');`;
  q(E, `${stage('plan')} select public.studio_update_plan('${cid}', '{}', '{}'); ${stage('copy_concept')} ${stage('production')}`);
  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 } }), br = await pw.chromium.launch();
  await vite.listen();
  const open = async (u: string) => {
    const cx = await br.newContext();
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: `e.${Buffer.from(JSON.stringify({ sub: u })).toString('base64url')}.s`, refresh_token: 'r', expires_at: 2e9, user: { id: u } }));
    await cx.route(`${SB}/**`, async (r: any) => { // Supabase 대역: REST·RPC 는 로컬 DB(사용자 RLS, 한 줄 JSON), 저장소는 메모리
      const rq = r.request(), url = new URL(rq.url()), pn = url.pathname, path = pn.split('/content-studio/')[1];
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
    await cx.route('**/api/studio-asset-verify', async (r: any) => { // 실제 서버 검증 함수(SHA-256)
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
  const v = sql(`select current_version_id from public.contents where id = '${cid}';`), sc = lit(Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 95])));
  q(E, `${stage('review')} select 1;`);
  sql(`select set_config('w2.verified_agent', 'gpt-main', false); select public.agent_studio_submit_review('gpt-main', '${v}', ${sc}, 95, true);`);
  q(O, `select public.studio_submit_review('${v}', ${sc}, null, true, '[]', '시각'); select public.studio_decide('${v}', 'approve', '승인', 5);
    select public.studio_save_publish_plan('${cid}', ${lit({ channel: 'instagram_feed', caption: '하루 3번 칫솔질', hashtags: ['치과'], account_ref: '본점', page_order: [2, 1], scheduled_at: '2030-01-02T01:00:00Z' })}); select 1;`);
  const po = await open(O), st = po.getByRole('status'), zip = po.getByRole('button', { name: /ZIP 받기/ }), again = po.getByRole('button', { name: '다시 확인' });
  const see = (t: string) => st.filter({ hasText: t }).waitFor();
  await po.getByRole('tab', { name: '검수·승인' }).click();
  await see('최종본 · 승인된 v1');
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
  expect([await green(p2), await green(p1)]).toEqual([false, true]); // p1 배경만 녹색 원본
  // 오래된 응답 역전: 이전 요청(정상)을 붙잡고 새 요청(변조)을 먼저 응답, 타이머 경합 없음
  const hold = (f = (s: string) => s) => { // 다음 발행 준비 응답 보류(이후 f) → [도착, 해제 후 늦은 처리 대기]
    let go = () => {}, seen = () => {};
    const g = new Promise<void>((r) => (go = r)), at = new Promise<void>((r) => (seen = r));
    plans = async (s) => (s.includes(V1) ? ((plans = async (x) => f(x)), seen(), await g) : 0, s);
    return [at, async () => { const r = po.waitForResponse((r: any) => r.url().includes('_plans')); go(); await r; await po.waitForTimeout(300); plans = async (s) => s; }] as const;
  };
  let [at, late] = hold((x) => x.replaceAll(V1, 'old'));
  await again.click();
  await see('검증 중');
  await at;
  await again.click();
  await see('현 승인본이 아닌 발행 준비');
  await late();
  expect(await st.textContent()).toContain('현 승인본이 아닌 발행 준비');
  await again.click();
  await see('최종본 · 승인된 v1');
  // 열어 둔 화면에서 같은 경로의 다른 정상 PNG → ZIP 직전 재검증으로 차단
  const key = [...store.keys()][0], orig = store.get(key)!;
  store.set(key, png('ElEQVR4nGPYzcAAAAI1ALxJOPP+'));
  await zip.click();
  await see('PNG 검증 실패: 원본이 승인본과 다름(SHA-256 불일치)');
  expect(await zip.isDisabled()).toBe(true);
  store.set(key, orig);
  await again.click();
  await see('최종본 · 승인된 v1');
  let n = 0;
  po.on('download', () => n++);
  [at, late] = hold(); // 화면 이탈: ZIP 확인 중 탭 이동 → 늦은 응답이 다운로드하지 않음
  await zip.click();
  await at;
  await po.getByRole('tab', { name: '이력' }).click();
  await late();
  await po.getByRole('tab', { name: '검수·승인' }).click();
  await see('최종본 · 승인된 v1');
  q(O, `select public.studio_withdraw('${cid}', '철회'); select 1;`); // 열어 둔 화면, 다른 세션에서 승인 철회
  await zip.click();
  await see('승인·발행 판정 미통과');
  expect([n, await zip.isDisabled()]).toEqual([0, true]);
  await Promise.all([br.close(), vite.close()]);
});
