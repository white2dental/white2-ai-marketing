/* eslint-disable @typescript-eslint/no-explicit-any */
/** 실제 화면(Chromium) + 로컬 DB 함수: 의뢰 등록 → 카피 저장 → 새로고침 → 다시 열기 → 수정 → 기획 화면 확인. 운영 접속 없음 */
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { e2eEnabled, sql } from './pgRpc';

const SB = 'http://127.0.0.1:9', E = '00000000-0000-0000-0000-0000000000f1', SHOTS = process.env.W2_E2E_SHOTS, T = `가상 칫솔질 안내 ${Date.now()}`;
const lit = (v: unknown) => (v == null ? 'null' : `$s$${typeof v === 'object' ? JSON.stringify(v) : v}$s$`);
const q = (s: string) => sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${E}', false); ${s}`).split('\n').pop()!;

it.skipIf(!e2eEnabled)('의뢰 → 카피 → 다시 열기', async () => {
  sql(`insert into auth.users (id) values ('${E}') on conflict do nothing; insert into public.admin_users (user_id, email, role, is_active) values ('${E}', 'q', 'editor', true) on conflict do nothing;`);
  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 } }), br = await (createRequire(import.meta.url)('playwright') as any).chromium.launch();
  try {
    await vite.listen();
    const cx = await br.newContext({ viewport: { width: 1280, height: 1100 } });
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: `e.${Buffer.from(JSON.stringify({ sub: E })).toString('base64url')}.s`, refresh_token: 'r', expires_at: 2e9, user: { id: E } }));
    let offline = false, hold: Promise<void> | null = null;
    await cx.route(`${SB}/**`, async (r: any) => {
      const pn = new URL(r.request().url()).pathname;
      if (pn === '/auth/v1/user') return r.fulfill({ body: JSON.stringify({ id: E }) });
      if (!pn.startsWith('/rest/v1/rpc/')) return r.fulfill({ body: '[]' });
      if (offline && pn.endsWith('studio_update_plan')) return r.abort();
      if (hold && pn.endsWith('studio_create')) await hold;
      const a = Object.entries(r.request().postDataJSON() ?? {}).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
      return r.fulfill({ body: q(`select coalesce(to_jsonb(public.${pn.slice(13)}(${a})), 'null')::text;`) });
    });
    const p = await cx.newPage(), btn = (name: string) => p.getByRole('button', { name }), copy = p.getByLabel('카피 초안');
    p.setDefaultTimeout(8_000);
    const shot = (n: string) => (SHOTS ? p.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true }) : null);
    await p.goto(`${vite.resolvedUrls!.local[0]}content-studio`);
    await btn('새 제작 의뢰').click();
    await p.getByLabel('주제(제목)').fill(T);
    await p.getByLabel('목적').fill('화면 시험');
    await p.locator('label', { hasText: /^채널/ }).locator('select').selectOption('instagram_story');
    await shot('1-brief');
    await btn('의뢰 등록').click();
    await p.getByText('의뢰를 등록했습니다').waitFor();
    await p.getByLabel('핵심 메시지').fill('하루 세 번 칫솔질');
    await copy.fill('식후 칫솔질\n부드러운 칫솔');
    offline = true;
    await btn('카피 저장').click();
    await p.getByText('연결할 수 없습니다').waitFor();
    expect(await copy.inputValue()).toBe('식후 칫솔질\n부드러운 칫솔');
    offline = false;
    await btn('카피 저장').click();
    await p.getByText('카피 초안을 저장했습니다').waitFor();
    await shot('2-saved');
    await p.reload();
    await copy.waitFor();
    expect(await copy.inputValue()).toBe('식후 칫솔질\n부드러운 칫솔');
    await btn('닫기').click();
    await btn(`${T} 카피 열기`).click();
    await copy.fill('식후 3분 안에 칫솔질');
    await btn('카피 저장').click();
    await p.getByText('카피 초안을 저장했습니다').waitFor();
    expect(JSON.parse(sql(`select jsonb_build_array(channel, formats->0->>'ratio', plan->>'key_message', concept->'copy') from public.studio_briefs b join public.contents c on c.id = b.content_id where c.title = '${T}';`)))
      .toEqual(['instagram_story', '9:16', '하루 세 번 칫솔질', ['식후 3분 안에 칫솔질']]);
    // 등록 응답이 늦는 동안 다른 의뢰에서 쓰기 시작 → 응답이 와도 화면·입력 유지
    let release!: () => void;
    hold = new Promise<void>((ok) => { release = ok; });
    p.on('dialog', (d: any) => d.accept());
    await btn('새 제작 의뢰').click();
    await p.getByLabel('주제(제목)').fill(`${T} 늦음`);
    await p.getByLabel('목적').fill('화면 시험');
    await btn('의뢰 등록').click();
    expect(await p.getByLabel('목적').isDisabled()).toBe(true);
    await p.getByRole('button', { name: `${T} 카피 열기`, exact: true }).click();
    await copy.fill('작성 중');
    release();
    await p.getByText(`‘${T} 늦음’ 의뢰가 등록되었습니다`).waitFor();
    await p.getByRole('button', { name: `${T} 늦음 카피 열기` }).waitFor();
    expect(await copy.inputValue()).toBe('작성 중');
    await shot('3-late');
    await copy.fill('식후 3분 안에 칫솔질');
    await p.setViewportSize({ width: 390, height: 900 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await shot('4-mobile');
    await p.getByRole('link', { name: '기획·제작 화면으로' }).click();
    await p.getByRole('tab', { name: '의뢰·기획' }).click();
    expect(await p.getByLabel('카피 후보').inputValue()).toBe('식후 3분 안에 칫솔질');
  } finally {
    await Promise.all([br.close(), vite.close()]);
  }
});
