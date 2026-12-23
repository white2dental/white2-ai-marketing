/**
 * SNS 공식 API 연결 확인(읽기 전용 GET 만). 게시·초안 생성·토큰 갱신은 하지 않는다.
 * 토큰은 서버 환경변수에서만 읽고 응답·로그·오류에 넣지 않는다(공식 오류 메시지 원문도 버리고 코드만 남긴다).
 * 공식 요건·연결 절차: docs/SNS_CONNECTIONS.md
 */
export const SNS_CHANNELS = ['instagram', 'facebook', 'threads'] as const;
export type SnsChannel = (typeof SNS_CHANNELS)[number];

/** 채널별 서버 환경변수 이름(값 아님) */
export const SNS_ENV: Record<SnsChannel, readonly string[]> = {
  instagram: ['INSTAGRAM_ACCESS_TOKEN'],
  facebook: ['FACEBOOK_ACCESS_TOKEN', 'FACEBOOK_PAGE_ID'],
  threads: ['THREADS_ACCESS_TOKEN'],
};
const REQUIRED_SCOPES: Record<'facebook' | 'threads', readonly string[]> = {
  facebook: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
  threads: ['threads_basic', 'threads_content_publish'],
};
const IG = 'https://graph.instagram.com/v26.0';
const FB = 'https://graph.facebook.com/v26.0';
const TH = 'https://graph.threads.net/v1.0';
const TIMEOUT_MS = 8_000;

export interface SnsCheck {
  channel: SnsChannel;
  /** connected: 계정·게시 권한을 공식 API 응답으로 확인함 */
  status: 'connected' | 'failed' | 'not_configured';
  code: string;
  /** 공식 API 오류 번호(문구는 버림) */
  api_code: number | null;
  account: { id: string; name: string } | null;
  missing_permissions: string[];
  /** ISO 시각, 'never', 또는 공식 API 로 확인하지 못하면 null */
  expires_at: string | null;
  /** 대상 페이지를 아직 고르지 않았을 때만: 선택할 수 있는 페이지 */
  pages?: { id: string; name: string }[];
}

type Json = Record<string, unknown>;
class ApiFailure extends Error {
  constructor(readonly reason: string, readonly apiCode: number | null = null) { super(reason); }
}
const env = (name: string) => (process.env[name] ?? '').trim();
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const rows = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const idOf = (v: unknown) => (typeof v === 'string' && /^\d{1,32}$/.test(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : null);
const nameOf = (v: unknown) => (typeof v === 'string' ? v.slice(0, 100) : '');

export const snsConfigured = (c: SnsChannel) => env(SNS_ENV[c][0]) !== '';

function failureCode(status: number, code: number | null, subcode: number | null): string {
  if (code === 190) return subcode === 463 ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID';
  if (code === 10 || (code !== null && code >= 200 && code <= 299)) return 'PERMISSION_DENIED';
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613) return 'RATE_LIMITED';
  return status >= 500 ? 'API_UNAVAILABLE' : 'API_ERROR';
}

