/**
 * 서버 이미지 실행기(2B): 게이트 → reserve → dispatch(원자적 점유) → 제출 1회 → 상태 1회 → settle.
 * 제출은 이번 dispatch 가 reserved→dispatched 로 바꾼 때만. storable = settle 반환 committed·금액 일치. Storage 는 별도.
 */
import type { Rpc } from '../worker/engine.ts';
import { RUNWAY_IMAGE_MODEL, RUNWAY_LIVE_ENABLED, IMAGE_QUALITY, IMAGE_OUTPUT_COUNT, buildImageBody, type ImageInput, type RunwayAdapter } from './runway.ts';

export const IMAGE_PROVIDER = 'runway';
export type ImageProvider = Pick<RunwayAdapter, 'submitImage' | 'getTask'>;

interface CostState { reservation_id: string; status: string; max_krw: number | string; actual_krw: number | string | null }
interface CostResult { ok: boolean; error: string | null; state?: CostState; reused?: boolean; applied?: boolean }

export interface ImageJob { reservationId: string; requestKey: string; taskId: string; imageCount: number; maxKrw: number }
export type StartResult =
  | { ok: true; status: 'submitted'; job: ImageJob }
  | { ok: false; status: 'blocked' | 'invalid' | 'denied' | 'duplicate' | 'rpc_error' | 'released' | 'uncertain' | 'settle_unknown'; sent: boolean; code: string };
export type CheckResult =
  | { status: 'pending' | 'check_failed' | 'blocked'; storable: false; code?: string }
  | { status: 'committed'; storable: true; outputs: string[]; actualKrw: number; firstSettle: boolean }
  | { status: 'uncertain' | 'settle_mismatch' | 'settle_unknown'; storable: false; code: string };

/** 명백 미전송(요청 전 거부)만 release. 그 밖의 제출 실패는 공급사 수신 여부 불명 → uncertain */
const NOT_SENT_CODES = new Set(['INVALID_REQUEST', 'RUNWAY_LIVE_BLOCKED']);
const cents = (v: unknown) => Math.round(Number(v) * 100);

export class ImageExecutor {
  constructor(private readonly o: { rpc: Rpc; provider: ImageProvider }) {}

  /** RPC 오류 = 처리 여부 불명 → null(호출자 fail-closed) */
  private cost(fn: string, args: Record<string, unknown>): Promise<CostResult | null> {
    return this.o.rpc.call<CostResult>(fn, args, { timeoutMs: 10_000 }).then((r) => (r && typeof r === 'object' ? r : null), () => null);
  }

  private settle(s: CostState, key: string, outcome: string, actual: number | null, code: string | null) {
    return this.cost('svc_image_settle', { p_id: s.reservation_id, p_key: key, p_outcome: outcome, p_actual: actual, p_code: code });
  }

