/**
 * 서버(Netlify 함수) 전용 연결 구성. 브라우저 번들에 포함되지 않는다.
 * 비밀 값은 서버 환경변수에서만 읽고, 응답·로그에 남기지 않는다.
 */
import type { AgentCredential, Rpc, RpcOptions } from './engine.ts';
import { AnthropicProvider, GoogleProvider, OpenAIProvider, PROVIDER_KEY_ENV, type FetchLike, type Provider } from './providers.ts';

export function envSet(name: string): boolean {
  const v = process.env[name];
  return typeof v === 'string' && v.trim().length > 0;
}

export function supabaseUrl(): string | null {
  const u = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  return u ? u.replace(/\/$/, '') : null;
}

export class RpcError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
  }
}

/** PostgREST RPC (service_role). 레거시 JWT 키와 신규 secret 키 모두 지원 */
export function serviceRpc(fetchFn: FetchLike = fetch): Rpc | null {
  const url = supabaseUrl();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json' };
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  return {
    async call<T>(fn: string, args: Record<string, unknown>, opts?: RpcOptions): Promise<T> {
      // 제한 시간: 요청 시작~본문 수신까지 같은 AbortController (엔진도 별도로 경합 타이머를 둔다)
      const ctrl = new AbortController();
      const timer = opts?.timeoutMs ? setTimeout(() => ctrl.abort(), opts.timeoutMs) : undefined;
      try {
        const res = await fetchFn(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args), signal: ctrl.signal });
        const body = (await res.json().catch(() => null)) as unknown;
        if (ctrl.signal.aborted) throw new RpcError(`rpc ${fn} timed out`, 0, 'RPC_TIMEOUT');
        if (!res.ok) {
          const b = body as { message?: string; code?: string } | null;
          throw new RpcError(b?.message ?? `rpc ${fn} failed (${res.status})`, res.status, b?.code ?? null);
        }
        return body as T;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** 사용자(관리자) 토큰으로 자기 프로필 확인 → { userId, role } 또는 null */
export async function verifyAdmin(
  accessToken: string,
  fetchFn: FetchLike = fetch,
): Promise<{ userId: string; role: string } | 'unreachable' | null> {
  const url = supabaseUrl();
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anon) return 'unreachable';
  try {
    const res = await fetchFn(`${url}/rest/v1/rpc/get_my_admin_profile`, {
      method: 'POST',
      headers: { apikey: anon, authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) return 'unreachable';
    const p = (await res.json()) as { user_id?: string; role?: string; is_active?: boolean } | null;
    if (!p || p.is_active !== true || !p.user_id || !p.role) return null;
    return { userId: p.user_id, role: p.role };
  } catch {
    return 'unreachable';
  }
}

/** 워커가 사용할 에이전트 토큰 (서버 환경변수, 관리자 발급) */
export const AGENT_TOKEN_ENV: Record<string, string> = {
  'gpt-main': 'AGENT_TOKEN_GPT_MAIN',
  'claude-main': 'AGENT_TOKEN_CLAUDE_MAIN',
  'gemini-main': 'AGENT_TOKEN_GEMINI_MAIN',
};

export function workerAgents(): AgentCredential[] {
  return Object.entries(AGENT_TOKEN_ENV)
    .filter(([, env]) => envSet(env))
    .map(([code, env]) => ({ code, token: process.env[env]!.trim() }));
}

export function providerFromEnv(platform: string, fetchFn: FetchLike = fetch): Provider | null {
  const env = PROVIDER_KEY_ENV[platform];
  if (!env || !envSet(env)) return null;
  const key = process.env[env]!.trim();
  if (platform === 'anthropic') return new AnthropicProvider(key, fetchFn);
  if (platform === 'openai') return new OpenAIProvider(key, fetchFn);
  if (platform === 'google') return new GoogleProvider(key, fetchFn);
  return null;
}

export function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

export function bearer(req: Request): string {
  const auth = req.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}
