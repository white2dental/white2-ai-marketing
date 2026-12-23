// /api/agent → 내부 개발 승인 라우팅(가상 토큰, 모의 DB)
import { expect, it, vi } from 'vitest';
import handler from '../netlify/functions/agent-api';

it('approve_dev_task 만 전용 RPC, 위임 꺼짐 403, 사람 전용 동작은 DB 호출 없음', async () => {
  const db = vi.fn<(url: string, init: { body: string }) => Promise<Response>>(async (url) =>
    Response.json(url.endsWith('dev_approve') ? { ok: false, error: 'DELEGATION_OFF' } : { ok: true }));
  vi.stubGlobal('fetch', db);
  vi.stubEnv('SUPABASE_URL', 'https://fake.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'not-a-real-key');
  const p_token = 'w2a_' + 'a'.repeat(64), p_args = { task_id: 't' }, got: number[] = [];
  for (const action of ['approve_dev_task', 'get_task', 'decide_approval', 'set_hold', 'retry_task']) {
    got.push((await handler(new Request('https://site.test', { method: 'POST', headers: { authorization: `Bearer ${p_token}` },
      body: JSON.stringify({ action, args: { ...p_args, via: 'worker_live' } }) }))).status);
  }
  expect(got).toEqual([403, 200, 400, 400, 400]);
  expect(db.mock.calls.map(([url, init]) => [url.split('/rpc/')[1], JSON.parse(init.body)])).toEqual([
    ['svc_agent_dev_approve', { p_token, p_args }], ['svc_agent_call', { p_token, p_action: 'get_task', p_args }]]);
});
