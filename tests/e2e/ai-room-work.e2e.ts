/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 단톡방 결론 → 글 제작 E2E: 실제 화면 + 실제 회의 진행 코드 + 실제 워커 엔진(live 경로, 예산 예약·정산 포함) + 로컬 DB.
 * AI 응답만 가짜(네트워크·비용 없음). 회의 → 결론에서 골라 OK → 작업 2건 → Gemini·Claude 작성 → 다른 AI 검수 → 재작업 → 승인 대기
 */
import { createRequire } from 'node:module';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { runMeeting } from '../../netlify/lib/room/meeting';
import { runTick } from '../../netlify/lib/worker/engine';
import type { Provider } from '../../netlify/lib/worker/providers';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const SB = 'http://127.0.0.1:9', O = '00000000-0000-0000-0000-0000000000d1';
const lit = (v: unknown) => (v == null ? 'null' : `$s$${typeof v === 'object' ? JSON.stringify(v) : v}$s$`);
const q = (s: string) => sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${O}', false); ${s}`).split('\n').pop()!;
const pw: any = e2eEnabled ? createRequire(import.meta.url)('playwright') : null;
const cfg = (k: string, v: object) => sql(`update public.system_settings set value = value || '${JSON.stringify(v)}' where key = '${k}';`);

