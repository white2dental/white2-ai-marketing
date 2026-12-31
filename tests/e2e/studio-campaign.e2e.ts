/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 지시 1개 → 게시 준비 E2E: 실제 화면 + 실제 워커 엔진(live 경로, 예산 예약·정산 포함) + 로컬 DB. AI 응답만 가짜(네트워크·비용 없음).
 */
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { runTick } from '../../netlify/lib/worker/engine';
import type { Provider } from '../../netlify/lib/worker/providers';
import { REVIEW_CRITERIA } from '../../src/lib/studio/types';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const SB = 'http://127.0.0.1:9', O = '00000000-0000-0000-0000-0000000000c1';
const lit = (v: unknown) => (v == null ? 'null' : `$s$${typeof v === 'object' ? JSON.stringify(v) : v}$s$`);
const q = (s: string) => sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${O}', false); ${s}`).split('\n').pop()!;
const pw: any = e2eEnabled ? createRequire(import.meta.url)('playwright') : null;

let concern = '검진 비용 안내가 실제와 같은지 확인이 필요합니다';
const answer = (system: string, prompt: string): string => {
  if (system.includes('검수하는')) return '{"score": 93, "passed": true, "comment": "지시와 맞습니다"}';
  if (prompt.includes('최종 점검입니다')) {
    return JSON.stringify({ scores: Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 95])), passed: true, issues: [], owner_concern: concern, comment: '좋습니다' });
  }
  if (prompt.includes('카드뉴스에 들어갈 글자')) {
    return JSON.stringify({ pages: [
      { eyebrow: '겨울철 치아 관리', headline: '찬물에 이가 시리신가요?', body: '시린 이는 여러 원인으로 생길 수 있습니다' },
      { headline: '이럴 때 확인하세요', items: ['찬물이 닿을 때 시려요', '양치할 때 찌릿해요', '잇몸이 내려간 것 같아요'] },
      { headline: '원인부터 확인하세요', body: '검진으로 상태를 살핀 뒤 알맞은 방법을 안내해 드립니다', cta: '검진 예약 문의' }] });
  }
  return JSON.stringify({ caption: '찬바람이 불면 이가 시린 분들이 많습니다. 원인은 사람마다 다를 수 있으니 검진으로 먼저 확인해 보세요.', hashtags: ['시린이', '치과검진', '겨울철치아관리'], cta: '검진 예약 문의' });
};
const provider = {
  complete: async (r: { system: string; prompt: string }) => ({ ok: true, text: answer(r.system, r.prompt), usage: { inputTokens: 900, outputTokens: 400 }, incomplete: false, requestId: 'fake', httpStatus: 200 }),
} as unknown as Provider;

