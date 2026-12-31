// Google Ads 읽기 전용 코어: 전부 모의 응답, 실제 외부 호출 0회.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkGoogleAdsAccount } from '../netlify/lib/ads/googleAdsAccount';

const TOKEN = 'virtual-ads-token';
const RAW = 'raw upstream message';
const customer = { resourceName: 'customers/7035283945', id: '7035283945', descriptiveName: '가상 계정', currencyCode: 'KRW', timeZone: 'Asia/Seoul' };
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
const ok = (over: object = {}, top: object = {}) => json(200, { results: [{ customer: { ...customer, ...over } }], ...top });
const adsError = (status: number, errorCode: object) =>
  json(status, { error: { code: status, message: `${RAW} ${TOKEN}`, details: [{ errors: [{ errorCode, message: RAW }] }] } });
const infoError = (reason: string) => json(403, { error: { message: RAW, details: [{ reason }] } });

async function run(respond: () => Response | Promise<Response>, token: string | undefined = TOKEN) {
  const fetchFn = vi.fn<typeof fetch>(async () => respond());
  const result = await checkGoogleAdsAccount(token, fetchFn);
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(JSON.stringify(result)).not.toContain(RAW);
  return { result, fetchFn };
}

const realFetch = vi.fn();
beforeEach(() => { vi.stubGlobal('fetch', realFetch); });
afterEach(() => {
  expect(realFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe('Google Ads 계정 읽기 전용 확인', () => {
  it('고정 계정·관리자 계정·GAQL 로 검색 1회만 보낸다', async () => {
    const { result, fetchFn } = await run(() => ok());
    expect(result).toEqual({
      status: 'account_read', code: 'ACCOUNT_MATCHED',
      account: { id: '7035283945', name: '가상 계정', currency: 'KRW', time_zone: 'Asia/Seoul' },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://googleads.googleapis.com/v26/customers/7035283945/googleAds:search');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // 헤더 전체 비교: 폐지된 developer-token 을 보내지 않는다.
    expect(init?.headers).toEqual({ authorization: `Bearer ${TOKEN}`, 'login-customer-id': '4937832817', 'content-type': 'application/json' });
    expect(JSON.parse(String(init?.body))).toEqual({
      query: 'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1',
    });
  });

  it.each([['없음', undefined], ['빈 값', ''], ['공백', '  '], ['줄바꿈 포함', 'a\r\nb'], ['비 ASCII', '토큰']])('토큰 %s: 호출 없이 미설정', async (_n, token) => {
    const fetchFn = vi.fn<typeof fetch>();
    expect(await checkGoogleAdsAccount(token, fetchFn)).toEqual({ status: 'not_configured', code: 'NOT_CONFIGURED', account: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each<[string, () => Response]>([
    ['API_ACCESS_NOT_APPROVED', () => adsError(403, { authorizationError: 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION' })],
    ['API_DISABLED', () => adsError(403, { authorizationError: 'PROJECT_DISABLED' })],
    ['API_DISABLED', () => infoError('SERVICE_DISABLED')],
    ['SCOPE_INSUFFICIENT', () => infoError('ACCESS_TOKEN_SCOPE_INSUFFICIENT')],
    ['ACCOUNT_NOT_ENABLED', () => adsError(403, { authorizationError: 'CUSTOMER_NOT_ENABLED' })],
    ['PERMISSION_DENIED', () => adsError(403, { authorizationError: 'USER_PERMISSION_DENIED' })],
    ['PERMISSION_DENIED', () => adsError(403, { authorizationError: 'SOMETHING_NEW' })],
    ['TOKEN_INVALID', () => json(401, { error: { message: RAW } })],
    ['RATE_LIMITED', () => json(429, {})],
    ['API_UNAVAILABLE', () => new Response(`<html>${RAW}</html>`, { status: 503 })],
    ['API_ERROR', () => json(400, { error: { message: RAW, details: 'x' } })],
    ['API_ERROR', () => json(200, { error: { message: RAW } })],
  ])('오류 분류 %s: 원문 없이 실패', async (code, respond) => {
    const { result, fetchFn } = await run(respond);
    expect(result).toEqual({ status: 'failed', code, account: null });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('네트워크 오류·시간 초과·리다이렉트는 연결 실패', async () => {
    const { result } = await run(() => { throw new Error(`${RAW} ${TOKEN}`); });
    expect(result).toEqual({ status: 'failed', code: 'API_UNREACHABLE', account: null });
  });

  it.each<[string, string, () => Response]>([
    ['다른 계정', 'ACCOUNT_MISMATCH', () => ok({ id: '4937832817' })],
    ['숫자형 ID', 'BAD_RESPONSE', () => ok({ id: 7035283945 })],
    ['빈 결과', 'BAD_RESPONSE', () => json(200, {})],
    ['여러 행', 'BAD_RESPONSE', () => json(200, { results: [{ customer }, { customer }] })],
    ['다음 페이지', 'BAD_RESPONSE', () => ok({}, { nextPageToken: 'n' })],
    ['JSON 아님', 'BAD_RESPONSE', () => new Response(RAW)],
    ['통화 누락', 'BAD_RESPONSE', () => ok({ currencyCode: undefined })],
    ['시간대 형식', 'BAD_RESPONSE', () => ok({ timeZone: '<b>' })],
    ['이름에 토큰', 'BAD_RESPONSE', () => ok({ descriptiveName: `x ${TOKEN}` })],
    ['시간대에 토큰', 'BAD_RESPONSE', () => ok({ timeZone: TOKEN })],
  ])('응답 검증: %s', async (_n, code, respond) => {
    expect((await run(respond)).result).toEqual({ status: 'failed', code, account: null });
  });

  it('이름이 없으면 비워 둔다', async () => {
    expect((await run(() => ok({ descriptiveName: undefined }))).result.account?.name).toBeNull();
  });
});
