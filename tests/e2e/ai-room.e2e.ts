/** AI 단톡방: 실제 DB 함수 + 실제 회의 진행 코드(모의 응답). 로컬 PostgreSQL 전용 */
import { expect, it, vi } from 'vitest';
import { mockSpeak, runMeeting } from '../../netlify/lib/room/meeting';
import { handleKick, runWorkerChain } from '../../netlify/lib/worker/kick';
import type { FetchLike, Provider } from '../../netlify/lib/worker/providers';
import { SIGNATURE_HEADER, type WorkerRunReport } from '../../netlify/lib/worker/scheduler';
import { REVIEW_CRITERIA } from '../../src/lib/studio/types';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const U = '00000000-0000-0000-0000-0000000000e7';
const as = (q: string) => sql(`set role authenticated; do $$ begin perform set_config('request.jwt.claim.sub', '${U}', false); end $$; ${q}`);

it.skipIf(!e2eEnabled)('지시 → 회의 4발언 → 결론, 동시 실행 1회만, 중지 후 새 회의', async () => {
  sql(`insert into auth.users (id, email) values ('${U}', 'room-e2e@test.local'); insert into public.admin_users (user_id, email, role, is_active) values ('${U}', 'room-e2e@test.local', 'editor', true);`);
  const id = as("select public.room_send('1월 안건', false);");
  const both = await Promise.all([1, 2, 3].map(() => runMeeting(id, { rpc: pgRpc, speak: mockSpeak })));
  expect(both.sort()).toEqual(['done', 'not_started', 'not_started']);
  expect(as(`select string_agg(turn || speaker || is_mock, ',' order by turn) from public.ai_room_messages where room_id = '${id}';`))
    .toBe('0ownerfalse,1gpttrue,2geminitrue,3claudetrue,4gpttrue');

  as(`select public.room_send('이어서', false, '${id}');`);
  const stopped = await runMeeting(id, { rpc: pgRpc, speak: async (s, m) => { if (s.speaker === 'claude') as(`select public.room_stop('${id}');`); return mockSpeak(s, m); } });
  expect(stopped).toBe('stopped');
  expect(as(`select status || round || turn from public.ai_rooms where id = '${id}';`)).toBe('stopped22');

  as(`select public.room_send('다시', false, '${id}');`);
  let once = true;
  const flaky = async (...a: Parameters<typeof mockSpeak>) => { if (a[0].speaker === 'gemini' && once) { once = false; throw new Error('x'); } return mockSpeak(...a); };
  expect(await runMeeting(id, { rpc: pgRpc, speak: flaky })).toBe('failed');
  expect(await runMeeting(id, { rpc: pgRpc, speak: flaky })).toBe('done');
  expect(as(`select count(*) from public.ai_room_messages where room_id = '${id}' and round = 3;`)).toBe('5');
});

