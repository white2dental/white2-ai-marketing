import { envCheck } from '../lib/env';

/**
 * 읽을 수 있는 관리자 프로필은 로그인이 살아 있다는 증거가 아니다: 데이터 API 는 만료 전 JWT 를 받아 주지만
 * Auth 는 폐기된 세션을 403 으로 거부한다(서버 함수도 그 기준을 쓴다).
 *
 * supabase-js 의 auth.getUser(token) 을 쓰지 않는 이유: 403 session_not_found 를 status 400·code 없음으로 바꿔 돌려주고,
 * 그 전에 저장된 세션을 지운다. 확인하는 사이 새로 로그인했다면 그 로그인까지 지워진다.
 */
export async function checkLiveSession(accessToken: string, expectedUser: string): Promise<'valid' | 'invalid' | 'unreachable'> {
  if (!envCheck.ok) return 'unreachable';
  try {
    const res = await fetch(`${envCheck.env.supabaseUrl.replace(/\/+$/, '')}/auth/v1/user`, {
      headers: { apikey: envCheck.env.supabaseAnonKey, Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    const body = (await res.json().catch(() => null)) as { id?: unknown; code?: unknown; error_code?: unknown } | null;
    if (res.ok) return typeof body?.id !== 'string' ? 'unreachable' : body.id === expectedUser ? 'valid' : 'invalid';
    // Auth 가 이유(오류 코드)를 밝힌 401·403 만 폐기로 본다. 게이트웨이의 401(공개 키 설정 오류 등)로 로그아웃시키지 않는다
    const denied = res.status === 401 || res.status === 403;
    return denied && (typeof body?.error_code === 'string' || typeof body?.code === 'string') ? 'invalid' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

/** 같은 로그인인지 비교하는 값. 토큰이 갱신돼도 같고, 다시 로그인하면 달라진다. 권한 판단에는 쓰지 않는다 */
export function sessionKey(accessToken: string, userId: string): string | null {
  try {
    const b64 = accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const { session_id } = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='))) as { session_id?: unknown };
    return typeof session_id === 'string' && session_id ? `${userId}:${session_id}` : null;
  } catch {
    return null;
  }
}
