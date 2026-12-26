/** Meta 연결 읽기 전용 확인. 게시·광고 집행·토큰 갱신·debug_token 호출 없음.
 * 서버 환경변수만 사용하고 자격증명은 Authorization 헤더 외에는 보내지 않는다.
 * 대상은 관리자가 승인한 국내 계정에 한정한다. 읽기 성공은 게시 권한 증명이 아니다.
 */
export const SNS_CHANNELS = ['instagram', 'facebook', 'threads', 'ads'] as const;
export type SnsChannel = (typeof SNS_CHANNELS)[number];
/** 채널별로 화면에 등록을 안내하는 서버 환경변수. ads 는 아래 ADS_FALLBACK_ENV 도 사용한다. */
export const SNS_ENV: Record<SnsChannel, readonly string[]> = {
  instagram: ['META_UNIFIED_ACCESS_TOKEN'],
  facebook: ['FACEBOOK_PAGE_ACCESS_TOKEN'],
  threads: ['THREADS_ACCESS_TOKEN'],
  ads: ['META_ADS_READ_ACCESS_TOKEN'],
};
/** 광고 전용 토큰이 없을 때만 쓰는 기존 통합 토큰. 전용 토큰이 거부돼도 이 토큰으로 재시도하지 않는다. */
const ADS_FALLBACK_ENV = 'META_UNIFIED_ACCESS_TOKEN';
const TARGET = { instagram: '17841400249890063', facebook: '1421533938069657', threads: 'white2dental', ads: '1148308119117100' } as const;
const PREVIOUS = { facebook: '1421533938069657_1203601132019282', threads: '18157188082532037' } as const;
const FB = 'https://graph.facebook.com/v27.0', TH = 'https://graph.threads.net/v1.0';
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const readEnv = (name: string) => (process.env[name] ?? '').trim();
const env = (c: SnsChannel) => readEnv(SNS_ENV[c][0]) || (c === 'ads' ? readEnv(ADS_FALLBACK_ENV) : '');
export const snsConfigured = (c: SnsChannel) => env(c) !== '';
// 기존 UI 계약 유지: 토큰을 URL에 넣는 확인 경로 자체가 없다.
export const snsCheckBlocked = (c: SnsChannel) => !SNS_CHANNELS.includes(c);
export interface SnsCheck {
  channel: SnsChannel;
  status: 'connected' | 'failed' | 'not_configured' | 'blocked';
  code: string;
  api_code: number | null;
  account: { id: string; name: string } | null;
  missing_permissions: string[];
  expires_at: string | null;
  historical_post_code?: string;
  account_status?: number;
}
class ApiFailure extends Error {
  constructor(readonly reason: string, readonly apiCode: number | null = null) { super(reason); }
}
const fail = (reason: string): never => { throw new ApiFailure(reason); };
const numberOf = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
const idOf = (v: unknown) => typeof v === 'string' && /^\d{1,32}$/.test(v) ? v : null;
const safeName = (v: unknown, token: string) => {
  if (typeof v !== 'string' || !v.trim() || v.includes(token)) fail('BAD_RESPONSE');
  return (v as string).slice(0, 100);
};
function failureCode(status: number, code: number | null, sub: number | null): string {
  if (code === 190) return sub === 463 ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID';
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613) return 'RATE_LIMITED';
  if (status === 403 || code === 10 || (code !== null && code >= 200 && code <= 299)) return 'PERMISSION_DENIED';
  return status >= 500 ? 'API_UNAVAILABLE' : 'API_ERROR';
}
async function get(f: typeof fetch, url: string, fields: string, token: string, total: AbortSignal, limit?: string): Promise<Json> {
  // 모든 URL/필드/한도는 서버 코드 상수이며 응답의 paging.next·cursor를 따라가지 않는다.
  const params = new URLSearchParams({ fields, ...(limit ? { limit } : {}) });
  let response: Response; let body: unknown;
  try {
    response = await f(`${url}?${params}`, {
      method: 'GET', redirect: 'error', headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.any([total, AbortSignal.timeout(8000)]),
    });
    body = await response.json().catch(() => null);
  } catch { throw new ApiFailure('API_UNREACHABLE'); }
  const e = isObj(body) && isObj(body.error) ? body.error : null;
  if (!response.ok || e) {
    const code = numberOf(e?.code);
    throw new ApiFailure(failureCode(response.status, code, numberOf(e?.error_subcode)), code);
  }
  if (!isObj(body)) throw new ApiFailure('BAD_RESPONSE');
  return body;
}
export async function checkSnsConnection(channel: SnsChannel, fetchFn: typeof fetch = fetch): Promise<SnsCheck> {
  const out: SnsCheck = { channel, status: 'not_configured', code: 'NOT_CONFIGURED', api_code: null, account: null, missing_permissions: [], expires_at: null };
  const token = env(channel);
  if (!token) return out;
  const total = AbortSignal.timeout(24000);
  const read = (url: string, fields: string, limit?: string) => get(fetchFn, url, fields, token, total, limit);
  try {
    if (channel === 'instagram') {
      const r = await read(FB + '/me/assigned_instagram_accounts', 'id,username', '100');
      if (!Array.isArray(r.data)) throw new ApiFailure('BAD_RESPONSE');
      const target = r.data.filter(isObj).find(a => a.id === TARGET.instagram);
      if (!target) throw new ApiFailure(isObj(r.paging) && r.paging.next ? 'ACCOUNT_LIST_INCOMPLETE' : 'ACCOUNT_MISMATCH');
      if (target.username !== 'white2dental') throw new ApiFailure('ACCOUNT_MISMATCH');
      out.account = { id: TARGET.instagram, name: safeName(target.username, token) };
    } else if (channel === 'ads') {
      const r = await read(FB + '/act_' + TARGET.ads, 'id,account_id,name,account_status');
      if (r.id !== 'act_' + TARGET.ads || r.account_id !== TARGET.ads) fail('ACCOUNT_MISMATCH');
      const status = numberOf(r.account_status);
      if (status === null || status < 0) throw new ApiFailure('BAD_RESPONSE');
      out.account = { id: TARGET.ads, name: safeName(r.name, token) };
      out.account_status = status;
    } else {
      const me = await read((channel === 'facebook' ? FB : TH) + '/me', channel === 'facebook' ? 'id,name' : 'id,username');
      const id = idOf(me.id);
      if (!id || id.includes(token)) throw new ApiFailure('BAD_RESPONSE');
      if (channel === 'facebook' ? id !== TARGET.facebook : me.username !== TARGET.threads) fail('ACCOUNT_MISMATCH');
      out.account = { id, name: safeName(channel === 'facebook' ? me.name : me.username, token) };
      // 기존 게시물만 재조회. 삭제·권한 변경 등으로 실패해도 계정 읽기 성공과 구분한다.
      try {
        const post = await read((channel === 'facebook' ? FB : TH) + '/' + PREVIOUS[channel], channel === 'facebook' ? 'id' : 'id,username');
        out.historical_post_code = post.id === PREVIOUS[channel] && (channel === 'facebook' || post.username === TARGET.threads) ? 'READ_VERIFIED' : 'ACCOUNT_MISMATCH';
      } catch (e) { out.historical_post_code = e instanceof ApiFailure ? e.reason : 'CHECK_FAILED'; }
    }
    return { ...out, status: 'connected', code: 'READ_VERIFIED' };
  } catch (e) {
    return { ...out, status: 'failed', code: e instanceof ApiFailure ? e.reason : 'CHECK_FAILED', api_code: e instanceof ApiFailure ? e.apiCode : null };
  }
}
