/** AI 단톡방: 실제 DB 함수 + 실제 회의 진행 코드(모의 응답). 로컬 PostgreSQL 전용 */
import { expect, it } from 'vitest';
import { mockSpeak, runMeeting } from '../../netlify/lib/room/meeting';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const U = '00000000-0000-0000-0000-0000000000e7';
const as = (q: string) => sql(`set role authenticated; do $$ begin perform set_config('request.jwt.claim.sub', '${U}', false); end $$; ${q}`);

it.skipIf(!e2eEnabled)('지시 → 회의 4발언 → 결론, 동시 실행 1회만, 중지 후 새 회의', async () => {
  sql(`insert into auth.users (id, email) values ('${U}', 'room-e2e@test.local'); insert into public.admin_users (user_id, email, role, is_active) values ('${U}', 'room-e2e@test.local', 'editor', true);`);
  const id = as("select public.room_send('1월 안건');");
  const both = await Promise.all([1, 2, 3].map(() => runMeeting(id, { rpc: pgRpc, speak: mockSpeak })));
  expect(both.sort()).toEqual(['done', 'not_started', 'not_started']);
  expect(as(`select string_agg(turn || speaker || is_mock, ',' order by turn) from public.ai_room_messages where room_id = '${id}';`))
    .toBe('0ownerfalse,1gpttrue,2geminitrue,3claudetrue,4gpttrue');

  as(`select public.room_send('이어서', '${id}');`);
  const stopped = await runMeeting(id, { rpc: pgRpc, speak: async (s, m) => { if (s.speaker === 'claude') as(`select public.room_stop('${id}');`); return mockSpeak(s, m); } });
  expect(stopped).toBe('stopped');
  expect(as(`select status || round || turn from public.ai_rooms where id = '${id}';`)).toBe('stopped22');

  as(`select public.room_send('다시', '${id}');`);
  let once = true;
  const flaky = async (...a: Parameters<typeof mockSpeak>) => { if (a[0].speaker === 'gemini' && once) { once = false; throw new Error('x'); } return mockSpeak(...a); };
  expect(await runMeeting(id, { rpc: pgRpc, speak: flaky })).toBe('failed');
  expect(await runMeeting(id, { rpc: pgRpc, speak: flaky })).toBe('done');
  expect(as(`select count(*) from public.ai_room_messages where room_id = '${id}' and round = 3;`)).toBe('5');
});
