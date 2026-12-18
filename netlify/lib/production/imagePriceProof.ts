/**
 * 예약 단가 증빙 검증(순수 검증+RPC 계약). 실행기 연결은 후속 PR(커밋 36a6b30 시험 재사용).
 * 공급사 계약(2026-12-18, docs.dev.runwayml.com/guides/pricing): gpt_image_2_6_flare·1K high·참조 0·1장
 *   1536:1920=8, 1088:1920=5 credits, 1 credit=USD 0.01. 원장 단가가 다르면 금액이 서로 일치해도 실패(fail closed).
 */
import type { Rpc } from '../worker/engine.ts';
import { IMAGE_RATIO_CREDITS, RUNWAY_IMAGE_MODEL } from './runway.ts';

export interface ProofExpect {
  reservationId: string;
  requestKey: string;
  contentId: string;
  ratio: string;
  /** 허용 예약 상태 */
  states: readonly string[];
}
export type ProofResult =
  | { ok: true; status: string; maxCents: number; actualCents: number | null }
  | { ok: false; code: string };

type O = Record<string, unknown>;
const obj = (v: unknown): O | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as O) : null);
const no = (code: string): ProofResult => ({ ok: false, code });

/** 고정 소수 문자열/유한 수 → 정수(scale 자리). 음수·지수·초과 자리·비정상 값은 null */
export function fixed(v: unknown, scale: number, intDigits = 12): number | null {
  if (!(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) return null;
  const m = new RegExp(`^(\\d{1,${intDigits}})(?:\\.(\\d{1,${scale}}))?$`).exec(String(v));
  return m ? Number(m[1]) * 10 ** scale + Number((m[2] ?? '').padEnd(scale, '0')) : null;
}
/** numeric(14,2) 원 → 정수 센트 */
export const cents = (v: unknown) => fixed(v, 2);

/** RPC 응답(전체)을 검증. 반환 maxCents 는 공식 단가×예약 FX 로 재계산해 일치한 값 */
export function verifyPriceProof(res: unknown, e: ProofExpect): ProofResult {
  const r = obj(res);
  if (!r || r.ok !== true || r.error !== null) return no(typeof r?.error === 'string' ? `RPC:${r.error}` : 'PROOF_NOT_OK');
  const p = obj(r.proof), pr = obj(p?.price), snap = obj(p?.price_snapshot);
  if (!p || !pr || !snap) return no('PROOF_SHAPE');
  if (p.reservation_id !== e.reservationId) return no('RESERVATION_MISMATCH');
  if (p.content_id !== e.contentId) return no('CONTENT_MISMATCH');
  const status = p.status; // 변환 없이 문자열 정확 일치(배열 ['reserved'] 등 거부)
  if (typeof status !== 'string' || !e.states.includes(status)) return no('STATUS_NOT_ALLOWED');
  if (p.image_count !== 1) return no('IMAGE_COUNT');
  if (!Object.hasOwn(IMAGE_RATIO_CREDITS, e.ratio)) return no('RATIO_UNSUPPORTED');
  if (pr.provider !== 'runway' || pr.model_code !== RUNWAY_IMAGE_MODEL || pr.size !== e.ratio.replace(':', 'x')
    || pr.quality !== 'high' || pr.currency !== 'USD') return no('PRICE_TERMS');
  const unit = IMAGE_RATIO_CREDITS[e.ratio]; // credits = USD 센트
  if (cents(pr.per_image) !== unit || cents(snap.per_image) !== unit) return no('PRICE_RATE');
  const fx = fixed(p.fx_usd_krw, 6, 7); // KRW/USD, 소수 6자리 정수
  if (!fx) return no('FX_INVALID');
  const max = cents(p.max_krw);
  if (max === null || max !== Math.ceil((unit * fx) / 1e8) * 100) return no('AMOUNT_MISMATCH');
  if (status !== 'committed') return p.actual_krw == null ? { ok: true, status, maxCents: max, actualCents: null } : no('AMOUNT_MISMATCH');
  const act = cents(p.actual_krw);
  if (p.actual_images !== 1 || act !== max) return no('SETTLE_MISMATCH');
  return { ok: true, status, maxCents: max, actualCents: act };
}

/** svc_image_reservation_price_proof(p_id,p_key) 호출. 실패·시간 초과는 PROOF_UNAVAILABLE */
export async function fetchPriceProof(rpc: Rpc, e: ProofExpect): Promise<ProofResult> {
  let res: unknown;
  try {
    res = await rpc.call('svc_image_reservation_price_proof', { p_id: e.reservationId, p_key: e.requestKey }, { timeoutMs: 10_000 });
  } catch {
    return no('PROOF_UNAVAILABLE');
  }
  return verifyPriceProof(res, e);
}
