import { describe, expect, it, vi } from 'vitest';
import { fetchPriceProof, verifyPriceProof, type ProofExpect } from '../netlify/lib/production/imagePriceProof';

// 가상 시험 값만(실제 예약·키·환자 정보 아님)
const ID = '11111111-1111-4111-8111-111111111111';
const CONTENT = '22222222-2222-4222-8222-222222222222';
const E: ProofExpect = { reservationId: ID, requestKey: 'req-img-0001', contentId: CONTENT, ratio: '1536:1920', states: ['reserved'] };
// 0.08 USD × 1450.5 = 116.04 → ceil 117원
const proof = (o: Record<string, unknown> = {}, price: Record<string, unknown> = {}) => ({
  ok: true, error: null,
  proof: {
    reservation_id: ID, content_id: CONTENT, image_count: 1, status: 'reserved', max_krw: 117, actual_krw: null, actual_images: null,
    price_snapshot: { per_image: 0.08 }, fx_usd_krw: 1450.5,
    price: { provider: 'runway', model_code: 'gpt_image_2_6_flare', size: '1536x1920', quality: 'high', currency: 'USD', per_image: 0.08, ...price },
    ...o,
  },
});
const code = (r: unknown, e: ProofExpect = E) => {
  const v = verifyPriceProof(r, e);
  return v.ok ? 'OK' : v.code;
};

describe('예약 단가 증빙 검증', () => {
  it('공식 단가(8/5 credits×USD 0.01)·예약 FX·금액 일치만 통과', () => {
    expect(verifyPriceProof(proof(), E)).toEqual({ ok: true, status: 'reserved', maxCents: 11700, actualCents: null });
    const e916 = { ...E, ratio: '1088:1920' }; // 0.05 × 1450.5 = 72.525 → 73원
    expect(verifyPriceProof(proof({ max_krw: '73.00', price_snapshot: { per_image: 0.05 } }, { size: '1088x1920', per_image: '0.05' }), e916))
      .toMatchObject({ ok: true, maxCents: 7300 });
  });

  it('응답 ok=true·error=null 필수, RPC 오류 코드는 그대로 실패', () => {
    expect(code({ ...proof(), ok: false })).toBe('PROOF_NOT_OK');
    expect(code({ ok: false, error: 'AMOUNT_MISMATCH' })).toBe('RPC:AMOUNT_MISMATCH');
    expect([code(null), code('x'), code({ ok: true, error: null })]).toEqual(['PROOF_NOT_OK', 'PROOF_NOT_OK', 'PROOF_SHAPE']);
  });

  it('예약 ID·content·상태·1장 정확 일치', () => {
    expect(code(proof({ reservation_id: '33333333-3333-4333-8333-333333333333' }))).toBe('RESERVATION_MISMATCH');
    expect(code(proof({ content_id: ID }))).toBe('CONTENT_MISMATCH');
    expect(code(proof({ status: 'dispatched' }))).toBe('STATUS_NOT_ALLOWED');
    expect(code(proof({ status: ['reserved'] }))).toBe('STATUS_NOT_ALLOWED');
    for (const status of [['committed'], { toString: () => 'committed' }, null]) {
      expect(code(proof({ status, actual_krw: '117.00', actual_images: 1 }), { ...E, states: ['committed'] })).toBe('STATUS_NOT_ALLOWED');
    }
    expect(code(proof({ image_count: 2, max_krw: 233 }))).toBe('IMAGE_COUNT');
    expect(code(proof(), { ...E, ratio: '9:16' })).toBe('RATIO_UNSUPPORTED');
  });

  it('공급사·모델·규격·품질·통화 불일치 거부', () => {
    for (const p of [{ provider: 'openai' }, { model_code: 'gpt_image_2_5' }, { size: '1088x1920' }, { quality: 'medium' }, { currency: 'KRW' }]) {
      expect(code(proof({}, p))).toBe('PRICE_TERMS');
    }
  });

  it('회귀: 잘못된 원장 단가로 예약·정산 금액이 서로 일치해도 실패', () => {
    // 원장 0.10 USD(공식 0.08) → 예약·정산 146원 일치
    const wrong = { price_snapshot: { per_image: 0.1 }, max_krw: 146, status: 'committed', actual_krw: 146, actual_images: 1 };
    expect(code(proof(wrong, { per_image: 0.1 }), { ...E, states: ['committed'] })).toBe('PRICE_RATE');
    expect(code(proof({ price_snapshot: { per_image: 0.1 } }))).toBe('PRICE_RATE');
  });

  it('FX·금액 불일치·비정상 값 거부(반올림 없음)', () => {
    expect(code(proof({ max_krw: 116 }))).toBe('AMOUNT_MISMATCH');
    expect(code(proof({ fx_usd_krw: 1400 }))).toBe('AMOUNT_MISMATCH'); // FX 불일치
    for (const fx of [null, 0, -1450.5, 'NaN', Infinity, '1.45e3', 1450.1234567]) expect(code(proof({ fx_usd_krw: fx }))).toBe('FX_INVALID');
    for (const m of [null, 'abc', NaN, -117, '117.001', 1.17e2 + 1e-9]) expect(code(proof({ max_krw: m }))).toBe('AMOUNT_MISMATCH');
    expect(code(proof({ actual_krw: 117 }))).toBe('AMOUNT_MISMATCH');
  });

  it('committed: 정산 1장·금액이 예약 금액과 정확 일치', () => {
    const E2 = { ...E, states: ['committed'] };
    const c = (o: Record<string, unknown>) => code(proof({ status: 'committed', actual_krw: '117.00', actual_images: 1, ...o }), E2);
    expect(verifyPriceProof(proof({ status: 'committed', actual_krw: '117.00', actual_images: 1 }), E2))
      .toEqual({ ok: true, status: 'committed', maxCents: 11700, actualCents: 11700 });
    expect([c({ actual_krw: 116.99 }), c({ actual_krw: null }), c({ actual_images: 0 }), c({ actual_images: null })])
      .toEqual(['SETTLE_MISMATCH', 'SETTLE_MISMATCH', 'SETTLE_MISMATCH', 'SETTLE_MISMATCH']);
  });
});

describe('증빙 RPC 계약', () => {
  it('svc_image_reservation_price_proof(p_id,p_key) 1회 호출 후 검증', async () => {
    const call = vi.fn(async () => proof());
    expect(await fetchPriceProof({ call } as never, E)).toMatchObject({ ok: true, maxCents: 11700 });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('svc_image_reservation_price_proof', { p_id: ID, p_key: 'req-img-0001' }, { timeoutMs: 10_000 });
  });

  it('호출 실패·시간 초과는 증빙 없음', async () => {
    const call = vi.fn(async () => { throw new Error('timeout'); });
    expect(await fetchPriceProof({ call } as never, E)).toEqual({ ok: false, code: 'PROOF_UNAVAILABLE' });
  });
});