it.skipIf(!e2eEnabled)('화면에서 지시 1개 → AI 동시 제작·교차 검수 → 문제면 질문, 답하면 게시 준비까지', async () => {
  sql(`insert into auth.users (id) values ('${O}') on conflict do nothing;
    insert into public.admin_users (user_id, email, role, is_active) values ('${O}', 'c', 'owner', true) on conflict do nothing;`);
  q(`select public.collab_set_agent_enabled('gpt-main', true), public.collab_set_agent_enabled('claude-main', true);`);
  const agents = ['claude-main', 'gpt-main'].map((code) => ({ code, token: q(`select public.auto_issue_agent_token('${code}', 'camp', 7) ->> 'token';`) }));
  q(`select public.auto_set_agent_model('claude-main', 'camp-a', 'A', 3, 15), public.auto_set_agent_model('gpt-main', 'camp-o', 'O', 3, 15);`);
  // 운영과 같은 한도(호출당 220원·작업당 500원, 한 번에 작업 1개·검수 1개)
  const saved = sql(`select jsonb_object_agg(key, value)::text from public.system_settings where key in ('automation.agent_api', 'budget.limits', 'budget.monthly_krw', 'automation.worker');`);
  sql(`update public.system_settings set value = value || '{"rate_limit_per_minute":600}' where key = 'automation.agent_api';
    update public.system_settings set value = '{"daily_krw":3000,"per_task_krw":500,"per_call_max_krw":220,"usd_krw_rate":1500}' where key = 'budget.limits';
    update public.system_settings set value = value || '{"total":100000,"by_platform":{"openai":100000,"anthropic":100000}}' where key = 'budget.monthly_krw';
    update public.system_settings set value = value || '{"mode":"live","enabled":true,"emergency_stop":false,"auto_review":true,"max_tasks_per_tick":1,"max_reviews_per_tick":1,"max_output_tokens":2000,"call_timeout_seconds":25,"max_review_calls":2}' where key = 'automation.worker';`);
  const tick = async () => {
    const r = await runTick({ rpc: pgRpc, agents, providerFor: () => provider, executorRef: 'camp' }, { trigger: 'test' });
    expect([r.started, r.events.filter((e) => e.kind === 'error' || e.kind === 'failed')]).toEqual([true, []]);
    return r.events.filter((e) => e.kind !== 'skipped').map((e) => e.kind).join('+');
  };

  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 } }), br = await pw.chromium.launch();
  try {
    await vite.listen();
    const cx = await br.newContext({ viewport: { width: 390, height: 844 } });
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: `e.${Buffer.from(JSON.stringify({ sub: O })).toString('base64url')}.s`, refresh_token: 'r', expires_at: 2e9, user: { id: O } }));
    await cx.route(`${SB}/**`, async (r: any) => {
      const pn = new URL(r.request().url()).pathname;
      if (pn === '/auth/v1/user') return r.fulfill({ body: JSON.stringify({ id: O }) });
      if (!pn.startsWith('/rest/v1/rpc/')) return r.fulfill({ body: '[]' });
      const a = Object.entries(r.request().postDataJSON() ?? {}).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
      return r.fulfill({ body: q(`select coalesce(to_jsonb(public.${pn.slice(13)}(${a})), 'null')::text;`) });
    });
    const p = await cx.newPage();
    p.setDefaultTimeout(15_000);
    await p.goto(`${vite.resolvedUrls!.local[0]}content-studio`);
    await p.getByLabel('지시', { exact: true }).fill('겨울철 시린 이가 고민인 직장인에게 검진을 권하는 카드뉴스를 만들어줘');
    await p.getByLabel('장수').fill('3');
    await p.getByRole('button', { name: '지시 보내기' }).click();
    const row = p.getByTestId('campaign').first();
    await row.getByText('제작 중').waitFor();
    const shot = async (n: number) => {
      if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}/campaign-${n}.png`, fullPage: true });
    };
    await shot(1);

    const log: string[] = [];
    const until = async (want: string) => {
      for (let i = 0; i < 8 && sql(`select status from public.studio_campaigns order by created_at desc limit 1;`) !== want; i++) log.push(await tick());
      await p.reload();
    };
    await until('blocked');
    await row.getByText('확인 필요').waitFor();
    await row.getByText('검진 비용 안내가 실제와 같은지').waitFor();
    await shot(2);
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    concern = '';
    await row.getByLabel('답변이나 수정 방향').fill('비용 안내는 빼 주세요');
    await row.getByRole('button', { name: '반영해서 다시 만들기' }).click();
    await row.getByText('제작 중').waitFor();
    log.push('|');
    await until('ready');
    await row.getByText('게시 준비 완료 (업로드 미연동)').waitFor();
    console.warn(`워커 실행: ${log.join(' ')}`);
    expect(sql(`select pp.status || ':' || pp.caption from public.studio_publish_plans pp join public.studio_campaigns c on c.publish_plan_id = pp.id order by c.created_at desc limit 1;`)).toContain('draft:찬바람이');
    if (process.env.SHOT) {
      await row.getByRole('link').click();
      await p.getByRole('tab', { name: /제작/ }).click();
      await shot(3);
    }
  } finally {
    await br.close();
    await vite.close();
    sql(`update public.system_settings s set value = x.value from jsonb_each($s$${saved}$s$::jsonb) x where s.key = x.key;`);
  }
}, 120_000);