it.skipIf(!e2eEnabled)('실제 회의(가짜 AI): 4번 호출·정산되고, 회의 중 끼어들면 의견을 넣어 다시 회의한다', async () => {
  const cfg = (k: string, v: object) => sql(`update public.system_settings set value = value || '${JSON.stringify(v)}' where key = '${k}';`);
  sql(`insert into public.ai_models (platform_id, model_code, display_name, modality, pricing, is_enabled) select id, 'room-e2e', 'x', 'text', '{"input_usd":2,"output_usd":10}', true from public.ai_platforms where code in ('openai', 'anthropic');
    update public.ai_agents a set default_model_id = m.id from public.ai_models m where m.platform_id = a.platform_id and m.model_code = 'room-e2e';`);
  cfg('automation.worker', { emergency_stop: false });
  cfg('budget.limits', { daily_krw: 10000, per_task_krw: 500, per_call_max_krw: 220, usd_krw_rate: 1500 });
  cfg('budget.monthly_krw', { total: 10000, by_platform: { openai: 5000, anthropic: 5000, google: 5000 } });
  cfg('automation.ai_room', { enabled: true, monthly_krw: 5000, per_meeting_krw: 500, max_output_tokens: 1000 });
  const asked: string[] = [];
  let onAsk: (name: string) => void = () => {};
  const provider = (name: string): Provider => ({
    name: name as Provider['name'],
    complete: async (q) => {
      asked.push(`${name}:${q.model}`);
      onAsk(name);
      return { ok: true, text: `${name} 의견`, usage: { inputTokens: 100, outputTokens: 100 }, requestId: null, incomplete: false, stopReason: null };
    },
  });
  const go = (id: string) => runMeeting(id, { rpc: pgRpc, speak: mockSpeak, provider });
  const id = as("select public.room_send('실제 안건', true);");
  expect(await go(id)).toBe('done');
  expect(asked).toEqual(['openai:room-e2e', 'google:gemini-3.8-flash', 'anthropic:room-e2e', 'openai:room-e2e']);
  expect(as(`select string_agg(turn || speaker || is_mock, ',' order by turn) from public.ai_room_messages where room_id = '${id}';`))
    .toBe('0ownerfalse,1gptfalse,2geminifalse,3claudefalse,4gptfalse');
  expect(sql(`select count(*) || status from public.budget_reservations where result_ref = 'room:${id}:1' and usage_id is not null and acked_at is not null group by status;`)).toBe('4committed');

  as(`select public.room_send('이어서', true, '${id}');`);
  onAsk = (name) => { if (name === 'google') { onAsk = () => {}; as(`select public.room_send('이 의견도 넣어줘', true, '${id}');`); } };
  expect(await go(id)).toBe('stopped');
  expect(await go(id)).toBe('done');
  expect(as(`select string_agg(round || speaker, ',' order by round, turn) from public.ai_room_messages where room_id = '${id}' and round > 1;`))
    .toBe('2owner,2gpt,3owner,3gpt,3gemini,3claude,3gpt');
  expect(sql(`select count(*) from public.budget_reservations where result_ref like 'room:${id}:%' and status <> 'committed';`)).toBe('0');
});

