import { requireSupabase } from '../lib/supabase';

export interface TikTokStatus {
  configured: boolean;
  redirect_uri: string;
  /** 확인용 로그인에서 읽은 계정. open_id 는 확정 전에만 온다 */
  identity: { confirmed: boolean; display_name: string; seen_at: string; open_id: string | null } | null;
  connection: {
    /** 저장된 계정이 확정된 계정과 같은가 */
    approved: boolean;
    display_name: string;
    scopes: string[];
    connected_at: string;
    access_expires_at: string;
    refresh_expires_at: string;
  } | null;
  /** 마지막 연결 뒤에 거부된 최근 계정(저장·승인되지 않음) */
  rejected: { open_id: string; display_name: string; at: string } | null;
}

const ERRORS: Record<string, string> = {
  NOT_CONFIGURED: '미연동: TikTok Sandbox 서버 설정이 없습니다.',
  WRONG_ORIGIN: '운영 사이트 주소에서만 인증을 시작할 수 있습니다.',
  STORE_UNAVAILABLE: '연결 저장소를 사용할 수 없습니다(DB 마이그레이션 적용 여부 확인).',
  OWNER_ONLY: '연결할 계정의 확인·확정은 최고 관리자(owner)만 할 수 있습니다.',
  CANDIDATE_CHANGED: '확인된 계정이 그 사이 바뀌었습니다. 상태 확인을 다시 누르십시오.',
  IDENTIFY_IN_PROGRESS: '다른 창의 계정 확인이 아직 끝나지 않았습니다. 2분 뒤 다시 확정하십시오.',
  DISCONNECT_IN_PROGRESS: '연결 해제가 처리 중입니다. 2분 뒤 다시 시도하십시오.',
  REVOKE_UNCONFIRMED: '이전 연결의 해제가 TikTok 에서 확인되지 않아 새 인증을 막았습니다. TikTok 앱에서 직접 해제하십시오. 직접 해제해도 새 인증은 자동으로 풀리지 않습니다.',
  forbidden: '관리자(admin) 이상만 사용할 수 있습니다.',
};

async function request<T>(method: 'GET' | 'POST', payload?: object): Promise<T> {
  const { data } = await requireSupabase().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch('/api/tiktok-oauth', {
    method, headers: { Authorization: `Bearer ${token}` }, ...(payload && { body: JSON.stringify(payload) }),
  });
  const body = (await res.json().catch(() => null)) as (T & { ok?: boolean; error?: string }) | null;
  if (!res.ok || body?.ok !== true) throw new Error(ERRORS[body?.error ?? ''] ?? `TikTok 연결 확인 실패 (HTTP ${res.status})`);
  return body;
}

export const fetchTikTokStatus = () => request<TikTokStatus>('GET');

/** 확인용 로그인에서 읽은 계정을 연결할 계정으로 확정(owner) */
export const confirmTikTokAccount = (openId: string) => request<object>('POST', { action: 'confirm', open_id: openId });

/** TikTok 동의 화면 주소. 브라우저에는 서버가 만든 HttpOnly 쿠키가 함께 저장된다. */
export async function startTikTokAuth(): Promise<string> {
  const { authorize_url } = await request<{ authorize_url: string }>('POST');
  if (!authorize_url.startsWith('https://www.tiktok.com/v2/auth/authorize/?')) throw new Error('인증 주소가 올바르지 않습니다.');
  return authorize_url;
}
