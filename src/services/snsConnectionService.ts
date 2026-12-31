import { requireSupabase } from '../lib/supabase';
import { DataError } from './errors';

export type SnsChannel = 'instagram' | 'facebook' | 'threads' | 'ads';
export interface SnsChannelConfig { channel: SnsChannel; configured: boolean; blocked: boolean; env: string[] }
export interface SnsCheckResult {
  channel: SnsChannel;
  status: 'connected' | 'failed' | 'not_configured' | 'blocked';
  code: string;
  api_code: number | null;
  account: { id: string; name: string } | null;
  missing_permissions: string[];
  expires_at: string | null;
  historical_post_code?: string;
  account_status?: number;
  publish_code?: string;
}

async function call<T>(init: RequestInit): Promise<T> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new DataError('forbidden', '로그인이 필요합니다.');
  const res = await fetch('/api/sns-connections', {
    ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw new DataError('network', '연결 확인 서버가 응답하지 않습니다.'); });
  if (res.status === 401 || res.status === 403) throw new DataError('forbidden', '연결 확인은 관리자(admin) 이상만 할 수 있습니다.');
  const body = (await res.json().catch(() => null)) as (T & { ok?: boolean }) | null;
  if (!res.ok || body?.ok !== true) throw new DataError('unknown', `연결 확인 실패(HTTP ${res.status})`);
  return body;
}

/** 채널별 설정 여부(외부 API 호출 없음) */
export const getSnsChannels = async () => (await call<{ channels: SnsChannelConfig[] }>({ method: 'GET' })).channels;

/** 채널 1개를 공식 API 로 확인(읽기 전용, 게시 없음) */
export const checkSnsChannel = (channel: SnsChannel) =>
  call<{ checked_at: string; result: SnsCheckResult }>({ method: 'POST', body: JSON.stringify({ channel }) });
