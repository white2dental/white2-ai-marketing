/* eslint-disable @typescript-eslint/no-explicit-any */ // 게시용 패키지 실제 UI 흐름: 로컬 DB·격리 메모리 저장소·Chromium(필수)
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { verifyAsset } from '../../netlify/lib/studio/assetVerify';
import { RATIO_PRESETS as R } from '../../src/lib/studio/formats';
import { REVIEW_CRITERIA } from '../../src/lib/studio/types';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const SB = 'http://127.0.0.1:9';
const [O, E] = ['00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000e2'];
const lit = (v: unknown) => (v == null ? 'null' : `$s$${typeof v === 'object' ? JSON.stringify(v) : v}$s$`);
const q = (u: string, s: string) => sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${u}', false); ${s}`).split('\n').pop()!;
const sub = (h: Record<string, string>) => JSON.parse(Buffer.from(h.authorization?.split('.')[1] ?? '', 'base64url').toString() || '{}').sub;
const store = new Map<string, Buffer>();
let plans = async (s: string) => s; // 발행 준비 응답 가로채기(지연·변조)
const pw: any = e2eEnabled ? createRequire(import.meta.url)('playwright') : null; // 미설치면 실패

it.skipIf(!e2eEnabled)('UI 업로드→서버 검증→편집→승인→ZIP, 원본 손상 시 해제', async () => {
  sql(`insert into auth.users (id) values ('${O}'), ('${E}') on conflict do nothing; update public.ai_agents set is_enabled = true where code = 'gpt-main';
    insert into public.admin_users (user_id, email, role, is_active) values ('${O}', 'o', 'owner', true), ('${E}', 'e', 'editor', true) on conflict do nothing;`);
  const cid = JSON.parse(q(E, `select public.studio_create(${lit({ title: '안내', deliverable: 'card_news', page_count: 2, brand: 'W', purpose: '안내', channel: 'instagram_feed', formats: [R['1:1']] })})::text;`)).content_id;
  const stage = (s: string) => `select public.studio_set_stage('${cid}', '${s}');`;
  q(E, `${stage('plan')} select public.studio_update_plan('${cid}', '{}', '{}'); ${stage('copy_concept')} ${stage('production')}`);
  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 } });
  await vite.listen();
  const br = await pw.chromium.launch();
  const open = async (u: string) => {
    const cx = await br.newContext({ acceptDownloads: true });
    const tok = `e.${Buffer.from(JSON.stringify({ sub: u })).toString('base64url')}.s`;
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: tok, refresh_token: 'r', expires_at: 2e9, user: { id: u } }));
    await cx.route(`${SB}/**`, async (r: any) => {
      const rq = r.request(), pn = new URL(rq.url()).pathname, h = rq.headers(), who = sub(h), path = pn.split('/content-studio/')[1];
      const ok = (body: string, status = 200) => r.fulfill({ status, body });
      try {
        if (pn.startsWith('/rest/v1/rpc/')) {
          const a = Object.entries(rq.postDataJSON() ?? {}).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
          return ok(q(who, `select coalesce(to_jsonb(public.${pn.slice(13)}(${a})), 'null')::text;`));
        }
        if (pn === '/rest/v1/studio_publish_plans') return ok(await plans(q(who, `select json_agg(t) from (select id, manifest_id, snapshot from public.studio_publish_plans) t;`)));
        if (pn === '/rest/v1/studio_release_manifests') return ok(q(who, `select json_agg(t) from (select id, manifest->'assets' as assets from public.studio_release_manifests) t;`));
        if (rq.method() === 'POST' && path) {
          const f = (await new Response(rq.postDataBuffer(), { headers: { 'content-type': h['content-type'] } }).formData()).get('') as File;
          const b = Buffer.from(await f.arrayBuffer());
          q(who, `insert into storage.objects (bucket_id, name, metadata) values ('content-studio', '${path}', ${lit({ size: b.length, mimetype: f.type, eTag: 'e1' })}); select 1;`);
          store.set(path, b);
          return ok(JSON.stringify({ Key: path }));
        }
        if (store.has(path) && q(who, `select count(*) from storage.objects where name = '${path}';`) === '1') return r.fulfill({ body: store.get(path), contentType: 'image/png' });
        return ok('{}', 404);
      } catch (e) {
        return ok(JSON.stringify({ message: String(e) }), 400);
      }
    });
    await cx.route('**/api/studio-asset-verify', async (r: any) => {
      const fetchFn = (async (u: string) => new Response(new Uint8Array(store.get(u.split('/content-studio/')[1]) ?? []), { headers: { etag: 'e1' } })) as unknown as typeof fetch;
      const res = await verifyAsset({ rpc: pgRpc, fetchFn, supabaseUrl: SB, serviceKey: 'test' }, r.request().postDataJSON().asset_id, sub(r.request().headers()));
      return r.fulfill({ status: res.ok ? 200 : 409, body: JSON.stringify(res) });
    });
    const p = await cx.newPage();
    await p.goto(`${vite.resolvedUrls!.local[0]}content-studio/${cid}`);
    return p;
  };
  try {
    const pe = await open(E);
    const solid = (c: string) => pe.evaluate((c: string) => {
      const x = document.createElement('canvas').getContext('2d')!;
      x.fillStyle = c;
      x.fillRect(0, 0, 300, 150);
      return x.canvas.toDataURL().slice(22);
    }, c).then((b: string) => Buffer.from(b, 'base64'));
    await pe.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: await solid('#0b0') });
    await pe.getByRole('button', { name: '업로드' }).click();
    await pe.getByText('서버 검증됨').waitFor();
    await pe.getByLabel('배경 이미지').selectOption(sql(`select id from public.content_assets where content_id = '${cid}';`));
    await pe.getByLabel('제목', { exact: true }).fill('칫솔질');
    await pe.locator('.studio-editor-preview image').waitFor({ state: 'attached' });
    await pe.getByRole('button', { name: '새 버전으로 저장' }).click();
    await pe.getByText('v1 기준으로 편집').waitFor();
    const v = sql(`select current_version_id from public.contents where id = '${cid}';`);
    const sc = lit(Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 95])));
    q(E, `${stage('review')} select 1;`);
    sql(`select set_config('w2.verified_agent', 'gpt-main', false); select public.agent_studio_submit_review('gpt-main', '${v}', ${sc}, 95, true);`);
    q(O, `select public.studio_submit_review('${v}', ${sc}, null, true, '[]', '시각'); select public.studio_decide('${v}', 'approve', '승인', 5);
      select public.studio_save_publish_plan('${cid}', ${lit({ channel: 'instagram_feed', caption: '하루 3번 칫솔질', hashtags: ['치과'], account_ref: '본점', page_order: [2, 1], scheduled_at: '2030-01-02T01:00:00Z' })}); select 1;`);
    // 관리자: 래스터 검증 후 최종본
    const po = await open(O);
    const st = po.getByRole('status').filter({ hasText: /최종본|검증 중|초안/ });
    const zipBtn = po.getByRole('button', { name: /ZIP 받기/ });
    await po.getByRole('tab', { name: '검수·승인' }).click();
    await st.filter({ hasText: '최종본 · 승인된 v1' }).waitFor({ timeout: 30_000 });
    const [dl] = await Promise.all([po.waitForEvent('download'), zipBtn.click()]);
    const f = await dl.path(), un = (...a: string[]) => execFileSync('unzip', a, { maxBuffer: 1e8 });
    const names = un('-Z1', f).toString().trim().split('\n');
    expect(names.map((n) => n.split('feed')[1])).toEqual(['_01_p2.png', '_02_p1.png', '_post.txt']);
    const [p2, p1, txt] = names.map((n) => un('-p', f, n));
    expect(txt.toString()).toMatch(/^\[최종본][^]*본점 · 예정 2030-01-02T01:00:00\+00:00[^]*1\. .*_01_p2\.png\n2\. .*_02_p1\.png[^]*하루 3번 칫솔질\n\n#치과$/);
    const green = (b: Buffer) => po.evaluate(async (s: string) => {
      const x = document.createElement('canvas').getContext('2d')!;
      x.drawImage(await createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob()), 0, 0);
      const [r, g, l] = x.getImageData(20, 20, 1, 1).data;
      return g - r > 80 && g - l > 80;
    }, b.toString('base64'));
    expect([await green(p2), await green(p1)]).toEqual([false, true]);
    const final = st.filter({ hasText: '최종본 · 승인된 v1' }), draft = (t: string) => st.filter({ hasText: t }).waitFor();
    let dls = 1;
    po.on('download', () => dls++);
    // 재조회 즉시 무효 + 오래된 응답(정상)이 새 응답(변조)을 덮지 못함
    plans = (s) => ((plans = async (t) => t.replaceAll('w2.publish_plan.v1', 'old')), new Promise((r) => setTimeout(() => r(s), 2500)));
    const again = po.getByRole('button', { name: '다시 확인' });
    await again.click();
    await draft('검증 중');
    expect(await zipBtn.isDisabled()).toBe(true);
    await again.click();
    await draft('현 승인본이 아닌 발행 준비');
    await po.waitForTimeout(3500);
    expect([await final.count(), await st.textContent()]).toEqual([0, expect.stringContaining('현 승인본이 아닌 발행 준비')]);
    plans = async (s) => s;
    await again.click();
    await final.waitFor({ timeout: 30_000 });
    // 열어 둔 화면: 같은 경로에 다른 정상 PNG → 내보내기 직전 재검증에서 차단, ZIP 미생성
    const key = [...store.keys()][0];
    store.set(key, await solid('#b00'));
    await zipBtn.click();
    await draft('PNG 검증 실패: 원본이 승인본과 다름(SHA-256 불일치)');
    expect([await final.count(), await zipBtn.isDisabled(), await po.getByRole('button', { name: '초안 텍스트 복사' }).count(), dls]).toEqual([0, true, 1, 1]);
    // 깨진 PNG → 새로고침 후에도 차단
    store.set(key, Buffer.from('\x89PNG\x01'));
    await po.reload();
    await po.getByRole('tab', { name: '검수·승인' }).click();
    await draft('외부 게시 금지 (PNG 검증 실패: 원본이 승인본과 다름(SHA-256 불일치))');
    expect(await zipBtn.isDisabled()).toBe(true);
  } finally {
    await Promise.all([br.close(), vite.close()]);
  }
});
