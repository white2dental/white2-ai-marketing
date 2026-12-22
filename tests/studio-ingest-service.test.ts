// 합성 PNG 적재 서비스: 가상 응답·가상 토큰만(실제 Storage·DB 없음)
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { approvedFixture, APPROVED_FIXTURES } from '../netlify/lib/studio/ingestFixtures';
import { INGEST_FIXTURE as FX, ingestTestPng, studioIsTest } from '../src/services/studioIngestService';

const PATH = 'c-1/a.png', TOKEN = 'user-test-jwt', BAD = '서버 검증 증거 부족', LIST = '재조회 결과 불일치';
const m = vi.hoisted(() => ({ rpc: vi.fn(), getSession: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ rpc: m.rpc, auth: m }) }));
const fetchFn = vi.fn(), log = vi.fn();

const good = (x = {}, v = {}) => ({ ok: true, asset_id: 'A', storage_path: PATH, sha256: FX.sha256,
  verification: { fixture_id: FX.id, sha256_source: 'server_verified', ...v }, ...x });
const reply = (body: unknown, status = 200) => fetchFn.mockImplementation(async () => Response.json(body, { status }));
const list = (x = {}) => m.rpc.mockResolvedValue({ data: { assets: [{ id: 'A', storage_path: PATH, sha256_source: 'server_verified',
  is_mock: false, mime_type: 'image/png', file_size: 268, width: 8, height: 8, ...x }] } });

beforeEach(() => {
  vi.stubGlobal('fetch', fetchFn);
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(log);
  m.getSession.mockResolvedValue({ data: { session: { access_token: TOKEN } } });
  reply(good());
  list();
});
afterEach(() => {
  expect(log).not.toHaveBeenCalled();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('fixture 상수 = 서버 허용 목록·실제 생성 바이트', () => {
  const { width, height, sha256 } = APPROVED_FIXTURES[FX.id];
  expect({ width, height, sha256, bytes: approvedFixture({ id: FX.id })!.bytes.length })
    .toEqual({ width: FX.width, height: FX.height, sha256: FX.sha256, bytes: FX.bytes });
});

it('시험 표식은 정확히 true 만, 조회 오류는 DataError', async () => {
  for (const data of [true, false, 'true', 1, null]) {
    m.rpc.mockResolvedValueOnce({ data });
    expect(await studioIsTest('c-1')).toBe(data === true);
  }
  expect(m.rpc).toHaveBeenLastCalledWith('studio_is_test', { p_content_id: 'c-1' });
  m.rpc.mockResolvedValueOnce({ error: { code: '42501' } });
  await expect(studioIsTest('c-1')).rejects.toMatchObject({ kind: 'forbidden' });
});

it('성공: 사용자 토큰·고정 fixture 로 1회 요청, 재조회 후 경로 반환', async () => {
  expect(await ingestTestPng('c-1')).toBe(PATH);
  expect(fetchFn).toHaveBeenCalledExactlyOnceWith('/api/studio-asset-ingest', expect.objectContaining({
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ content_id: 'c-1', fixture_id: FX.id, sha256: FX.sha256 }),
  }));
  expect(m.rpc.mock.calls).toEqual([['studio_get', { p_content_id: 'c-1' }]]);
});

it('같은 의뢰의 동시 호출은 1건으로 병합, 다른 의뢰는 별도, 완료 후 재요청 가능', async () => {
  const settle: ((r: Response) => void)[] = [];
  fetchFn.mockImplementation(() => new Promise((r) => { settle.push(r); }));
  const same = [ingestTestPng('c-1'), ingestTestPng('c-1'), ingestTestPng('c-1')];
  const other = ingestTestPng('c-2');
  await vi.waitFor(() => expect(settle).toHaveLength(2));
  settle[0](Response.json(good()));
  expect(await Promise.all(same)).toEqual([PATH, PATH, PATH]);
  list({ storage_path: 'c-2/a.png' });
  settle[1](Response.json(good({ storage_path: 'c-2/a.png' })));
  expect(await other).toBe('c-2/a.png');
  expect(fetchFn).toHaveBeenCalledTimes(2);
  reply(good());
  list();
  await ingestTestPng('c-1');
  expect(fetchFn).toHaveBeenCalledTimes(3);
});

