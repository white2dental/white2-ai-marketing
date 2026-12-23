/**
 * SNS 공식 API 연결 확인(읽기 전용 GET 만). 게시·초안 생성·토큰 갱신은 하지 않는다.
 * 토큰은 서버 환경변수에서만 읽고 응답·로그·오류에 넣지 않는다(공식 오류 메시지 원문도 버리고 코드만 남긴다).
 * 공식 요건·연결 절차: docs/SNS_CONNECTIONS.md
 */
import { URL_TOKEN_CHECK_ENABLED } from './urlTokenGate.ts';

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
/** 채널 1개 확인 전체 제한(화면 대기 30초보다 짧게) */
const TOTAL_TIMEOUT_MS = 24_000;
const MAX_LIST_CALLS = 10;

export interface SnsCheck {
  channel: SnsChannel;
  /** connected: 계정·게시 권한을 공식 API 응답으로 확인함. blocked: 토큰이 주소에 들어가는 호출이라 보내지 않음 */
  status: 'connected' | 'failed' | 'not_configured' | 'blocked';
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

/** debug_token 이 필요한 채널은 주소 마스킹 확인 전까지 서버가 확인을 실행하지 않는다 */
export const snsCheckBlocked = (c: SnsChannel) => c !== 'instagram' && !URL_TOKEN_CHECK_ENABLED;

function failureCode(status: number, code: number | null, subcode: number | null): string {
  if (code === 190) return subcode === 463 ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID';
  if (code === 10 || (code !== null && code >= 200 && code <= 299)) return 'PERMISSION_DENIED';
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613) return 'RATE_LIMITED';
  return status >= 500 ? 'API_UNAVAILABLE' : 'API_ERROR';
}

