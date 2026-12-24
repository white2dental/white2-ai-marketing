import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * 비밀번호 로그인. 이 브라우저에 로그인 세션이 남아 있으면(다른 탭에서 로그인한 경우 등) 서버에서 먼저 폐기한다.
 * 그냥 덮어쓰면 이전 계정의 세션이 서버에 살아 있어, 계정을 바꾼 뒤에도 이전 토큰이 통과한다(YouTube OAuth 콜백 등).
 * 폐기를 확인하지 못하면 계정을 바꾸지 않는다. 기본 범위(global)는 실패 시 기존 세션을 남겨 재시도할 수 있다.
 */
export async function signInFresh(auth: SupabaseClient['auth'], email: string, password: string): Promise<{ message: string } | null> {
  const { error: revokeError } = await auth.signOut();
  if (revokeError) return { message: 'previous session not revoked' };
  const { error } = await auth.signInWithPassword({ email, password });
  return error;
}
