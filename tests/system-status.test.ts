import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '../netlify/functions/system-status';

const req = (headers: Record<string, string> = {}, method = 'GET') =>
  new Request('https://x.netlify.app/api/system-status', { method, headers });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('system-status function', () => {
  it('rejects requests without token', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://p.supabase.co');
    vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
    expect((await handler(req())).status).toBe(401);
  });

  it('rejects non-GET', async () => {
    expect((await handler(req({ authorization: 'Bearer t' }, 'POST'))).status).toBe(405);
  });

  it('rejects non-admin (profile null)', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://p.supabase.co');
    vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('null', { status: 200 })));
    expect((await handler(req({ authorization: 'Bearer t' }))).status).toBe(403);
  });

  it('returns only booleans for active admin, never values', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://p.supabase.co');
    vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
    vi.stubEnv('OPENAI_API_KEY', 'VALUE-MUST-NOT-LEAK');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ is_active: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const res = await handler(req({ authorization: 'Bearer user-token' }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('VALUE-MUST-NOT-LEAK');
    const body = JSON.parse(text);
    expect(body.server_env.OPENAI_API_KEY).toBe(true);
    expect(body.server_env.ANTHROPIC_API_KEY).toBe(false);
    expect(res.headers.get('cache-control')).toBe('no-store');
    // 사용자 토큰으로 Supabase 를 호출했는지
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer user-token');
  });

  it('maps upstream 401 to 401', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://p.supabase.co');
    vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    expect((await handler(req({ authorization: 'Bearer bad' }))).status).toBe(401);
  });
});
