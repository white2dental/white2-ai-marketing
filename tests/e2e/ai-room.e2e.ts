/** AI 단톡방: 실제 DB 함수 + 실제 회의 진행 코드(모의 응답). 로컬 PostgreSQL 전용 */
import { expect, it } from 'vitest';
import { mockSpeak, runMeeting } from '../../netlify/lib/room/meeting';
import type { Provider } from '../../netlify/lib/worker/providers';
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
