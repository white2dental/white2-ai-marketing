import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { requireSupabase } from '../lib/supabase';
import { toDataError } from '../services/errors';
import type { AdminProfile } from '../types/settings';
import { AuthContext, type AuthState, type AuthStatus } from './AuthContext';
import { checkLiveSession } from './liveSession';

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

  // An older profile request must never overwrite a newer sign-out or sign-in.
  const generation = useRef(0);
  const applySession = useCallback(async function apply(next: Session | null, retry = true) {
    const request = ++generation.current;
    setSession(next);
    if (!next) {
      setProfile(null);
      setError(null);
      setStatus('signed_out');
      return;
    }
    setStatus('loading');
    setProfile(null);
    setError(null);
    const sb = requireSupabase();
    // PostgREST can accept an unexpired JWT even after Auth has revoked its session.
    // Verify the exact session with Auth before showing the owner/admin console.
    const live = await checkLiveSession(next.user.id, () => sb.auth.getUser(next.access_token));
    if (request !== generation.current) return;
    if (live === 'invalid') {
      const current = await sb.auth.getSession();
      if (request !== generation.current) return;
      if (current.data.session && current.data.session.access_token !== next.access_token) {
        // A refresh or new sign-in took place during the check. Do not clear it.
        if (retry) await apply(current.data.session, false);
        else {
          setError('로그인 세션이 변경되었습니다. 다시 확인하십시오.');
          setStatus('error');
        }
        return;
      }
      await sb.auth.signOut({ scope: 'local' }).catch(() => null);
      if (request !== generation.current) return;
      setSession(null);
      setStatus('signed_out');
      return;
    }
    if (live !== 'valid') {
      setError('로그인 서버에서 세션을 확인하지 못했습니다. 다시 확인하십시오.');
      setStatus('error');
      return;
    }
    const r = await loadProfile();
    if (request !== generation.current) return;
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
        setTimeout(() => { if (active) void applySession(next); }, 0);
      }
    });
    return () => {
      active = false;
      generation.current++;
      sub.subscription.unsubscribe();
    };
  }, [applySession]);

  const signIn = useCallback(async (email: string, password: string): Promise<string | null> => {
    const { error: err } = await requireSupabase().auth.signInWithPassword({ email, password });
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
