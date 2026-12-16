// 게시용 패키지: 메모리 저장소·로컬 DB·Chromium
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { verifyAsset } from '../../netlify/lib/studio/assetVerify';
import { RATIO_PRESETS as R } from '../../src/lib/studio/formats';
import { newDoc } from '../../src/lib/studio/render';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAF0lEQVR4nGOQy7+JFTFAqP9IYPBIYCIAxA9/qf3MEOwAAAAASUVORK5CYII=';
const png = Buffer.from(B64, 'base64');
const [O, E] = ['00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000e2'];
const lit = (v: unknown) => `$s$${JSON.stringify(v)}$s$`;
const q = (u: string, s: string) => sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${u}', false); ${s}`).split('\n').pop()!;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pw: any = null;
try {
  pw = createRequire(import.meta.url)('playwright');
} catch { /* 브라우저 없으면 건너뜀 */ }

it.skipIf(!e2eEnabled || !pw)('업로드→서버 SHA-256→승인→ZIP, 손상·누락 원본 ZIP 미생성', async () => {
  sql(`insert into auth.users (id) values ('${O}'), ('${E}') on conflict do nothing; update public.ai_agents set is_enabled = true where code = 'gpt-main';
    insert into public.admin_users (user_id, email, role, is_active) values ('${O}', 'o@x', 'owner', true), ('${E}', 'e@x', 'editor', true) on conflict do nothing;`);
  const vite = await createServer({ server: { port: 0 } });
  await vite.listen();
  const br = await pw!.chromium.launch();
  const page = await br.newPage();
  await page.goto(vite.resolvedUrls!.local[0]);
  const run = async <T>(js: string) => (await page.evaluate(`(async () => { const P = await import('/src/lib/studio/postPackage.ts'); ${js} })()`)) as T;
  const cid = JSON.parse(q(E, `select public.studio_create(${lit({ title: 'E2E 안내', deliverable: 'card_news', page_count: 2, brand: 'W', purpose: '안내', channel: 'instagram_feed', formats: [R['1:1']] })})::text;`)).content_id;
  const path = `${cid}/${randomUUID()}.png`;
  q(E, `select public.studio_set_stage('${cid}', 'plan'); select public.studio_update_plan('${cid}', '{"s":1}', null); select public.studio_set_stage('${cid}', 'copy_concept');
    select public.studio_update_plan('${cid}', null, '{"c":1}'); select public.studio_set_stage('${cid}', 'production');
    insert into storage.objects (bucket_id, name, metadata) values ('content-studio', '${path}', ${lit({ size: png.length, mimetype: 'image/png', eTag: 'e1' })}); select 1;`);
  const A = JSON.parse(q(E, `select public.studio_register_asset('${cid}', '${path}', 'image/png', ${png.length}, 8, 8, 'other', false, 'none', null, '${createHash('sha256').update(png).digest('hex')}')::text;`)).asset_id;
  const fetchFn = (async (u: string) => new Response(String(u).endsWith(path) ? new Uint8Array(png) : null, { headers: { etag: 'e1' } })) as typeof fetch;
  expect(await verifyAsset({ rpc: pgRpc, fetchFn, supabaseUrl: 'http://test-storage.invalid', serviceKey: 'test' }, A, E)).toMatchObject({ sha256_source: 'server_verified' });

  const doc = newDoc(R['1:1'], 2, 'W');
  doc.pages[0] = { ...doc.pages[0], texts: { headline: '칫솔질' }, background: { asset_id: A } };
  doc.pages[1].texts = { headline: '치실' };
  const v = JSON.parse(q(E, `select public.studio_save_version('${cid}', ${lit(doc)}, null)::text;`)).version_id;
  const sc = lit(Object.fromEntries('korean_text typography_layout brand_consistency format_spec anatomy_photo medical_ad_compliance channel_fit price_terms_match final_visual'.split(' ').map((k) => [k, 95])));
  q(E, `select public.studio_set_stage('${cid}', 'review'); select 1;`);
  sql(`select public.agent_studio_submit_review('gpt-main', '${v}', ${sc}, 95, true);`);
  q(O, `select public.studio_submit_review('${v}', ${sc}, null, true, '[]', '시각'); select public.studio_decide('${v}', 'approve', '승인', 5);
    select public.studio_save_publish_plan('${cid}', ${lit({ channel: 'instagram_feed', caption: '칫솔질', account_ref: '본점', page_order: [2, 1], scheduled_at: '2030-01-02T01:00:00Z' })}); select 1;`);
  const out = await run<{ reasons: string[]; zip: number[]; bad: string[] }>(`
    const d = ${q(O, `select public.studio_get('${cid}')::text;`)}, plan = d.publish_plans[0], doc = d.versions[0].body;
    const link = ${q(O, `select json_object_agg(id, json_build_object('manifest_id', manifest_id, 'snapshot', snapshot)) from public.studio_publish_plans where content_id = '${cid}';`)}[plan.id];
    const post = P.postData(plan, link), gate = P.packageGate(d, plan, link, true), order = P.orderedPages(post.page_order, 2);
    const names = order.map((p, k) => P.packageFileName('x', k, p, true)), note = { name: 'x.txt', text: P.packageNote(d, post, gate, names) };
    const zip = (e) => P.buildPackageZip(doc, order, names, note, e, () => false, false), bad = [];
    const ok = await zip({ '${A}': await P.embedAsset('data:image/png;base64,${B64}') });
    // 서명만 맞는 손상·누락 원본 → ZIP 없음
    for (const e of [{ '${A}': 'data:image/png;base64,' + btoa('\\x89PNG\\x01') }, {}]) await zip(e).then(() => bad.push('zip'), (x) => bad.push(x.message));
    return { reasons: gate.reasons, zip: [...new Uint8Array(await ok.arrayBuffer())], bad };`);
  await Promise.all([br.close(), vite.close()]);
  expect(out.reasons).toEqual([]);
  expect(out.bad).toEqual(['원본을 PNG 렌더에 사용할 수 없음', '1쪽 원본 이미지 없음']);
  const z = Buffer.from(out.zip);
  const ents: [string, Buffer][] = [];
  for (let p = 0, n = 0, l = 0; z.readUInt32LE(p) === 0x04034b50; p += 30 + n + l) {
    [n, l] = [z.readUInt16LE(p + 26), z.readUInt32LE(p + 18)];
    ents.push([z.subarray(p + 30, p + 30 + n).toString(), z.subarray(p + 30 + n, p + 30 + n + l)]);
  }
  expect(ents.map((e) => e[0] + e[1].subarray(1, 4))).toEqual(['x_01_p2.pngPNG', 'x_02_p1.pngPNG', 'x.txt최']);
  expect(ents[2][1].toString()).toMatch(/^\[최종본][^]*본점 · 예정 2030-01-02T01:00:00\+00:00[^]*1\. x_01_p2\.png\n2\. x_02/);
});