it.skipIf(!e2eEnabled)('말 한 번 → 실제 회의 → 자동 제작 → 서로 검수 → 게시 준비에서 멈춘다(가짜 AI)', async () => {
  const cfg = (k: string, v: object) => sql(`update public.system_settings set value = value || '${JSON.stringify(v)}' where key = '${k}';`);
  sql(`update public.admin_users set role = 'owner' where user_id = '${U}';`);
  as("select public.collab_set_agent_enabled('gpt-main', true), public.collab_set_agent_enabled('claude-main', true);");
  cfg('automation.room_production', { enabled: true });
  cfg('automation.agent_api', { rate_limit_per_minute: 600 });
  cfg('automation.worker', { mode: 'live', enabled: true, emergency_stop: false, auto_review: true, max_tasks_per_tick: 2, max_reviews_per_tick: 2, max_output_tokens: 2000, call_timeout_seconds: 25, max_review_calls: 2 });
  let price = '19,000원';
  const text = (system: string, prompt: string) => {
    if (prompt.includes('결론을 내십시오')) return '3장으로 만들고 19,000원 이벤트를 알립니다.\n제작요청: {"make":true,"title":"시린 이 안내","channel":"threads","pages":3}';
    if (system.includes('치과 마케팅 회의')) return '의견입니다';
    if (system.includes('검수하는')) return '{"score": 93, "passed": true, "comment": "좋습니다"}';
    if (prompt.includes('최종 점검입니다')) return JSON.stringify({ scores: Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 95])), passed: true, issues: [], owner_concern: '', comment: '좋습니다' });
    if (prompt.includes('카드뉴스에 들어갈 글자')) {
      const p = price;
      price = '';
      return JSON.stringify({ ...(prompt.includes('[관리자 수정 요청] 전체를 금빛으로') && prompt.includes('[관리자가 본 초안]\n{') ? { design: 'ivory_gold' } : {}), pages: [{ headline: '찬물에 이가 시리신가요?' }, { headline: '이럴 때 확인하세요', body: `양치할 때 찌릿한지 살펴보세요 ${p}`.trim() }, { headline: '원인부터 확인하세요', cta: '예약 문의' }] });
    }
    return JSON.stringify({ caption: '찬바람이 불면 이가 시린 분들이 많습니다. 검진으로 원인을 먼저 확인해 보세요.', hashtags: ['시린이'], cta: '예약 문의' });
  };
  const provider = (name: string): Provider => ({
    name: name as Provider['name'],
    complete: async (r) => ({ ok: true, text: text(r.system, r.prompt), usage: { inputTokens: 500, outputTokens: 300 }, requestId: null, incomplete: false, stopReason: null }),
  });
  const id = as("select public.room_send('시린 이 검진을 권하는 카드뉴스를 만들어줘', true);");
  expect(await runMeeting(id, { rpc: pgRpc, speak: mockSpeak, provider })).toBe('done');
  expect(as(`select body from public.ai_room_messages where room_id = '${id}' and kind = 'conclusion';`)).toBe('3장으로 만들고 19,000원 이벤트를 알립니다.');
  const agents = ['claude-main', 'gpt-main'].map((code) => ({ code, token: as(`select public.auto_issue_agent_token('${code}', 'room', 7) ->> 'token';`) }));
  const state = () => sql(`select c.status || c.round from public.ai_room_productions p join public.studio_campaigns c on c.id = p.campaign_id where p.room_id = '${id}';`);
  expect(state()).toBe('producing1');
  // 한 번 부르면 정기 실행을 기다리지 않고 게시 준비까지 이어서 끝낸다
  cfg('automation.schedule', { enabled: true });
  const deploy = { id: 'e2e', context: 'production', published: true };
  const secret = 's'.repeat(32);
  let chain: Promise<WorkerRunReport[]> | undefined;
  const fetchFn: FetchLike = async (url, init) => {
    if (url !== 'https://x.example/api/collab-worker-run') return Response.json({ user_id: U, role: 'owner', is_active: true });
    chain = runWorkerChain({ body: String(init.body), signature: new Headers(init.headers).get(SIGNATURE_HEADER) }, { rpc: pgRpc, secret, agents, providerFor: provider }, deploy);
    return new Response(null, { status: 202 });
  };
  vi.stubEnv('SUPABASE_URL', 'https://db.example');
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
  const kicked = await handleKick(new Request('https://x.example/api/studio-kick', { method: 'POST', headers: { authorization: 'Bearer t' } }), { rpc: pgRpc, secret, siteUrl: 'https://x.example', deploy, fetchFn });
  expect(await kicked.json()).toEqual({ started: true, reason: null });
  const runs = (await chain)!;
  expect(runs.every((r) => r.status === 'completed')).toBe(true);
  // 회의에서 AI 가 지어낸 가격은 1회차에서 막히고, 스스로 고친 2회차가 통과한다
  expect(state()).toBe('ready2');
  expect(runs.length).toBeLessThanOrEqual(5);
  expect(sql("select count(*) from public.schedule_runs where status <> 'completed';")).toBe('0');
  expect(sql(`select pp.status || pp.channel from public.studio_publish_plans pp join public.studio_campaigns c on c.publish_plan_id = pp.id join public.ai_room_productions p on p.campaign_id = c.id where p.room_id = '${id}';`)).toBe('draftthreads');

  // 초안을 보고 고칠 점을 말하면 승인을 철회하고 그 부분만 다시 만든 뒤, 관리자가 확정한다
  as(`select public.room_revise('${id}', 1, '전체를 금빛으로 바꿔줘');`);
  expect(state()).toBe('producing3');
  expect(sql(`select string_agg(status::text, ',' order by created_at) from public.studio_publish_plans where content_id = (select c.content_id from public.ai_room_productions p join public.studio_campaigns c on c.id = p.campaign_id where p.room_id = '${id}');`)).toBe('cancelled');
  await handleKick(new Request('https://x.example/api/studio-kick', { method: 'POST', headers: { authorization: 'Bearer t' } }), { rpc: pgRpc, secret, siteUrl: 'https://x.example', deploy, fetchFn });
  await chain;
  expect(state()).toBe('ready3');
  const draft = sql(`select v.body::text from public.ai_room_productions p join public.studio_campaigns c on c.id = p.campaign_id join public.contents ct on ct.id = c.content_id join public.content_versions v on v.id = ct.current_version_id where p.room_id = '${id}';`);
  expect(JSON.parse(draft)).toMatchObject({ style: { design: 'ivory_gold' }, brand: { accent: '#8F6A24', name: '화이트이치과' } });
  as(`select public.room_confirm('${id}', 1);`);
  expect(sql(`select (confirmed_at is not null) || ':' || (edits -> 0 ->> 'text') from public.ai_room_productions where room_id = '${id}';`)).toBe('true:전체를 금빛으로 바꿔줘');
}, 120_000);
