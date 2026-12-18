/**
 * 서버 이미지 실행기(분할 2B) — 2A 비용 RPC(svc_image_reserve/dispatch/settle) + Runway 어댑터 연결.
 * 순서: 게이트 → 요청 검증 → reserve → dispatch(원자적 점유) → 제출 1회 → (나중에) 상태 1회 → settle.
 * 제출은 이번 호출의 dispatch 가 reserved→dispatched 로 바꾼 때만(재시도·동시·재시작·RPC 불명은 미전송).
 * storable = settle 반환이 committed·금액(예약×실제/예약 장수) 일치. Storage 수신은 별도 작업(결과 계약만).
 */
import type { Rpc } from '../worker/engine.ts';
import { RUNWAY_IMAGE_MODEL, RUNWAY_LIVE_ENABLED, IMAGE_QUALITY, buildImageBody, type ImageInput, type RunwayAdapter } from './runway.ts';

export const IMAGE_PROVIDER = 'runway';
export type ImageProvider = Pick<RunwayAdapter, 'submitImage' | 'getTask'>;

interface CostState { reservation_id: string; status: string; max_krw: number | string; actual_krw: number | string | null }
interface CostResult { ok: boolean; error: string | null; state?: CostState; reused?: boolean; applied?: boolean }

export interface ImageJob { reservationId: string; requestKey: string; taskId: string; imageCount: number; maxKrw: number }
export type StartResult =
  | { ok: true; status: 'submitted'; job: ImageJob }
  | { ok: false; status: 'blocked' | 'invalid' | 'denied' | 'duplicate' | 'rpc_error' | 'released' | 'uncertain' | 'settle_unknown'; sent: boolean; code: string };
export type CheckResult =
  | { status: 'pending' | 'check_failed'; storable: false; code?: string }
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
    const t = await this.o.provider.getTask(job.taskId);
    if (!t.ok) return { status: 'check_failed', storable: false, code: t.code }; // 조회 실패 ≠ 결과. 만료 시 DB 가 uncertain 처리
    if (t.state === 'in_progress') return { status: 'pending', storable: false };
    const st: CostState = { reservation_id: job.reservationId, status: 'dispatched', max_krw: job.maxKrw, actual_krw: null };
    if (t.state !== 'succeeded') {
      // 실패·취소·불명: 요금 근거 없음 → 0원 정산 금지, uncertain(늦은 성공은 committed 승격 가능)
      const code = t.state === 'failed' ? `FAILED:${t.failureCode ?? '-'}` : t.state.toUpperCase();
      const s = await this.settle(st, job.requestKey, 'uncertain', null, code);
      return s?.state ? { status: 'uncertain', storable: false, code } : { status: 'settle_unknown', storable: false, code };
    }
    const actual = t.outputs.length;
    const s = await this.settle(st, job.requestKey, 'committed', actual, null);
    if (!s?.state) return { status: 'settle_unknown', storable: false, code: 'SETTLE_UNKNOWN' };
    const expected = Math.round((cents(job.maxKrw) * actual) / job.imageCount);
    if (s.state.status !== 'committed' || s.state.actual_krw === null || cents(s.state.actual_krw) !== expected) {
      return { status: 'settle_mismatch', storable: false, code: s.error ?? `STATUS_${s.state.status.toUpperCase()}` };
    }
    return { status: 'committed', storable: true, outputs: t.outputs, actualKrw: cents(s.state.actual_krw) / 100, firstSettle: s.applied === true };
  }
}
