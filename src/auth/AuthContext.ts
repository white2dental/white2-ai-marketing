import { createContext, useContext } from 'react';
import type { Session } from '@supabase/supabase-js';
import type { AdminProfile } from '../types/settings';

export type AuthStatus =
  | 'loading'
  | 'signed_out'
  | 'not_admin' // 로그인했지만 admin_users 에 승인되지 않은 계정
  | 'inactive' // 승인되었으나 비활성화된 계정
  | 'schema_missing' // DB 마이그레이션 미적용
  | 'error'
  | 'ready';

export interface AuthState {
  status: AuthStatus;
  session: Session | null;
  profile: AdminProfile | null;
  error: string | null;
  signIn: (email: string, password: string) => Promise<string | null>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

export const AuthContext = createContext<AuthState | null>(null);

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

export function hasMinRole(profile: AdminProfile | null, rank: number): boolean {
  return !!profile && profile.is_active && profile.role_rank >= rank;
}
