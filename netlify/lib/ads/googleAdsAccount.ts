/** Google Ads 국내 계정 읽기 전용 확인 코어 — 미연동(호출하는 함수·화면·환경변수 없음, 실제 호출 0회).
 * adwords 범위에는 읽기 전용이 없어 토큰만으로는 쓰기를 막지 못한다. 그래서 계정·URL·GAQL 을 모두 상수로 고정하고,
 * 토큰을 받는 Google 사용자도 읽기 전용 역할이어야 한다(docs/GOOGLE_ADS.md).
 * fetch 는 기본값 없이 주입받는다: 연결 작업 전에 실수로 실제 호출하는 경로를 두지 않기 위해서다.
 */
const CUSTOMER_ID = '7035283945';
const MANAGER_ID = '4937832817';
const SEARCH_URL = `https://googleads.googleapis.com/v26/customers/${CUSTOMER_ID}/googleAds:search`;
const QUERY = 'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1';
const TIMEOUT_MS = 8000;

export type GoogleAdsCode =
  | 'ACCOUNT_MATCHED' | 'NOT_CONFIGURED' | 'TOKEN_INVALID' | 'SCOPE_INSUFFICIENT' | 'PERMISSION_DENIED' | 'API_ACCESS_NOT_APPROVED'
  | 'API_DISABLED' | 'ACCOUNT_NOT_ENABLED' | 'ACCOUNT_MISMATCH' | 'RATE_LIMITED' | 'API_UNAVAILABLE' | 'API_UNREACHABLE' | 'API_ERROR' | 'BAD_RESPONSE';
export interface GoogleAdsCheck {
  /** account_read 는 이번 응답이 고정 계정과 일치했다는 뜻일 뿐, 읽기 전용 역할이나 운영 연결의 증명이 아니다. */
  status: 'not_configured' | 'failed' | 'account_read';
  code: GoogleAdsCode;
  account: { id: string; name: string | null; currency: string; time_zone: string } | null;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObj) : []);
const failed = (code: GoogleAdsCode): GoogleAdsCheck => ({ status: 'failed', code, account: null });

/** 공급사 오류 코드 → 고정 분류. 목록에 없는 코드·메시지 원문은 밖으로 내보내지 않는다. */
const KNOWN = new Map<unknown, GoogleAdsCode>([
  ['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION', 'API_ACCESS_NOT_APPROVED'],
  ['PROJECT_DISABLED', 'API_DISABLED'],
  ['SERVICE_DISABLED', 'API_DISABLED'],
  ['ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'SCOPE_INSUFFICIENT'],
  ['CUSTOMER_NOT_ENABLED', 'ACCOUNT_NOT_ENABLED'],
  ['USER_PERMISSION_DENIED', 'PERMISSION_DENIED'],
]);

function classify(status: number, body: unknown): GoogleAdsCode {
  const details = isObj(body) && isObj(body.error) ? list(body.error.details) : [];
  for (const d of details) {
    const codes = [d.reason, ...list(d.errors).flatMap((e) => (isObj(e.errorCode) ? Object.values(e.errorCode) : []))];
    for (const c of codes) {
      const known = KNOWN.get(c);
      if (known) return known;
    }
  }
  if (status === 401) return 'TOKEN_INVALID';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 429) return 'RATE_LIMITED';
  return status >= 500 ? 'API_UNAVAILABLE' : 'API_ERROR';
}

/** 서버가 주입한 OAuth access token 으로 고정 계정 1건을 1회 조회한다. 재시도·다음 페이지 조회 없음. */
export async function checkGoogleAdsAccount(accessToken: string | undefined, fetchFn: typeof fetch): Promise<GoogleAdsCheck> {
  const token = (accessToken ?? '').trim();
  // 헤더에 넣을 수 없는 값은 미설정과 같게 다룬다.
  if (!/^[\x21-\x7e]+$/.test(token)) return { status: 'not_configured', code: 'NOT_CONFIGURED', account: null };

  let res: Response;
  let text: string;
  try {
    res = await fetchFn(SEARCH_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, 'login-customer-id': MANAGER_ID, 'content-type': 'application/json' },
      body: JSON.stringify({ query: QUERY }),
    });
    text = await res.text();
  } catch {
    return failed('API_UNREACHABLE');
  }
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* 아래에서 상태 코드 또는 BAD_RESPONSE 로 분류 */ }
  if (!res.ok || (isObj(body) && body.error)) return failed(classify(res.status, body));

  const rows = isObj(body) && Array.isArray(body.results) ? body.results : [];
  const row: unknown = rows[0];
  if (!isObj(body) || rows.length !== 1 || body.nextPageToken || !isObj(row) || !isObj(row.customer)) return failed('BAD_RESPONSE');
  const { id, descriptiveName: name, currencyCode: currency, timeZone } = row.customer;
  if (typeof id !== 'string') return failed('BAD_RESPONSE');
  if (id !== CUSTOMER_ID) return failed('ACCOUNT_MISMATCH');
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return failed('BAD_RESPONSE');
  if (typeof timeZone !== 'string' || !/^[A-Za-z0-9_+/-]{1,64}$/.test(timeZone) || timeZone.includes(token)) return failed('BAD_RESPONSE');
  // 이름은 비어 있을 수 있다(표시용). 토큰이 섞인 응답은 버린다.
  if (name !== undefined && (typeof name !== 'string' || name.includes(token))) return failed('BAD_RESPONSE');
  return {
    status: 'account_read', code: 'ACCOUNT_MATCHED',
    account: { id, name: name?.trim().slice(0, 100) || null, currency, time_zone: timeZone },
  };
}
