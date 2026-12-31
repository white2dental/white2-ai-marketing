import { requireSupabase } from '../lib/supabase';

export interface UploadRecord {
  id: string; status: 'starting' | 'sending' | 'not_sent' | 'uncertain' | 'uploaded_private'; code: string; video_id: string | null;
  created_at: string; updated_at: string; can_recheck: boolean;
}
export interface UploadState {
  configured: boolean; enabled: boolean; asset: { sha256: string; bytes: number; label: string; valid: boolean };
  grant: { expires_at: string } | null; grant_stored: boolean; uploads: UploadRecord[];
}
export interface UploadOutcome {
  status: UploadRecord['status']; code: string; video_id: string | null; recorded: boolean;
  session_shape?: { host: string; same_path: boolean; params: string[] } | null;
}

const NOT_OFFICIAL = '저장된 권한의 채널을 공식 채널 하나로 확인하지 못해 중단했습니다. 업로드 권한 동의를 다시 하십시오.';
const ERRORS: Record<string, string> = {
  NOT_CONFIGURED: '미연동: YouTube OAuth 서버 설정이 없습니다.',
  UPLOAD_LOCKED: '업로드가 잠겨 있습니다(서버 설정 YOUTUBE_PRIVATE_UPLOAD_ENABLED).',
  UPLOAD_STORE_UNREACHABLE: '업로드 저장소를 사용할 수 없습니다(DB 마이그레이션 적용 여부 확인).',
  WRONG_HOST: '운영 사이트 주소에서만 사용할 수 있습니다.',
  CONSENT_REQUIRED: '유효한 업로드 권한이 없습니다. 업로드 권한 동의를 먼저 하십시오.',
  DUPLICATE: '같은 시험 영상의 업로드가 이미 진행 중이거나 끝났거나 결과가 불확실합니다. 다시 올리지 않았습니다.',
  NOT_RECHECKABLE: '지금은 재조회할 수 없는 기록입니다. 전송 중에 끊긴 기록은 3분 뒤에 확인할 수 있습니다.',
  ASSET_INVALID: '서버의 시험 영상이 검증값과 달라 중단했습니다.',
  FORBIDDEN: '관리자 로그인을 확인하지 못했습니다. 다시 로그인하십시오.',
  forbidden: '관리자(admin) 이상만 사용할 수 있습니다.',
  CHANNEL_LOOKUP_FAILED: '채널 정보를 읽지 못해 업로드하지 않았습니다. 권한이 만료되었을 수 있습니다.',
};

async function call(init: { method: 'GET' | 'POST'; body?: string }): Promise<Record<string, unknown>> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch('/api/youtube-upload', { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.body && { 'Content-Type': 'application/json' }) } });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || body?.ok !== true) {
    const code = String(body?.error ?? '');
    throw new Error(Object.hasOwn(ERRORS, code) ? ERRORS[code] : code.startsWith('CHANNEL_') ? NOT_OFFICIAL : `YouTube 업로드 서버 응답을 확인하지 못했습니다 (HTTP ${res.status}). 아래 기록을 확인하십시오.`);
  }
  return body;
}

export const fetchUploadState = async () => (await call({ method: 'GET' })) as unknown as UploadState;
/** 파일·제목·공개 범위는 보내지 않는다. 화면에서 본 시험 영상과 서버의 영상이 같은지만 대조한다 */
export const requestPrivateUpload = async (sha256: string) =>
  (await call({ method: 'POST', body: JSON.stringify({ action: 'upload', asset_sha256: sha256, confirm: true }) })) as unknown as UploadOutcome;
export const recheckUpload = async (id: string) =>
  (await call({ method: 'POST', body: JSON.stringify({ action: 'recheck', upload_id: id }) })) as unknown as UploadOutcome;
/** 저장된 업로드 권한(암호문) 삭제. 업로드 기록은 남는다 */
export const forgetUploadGrant = async (): Promise<void> => { await call({ method: 'POST', body: JSON.stringify({ action: 'forget' }) }); };