async function get(fetchFn: typeof fetch, url: string, params: Record<string, string>, token: string): Promise<Json> {
  let res: Response;
  let body: unknown;
  try {
    // 토큰은 URL 이 아니라 인증 헤더로 보낸다(debug_token 의 input_token 만 예외). URL·예외 원문을 기록하지 않고 리디렉션도 따르지 않는다
    res = await fetchFn(`${url}?${new URLSearchParams(params)}`, {
      method: 'GET', redirect: 'error', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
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
  const raw = await get(f, `${IG}/me`, { fields: 'user_id,username' }, token);
  const me = rows(raw.data)[0] ?? raw; // 문서 예시는 data 배열, 실제 응답은 객체일 수 있어 둘 다 받는다
  const id = idOf(me.user_id);
  if (!id) throw new ApiFailure('BAD_RESPONSE');
  seen.account = { id, name: nameOf(me.username) };
  // 게시 한도 조회는 instagram_business_content_publish 가 있어야 응답한다 → 게시 없이 권한 확인
  const limit = await get(f, `${IG}/${id}/content_publishing_limit`, { fields: 'quota_usage' }, token).catch((e: unknown) => {
    if (e instanceof ApiFailure && e.reason === 'PERMISSION_DENIED') seen.missing_permissions = ['instagram_business_content_publish'];
    throw e;
  });
  if (typeof rows(limit.data)[0]?.quota_usage !== 'number') throw new ApiFailure('BAD_RESPONSE');
}

interface TokenInfo { scopes: unknown[]; granular: Json[] | null; expiresAt: string | null }

/** 토큰 검사(debug_token): 유효성·권한·만료일. 토큰을 주소에 넣는 유일한 지점이라 여기서도 스위치를 확인한다 */
async function inspectToken(f: typeof fetch, url: string, token: string): Promise<TokenInfo> {
  if (!URL_TOKEN_CHECK_ENABLED) throw new ApiFailure('URL_TOKEN_BLOCKED');
  const { data } = await get(f, url, { input_token: token }, token);
  if (!isObj(data)) throw new ApiFailure('BAD_RESPONSE');
  if (data.is_valid !== true) throw new ApiFailure('TOKEN_INVALID');
  if (!Array.isArray(data.scopes)) throw new ApiFailure('BAD_RESPONSE');
  const exp = data.expires_at;
  return {
    scopes: data.scopes,
    granular: Array.isArray(data.granular_scopes) ? rows(data.granular_scopes) : null,
    expiresAt: exp === 0 ? 'never' : typeof exp === 'number' && exp > 0 && exp < 1e11 ? new Date(exp * 1000).toISOString() : null,
  };
}

/** 이 페이지에 허용되지 않은 권한. target_ids 가 있으면 그 대상에만, 없으면 허용한 모든 대상에 적용된다 */
function missingForPage(granular: Json[], pageId: string): string[] {
  return REQUIRED_SCOPES.facebook.filter((scope) => {
    const entries = granular.filter((g) => g.scope === scope);
    return entries.length > 0 && !entries.some((g) => g.target_ids === undefined || (Array.isArray(g.target_ids) && g.target_ids.some((t) => idOf(t) === pageId)));
  });
}

interface FbPage { id: string; name: string; canPost: boolean }

/** 페이지 목록. wanted 를 찾으면 멈춘다. complete=false 면 끝까지 읽지 못한 것이므로 "없음"으로 판정하지 않는다 */
async function listPages(f: typeof fetch, token: string, wanted: string): Promise<{ pages: FbPage[]; complete: boolean }> {
  const pages: FbPage[] = [];
  const used = new Set<string>();
  let after = '';
  for (let i = 0; i < MAX_LIST_CALLS; i++) {
    // access_token 필드는 요청하지 않는다(페이지 토큰을 받지 않음)
    const res = await get(f, `${FB}/me/accounts`, { fields: 'id,name,tasks', limit: '100', ...(after && { after }) }, token);
    if (!Array.isArray(res.data)) throw new ApiFailure('BAD_RESPONSE');
    for (const p of rows(res.data)) {
      const id = idOf(p.id);
      if (id) pages.push({ id, name: nameOf(p.name), canPost: Array.isArray(p.tasks) && p.tasks.includes('CREATE_CONTENT') });
    }
    const paging = isObj(res.paging) ? res.paging : {};
    if ((wanted && pages.some((p) => p.id === wanted)) || !paging.next) return { pages, complete: true };
    // paging.next 주소는 토큰이 들어 있을 수 있어 따라가지 않고 커서만 쓴다
    const cursor = isObj(paging.cursors) ? paging.cursors.after : null;
    if (typeof cursor !== 'string' || !cursor || used.has(cursor)) break;
    used.add(cursor);
    after = cursor;
  }
  return { pages, complete: false };
}

async function facebook(f: typeof fetch, token: string, seen: Found): Promise<void> {
  const info = await inspectToken(f, `${FB}/debug_token`, token);
  seen.expires_at = info.expiresAt;
  seen.missing_permissions = REQUIRED_SCOPES.facebook.filter((s) => !info.scopes.includes(s));
  if (seen.missing_permissions.length > 0) { seen.code = 'PERMISSION_MISSING'; return; }
  const granular = info.granular;
  if (!granular) { seen.code = 'PAGE_PERMISSION_UNKNOWN'; return; }

  const wanted = env('FACEBOOK_PAGE_ID');
  const { pages, complete } = await listPages(f, token, wanted);
  const page = pages.find((p) => p.id === wanted);
  if (!page) {
    const usable = pages.filter((p) => p.canPost && missingForPage(granular, p.id).length === 0);
    seen.pages = usable.map(({ id, name }) => ({ id, name }));
    if (!wanted && usable.length > 0) seen.code = 'PAGE_NOT_SELECTED';
    else if (!complete) seen.code = 'PAGE_LIST_INCOMPLETE';
    else if (pages.length === 0) seen.code = 'NO_PAGES';
    else seen.code = wanted ? 'PAGE_NOT_FOUND' : 'NO_PUBLISHABLE_PAGE';
    return;
  }
  seen.account = { id: page.id, name: page.name };
  seen.missing_permissions = missingForPage(granular, page.id);
  if (seen.missing_permissions.length > 0) seen.code = 'PAGE_PERMISSION_MISSING';
  else if (!page.canPost) seen.code = 'PAGE_TASK_MISSING';
}

async function threads(f: typeof fetch, token: string, seen: Found): Promise<void> {
  const me = await get(f, `${TH}/me`, { fields: 'id,username' }, token);
  const id = idOf(me.id);
  if (!id) throw new ApiFailure('BAD_RESPONSE');
  seen.account = { id, name: nameOf(me.username) };
  const info = await inspectToken(f, `${TH}/debug_token`, token);
  seen.expires_at = info.expiresAt;
  seen.missing_permissions = REQUIRED_SCOPES.threads.filter((s) => !info.scopes.includes(s));
  if (seen.missing_permissions.length > 0) seen.code = 'PERMISSION_MISSING';
}

const CHECKS = { instagram, facebook, threads };

export async function checkSnsConnection(channel: SnsChannel, fetchFn: typeof fetch = fetch): Promise<SnsCheck> {
  const base: SnsCheck = {
    channel, status: 'not_configured', code: 'NOT_CONFIGURED', api_code: null, account: null, missing_permissions: [], expires_at: null,
  };
  if (!snsConfigured(channel)) return base;
  if (snsCheckBlocked(channel)) return { ...base, status: 'blocked', code: 'URL_TOKEN_BLOCKED' };
  const seen: Found = {};
  const total = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const limited: typeof fetch = (u, init) => fetchFn(u, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, total]) : total });
  let apiCode: number | null = null;
  try {
    await CHECKS[channel](limited, env(SNS_ENV[channel][0]), seen);
  } catch (e) {
    seen.code = e instanceof ApiFailure ? e.reason : 'CHECK_FAILED';
    apiCode = e instanceof ApiFailure ? e.apiCode : null;
  }
  const { code = 'OK', ...found } = seen;
  return { ...base, ...found, status: code === 'OK' ? 'connected' : 'failed', code, api_code: apiCode };
}