// [이름, 문구, 준비, 재조회 횟수]
it.each<[string, string, () => unknown, number]>([
  ['ok 아님', BAD, () => reply(good({ ok: 'true' })), 0],
  ['자산 id 없음', BAD, () => reply(good({ asset_id: undefined })), 0],
  ['다른 의뢰 경로', BAD, () => reply(good({ storage_path: 'c-10/a.png' })), 0],
  ['다른 SHA', BAD, () => reply(good({ sha256: '0' })), 0],
  ['다른 fixture', BAD, () => reply(good({}, { fixture_id: 'x' })), 0],
  ['미검증', BAD, () => reply(good({}, { sha256_source: 'client_declared' })), 0],
  ['증거 없음', BAD, () => reply(good({ verification: undefined })), 0],
  ['빈 응답', BAD, () => reply(null), 0],
  ['깨진 JSON', BAD, () => fetchFn.mockImplementation(async () => new Response('{"ok')), 0],
  ['목록에 없음', LIST, () => m.rpc.mockResolvedValue({ data: { assets: [] } }), 1],
  ['같은 경로·다른 id', LIST, () => list({ id: 'B' }), 1],
  ['같은 id·다른 경로', LIST, () => list({ storage_path: 'c-1/b.png' }), 1],
  ['목록 SHA 불일치', LIST, () => list({ sha256_source: 'mismatch' }), 1],
  ['모의 자산', LIST, () => list({ is_mock: true }), 1],
  ['다른 형식', LIST, () => list({ mime_type: 'image/jpeg' }), 1],
  ['다른 파일 크기', LIST, () => list({ file_size: 269 }), 1],
  ['다른 너비', LIST, () => list({ width: 9 }), 1],
  ['다른 높이', LIST, () => list({ height: 9 }), 1],
  ['재조회 권한 없음', '권한이 없습니다', () => m.rpc.mockResolvedValue({ error: { code: '42501' } }), 1],
  ['서버 표식 거부', '적재 실패(NOT_TEST_CONTENT)', () => reply({ error: 'NOT_TEST_CONTENT' }, 403), 0],
  ['서버 검증 거부', '적재 실패(OBJECT_CHANGED)', () => reply({ error: 'OBJECT_CHANGED' }, 409), 0],
  ['형식만 맞는 미등록 코드', '적재 실패(409)', () => reply({ error: 'SECRET_LOOKING_VALUE' }, 409), 0],
  ['허용 코드 일부 포함', '적재 실패(403)', () => reply({ error: 'FORBIDDEN TOO_LARGE' }, 403), 0],
  ['문자열 아닌 코드', '적재 실패(400)', () => reply({ error: ['FORBIDDEN'] }, 400), 0],
  ['코드 없음', '적재 실패(500)', () => reply({}, 500), 0],
  ['비정상 코드', '적재 실패(502)', () => reply({ error: `Bearer ${TOKEN}` }, 502), 0],
  ['연결 실패', '적재 응답 없음', () => fetchFn.mockRejectedValue(new Error(TOKEN)), 0],
])('실패 후 재시도 가능: %s', async (_n, message, arrange, gets) => {
  arrange();
  const e = await ingestTestPng('c-1').catch((x: unknown) => x) as Error;
  expect(e).toMatchObject({ name: 'Error', message: expect.stringContaining(message), kind: expect.any(String) });
  expect(e.message).not.toContain(TOKEN);
  expect(m.rpc).toHaveBeenCalledTimes(gets);
  expect(fetchFn).toHaveBeenCalledTimes(1);
  reply(good());
  list();
  expect(await ingestTestPng('c-1')).toBe(PATH);
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it('비로그인: 요청 0건, 로그인 후 재시도 성공', async () => {
  m.getSession.mockResolvedValueOnce({ data: { session: null } });
  await expect(ingestTestPng('c-1')).rejects.toMatchObject({ kind: 'forbidden', message: '로그인이 필요합니다.' });
  expect([fetchFn, m.rpc].map((f) => f.mock.calls.length)).toEqual([0, 0]);
  expect(await ingestTestPng('c-1')).toBe(PATH);
});

// 진행 중 세션 변경: 응답 대기·재조회 대기 두 시점 × 로그아웃·계정 전환
const session = (t: string | null) => m.getSession.mockResolvedValue({ data: { session: t && { access_token: t } } });
const CHANGED = { kind: 'conflict', message: expect.stringContaining('세션이 바뀌어') };
const bearers = () => fetchFn.mock.calls.map(([, init]) => (init as { headers: { authorization: string } }).headers.authorization);

it.each([['로그아웃', null], ['계정 전환', 'user-b-jwt']])('응답 대기 중 %s: 새 호출은 병합되지 않고 이전 결과는 재조회 없이 폐기', async (_n, next) => {
  const settle: ((r: Response) => void)[] = [];
  fetchFn.mockImplementation(() => new Promise((r) => { settle.push(r); }));
  const a = expect(ingestTestPng('c-1')).rejects.toMatchObject(CHANGED);
  await vi.waitFor(() => expect(settle).toHaveLength(1));
  session(next);
  const b = ingestTestPng('c-1');
  if (!next) await expect(b).rejects.toMatchObject({ kind: 'forbidden', message: '로그인이 필요합니다.' });
  else await vi.waitFor(() => expect(settle).toHaveLength(2));
  settle[0](Response.json(good()));
  await a;
  expect(m.rpc).not.toHaveBeenCalled();
  if (next) {
    // A 가 끝난 뒤에도 B 의 진행 중 요청은 유지되어 B 끼리만 병합
    const b2 = ingestTestPng('c-1');
    settle[1](Response.json(good()));
    expect(await Promise.all([b, b2])).toEqual([PATH, PATH]);
  }
  expect(bearers()).toEqual([TOKEN, ...(next ? [next] : [])].map((t) => `Bearer ${t}`));
});

it.each([['로그아웃', null], ['계정 전환', 'user-b-jwt']])('재조회 대기 중 %s: 결과 폐기, 다시 로그인하면 재시도 성공', async (_n, next) => {
  let done: (r: unknown) => void = () => {};
  m.rpc.mockImplementationOnce(() => new Promise((r) => { done = r; }));
  const a = expect(ingestTestPng('c-1')).rejects.toMatchObject(CHANGED);
  await vi.waitFor(() => expect(m.rpc).toHaveBeenCalledTimes(1));
  session(next);
  done(await m.rpc());
  await a;
  session(TOKEN);
  expect(await ingestTestPng('c-1')).toBe(PATH);
  expect(fetchFn).toHaveBeenCalledTimes(2);
});
