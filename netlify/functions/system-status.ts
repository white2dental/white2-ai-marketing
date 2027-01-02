/**
 * GET /api/system-status
 *
 * 로그인한 "활성 관리자"에게만 서버 환경변수의 설정 여부(boolean)를 반환합니다.
 * 값은 절대 반환/로그하지 않습니다. 외부 유료 API를 호출하지 않습니다.
 *
 * 인증: Authorization: Bearer <Supabase access token>
 *  → Supabase PostgREST 의 get_my_admin_profile() 을 사용자 토큰으로 호출해
 *    토큰 유효성(JWT 검증)과 관리자 활성 여부를 동시에 확인합니다.
 */

const SERVER_ENV_KEYS = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'AGENT_TOKEN_GPT_MAIN',
  'AGENT_TOKEN_CLAUDE_MAIN',
  'AGENT_TOKEN_GEMINI_MAIN',
  'SCHEDULER_TRIGGER_SECRET',
  'DEVLOOP_ROUTINE_FIRE_URL',
  'DEVLOOP_ROUTINE_TOKEN',
  'DEVLOOP_GITHUB_TOKEN',
] as const;

const PUBLIC_BUILD_KEYS = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'] as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function isSet(name: string): boolean {
  const v = process.env[name];
  return typeof v === 'string' && v.trim().length > 0;
}

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'GET') return json(405, { ok: false, error: 'method_not_allowed' });

  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return json(401, { ok: false, error: 'unauthorized' });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return json(503, { ok: false, error: 'server_not_configured' });

  let profile: { is_active?: boolean } | null = null;
  try {
    const res = await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/get_my_admin_profile`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    if (res.status === 401 || res.status === 403) return json(401, { ok: false, error: 'unauthorized' });
    if (!res.ok) return json(502, { ok: false, error: 'upstream_error' });
    profile = (await res.json()) as { is_active?: boolean } | null;
  } catch {
    return json(502, { ok: false, error: 'upstream_unreachable' });
  }

  if (!profile || profile.is_active !== true) return json(403, { ok: false, error: 'forbidden' });

  const server_env: Record<string, boolean> = {};
  for (const k of [...PUBLIC_BUILD_KEYS, ...SERVER_ENV_KEYS]) server_env[k] = isSet(k);

  // Phase 2-B: 화면은 환경변수 이름 없이 플랫폼·에이전트 단위 연결 여부만 사용
  const connections = {
    providers: { anthropic: isSet('ANTHROPIC_API_KEY'), openai: isSet('OPENAI_API_KEY'), google: isSet('GEMINI_API_KEY') },
    worker_tokens: { 'gpt-main': isSet('AGENT_TOKEN_GPT_MAIN'), 'claude-main': isSet('AGENT_TOKEN_CLAUDE_MAIN'), 'gemini-main': isSet('AGENT_TOKEN_GEMINI_MAIN') },
    service_role: isSet('SUPABASE_SERVICE_ROLE_KEY'),
    // Phase 2-C: 정기 실행 트리거 서명 비밀(32자 이상일 때만 설정됨으로 본다 — 값은 반환하지 않음)
    scheduler_secret: (process.env.SCHEDULER_TRIGGER_SECRET ?? '').trim().length >= 32,
    // 개발 협업 자동화: 실행기(예약 작업 API 트리거)·GitHub 읽기 토큰 연결 여부(값은 반환하지 않음)
    devloop: { routine: isSet('DEVLOOP_ROUTINE_FIRE_URL') && isSet('DEVLOOP_ROUTINE_TOKEN'), github: isSet('DEVLOOP_GITHUB_TOKEN') },
  };

  return json(200, { ok: true, checked_at: new Date().toISOString(), server_env, connections });
};

export const config = { path: '/api/system-status' };
