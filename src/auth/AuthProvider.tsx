import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { requireSupabase } from '../lib/supabase';
import { toDataError } from '../services/errors';
import type { AdminProfile } from '../types/settings';
import { AuthContext, type AuthState, type AuthStatus } from './AuthContext';
import { signInFresh } from './signInFresh';

async function loadProfile(): Promise<{ status: AuthStatus; profile: AdminProfile | null; error: string | null }> {
  const { data, error } = await requireSupabase().rpc('get_my_admin_profile');
  if (error) {
    const de = toDataError(error);
    return { status: de.kind === 'schema_missing' ? 'schema_missing' : 'error', profile: null, error: de.message };
  }
  const profile = (data ?? null) as AdminProfile | null;
  if (!profile) return { status: 'not_admin', profile: null, error: null };
  if (!profile.is_active) return { status: 'inactive', profile, error: null };
  return { status: 'ready', profile, error: null };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [profile, setProfile] = useState<AdminProfile | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applySession = useCallback(async (next: Session | null) => {
    setSession(next);
    if (!next) {
      setProfile(null);
      setError(null);
      setStatus('signed_out');
      return;
    }
    setStatus('loading');
    const r = await loadProfile();
    setProfile(r.profile);
    setError(r.error);
    setStatus(r.status);
  }, []);

  useEffect(() => {
    const sb = requireSupabase();
    let active = true;
    sb.auth.getSession().then(({ data }) => {
      if (active) void applySession(data.session);
    });
    const { data: sub } = sb.auth.onAuthStateChange((event, next) => {
      if (!active) return;
      // 토큰 갱신 시에는 프로필을 다시 조회하지 않음
      if (event === 'TOKEN_REFRESHED') {
        setSession(next);
        return;
      }
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED') {
        // onAuthStateChange 콜백 안에서 supabase 호출을 await 하면 교착될 수 있어 지연 실행
        setTimeout(() => void applySession(next), 0);
      }
    });
    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, [applySession]);

  const signIn = useCallback(async (email: string, password: string): Promise<string | null> => {
    const err = await signInFresh(requireSupabase().auth, email, password);
    if (err) {
      // 계정 존재 여부를 노출하지 않는 일반 메시지
      if (/invalid login credentials/i.test(err.message)) return '이메일 또는 비밀번호가 올바르지 않습니다.';
      if (/email not confirmed/i.test(err.message)) return '이메일 인증이 완료되지 않은 계정입니다.';
      if (/rate limit|too many/i.test(err.message)) return '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하십시오.';
      return '로그인에 실패했습니다. 잠시 후 다시 시도하십시오.';
    }
    return null;
  }, []);

  const signOut = useCallback(async () => {
    await requireSupabase().auth.signOut();
  }, []);

  const refreshProfile = useCallback(async () => {
    const { data } = await requireSupabase().auth.getSession();
    await applySession(data.session);
  }, [applySession]);

  const value = useMemo<AuthState>(
    () => ({ status, session, profile, error, signIn, signOut, refreshProfile }),
    [status, session, profile, error, signIn, signOut, refreshProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
