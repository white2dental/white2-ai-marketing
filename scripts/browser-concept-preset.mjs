// A/B 콘셉트 패널 브라우저 실증. Supabase 응답은 page.route 모의(운영 DB·유료 호출 없음, 가상 값만). 실행: node scripts/browser-concept-preset.mjs
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const { chromium } = createRequire(import.meta.url)('playwright');
const SB = 'http://127.0.0.1:54399';
const APP = 'http://127.0.0.1:5183';
const vite = spawn('node_modules/.bin/vite', ['--port', '5183', '--strictPort', '--host', '127.0.0.1'], {
  env: { ...process.env, VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'sb_publishable_local_mock_only' }, stdio: 'pipe',
});
const mk = (id, stage) => ({ title: `가상 주제 ${id}`, brief: {
  content_id: id, deliverable: 'card_news', brand: 'B', branch: null, purpose: `목적 ${id}`, channel: 'instagram_feed', formats: [{ ratio: '4:5', width: 1080, height: 1350 }],
  page_count: 4, audience: null, required_copy: [], price_terms: [], reference_notes: null, tone: null, prohibitions: [], delivery_formats: ['png'], stage,
  plan: { key_message: `메시지 ${id}` }, concept: { copy: [`${id} 카피 1`, `${id} 카피 2`], visual: `${id} 시각` }, task_id: null,
} });
const db = { c1: mk('c1', 'plan'), c2: mk('c2', 'copy_concept'), c3: mk('c3', 'production') };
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
  const sess = (u) => ({ access_token: 'mock', refresh_token: 'mock', token_type: 'bearer', expires_in: 3600, expires_at: 4102444800, user: { id: u, aud: 'authenticated' } });
  const login = async (uid) => {
    user = uid;
    await page.goto(APP);
    await page.evaluate((x) => localStorage.setItem('sb-127-auth-token', JSON.stringify(x)), sess(uid));
  };
  const tab = () => page.getByRole('tab', { name: '의뢰·기획' }).click();
  const open = async (id) => { await page.goto(`${APP}/content-studio/${id}`); await tab(); };
  const route = async (id) => { // 재마운트 없는 전환
    await page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')); }, `/content-studio/${id}`);
    await page.getByRole('heading', { name: `가상 주제 ${id}` }).waitFor();
    await tab();
  };
  const val = (l) => page.getByLabel(l).inputValue();
  const directive = () => page.getByLabel('제작 지시문').innerText();
  const copyBtn = page.getByRole('button', { name: '지시문 복사' });
  const confirmBox = page.getByLabel(/식별정보가 없음을 확인했습니다/);
  const saveBtn = page.getByRole('button', { name: '저장', exact: true });
  const refused = () => page.getByRole('status').filter({ hasText: '식별정보가 없음을 확인' }).waitFor();
  const VISUAL = '시각 콘셉트(사진·색·배치)';

  await login('u1');
  await open('c1');
  await page.getByLabel('B 캐릭터형').check();
  await page.getByLabel('숏폼 영상(9:16)').check();
  await page.getByLabel('숏폼 길이(초)').fill('40');
  await copyBtn.click();
  await refused(); // 확인 전 거부
  await confirmBox.check();
  await copyBtn.click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(clip, await directive());
  assert.match(clip, /B 캐릭터형[\s\S]*1080×1920[\s\S]*16~20초: 정리[\s\S]*접근·실물 연동 미확인/);

  // 기존 기획 입력란 끝에 붙여넣기 → 기존 저장: 카피·시각 문구 보존 + 지시문 추가, 패널 자체 서버 쓰기 0건
  assert.equal(writes.length, 0);
  await page.getByLabel(VISUAL).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+V');
  await saveBtn.click();
  await page.waitForResponse((r) => r.url().endsWith('/rpc/studio_get'));
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].p_concept, { copy: ['c1 카피 1', 'c1 카피 2'], visual: `c1 시각\n${clip}` });
  assert.equal(writes[0].p_plan.key_message, '메시지 c1');

  // 같은 계정·콘텐츠에서 핵심 메시지가 바뀌면 이전 확인은 무효 → 복사 거부
  assert.equal(await confirmBox.isChecked(), true);
  await page.getByLabel('핵심 메시지', { exact: true }).fill('메시지 c1 수정');
  await saveBtn.click();
  await page.getByLabel('제작 지시문').filter({ hasText: '메시지 c1 수정' }).waitFor();
  assert.equal(await confirmBox.isChecked(), false);
  await copyBtn.click();
  await refused();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), clip);

  // 콘텐츠 전환(재마운트 없음): 이전 콘텐츠 선택·입력값 미표시, 되돌아오면 세션 내 선택 유지
  await page.evaluate(() => { window.__same = 1; });
  await route('c2');
  assert.match(await directive(), /A 오브젝트형 · 카드뉴스·피드\(4:5\)[\s\S]*\[주제\] 가상 주제 c2/);
  assert.equal(await val(VISUAL), 'c2 시각');
  await route('c1');
  assert.match(await directive(), /B 캐릭터형[\s\S]*메시지 c1 수정/);
  assert.equal(await page.evaluate(() => window.__same), 1);
  assert.deepEqual(await page.evaluate(() => Object.keys({ ...localStorage, ...sessionStorage }).filter((k) => !k.startsWith('sb-'))), []);

  // 재진입(새로고침): 기획에 반영된 지시문·카피 유지, 선택은 세션 초안이라 기본값
  await open('c1');
  assert.equal(await val(VISUAL), `c1 시각\n${clip}`);
  assert.match(await directive(), /A 오브젝트형/);

  // 새로고침 없는 계정 전환: u1 의 B 선택·미저장 문구·확인 상태가 u2 화면에 남지 않음
  await page.getByRole('radio', { name: 'B 캐릭터형' }).check();
  await page.getByLabel(VISUAL).fill('u1 미저장 문구');
  await confirmBox.check();
  user = 'u2';
  await page.evaluate((x) => { // 상위 AccessGate 가 하위 화면을 내리는지 기록 후 다른 탭 로그인처럼 u2 SIGNED_IN 전달
    window.__same = 2;
    new MutationObserver(() => { if (document.body.innerText.includes('인증 상태 확인 중')) window.__gate = 1; }).observe(document.body, { childList: true, subtree: true });
    new BroadcastChannel('sb-127-auth-token').postMessage({ event: 'SIGNED_IN', session: x });
  }, sess('u2'));
  await page.waitForResponse((r) => r.url().endsWith('/rpc/get_my_admin_profile'));
  await page.getByRole('heading', { name: '가상 주제 c1' }).waitFor();
  await tab();
  assert.deepEqual(await page.evaluate(() => [window.__same, window.__gate]), [2, 1]);
  assert.match(await directive(), /A 오브젝트형/);
  assert.equal(await val(VISUAL), `c1 시각\n${clip}`);
  assert.equal(await confirmBox.isChecked(), false);

  // 제작 단계: 기획 저장 불가, 복사만
  await open('c3');
  assert.equal(await saveBtn.count(), 0);
  await confirmBox.check();
  await copyBtn.click();
  await page.getByRole('status').filter({ hasText: '기획 반영 불가' }).waitFor();
  assert.equal(writes.length, 2);
  await browser.close();
  console.log('browser-concept-preset: 통과');
}

main().then(() => vite.kill(), (e) => { console.error(e); vite.kill(); process.exit(1); });
