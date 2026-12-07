import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { envCheck } from './env';

/**
 * 환경변수가 올바르게 설정된 경우에만 클라이언트를 생성합니다.
 * null 이면 앱은 "환경 설정 미완료" 화면만 표시하고 어떤 데이터도 요청하지 않습니다.
 */
export const supabase: SupabaseClient | null = envCheck.ok
  ? createClient(envCheck.env.supabaseUrl, envCheck.env.supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
    })
  : null;

export function requireSupabase(): SupabaseClient {
  if (!supabase) throw new Error('Supabase 환경변수가 설정되지 않았습니다.');
  return supabase;
}
