// 화면 → 적재 서비스(모의 Supabase·fetch, 가상 id·토큰) + CSP 호환 내보내기
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APPROVED_FIXTURES } from '../netlify/lib/studio/ingestFixtures';
import { inlineImages } from '../src/lib/studio/export';
import { INGEST_FIXTURE, canIngestTest } from '../src/lib/studio/ingestTest';
import { ingestTestPng } from '../src/services/studioService';

const CID = '11111111-1111-4111-8111-111111111111', AID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', TOKEN = 'user-test-jwt';
const m = vi.hoisted(() => ({ rpc: vi.fn(), session: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ rpc: m.rpc, auth: { getSession: m.session } }) }));

const good = (x = {}, v = {}) => ({ ok: true, asset_id: AID, storage_path: `${CID}/a.png`, sha256: INGEST_FIXTURE.sha256, ...x,
  verification: { fixture_id: INGEST_FIXTURE.id, sha256_source: 'server_verified', ...v } });
const asset = (x = {}) => ({ id: AID, sha256_source: 'server_verified', is_mock: false, storage_path: `${CID}/a.png`, mime_type: 'image/png', width: 8, height: 8, ...x });
const fetchFn = vi.fn<(u: string, i: RequestInit) => Promise<Response>>();
const reply = (status: number, body: unknown) => fetchFn.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const listed = (...assets: unknown[]) => m.rpc.mockResolvedValue({ data: { assets }, error: null });
const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k));

beforeEach(() => {
  vi.stubGlobal('fetch', fetchFn);
  m.session.mockResolvedValue({ data: { session: { access_token: TOKEN } } });
  reply(200, good());
  listed(asset());
});
afterEach(() => {
  for (const l of logs) expect(l).not.toHaveBeenCalled(); // 토큰 포함 어떤 로그도 없음
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('화면 fixture = 서버 허용 목록, 버튼은 표식 true + 열린 단계만', () => {
  expect(APPROVED_FIXTURES[INGEST_FIXTURE.id].sha256).toBe(INGEST_FIXTURE.sha256);
  expect(canIngestTest(true, 'production')).toBe(true);
  for (const x of [false, 'true', 1, null]) expect(canIngestTest(x, 'production')).toBe(false);
  for (const s of ['approved', 'rejected', 'cancelled', 'withdrawn']) expect(canIngestTest(true, s)).toBe(false);
});

it('연속 클릭 → 고정 본문 요청 1건, 재조회로 확인, 완료 후 재요청 가능', async () => {
  expect(await Promise.all([ingestTestPng(CID), ingestTestPng(CID)])).toEqual([AID, AID]);
  expect(fetchFn).toHaveBeenCalledTimes(1);
  const [url, init] = fetchFn.mock.calls[0];
  expect(url).toBe('/api/studio-asset-ingest');
  expect(init.headers).toEqual({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
  expect(JSON.parse(String(init.body))).toEqual({ content_id: CID, fixture_id: INGEST_FIXTURE.id, sha256: INGEST_FIXTURE.sha256 });
  expect(m.rpc.mock.calls).toEqual([['studio_get', { p_content_id: CID }]]);
  await ingestTestPng(CID);
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it.each([
  ['다른 의뢰 경로', good({ storage_path: 'other/a.png' })], ['다른 SHA', good({ sha256: '0' })],
  ['미검증', good({}, { sha256_source: 'client_declared' })], ['빈 응답', null],
])('200 이어도 증거 부족은 실패: %s', async (_n, body) => {
  reply(200, body);
  await expect(ingestTestPng(CID)).rejects.toThrow('검증 증거가 부족');
  expect(m.rpc).not.toHaveBeenCalled();
});

it.each([['목록에 없음', []], ['미검증', [asset({ sha256_source: 'mismatch' })]], ['다른 크기', [asset({ width: 9 })]]])(
  '재조회 불일치는 실패: %s', async (_n, assets) => {
    listed(...assets);
    await expect(ingestTestPng(CID)).rejects.toThrow('확인하지 못했습니다');
  });

it('서버 거부·비정상 코드·연결 실패·로그아웃: 실패 표시, 토큰 비노출, 이후 재시도 가능', async () => {
  reply(403, { ok: false, error: 'NOT_TEST_CONTENT' });
  await expect(ingestTestPng(CID)).rejects.toThrow('적재 실패(NOT_TEST_CONTENT): 공식 시험 의뢰가 아닙니다.');
  reply(502, { error: `Bearer ${TOKEN}` });
  await expect(ingestTestPng(CID)).rejects.toThrow(/^적재 실패\(HTTP_502\)$/);
  fetchFn.mockRejectedValue(new Error(TOKEN));
  await expect(ingestTestPng(CID)).rejects.toThrow(/^적재 결과를 받지 못했습니다/);
  fetchFn.mockClear();
  m.session.mockResolvedValueOnce({ data: { session: null } });
  await expect(ingestTestPng(CID)).rejects.toThrow('로그인이 필요합니다');
  expect(fetchFn).not.toHaveBeenCalled();
  reply(200, good());
  expect(await ingestTestPng(CID)).toBe(AID);
});

it('내보내기: blob 이미지를 fetch 없이(CSP connect-src) data URL 로 포함', async () => {
  vi.stubGlobal('Image', class { naturalWidth = 8; naturalHeight = 8; onload = () => {}; set src(_: string) { queueMicrotask(() => this.onload()); } });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage: () => {} }), toDataURL: () => 'data:image/png;base64,AA==' }) });
  expect(await inlineImages('<image href="blob:x/1"/>')).toBe('<image href="data:image/png;base64,AA=="/>');
  expect(fetchFn).not.toHaveBeenCalled();
});
