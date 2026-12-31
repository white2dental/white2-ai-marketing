import { requireSupabase } from '../lib/supabase';

const START_ERRORS: Record<string, string> = {
  NOT_CONFIGURED: '미연동: YouTube OAuth 서버 설정이 없습니다.',
  STATE_STORE_NOT_CONFIGURED: '미연동: 인증 저장소 설정이 없습니다.',
  STATE_STORE_UNREACHABLE: '인증 저장소를 사용할 수 없습니다(DB 마이그레이션 적용 여부 확인).',
  WRONG_HOST: '운영 사이트 주소에서만 인증을 시작할 수 있습니다.',
  UPLOAD_LOCKED: '업로드가 잠겨 있습니다(서버 설정 YOUTUBE_PRIVATE_UPLOAD_ENABLED).',
  UPLOAD_STORE_UNREACHABLE: '업로드 저장소를 사용할 수 없습니다(DB 마이그레이션 적용 여부 확인).',
  forbidden: '관리자(admin) 이상만 사용할 수 있습니다.',
};

/** 호출할 때마다 지금 로그인된 세션의 토큰을 읽는다(서버가 시작 세션과 대조한다) */
async function post(path: 'start' | 'callback', body?: string): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const { data } = await requireSupabase().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch(`/api/youtube-oauth/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, ...(body && { body }) });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

/** Google 동의 화면 주소. 기본은 채널 확인(읽기만), 'upload' 는 비공개 업로드 권한까지 요청한다. 브라우저에는 서버가 만든 HttpOnly 쿠키가 함께 저장된다. */
export async function startYouTubeAuth(purpose?: 'upload'): Promise<string> {
  const { status, body } = await post('start', purpose && JSON.stringify({ purpose }));
  if (body?.ok !== true) throw new Error(START_ERRORS[String(body?.error)] ?? `YouTube 인증 시작 실패 (HTTP ${status})`);
  const url = body.authorize_url;
  if (typeof url !== 'string' || !url.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')) throw new Error('인증 주소가 올바르지 않습니다.');
  return url;
}

/** 동의 뒤 마무리: 서버가 코드를 교환하고 공식 채널인지 확인한 결과 코드 */
export async function finishYouTubeAuth(): Promise<string> {
  const { status, body } = await post('callback');
  if (typeof body?.result !== 'string') throw new Error(`YouTube 채널 확인 실패 (HTTP ${status})`);
  return body.result;
}