  /** 예약·dispatch·제출. 성공이면 job(호출자가 영속 저장) 반환 */
  async start(contentId: string, input: ImageInput): Promise<StartResult> {
    if (!RUNWAY_LIVE_ENABLED) return { ok: false, status: 'blocked', sent: false, code: 'RUNWAY_LIVE_BLOCKED' };
    const built = buildImageBody(input);
    if (!built.ok) return { ok: false, status: 'invalid', sent: false, code: built.code };
    const key = input.requestKey;
    const res = await this.cost('svc_image_reserve', {
      p_key: key, p_content: contentId, p_provider: IMAGE_PROVIDER, p_model: RUNWAY_IMAGE_MODEL,
      p_size: input.ratio.replace(':', 'x'), p_quality: IMAGE_QUALITY, p_count: built.body.outputCount,
    });
    if (!res) return { ok: false, status: 'rpc_error', sent: false, code: 'RESERVE_UNKNOWN' };
    if (res.error === 'REQUEST_KEY_USED') return { ok: false, status: 'duplicate', sent: false, code: 'REQUEST_KEY_USED' };
    if (!res.ok || res.state?.status !== 'reserved') return { ok: false, status: 'denied', sent: false, code: res.error ?? 'NOT_RESERVED' };

    const d = await this.cost('svc_image_dispatch', { p_id: res.state.reservation_id, p_key: key });
    if (!d) return { ok: false, status: 'rpc_error', sent: false, code: 'DISPATCH_UNKNOWN' };
    if (!d.ok || d.state?.status !== 'dispatched') {
      return { ok: false, status: d.error === 'NOT_RESERVED' ? 'duplicate' : 'denied', sent: false, code: d.error ?? 'NOT_DISPATCHED' };
    }
    const st = d.state;
    const sub = await this.o.provider.submitImage(input);
    if (sub.ok) {
      const job = { reservationId: st.reservation_id, requestKey: key, taskId: sub.taskId, imageCount: built.body.outputCount, maxKrw: Number(st.max_krw) };
      return { ok: true, status: 'submitted', job };
    }
    const notSent = sub.billing === 'not_sent' && NOT_SENT_CODES.has(sub.code);
    const s = await this.settle(st, key, notSent ? 'released' : 'uncertain', null, notSent ? 'NOT_SENT' : sub.code);
    const want = notSent ? 'released' : 'uncertain';
    if (s?.state?.status !== want) return { ok: false, status: 'settle_unknown', sent: !notSent, code: sub.code };
    return { ok: false, status: want, sent: !notSent, code: sub.code };
  }

  /** 상태 1회 조회 후 정산. 저장 가능(storable)은 settle 실제 반환이 committed·금액 일치일 때만 */
  async check(job: ImageJob): Promise<CheckResult> {
    // 실행기 자체 게이트(어댑터 내부 차단에 의존 안 함)
    if (!RUNWAY_LIVE_ENABLED) return { status: 'blocked', storable: false, code: 'RUNWAY_LIVE_BLOCKED' };
    const t = await this.o.provider.getTask(job.taskId);
    if (!t.ok) return { status: 'check_failed', storable: false, code: t.code }; // 조회 실패 ≠ 결과. 만료 시 DB 가 uncertain 처리
    if (t.state === 'in_progress') return { status: 'pending', storable: false };
    const st: CostState = { reservation_id: job.reservationId, status: 'dispatched', max_krw: job.maxKrw, actual_krw: null };
    // 과금 수량 근거: 단가(IMAGE_RATIO_CREDITS)는 outputCount=IMAGE_OUTPUT_COUNT(1) 요청 1건 기준(runway.ts).
    // https 출력 수 = 요청 장수일 때만 committed. 실패·취소·불명·빈 출력·수량 불일치는 요금 근거 없음 → 0원 정산 금지, uncertain
    const ok = t.state === 'succeeded' && job.imageCount === IMAGE_OUTPUT_COUNT && t.outputs.length === job.imageCount;
    const code = ok ? 'SETTLE' : t.state === 'succeeded' ? 'OUTPUT_COUNT_UNPROVEN' : t.state === 'failed' ? `FAILED:${t.failureCode ?? '-'}` : t.state.toUpperCase();
    const s = await this.settle(st, job.requestKey, ok ? 'committed' : 'uncertain', ok ? job.imageCount : null, ok ? null : code);
    if (!s?.state) return { status: 'settle_unknown', storable: false, code };
    const r = s.state; // 실제 반환 상태·금액으로만 판정
    if (!ok) return r.status === 'uncertain' ? { status: 'uncertain', storable: false, code } : { status: 'settle_mismatch', storable: false, code: `${code}|STATUS_${r.status.toUpperCase()}` };
    if (r.status !== 'committed' || r.actual_krw === null || cents(r.actual_krw) !== cents(job.maxKrw)) {
      return { status: 'settle_mismatch', storable: false, code: s.error ?? `STATUS_${r.status.toUpperCase()}` };
    }
    return { status: 'committed', storable: true, outputs: t.outputs, actualKrw: cents(r.actual_krw) / 100, firstSettle: s.applied === true };
  }
}
