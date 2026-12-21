// 화면 합성 PNG 적재 시험: 표식·요청·응답 판정(가상 id·토큰, mock fetch, 실제 호출 없음)
import { describe, expect, it, vi } from 'vitest';
import { APPROVED_FIXTURES } from '../netlify/lib/studio/ingestFixtures';
import { INGEST_TEST_FIXTURE, NOT_TEST_MESSAGE, ingestPreview, ingestRunner, isIngestTestTarget, judgeIngestResponse, requestIngestTest,
  type IngestDeps } from '../src/lib/studio/ingestTest';

const CID = '11111111-1111-4111-8111-111111111111', AID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', TOKEN = 'user-test-jwt';
const good = (x: Record<string, unknown> = {}, v: Record<string, unknown> = {}) => ({
  ok: true, asset_id: AID, storage_path: `${CID}/abc.png`, sha256: INGEST_TEST_FIXTURE.sha256, width: 8, height: 8, reused: false, ...x,
  verification: { sha256_source: 'server_verified', input_sha256: INGEST_TEST_FIXTURE.sha256, server_recomputed: true,
    non_patient_basis: 'server_fixture_allowlist', fixture_id: INGEST_TEST_FIXTURE.id, ...v },
});
const deps = (isTest: boolean, res: () => Response = () => new Response(JSON.stringify(good()), { status: 200 })) => {
  const fetchFn = vi.fn<(u: string, i?: RequestInit) => Promise<Response>>(async () => res());
  const d: IngestDeps = { isTest: vi.fn(async () => isTest), token: async () => TOKEN, fetchFn: fetchFn as unknown as typeof fetch };
  return { d, fetchFn };
};

describe('studio ingest UI', () => {
  it('화면 fixture id·SHA = 서버 허용 목록(목록 확장 없음)', () => {
    expect(Object.keys(APPROVED_FIXTURES)).toEqual([INGEST_TEST_FIXTURE.id]);
    expect(APPROVED_FIXTURES[INGEST_TEST_FIXTURE.id].sha256).toBe(INGEST_TEST_FIXTURE.sha256);
  });

  it('버튼 대상 = 서버 표식 true + 열린 단계(제목 무관)', () => {
    expect(isIngestTestTarget(true, 'production')).toBe(true);
    for (const m of [false, 'true', 1, null, undefined]) expect(isIngestTestTarget(m, 'production')).toBe(false);
    for (const s of ['approved', 'rejected', 'cancelled', 'withdrawn']) expect(isIngestTestTarget(true, s)).toBe(false);
  });

  it('요청: 인증 헤더 + 고정 본문만(바이트·다른 값 없음)', async () => {
    const { d, fetchFn } = deps(true);
    expect((await requestIngestTest(CID, d)).ok).toBe(true);
    expect(d.isTest).toHaveBeenCalledWith(CID);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('/api/studio-asset-ingest');
    expect(init).toEqual({ method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ content_id: CID, fixture_id: 'w2-synthetic-gray-8x8',
        sha256: 'da8c6a6c73ec7901ba90ec48adf2bf1ea6a8e2f9bd0751620240df2b41749ae9' }) });
  });

  it('표식 없음·확인 실패 → 요청 0회', async () => {
    const { d, fetchFn } = deps(false);
    expect(await requestIngestTest(CID, d)).toEqual({ ok: false, message: NOT_TEST_MESSAGE });
    expect(await requestIngestTest(CID, { ...d, isTest: async () => { throw new Error('x'); } })).toEqual({ ok: false, message: NOT_TEST_MESSAGE });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('연속 클릭 → 요청 1건, 성공 시 목록 새로고침 1회', async () => {
    const { d, fetchFn } = deps(true);
    const refresh = vi.fn(), runner = ingestRunner(() => requestIngestTest(CID, d)), run = () => runner(refresh);
    const [a, b, c] = await Promise.all([run(), run(), run()]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect([a.ok, b, c]).toEqual([true, a, a]);
    expect(refresh).toHaveBeenCalledTimes(1);
    await run(); // 완료 후에는 다시 요청 가능
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('실패·예외는 새로고침 없음', async () => {
    const refresh = vi.fn();
    const { d } = deps(true, () => new Response(JSON.stringify({ ok: false, error: 'NOT_TEST_CONTENT' }), { status: 403 }));
    expect(await ingestRunner(() => requestIngestTest(CID, d))(refresh)).toEqual({ ok: false, message: `적재 실패(NOT_TEST_CONTENT): ${NOT_TEST_MESSAGE}` });
    expect((await ingestRunner(() => Promise.reject(new Error('net')))(refresh)).ok).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('미리보기: 새로고침된 목록에 있을 때만 비공개 URL 연결', () => {
    const r = judgeIngestResponse(CID, 200, good());
    if (!r.ok) throw new Error('expected ok');
    const url = (id: string) => `blob:preview/${id}`;
    expect(ingestPreview(r.result, [{ id: AID, sha256_source: 'server_verified' }], url)).toEqual({ listed: true, verified: true, url: `blob:preview/${AID}` });
    expect(ingestPreview(r.result, [], url)).toEqual({ listed: false, verified: false, url: null });
  });

  it('완전한 서버 검증 증거일 때만 성공', () => {
    expect(judgeIngestResponse(CID, 200, good())).toEqual({ ok: true, result: { asset_id: AID, storage_path: `${CID}/abc.png`,
      sha256: INGEST_TEST_FIXTURE.sha256, width: 8, height: 8, reused: false } });
    const bad = [
      good({ asset_id: 'x' }), good({ storage_path: `22222222-2222-4222-8222-222222222222/abc.png` }), good({ sha256: '0'.repeat(64) }),
      good({}, { sha256_source: 'mismatch' }), good({}, { server_recomputed: false }), good({}, { fixture_id: 'other' }),
      good({ width: 9 }), good({ reused: undefined }), { ok: true }, null, 'ok',
    ];
    for (const b of bad) expect(judgeIngestResponse(CID, 200, b).ok).toBe(false);
    expect(judgeIngestResponse(CID, 201, good()).ok).toBe(false);
    expect(judgeIngestResponse(CID, 502, null)).toEqual({ ok: false, message: '적재 실패(HTTP_502)' });
  });
});
