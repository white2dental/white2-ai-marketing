// A/B 콘셉트 패널 브라우저 실증. Supabase 응답은 page.route 모의(네트워크·운영 DB·유료 호출 없음, 가상 값만).
// 실행: node scripts/browser-concept-preset.mjs (사전 설치 playwright)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const { chromium } = createRequire(import.meta.url)('playwright');
const SB = 'http://127.0.0.1:54399';
const APP = 'http://127.0.0.1:5183';
const vite = spawn('node_modules/.bin/vite', ['--port', '5183', '--strictPort', '--host', '127.0.0.1'], {
  env: { ...process.env, VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'sb_publishable_local_mock_only' }, stdio: 'pipe',
});
const mk = (id, stage, title) => ({ title, brief: {
  content_id: id, deliverable: 'card_news', brand: 'B', branch: null, purpose: `목적 ${id}`, channel: 'instagram_feed', formats: [{ ratio: '4:5', width: 1080, height: 1350 }],
  page_count: 4, audience: null, required_copy: [], price_terms: [], reference_notes: null, tone: null, prohibitions: [], delivery_formats: ['png'], stage,
  plan: { key_message: `메시지 ${id}` }, concept: { copy: [`${id} 카피 1`, `${id} 카피 2`], visual: `${id} 시각` }, task_id: null,
} });
const db = { c1: mk('c1', 'plan', '가상 주제 하나'), c2: mk('c2', 'copy_concept', '가상 주제 둘'), c3: mk('c3', 'production', '가상 주제 셋') };
const writes = [];
let user = 'u1';

async function main() {
  await new Promise((ok, no) => { vite.stdout.on('data', (b) => String(b).includes('Local') && ok()); vite.on('exit', no); });
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
  await page.route(`${SB}/**`, async (route) => {
    const fn = route.request().url().split('/rpc/')[1];
    const a = route.request().postDataJSON() ?? {};
    let body = fn ? [] : null;
    if (fn === 'get_my_admin_profile') body = { user_id: user, email: 'x@example.invalid', role: 'editor', role_rank: 20, is_active: true };
    if (fn === 'studio_get') {
      const c = db[a.p_content_id];
      body = { content: { id: a.p_content_id, title: c.title, current_version_id: null }, brief: c.brief, versions: [], assets: [], reviews: [], approvals: [], events: [], gate: null };
    }
    if (fn === 'studio_update_plan') {
      writes.push(a);
      Object.assign(db[a.p_content_id].brief, { plan: a.p_plan, concept: a.p_concept });
      body = { ok: true };
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  const login = async (uid) => {
    user = uid;
    await page.goto(APP);
    await page.evaluate((u) => localStorage.setItem('sb-127-auth-token', JSON.stringify({
      access_token: 'mock', refresh_token: 'mock', token_type: 'bearer', expires_in: 3600, expires_at: 4102444800, user: { id: u, aud: 'authenticated' },
    })), uid);
  };
  const open = async (id) => { await page.goto(`${APP}/content-studio/${id}`); await page.getByRole('tab', { name: '의뢰·기획' }).click(); };
  const text = (t) => page.getByText(t).waitFor();
  const val = (l) => page.getByLabel(l).inputValue();
  const VISUAL = '시각 콘셉트(사진·색·배치)';

  await login('u1');
  await open('c1');
  await text('반영본 없음');
  await page.getByLabel('B 캐릭터형').check();
  await page.getByLabel('숏폼 영상(9:16)').check();
  await page.getByLabel('숏폼 길이(초)').fill('40');
  assert.equal(await val('숏폼 길이(초)'), '20');
  const fix = page.getByRole('button', { name: '임시 초안으로 고정' });
  await fix.click();
  await page.getByRole('alert').filter({ hasText: '식별정보가 없는지 확인' }).waitFor(); // 확인 전 거부
  await page.getByLabel(/식별정보가 없음을 확인했습니다/).check();
  await fix.click();
  await text(/임시 초안 반영본: B 캐릭터형 · 숏폼 영상\(9:16\) · 20초/);
  await page.getByLabel('A 오브젝트형').check();
  await text('현재 선택이 반영본과 다름');
  await page.getByRole('button', { name: '반영본 복사' }).click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(clip, await page.getByLabel('반영본 지시문').innerText());
  assert.match(clip, /B 캐릭터형[\s\S]*1080×1920[\s\S]*16~20초: 정리/);

  // 기존 기획 입력란 끝에 붙여넣기 → 저장: 카피·시각 문구 보존 + 지시문 추가, 패널 자체 서버 쓰기 0건
  assert.equal(writes.length, 0);
  await page.getByLabel(VISUAL).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+V');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.waitForResponse((r) => r.url().endsWith('/rpc/studio_get'));
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].p_concept, { copy: ['c1 카피 1', 'c1 카피 2'], visual: `c1 시각\n${clip}` });
  assert.equal(writes[0].p_plan.key_message, '메시지 c1');

  // 재진입: 기획에 반영된 지시문·카피 유지, 반영본 동일
  await open('c1');
  assert.equal(await val(VISUAL), `c1 시각\n${clip}`);
  assert.equal(await val('카피 후보(한 줄에 하나)'), 'c1 카피 1\nc1 카피 2');
  assert.equal(await page.getByLabel('반영본 지시문').innerText(), clip);

  // 재마운트 없는 콘텐츠 전환(클라이언트 라우팅): 이전 콘텐츠 반영본·입력값 미표시
  await page.evaluate(() => { window.__same = 1; history.pushState({}, '', '/content-studio/c2'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.getByRole('heading', { name: '가상 주제 둘' }).waitFor();
  await text('반영본 없음');
  assert.equal(await page.getByLabel('반영본 지시문').count(), 0);
  assert.equal(await val(VISUAL), 'c2 시각');
  assert.equal(await page.evaluate(() => window.__same), 1);

  // 저장소에는 선택값만(제목·목적·지시문 전문 없음)
  const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('w2.studio')));
  assert.equal(stored.length, 1);
  assert.doesNotMatch(stored[0][1], /가상|목적|메시지|\[/);

  // 계정 전환: 이전 계정 초안 미표시 / 제작 단계: 고정 불가(복사만)
  await login('u2');
  await open('c1');
  await text('반영본 없음');
  await open('c3');
  await text('제작 단계 이후에는 반영본이 고정됩니다(복사만 가능).');
  assert.equal(await fix.count(), 0);
  assert.equal(writes.length, 1);
  await browser.close();
  console.log('browser-concept-preset: 통과');
}

main().then(() => vite.kill(), (e) => { console.error(e); vite.kill(); process.exit(1); });
