/** Image executor 2B: gate, reserve, price proof, dispatch, submit once, status, settle */
import type { Rpc } from '../worker/engine.ts';
import { RUNWAY_IMAGE_MODEL as M, RUNWAY_LIVE_ENABLED, IMAGE_RATIO_CREDITS as CR, buildImageBody, type ImageInput, type RunwayAdapter } from './runway.ts';

export type ImageProvider = Pick<RunwayAdapter, 'submitImage' | 'getTask'>;
// Runway pricing 2026-12-18 docs.dev.runwayml.com/guides/pricing: outputCount x (per image + refs), credit = USD 0.01.
// Request fixed: high, png, 1 output, no refs. Ledger rate via svc_image_reservation_price_proof must equal credits x 0.01,
// max = ceil(per x fx); else released before send / uncertain after.
const BODY = `{"model":"${M}","promptText":0,"ratio":0,"quality":"high","outputCount":1,"outputFormat":"png"}`;
type O = Record<string, unknown>;
interface CostResult { ok: boolean; error: string | null; applied?: boolean; proof?: O; state?: { reservation_id: string; status: string; max_krw: unknown; actual_krw: unknown } }
export interface ImageJob { reservationId: string; requestKey: string; contentId: string; taskId: string; ratio: string; maxCents: number }
type Fail = { ok: false; status: string; sent: boolean; code: string };
export type StartResult = { ok: true; status: 'submitted'; job: ImageJob } | Fail;
export type CheckResult = { status: 'committed'; storable: true; outputs: string[]; actualKrw: number; firstSettle: boolean } | { status: string; storable: false; code?: string };

const no = (status: string, code: string, sent = false): Fail => ({ ok: false, status, sent, code });
// release only when clearly not sent
const NOT_SENT_CODES = new Set(['INVALID_REQUEST', 'RUNWAY_LIVE_BLOCKED']);
/** numeric(14,2) -> integer cents, else null */
export function cents(v: unknown): number | null {
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? String(v) : '');
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) : null;
}

export class ImageExecutor {
  constructor(private readonly o: { rpc: Rpc; provider: ImageProvider }) {}

  private cost(fn: string, args: O): Promise<CostResult | null> {
    return this.o.rpc.call<CostResult>(fn, args, { timeoutMs: 10_000 }).then((r) => (r && typeof r === 'object' ? r : null), () => null);
  }

  private settle(id: string, key: string, outcome: string, actual: number | null, code: string | null) {
    return this.cost('svc_image_settle', { p_id: id, p_key: key, p_outcome: outcome, p_actual: actual, p_code: code });
  }

  /** proven max_krw cents, else null */
  private async proven(j: Pick<ImageJob, 'reservationId' | 'requestKey' | 'contentId' | 'ratio'>, states: string[]): Promise<number | null> {
    const p = (await this.cost('svc_image_reservation_price_proof', { p_id: j.reservationId, p_key: j.requestKey }))?.proof ?? {};
    const c = Object.hasOwn(CR, j.ratio) ? CR[j.ratio] : -1, pr = (p.price ?? {}) as O, max = cents(p.max_krw);
    const fx = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(String(p.fx_usd_krw)), f = fx ? Number(fx[1]) * 1e6 + Number((fx[2] ?? '').padEnd(6, '0')) : 0;
    const okRate = p.reservation_id === j.reservationId && p.content_id === j.contentId && p.image_count === 1 && states.includes(String(p.status))
      && pr.provider === 'runway' && pr.model_code === M && pr.size === j.ratio.replace(':', 'x') && pr.quality === 'high' && pr.currency === 'USD'
      && cents(pr.per_image) === c && cents((p.price_snapshot as O | null)?.per_image) === c && f > 0 && max === Math.ceil((c * f) / 1e8) * 100;
    return okRate && (p.status !== 'committed' || (p.actual_images === 1 && cents(p.actual_krw) === max)) ? max : null;
  }