async function get(fetchFn: typeof fetch, url: string, params: Record<string, string>): Promise<Json> {
  let res: Response;
  let body: unknown;
  try {
    // 공식 문서 방식(access_token 매개변수). URL 에 토큰이 있으므로 URL·예외 원문을 기록하지 않고 리디렉션도 따르지 않는다
    res = await fetchFn(`${url}?${new URLSearchParams(params)}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    body = await res.json().catch(() => null);
  } catch {
    throw new ApiFailure('API_UNREACHABLE');
  }
  const err = isObj(body) && isObj(body.error) ? body.error : null;
  if (!res.ok || err) {
    const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);
    const code = num(err?.code);
    throw new ApiFailure(failureCode(res.status, code, num(err?.error_subcode)), code);
  }
  if (!isObj(body)) throw new ApiFailure('BAD_RESPONSE');
  return body;
}

type Found = Partial<Pick<SnsCheck, 'account' | 'missing_permissions' | 'expires_at' | 'pages'>> & { code?: string };

async function instagram(f: typeof fetch, token: string, seen: Found): Promise<void> {
  const raw = await get(f, `${IG}/me`, { fields: 'user_id,username', access_token: token });
  const me = rows(raw.data)[0] ?? raw; // 문서 예시는 data 배열, 실제 응답은 객체일 수 있어 둘 다 받는다
  const id = idOf(me.user_id);
  if (!id) throw new ApiFailure('BAD_RESPONSE');
  seen.account = { id, name: nameOf(me.username) };
  // 게시 한도 조회는 instagram_business_content_publish 가 있어야 응답한다 → 게시 없이 권한 확인
  const limit = await get(f, `${IG}/${id}/content_publishing_limit`, { fields: 'quota_usage', access_token: token }).catch((e: unknown) => {
    if (e instanceof ApiFailure && e.reason === 'PERMISSION_DENIED') seen.missing_permissions = ['instagram_business_content_publish'];
    throw e;
  });
  if (typeof rows(limit.data)[0]?.quota_usage !== 'number') throw new ApiFailure('BAD_RESPONSE');
}

async function facebook(f: typeof fetch, token: string, seen: Found): Promise<void> {
  const perms = await get(f, `${FB}/me/permissions`, { access_token: token });
  const granted = rows(perms.data).filter((p) => p.status === 'granted').map((p) => p.permission);
  seen.missing_permissions = REQUIRED_SCOPES.facebook.filter((s) => !granted.includes(s));
  if (seen.missing_permissions.length > 0) { seen.code = 'PERMISSION_MISSING'; return; }
  // access_token 필드는 요청하지 않는다(페이지 토큰을 받지 않음)
  const accounts = await get(f, `${FB}/me/accounts`, { fields: 'id,name,tasks', limit: '100', access_token: token });
  const pages = rows(accounts.data).flatMap((p) => {
    const id = idOf(p.id);
    return id ? [{ id, name: nameOf(p.name), canPost: Array.isArray(p.tasks) && p.tasks.includes('CREATE_CONTENT') }] : [];
  });
  const wanted = env('FACEBOOK_PAGE_ID');
  const page = pages.find((p) => p.id === wanted);
  if (!page) {
    seen.code = pages.length === 0 ? 'NO_PAGES' : wanted ? 'PAGE_NOT_FOUND' : 'PAGE_NOT_SELECTED';
    seen.pages = pages.map(({ id, name }) => ({ id, name }));
    return;
  }
  seen.account = { id: page.id, name: page.name };
  if (!page.canPost) seen.code = 'PAGE_TASK_MISSING';
}

async function threads(f: typeof fetch, token: string, seen: Found): Promise<void> {
  const me = await get(f, `${TH}/me`, { fields: 'id,username', access_token: token });
  const id = idOf(me.id);
  if (!id) throw new ApiFailure('BAD_RESPONSE');
  seen.account = { id, name: nameOf(me.username) };
  const { data } = await get(f, `${TH}/debug_token`, { input_token: token, access_token: token });
  if (!isObj(data) || !Array.isArray(data.scopes)) throw new ApiFailure('BAD_RESPONSE');
  if (data.is_valid !== true) throw new ApiFailure('TOKEN_INVALID');
  const scopes = data.scopes as unknown[];
  if (data.expires_at === 0) seen.expires_at = 'never';
  else if (typeof data.expires_at === 'number' && data.expires_at > 0 && data.expires_at < 1e11) seen.expires_at = new Date(data.expires_at * 1000).toISOString();
  seen.missing_permissions = REQUIRED_SCOPES.threads.filter((s) => !scopes.includes(s));
  if (seen.missing_permissions.length > 0) seen.code = 'PERMISSION_MISSING';
}

const CHECKS = { instagram, facebook, threads };

export async function checkSnsConnection(channel: SnsChannel, fetchFn: typeof fetch = fetch): Promise<SnsCheck> {
  const base: SnsCheck = {
    channel, status: 'not_configured', code: 'NOT_CONFIGURED', api_code: null, account: null, missing_permissions: [], expires_at: null,
  };
  if (!snsConfigured(channel)) return base;
  const seen: Found = {};
  let apiCode: number | null = null;
  try {
    await CHECKS[channel](fetchFn, env(SNS_ENV[channel][0]), seen);
  } catch (e) {
    seen.code = e instanceof ApiFailure ? e.reason : 'CHECK_FAILED';
    apiCode = e instanceof ApiFailure ? e.apiCode : null;
  }
  const { code = 'OK', ...found } = seen;
  return { ...base, ...found, status: code === 'OK' ? 'connected' : 'failed', code, api_code: apiCode };
}
