// /api/agent → 내부 개발 승인 라우팅(가상 토큰·키, 모의 Supabase)
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import handler from '../netlify/functions/agent-api';

const TOKEN = 'w2a_' + 'a'.repeat(64);
const args = { task_id: '11111111-1111-4111-8111-111111111111', head_sha: 'b'.repeat(40) };
const post = (action: string, a: unknown = args, token = TOKEN) =>
  handler(new Request('https://site.test/api/agent', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ action, args: a }) }));
let reply: unknown;
const fetchMock = vi.fn<(url: string, init: { body: string }) => Promise<Response>>(async () => new Response(JSON.stringify(reply)));

beforeEach(() => {
  reply = { ok: true };
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('SUPABASE_URL', 'https://fake.supabase.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'svc-test-not-a-real-key');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('approve_dev_task 는 전용 RPC 로만 가고 워커 표시는 제거된다', async () => {
  expect((await post('approve_dev_task', { ...args, via: 'worker_live', tick_id: 'x' })).status).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe('https://fake.supabase.test/rest/v1/rpc/svc_agent_dev_approve');
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ p_token: TOKEN, p_args: args });
});

it('기존 동작은 svc_agent_call 그대로', async () => {
  await post('heartbeat', {});
  expect(fetchMock.mock.calls[0][0]).toMatch(/\/rpc\/svc_agent_call$/);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ p_token: TOKEN, p_action: 'heartbeat', p_args: {} });
});

it.each([['DELEGATION_OFF', 403], ['AGENT_NOT_DELEGATED', 403], ['TOKEN_REVOKED', 401], ['RATE_LIMITED', 429], ['CI_NOT_PROVEN', 400]])(
  '거부 %s → HTTP %i', async (error, status) => {
    reply = { ok: false, error };
    const res = await post('approve_dev_task');
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(reply);
  });

it('토큰 형식 오류·목록 밖 승인 동작은 DB 호출 없이 거부', async () => {
  expect((await post('approve_dev_task', args, 'w2d_' + 'a'.repeat(64))).status).toBe(401);
  for (const a of ['decide_approval', 'set_hold', 'retry_task']) expect((await post(a)).status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('마이그레이션은 외부 호출·설정 변경 없이 작업·승인만 쓴다', () => {
  const sql = readFileSync('supabase/migrations/20261223000100_dev_internal_approval.sql', 'utf8').replace(/--.*$/gm, '');
  const written = [...sql.matchAll(/\b(?:insert into|update|delete from)\s+(public|private)\.(\w+)/g)].map((m) => m[2]);
  expect([...new Set(written)].sort()).toEqual(['agent_api_requests', 'agent_credentials', 'approvals', 'dev_approval_grants', 'work_tasks']);
  expect(sql).not.toMatch(/pg_net|http_post|dblink|system_settings|admin_users/);
});