it.skipIf(!e2eEnabled)('회의 → 결론에서 골라 OK → 글 2건 작성·교차 검수·재작업 → 승인 대기', async () => {
  sql(`insert into auth.users (id) values ('${O}') on conflict do nothing;
    insert into public.admin_users (user_id, email, role, is_active) values ('${O}', 'w', 'owner', true) on conflict do nothing;`);
  const before = sql(`select coalesce(jsonb_agg(jsonb_build_object('id', id, 'm', default_model_id, 'on', is_enabled)), '[]')::text from public.ai_agents;`);
  const codes = ['gpt-main', 'claude-main', 'gemini-main'];
  q(codes.map((c) => `select public.collab_set_agent_enabled('${c}', true); select public.auto_set_agent_model('${c}', 'work-e2e', 'W', 1.5, 7.5);`).join(''));
  sql(`update public.agent_credentials set revoked_at = now() where revoked_at is null;`); // 앞 시험이 남긴 토큰(에이전트당 2개 한도)
  const agents = codes.map((code) => ({ code, token: q(`select public.auto_issue_agent_token('${code}', 'work', 7) ->> 'token';`) }));
  // 운영과 같은 한도(호출당 220원·작업당 500원, 한 번에 작업 1개·검수 1개)
  const saved = sql(`select jsonb_object_agg(key, value)::text from public.system_settings where key like 'automation.%' or key like 'budget.%';`);
  cfg('automation.agent_api', { rate_limit_per_minute: 600 });
  cfg('budget.limits', { daily_krw: 3000, per_task_krw: 500, per_call_max_krw: 220, usd_krw_rate: 1500 });
  cfg('budget.monthly_krw', { total: 80000, by_platform: { openai: 40000, anthropic: 40000, google: 5000 } });
  cfg('automation.worker', { mode: 'live', enabled: true, emergency_stop: false, auto_review: true, max_tasks_per_tick: 1, max_reviews_per_tick: 1, max_output_tokens: 2000, call_timeout_seconds: 25, max_review_calls: 2 });
  cfg('automation.ai_room', { enabled: true, monthly_krw: 10000, per_meeting_krw: 300, max_output_tokens: 3000 });
  cfg('automation.ai_room_work', { enabled: true });

  const wrote: string[] = [], reviewed: string[] = [];
  const provider = (name: string) => ({
    name,
    complete: async (r: { system: string; prompt: string }) => {
      const kind = /\[(전략 기획|긴 글)\]/.exec(r.prompt)?.[1];
      let text = `${name} 의견`;
      if (r.system.includes('검수하는')) {
        const again = r.prompt.includes('다시 쓴 글') || kind === '전략 기획';
        reviewed.push(`${kind}:${name}:${again}`);
        text = JSON.stringify({ score: again ? 92 : 55, passed: again, comment: again ? '지시와 맞습니다' : '마무리 문단이 없습니다' });
      } else if (kind) {
        wrote.push(`${kind}:${name}`);
        expect(r.prompt).toContain('openai 의견'); // 회의 결론
        expect(r.prompt).toContain('1월 임플란트 상담 안내'); // 관리자 지시
        text = kind === '전략 기획' ? '전략안 본문' : r.prompt.includes('마무리 문단이 없습니다') ? '다시 쓴 글' : '첫 글';
      }
      return { ok: true, text, usage: { inputTokens: 900, outputTokens: 400 }, incomplete: false, requestId: null, stopReason: null };
    },
  }) as unknown as Provider;
  const meet = (id: string) => runMeeting(id, { rpc: pgRpc, speak: async () => { throw new Error('모의 금지'); }, provider });

  Object.assign(process.env, { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'test-anon' });
  const vite = await createServer({ server: { port: 0 } }), br = await pw.chromium.launch();
  try {
    await vite.listen();
    const cx = await br.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await cx.addInitScript((s: string) => localStorage.setItem('sb-127-auth-token', s),
      JSON.stringify({ access_token: `e.${Buffer.from(JSON.stringify({ sub: O })).toString('base64url')}.s`, refresh_token: 'r', expires_at: 2e9, user: { id: O } }));
    await cx.route(`${SB}/**`, async (r: any) => {
      const u = new URL(r.request().url()), pn = u.pathname;
      const table = /^\/rest\/v1\/(ai_rooms|ai_room_messages|ai_room_productions|system_settings)$/.exec(pn)?.[1];
      if (table) {
        const where = ['key', 'room_id'].filter((k) => u.searchParams.has(k)).map((k) => `where ${k} = '${u.searchParams.get(k)!.slice(3)}'`).join('');
        const order = table === 'ai_room_messages' ? 'order by round, turn' : '';
        return r.fulfill({ body: q(`select coalesce(jsonb_agg(x), '[]')::text from (select ${u.searchParams.get('select')} from public.${table} ${where} ${order}) x;`) });
      }
      if (pn === '/auth/v1/user') return r.fulfill({ body: JSON.stringify({ id: O }) });
      if (!pn.startsWith('/rest/v1/rpc/')) return r.fulfill({ body: '[]' });
      const a = Object.entries(r.request().postDataJSON() ?? {}).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
      return r.fulfill({ body: q(`select coalesce(to_jsonb(public.${pn.slice(13)}(${a})), 'null')::text;`) });
    });
    await cx.route(/\/api\/(ai-room-run|studio-kick)$/, (r: any) => r.fulfill({ status: 202, body: '' }));
    const p = await cx.newPage();
    p.setDefaultTimeout(15_000);
    const shot = async (n: number) => {
      if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}/work-${n}.png`, fullPage: true });
      expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    };
    await p.goto(`${vite.resolvedUrls!.local[0]}collaboration/room`);
    await p.getByLabel('할 말').fill('1월 임플란트 상담 안내를 준비해줘');
    await p.getByRole('button', { name: '회의 시작' }).click();
    await p.getByText('회의 여는 중').first().waitFor();
    const room = sql(`select id from public.ai_rooms order by created_at desc limit 1;`);
    const count = () => sql(`select count(*) from public.work_tasks where input ->> 'room_id' = '${room}';`);
    expect(await meet(room)).toBe('done');
    expect(count()).toBe('0'); // 회의만으로는 등록되지 않는다
    await p.getByRole('button', { name: '분석·전략·긴 글 맡기기' }).click();
    await p.getByRole('checkbox', { name: '전략 기획' }).click();
    await p.getByRole('checkbox', { name: '긴 글' }).click();
    await shot(1);
    await p.getByRole('button', { name: 'OK, 글 쓰기' }).click();
    await p.getByText('작업 보기').first().waitFor();
    expect(count()).toBe('2');

    const DONE = 'long_form:awaiting_approval,strategy:awaiting_approval';
    const states = () => sql(`select string_agg(work_type || ':' || t.status, ',' order by work_type) from public.ai_room_works w join public.work_tasks t on t.id = w.task_id where w.room_id = '${room}';`);
    for (let i = 0; i < 8 && states() !== DONE; i++) {
      const r = await runTick({ rpc: pgRpc, agents, providerFor: provider, executorRef: 'work' }, { trigger: 'test' });
      expect([r.started, r.events.filter((e) => e.kind === 'error' || e.kind === 'failed')]).toEqual([true, []]);
    }
    expect(states()).toBe(DONE);
    expect(wrote.sort()).toEqual(['긴 글:anthropic', '긴 글:anthropic', '전략 기획:google']);
    expect(reviewed).toHaveLength(3);
    for (const x of reviewed) expect(x).not.toMatch(/긴 글:anthropic|전략 기획:google/); // 자기 검수 없음
    expect(sql(`select count(*) from public.budget_reservations b join public.work_tasks t on t.id = b.task_id where t.input ->> 'room_id' = '${room}' and (b.status <> 'committed' or b.acked_at is null);`)).toBe('0');

    await p.reload();
    await p.getByText('확인하고 승인').first().waitFor();
    await p.getByText('결과 보기').first().click();
    await p.getByText('다시 쓴 글').waitFor();
    await shot(2);
    await p.getByRole('link', { name: '확인하고 승인' }).first().click();
    await p.getByText('이 작업을 만든 회의 보기').waitFor();
    await shot(3);
  } finally {
    await br.close();
    await vite.close();
    sql(`update public.agent_credentials set revoked_at = now() where label = 'work' and revoked_at is null;
      update public.system_settings s set value = k.value from jsonb_each('${saved.replace(/'/g, "''")}') k where k.key = s.key;
      update public.ai_agents a set is_enabled = (k ->> 'on')::boolean, default_model_id = (k ->> 'm')::uuid from jsonb_array_elements('${before}') k where (k ->> 'id')::uuid = a.id;`);
  }
}, 120_000);
