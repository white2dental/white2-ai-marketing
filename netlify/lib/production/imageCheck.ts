/** 이미지 check: 영속 저장된 ImageJob 1건의 공급사 상태 1회 조회 → 최종 비용 정산(svc_image_settle, 20261217000100).
 * - pending(진행 중)·unknown(조회 실패·응답 불일치)은 RPC 0회: 원장 변경 없음(10분 경과 dispatched 는 DB 만료가 uncertain 처리)
 * - 성공 1장 + 증빙(예약 금액 일치)일 때만 committed(늦은 성공 uncertain→committed 포함), 이미 같은 확정이면 duplicate
 * - 실패·취소·출력 수 불일치·증빙 실패는 비용 확정 근거 없음 → uncertain 유지(해제·0원 확정 안 함)
 * - 재제출 없음. 다운로드·Storage 는 후속(#17/#21). 운영 활성화 별도 승인 */
import type { Rpc } from '../worker/engine.ts';
import type { ImageJob } from './imageExecutor.ts';
import { cents, fetchPriceProof } from './imagePriceProof.ts';
import { IMAGE_RATIO_CREDITS, RUNWAY_LIVE_ENABLED, isHttps, type RunwayAdapter } from './runway.ts';

export type CheckProvider = Pick<RunwayAdapter, 'getTask'>;
export type CheckFail = { ok: false; status: string; code: string };
export type CheckResult = { ok: true; status: 'committed'; outputs: string[]; actualCents: number } | CheckFail;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9:_-]{8,128}$/;
type O = Record<string, unknown>;
const obj = (v: unknown): O | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as O) : null);
const no = (status: string, code: string): CheckFail => ({ ok: false, status, code });

/** 저장된 job 계약 검증(값 스냅샷 반환). 위반이면 null */
export function validJob(j: unknown): ImageJob | null {
  const o = obj(j);
  if (!o) return null;
  const { reservationId, requestKey, contentId, taskId, ratio, maxCents } = o;
  const ids = [reservationId, contentId, taskId].every((v) => typeof v === 'string' && UUID.test(v));
  if (!ids || typeof requestKey !== 'string' || !KEY.test(requestKey) || typeof ratio !== 'string'
    || !Object.hasOwn(IMAGE_RATIO_CREDITS, ratio) || !Number.isSafeInteger(maxCents) || (maxCents as number) <= 0) return null;
  return { reservationId, requestKey, contentId, taskId, ratio, maxCents } as ImageJob;
}

export class ImageChecker {
  constructor(private readonly o: { rpc: Rpc; provider: CheckProvider }) {}

  /** 동기 throw·reject → null */
  private async settle(j: ImageJob, to: 'committed' | 'uncertain', code: string): Promise<O | null> {
    const args = { p_id: j.reservationId, p_key: j.requestKey, p_outcome: to, p_actual: to === 'committed' ? 1 : null, p_code: code };
    try { return obj(await this.o.rpc.call<unknown>('svc_image_settle', args, { timeoutMs: 10_000 })); } catch { return null; }
  }

  /** 근거 없음 → uncertain 유지. 이미 uncertain 이면 applied:false·error null 도 유지로 인정.
   * RPC 계약상 uncertain 은 actual_krw null, applied 는 불리언 — 위반은 conflict */
  private async keepUncertain(j: ImageJob, code: string): Promise<CheckFail> {
    const s = await this.settle(j, 'uncertain', code), st = obj(s?.state);
    if (!s) return no('settle_unknown', code);
    const ok = s.ok === true && s.error === null && st?.reservation_id === j.reservationId && st.status === 'uncertain'
      && st.actual_krw === null && typeof s.applied === 'boolean';
    return no(ok ? 'uncertain' : 'conflict', code);
  }

  async check(job: ImageJob): Promise<CheckResult> {
    if (!RUNWAY_LIVE_ENABLED) return no('blocked', 'RUNWAY_LIVE_BLOCKED');
    const j = validJob(job); // 첫 await 전 스냅샷
    if (!j) return no('invalid', 'INVALID_JOB');

    let t; try { t = await this.o.provider.getTask(j.taskId); } catch { t = null; }
    const tk = obj(t);
    if (!tk || tk.ok !== true) return no('unknown', typeof tk?.code === 'string' ? tk.code : 'STATUS_UNKNOWN');
    if (tk.taskId !== j.taskId) return no('unknown', 'TASK_MISMATCH');
    if (tk.state === 'in_progress') return no('pending', 'IN_PROGRESS');
    if (tk.state === 'failed' || tk.state === 'cancelled') return this.keepUncertain(j, `PROVIDER_${String(tk.state).toUpperCase()}`);
    if (tk.state !== 'succeeded') return no('unknown', 'STATUS_UNKNOWN');
    const out = tk.outputs;
    if (!Array.isArray(out) || out.length !== 1) return this.keepUncertain(j, 'OUTPUT_COUNT_MISMATCH');
    if (!isHttps(out[0]) || (out[0] as string).trim() !== out[0]) return this.keepUncertain(j, 'OUTPUT_INVALID'); // '', 공백·앞뒤 공백, 비 https 는 확정 근거 아님
    const outputs = [out[0]];

    const p = await fetchPriceProof(this.o.rpc, { ...j, states: ['dispatched', 'uncertain', 'committed'] }); // committed=중복 check(정산 감사 대조)
    if (!p.ok || p.maxCents !== j.maxCents) return this.keepUncertain(j, 'PRICE_PROOF_FAILED');

    const s = await this.settle(j, 'committed', 'SUCCEEDED');
    if (!s) return no('settle_unknown', 'SETTLE_UNKNOWN');
    const st = obj(s.state);
    if (st?.reservation_id !== j.reservationId) return no('conflict', 'SETTLE_STATE_INVALID');
    // 다른 확정(ALREADY_SETTLED·ACTUAL_EXCEEDS_RESERVED 등) 또는 이미 같은 확정(경합·중복 check) → 이 호출 비소유
    if (s.ok !== true || s.error !== null) return no('conflict', typeof s.error === 'string' ? s.error : 'NOT_COMMITTED');
    if (st.status !== 'committed' || cents(st.max_krw) !== j.maxCents || cents(st.actual_krw) !== j.maxCents) return no('conflict', 'SETTLE_STATE_INVALID');
    if (typeof s.applied !== 'boolean') return no('conflict', 'SETTLE_APPLIED_INVALID'); // 누락·타입 불일치
    if (!s.applied) return no('duplicate', 'ALREADY_COMMITTED');
    return { ok: true, status: 'committed', outputs, actualCents: j.maxCents };
  }
}