  async start(contentId: string, input: ImageInput): Promise<StartResult> {
    if (!RUNWAY_LIVE_ENABLED) return no('blocked', 'RUNWAY_LIVE_BLOCKED');
    const built = buildImageBody(input);
    if (!built.ok) return no('invalid', built.code);
    if (JSON.stringify({ ...built.body, promptText: 0, ratio: 0 }) !== BODY) return no('invalid', 'REQUEST_CONTRACT_UNPROVEN');
    const key = input.requestKey, ratio = input.ratio;
    const res = await this.cost('svc_image_reserve', {
      p_key: key, p_content: contentId, p_provider: 'runway', p_model: M, p_size: ratio.replace(':', 'x'), p_quality: 'high', p_count: 1,
    });
    if (!res) return no('rpc_error', 'RESERVE_UNKNOWN');
    if (res.error === 'REQUEST_KEY_USED') return no('duplicate', 'REQUEST_KEY_USED');
    if (!res.ok || res.state?.status !== 'reserved') return no('denied', res.error ?? 'NOT_RESERVED');
    const id = res.state.reservation_id;
    const settled = async (want: string, code: string, sent: boolean) => {
      const s = await this.settle(id, key, want, null, code);
      return no(s?.state?.reservation_id === id && s.state.status === want ? want : 'settle_unknown', code, sent);
    };
    const pm = await this.proven({ reservationId: id, requestKey: key, contentId, ratio }, ['reserved']);
    if (pm === null) return settled('released', 'PRICE_PROOF_FAILED', false);
    const d = await this.cost('svc_image_dispatch', { p_id: id, p_key: key });
    if (!d) return no('rpc_error', 'DISPATCH_UNKNOWN');
    if (!d.ok || d.state?.status !== 'dispatched') return no(d.error === 'NOT_RESERVED' ? 'duplicate' : 'denied', d.error ?? 'NOT_DISPATCHED');
    if (d.state.reservation_id !== id || cents(d.state.max_krw) !== pm) return no('denied', 'DISPATCH_STATE_INVALID'); // DB expiry -> uncertain
    const sub = await this.o.provider.submitImage(input);
    if (sub.ok) return { ok: true, status: 'submitted', job: { reservationId: id, requestKey: key, contentId, taskId: sub.taskId, ratio, maxCents: pm } };
    if (sub.billing === 'not_sent' && NOT_SENT_CODES.has(sub.code)) return { ...(await settled('released', 'NOT_SENT', false)), code: sub.code };
    return settled('uncertain', sub.code, true);
  }

  /** storable only if settle = this reservation committed, exact cents, committed proof ok */
  async check(job: ImageJob): Promise<CheckResult> {
    if (!RUNWAY_LIVE_ENABLED) return { status: 'blocked', storable: false, code: 'RUNWAY_LIVE_BLOCKED' };
    const t = await this.o.provider.getTask(job.taskId);
    if (!t.ok) return { status: 'check_failed', storable: false, code: t.code };
    if (t.state === 'in_progress') return { status: 'pending', storable: false };
    const shape = t.state === 'succeeded' && t.outputs.length === 1;
    const ok = shape && (await this.proven(job, ['dispatched', 'uncertain', 'committed'])) === job.maxCents;
    const code = ok ? 'SETTLE' : shape ? 'PRICE_PROOF_FAILED' : t.state === 'succeeded' ? 'OUTPUT_UNPROVEN' : t.state === 'failed' ? `FAILED:${t.failureCode ?? '-'}` : t.state.toUpperCase();
    const s = await this.settle(job.reservationId, job.requestKey, ok ? 'committed' : 'uncertain', ok ? 1 : null, ok ? null : code);
    const r = s?.state;
    if (!r) return { status: 'settle_unknown', storable: false, code };
    const bad = (c: string) => ({ status: 'settle_mismatch', storable: false, code: `${code}|${c}` }) as const;
    if (r.reservation_id !== job.reservationId) return bad('RESERVATION_MISMATCH');
    if (!ok) return r.status === 'uncertain' ? { status: 'uncertain', storable: false, code } : bad(`STATUS_${r.status.toUpperCase()}`);
    const actual = cents(r.actual_krw);
    if (r.status !== 'committed' || actual === null || actual !== job.maxCents) return bad(`STATUS_${r.status.toUpperCase()}`);
    if ((await this.proven(job, ['committed'])) !== actual) return bad('PRICE_PROOF_FAILED');
    return { status: 'committed', storable: true, outputs: t.outputs, actualKrw: actual / 100, firstSettle: s.applied === true };
  }
}
