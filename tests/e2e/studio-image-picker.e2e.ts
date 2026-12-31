/* eslint-disable @typescript-eslint/no-explicit-any */
/** 실제 화면(Chromium) + 로컬 DB 함수: 업로드 → 서버 검증 → 이미지 선택 → 배경에 넣기 → 저장 → 새로고침 뒤 유지. 운영 접속 없음, 시험 PNG 는 브라우저에서 만든 단색 도형 */
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { verifyAsset } from '../../netlify/lib/studio/assetVerify';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const SB = 'http://127.0.0.1:9', E = '00000000-0000-0000-0000-0000000000f2', SHOTS = process.env.W2_E2E_SHOTS;
const lit = (v: unknown) => (v == null ? 'null' : `$s$${typeof v === 'object' ? JSON.stringify(v) : v}$s$`);
const q = (s: string) => sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${E}', false); ${s}`).split('\n').pop()!;

it.skipIf(!e2eEnabled)('업로드 → 선택 → 미리보기 → 저장', async () => {
  sql(`insert into auth.users (id) values ('${E}') on conflict do nothing; insert into public.admin_users (user_id, email, role, is_active) values ('${E}', 'p', 'editor', true) on conflict do nothing;`);
  const cid = JSON.parse(q(`select public.studio_create(${lit({ title: '[시험] 이미지 선택', deliverable: 'ad_image', page_count: 1, brand: 'W', purpose: '화면 시험', channel: 'instagram_feed', formats: [{ ratio: '1:1', width: 1080, height: 1080 }] })})::text;`)).content_id;
  const stage = (s: string) => `select public.studio_set_stage('${cid}', '${s}');`;
  q(`${stage('plan')} select public.studio_update_plan('${cid}', '{}', '{}'); ${stage('copy_concept')} ${stage('production')}`);
  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 } }), br = await (createRequire(import.meta.url)('playwright') as any).chromium.launch();
  try {
    await vite.listen();
    const cx = await br.newContext({ viewport: { width: 1280, height: 1000 } });
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: `e.${Buffer.from(JSON.stringify({ sub: E })).toString('base64url')}.s`, refresh_token: 'r', expires_at: 2e9, user: { id: E } }));
    const store = new Map<string, Buffer>();
    let offline = false, corrupt = false;
    await cx.route(`${SB}/**`, async (r: any) => {
      const rq = r.request(), pn = new URL(rq.url()).pathname, path = pn.split('/content-studio/')[1];
      if (pn === '/auth/v1/user') return r.fulfill({ body: JSON.stringify({ id: E }) });
      if (pn.startsWith('/rest/v1/rpc/')) {
        const a = Object.entries(rq.postDataJSON() ?? {}).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
        return r.fulfill({ body: q(`select coalesce(to_jsonb(public.${pn.slice(13)}(${a})), 'null')::text;`) });
      }
      if (!path) return r.fulfill({ body: '[]' });
      if (rq.method() === 'POST') {
        const f = (await new Response(rq.postDataBuffer(), { headers: rq.headers() }).formData()).get('') as File, b = Buffer.from(await f.arrayBuffer());
        q(`insert into storage.objects (bucket_id, name, metadata) values ('content-studio', '${path}', ${lit({ size: b.length, mimetype: f.type, eTag: 'e1' })}); select 1;`);
        store.set(path, b);
        return r.fulfill({ body: '{}' });
      }
      return offline ? r.abort() : r.fulfill({ contentType: 'image/png', body: corrupt ? store.get(path)!.subarray(0, 40) : store.get(path) });
    });
    let verifyDown = true;
    await cx.route('**/api/studio-asset-verify', async (r: any) => {
      if (verifyDown) return r.fulfill({ status: 503, body: '{"ok":false,"error":"NOT_CONFIGURED"}' });
      const fetchFn = (async (u: string) => new Response(new Uint8Array(store.get(u.split('/content-studio/')[1])!), { headers: { etag: 'e1' } })) as never;
      const res = await verifyAsset({ rpc: pgRpc, fetchFn, supabaseUrl: SB, serviceKey: 'test' }, r.request().postDataJSON().asset_id, E);
      return r.fulfill({ status: res.ok ? 200 : 409, body: JSON.stringify(res) });
    });
    const p = await cx.newPage(), btn = (name: string | RegExp) => p.getByRole('button', { name }), image = p.locator('.studio-editor-preview image');
    p.setDefaultTimeout(8_000);
    const shot = (n: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true }) : null);
    await p.goto(`${vite.resolvedUrls!.local[0]}content-studio/${cid}`);
    await p.getByText('쓸 수 있는 이미지가 없습니다').waitFor();
    const png = Buffer.from(await p.evaluate(() => {
      const c = Object.assign(document.createElement('canvas'), { width: 600, height: 400 }), x = c.getContext('2d')!;
      x.fillStyle = '#8fc7bd'; x.fillRect(0, 0, 600, 400);
      x.fillStyle = '#e8b04a'; x.beginPath(); x.arc(300, 180, 110, 0, 7); x.fill();
      return c.toDataURL('image/png').split(',')[1];
    }), 'base64');
    await p.getByLabel('제목', { exact: true }).fill('편집 중 제목');
    await p.locator('input[type=file]').setInputFiles({ name: 'test-shape.png', mimeType: 'image/png', buffer: png });
    await btn('업로드').click();
    await btn(/시설 사진 · test-shape/).click();
    await p.getByText('서버 검증 전 — 디자인에 넣을 수 없습니다').waitFor();
    expect(await btn('배경에 넣기').isDisabled()).toBe(true);
    await shot('1-unverified');
    verifyDown = false;
    await p.getByRole('button', { name: '서버 검증', exact: true }).click();
    await p.getByText('서버 검증됨').waitFor();
    await btn('배경에 넣기').click();
    await image.waitFor({ state: 'attached' });
    expect(await p.getByLabel('제목', { exact: true }).inputValue()).toBe('편집 중 제목');
    await p.waitForFunction(() => { const i = document.querySelector<HTMLImageElement>('.studio-pick-large img'); return !!i && i.naturalWidth === 600; });
    await shot('2-applied');
    await btn('새 버전으로 저장').click();
    await p.getByText('v1 기준으로 편집').waitFor();
    expect(sql(`select (v.body->'pages'->0->'background'->>'asset_id') = a.id::text from public.contents c join public.content_versions v on v.id = c.current_version_id join public.content_assets a on a.content_id = c.id where c.id = '${cid}';`)).toBe('t');
    offline = true;
    await p.reload();
    await btn(/시설 사진 · test-shape/).click();
    await p.getByText('이미지를 불러오지 못했습니다').waitFor();
    await shot('3-load-failed');
    // 이미 배경에 쓴 자산이라 새로 넣는 쪽은 사진 칸으로 확인한다
    const place = btn('사진 칸에 넣기'), optionOff = () => p.getByLabel(/^사진 칸/).locator('option', { hasText: 'test-shape' }).evaluate((o: HTMLOptionElement) => o.disabled); // isDisabled() 는 label 안의 option 을 select 로 바꿔 읽는다
    expect([await place.isDisabled(), await optionOff()]).toEqual([true, true]);
    [offline, corrupt] = [false, true]; // 받기는 되지만 이미지로 열리지 않는 파일(실제 브라우저 디코딩)
    const again = p.waitForResponse((r: any) => r.url().includes('/content-studio/') && r.url().startsWith(SB));
    await btn('다시 불러오기').click();
    await again;
    await p.getByText('이미지를 불러오지 못했습니다').waitFor();
    expect([await place.isDisabled(), await optionOff(), await image.count()]).toEqual([true, true, 0]);
    corrupt = false;
    await btn('다시 불러오기').click();
    await image.waitFor({ state: 'attached' });
    expect([await place.isDisabled(), await optionOff()]).toEqual([false, false]);
    await p.setViewportSize({ width: 390, height: 900 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await shot('4-mobile');
  } finally {
    await Promise.all([br.close(), vite.close()]);
  }
});
