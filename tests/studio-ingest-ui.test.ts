// 화면 합성 PNG 적재 시험: 대상 판정·응답 판정(가상 id, 실제 호출 없음)
import { describe, expect, it } from 'vitest';
import { APPROVED_FIXTURES } from '../netlify/lib/studio/ingestFixtures';
import { INGEST_TEST_FIXTURE, isIngestTestTarget, judgeIngestResponse } from '../src/lib/studio/ingestTest';

const CID = '11111111-1111-4111-8111-111111111111', AID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const good = (x: Record<string, unknown> = {}, v: Record<string, unknown> = {}) => ({
  ok: true, asset_id: AID, storage_path: `${CID}/abc.png`, sha256: INGEST_TEST_FIXTURE.sha256, width: 8, height: 8, reused: false, ...x,
  verification: { sha256_source: 'server_verified', input_sha256: INGEST_TEST_FIXTURE.sha256, server_recomputed: true,
    non_patient_basis: 'server_fixture_allowlist', fixture_id: INGEST_TEST_FIXTURE.id, ...v },
});

describe('studio ingest UI', () => {
  it('화면 fixture id·SHA = 서버 허용 목록(목록 확장 없음)', () => {
    expect(Object.keys(APPROVED_FIXTURES)).toEqual([INGEST_TEST_FIXTURE.id]);
    expect(APPROVED_FIXTURES[INGEST_TEST_FIXTURE.id].sha256).toBe(INGEST_TEST_FIXTURE.sha256);
  });

  it('[시험] 제목 + 열린 단계에서만 버튼 대상', () => {
    expect(isIngestTestTarget('[시험] PNG 적재', 'production')).toBe(true);
    expect(isIngestTestTarget('  [시험] x', 'brief')).toBe(true);
    expect(isIngestTestTarget('임플란트 이벤트', 'production')).toBe(false);
    expect(isIngestTestTarget('이벤트 [시험]', 'production')).toBe(false);
    for (const s of ['approved', 'rejected', 'cancelled', 'withdrawn']) expect(isIngestTestTarget('[시험] x', s)).toBe(false);
  });

  it('완전한 서버 검증 증거일 때만 성공', () => {
    expect(judgeIngestResponse(CID, 200, good())).toEqual({ ok: true, result: { asset_id: AID, storage_path: `${CID}/abc.png`,
      sha256: INGEST_TEST_FIXTURE.sha256, width: 8, height: 8, reused: false } });
    expect(judgeIngestResponse(CID, 200, good({ reused: true }))).toMatchObject({ ok: true, result: { reused: true } });
  });

  it('증거 누락·변조·다른 의뢰 경로는 성공 표시 금지', () => {
    const bad = [
      good({ asset_id: 'x' }), good({ storage_path: `22222222-2222-4222-8222-222222222222/abc.png` }), good({ sha256: '0'.repeat(64) }),
      good({}, { sha256_source: 'mismatch' }), good({}, { server_recomputed: false }), good({}, { fixture_id: 'other' }),
      good({ width: 9 }), good({ reused: undefined }), { ok: true }, null, 'ok',
    ];
    for (const b of bad) expect(judgeIngestResponse(CID, 200, b).ok).toBe(false);
    expect(judgeIngestResponse(CID, 201, good()).ok).toBe(false);
  });

  it('오류 코드·단계를 한국어로 표시', () => {
    expect(judgeIngestResponse(CID, 403, { ok: false, stage: 'input', error: 'FIXTURE_NOT_APPROVED' }))
      .toEqual({ ok: false, message: '적재 실패(FIXTURE_NOT_APPROVED · 단계 input): 서버 허용 목록에 없는 PNG 입니다.' });
    expect(judgeIngestResponse(CID, 503, { ok: false, error: 'NOT_CONFIGURED' }).ok).toBe(false);
    expect(judgeIngestResponse(CID, 502, null)).toEqual({ ok: false, message: '적재 실패(HTTP_502)' });
  });
});
