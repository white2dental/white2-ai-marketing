import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { requireSupabase } from '../lib/supabase';
import { toDataError } from '../services/errors';
import type { AdminProfile } from '../types/settings';
import { AuthContext, type AuthState, type AuthStatus } from './AuthContext';
import { checkLiveSession, sessionKey } from './liveSession';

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

  // 늦게 끝난 이전 확인이 그 뒤의 로그아웃·재로그인을 덮어쓰지 못하게 한다
  const generation = useRef(0);
  /** 확인을 마치고 화면을 연 로그인. 탭 복귀 때마다 오는 SIGNED_IN 에 화면을 내리지 않기 위한 값 */
  const verified = useRef<string | null>(null);
  const ended = useRef(false);
  const applySession = useCallback(async function apply(next: Session | null, retry = true) {
    const request = ++generation.current;
    setSession(next);
    if (!next) {
      verified.current = null;
      setProfile(null);
      setError(ended.current ? '로그인이 서버에서 종료되었습니다. 다시 로그인하십시오.' : null);
      setStatus('signed_out');
      return;
    }
    ended.current = false;
    const key = sessionKey(next.access_token, next.user.id);
    // 이미 확인한 같은 로그인은 화면을 유지한 채 다시 확인한다(진행 중인 입력·Google 동의 마무리를 끊지 않게)
    const background = key !== null && verified.current === key;
    if (!background) {
      verified.current = null;
      setStatus('loading');
      setProfile(null);
      setError(null);
    }
    const sb = requireSupabase();
    const live = await checkLiveSession(next.access_token, next.user.id);
    if (request !== generation.current) return;
    if (live === 'invalid') {
      const { data } = await sb.auth.getSession();
      if (request !== generation.current) return;
      if (data.session && data.session.access_token !== next.access_token) {
        // 확인하는 사이 토큰이 갱신됐거나 새로 로그인했다. 지우지 말고 그 로그인을 확인한다
        if (retry) return apply(data.session, false);
        verified.current = null;
        setProfile(null);
        setError('로그인 세션이 변경되었습니다. 다시 확인하십시오.');
        setStatus('error');
        return;
      }
      // 이 브라우저의 저장된 로그인만 지운다. 화면 전환은 이어서 오는 SIGNED_OUT 이 한다
      ended.current = true;
      await sb.auth.signOut({ scope: 'local' }).catch(() => null);
      if (request === generation.current) await apply(null);
      return;
    }
    if (live !== 'valid') {
      if (background) return; // 일시 장애로 이미 확인한 화면을 닫지 않는다(서버는 요청마다 따로 확인한다)
      setError('로그인 서버에서 세션을 확인하지 못했습니다. 다시 확인하십시오.');
      setStatus('error');
      return;
    }
    const r = await loadProfile();
    if (request !== generation.current || (background && r.status === 'error')) return;
    verified.current = r.status === 'ready' ? key : null;
    setProfile(r.profile);
    setError(r.error);
    setStatus(r.status);
  }, []);

  useEffect(() => {
    const sb = requireSupabase();
    let active = true;
    const pending = generation;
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
      pending.current++; // 화면이 사라진 뒤 끝난 확인은 버린다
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
