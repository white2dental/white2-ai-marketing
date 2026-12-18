/** Image executor 2B: gate, reserve, dispatch claim, submit once, status, settle */
import type { Rpc } from '../worker/engine.ts';
import { RUNWAY_IMAGE_MODEL, RUNWAY_LIVE_ENABLED, IMAGE_QUALITY, IMAGE_OUTPUT_COUNT, IMAGE_RATIO_CREDITS, buildImageBody, type ImageInput, type RunwayAdapter } from './runway.ts';

export type ImageProvider = Pick<RunwayAdapter, 'submitImage' | 'getTask'>;

/**
 * Pricing contract, checked 2026-12-18: https://docs.dev.runwayml.com/guides/pricing/#gpt-image-26-flare-and-sunburst
 * cost = outputCount x (per image + refs); 1 credit = USD 0.01; 1K high, 0 refs, 1 output, PNG/JPEG/WebP.
 * Ledger row (runway, model, size, high) per_image = credits x 0.01 USD, reserved with count 1 -> committed = max_krw.
 * Anything else (auto, GIF/SVG, refs, multi, other model/options) -> uncertain.
 */
export const IMAGE_PRICING = { model: 'gpt_image_2_6_flare', quality: 'high', count: 1, credits: { '1536:1920': 8, '1088:1920': 5 } as Record<string, number> };
const P = IMAGE_PRICING;
const priced = (ratio: string, n: number) => RUNWAY_IMAGE_MODEL === P.model && IMAGE_QUALITY === P.quality && IMAGE_OUTPUT_COUNT === P.count
  && n === P.count && Object.hasOwn(P.credits, ratio) && P.credits[ratio] === IMAGE_RATIO_CREDITS[ratio];

interface CostResult { ok: boolean; error: string | null; applied?: boolean; state?: { reservation_id: string; status: string; max_krw: unknown; actual_krw: unknown } }
export interface ImageJob { reservationId: string; requestKey: string; taskId: string; ratio: string; imageCount: number; maxCents: number }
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

  private cost(fn: string, args: Record<string, unknown>): Promise<CostResult | null> {
    return this.o.rpc.call<CostResult>(fn, args, { timeoutMs: 10_000 }).then((r) => (r && typeof r === 'object' ? r : null), () => null);
  }

  private settle(id: string, key: string, outcome: string, actual: number | null, code: string | null) {
    return this.cost('svc_image_settle', { p_id: id, p_key: key, p_outcome: outcome, p_actual: actual, p_code: code });
  }

  async start(contentId: string, input: ImageInput): Promise<StartResult> {
    if (!RUNWAY_LIVE_ENABLED) return no('blocked', 'RUNWAY_LIVE_BLOCKED');
    const built = buildImageBody(input);
    if (!built.ok) return no('invalid', built.code);
    const n = built.body.outputCount, key = input.requestKey;
    if (!priced(input.ratio, n)) return no('invalid', 'PRICING_UNPROVEN');
    const res = await this.cost('svc_image_reserve', {
      p_key: key, p_content: contentId, p_provider: 'runway', p_model: RUNWAY_IMAGE_MODEL, p_size: input.ratio.replace(':', 'x'), p_quality: IMAGE_QUALITY, p_count: n,
    });
    if (!res) return no('rpc_error', 'RESERVE_UNKNOWN');
    if (res.error === 'REQUEST_KEY_USED') return no('duplicate', 'REQUEST_KEY_USED');
    if (!res.ok || res.state?.status !== 'reserved') return no('denied', res.error ?? 'NOT_RESERVED');
    const id = res.state.reservation_id;
    const d = await this.cost('svc_image_dispatch', { p_id: id, p_key: key });
    if (!d) return no('rpc_error', 'DISPATCH_UNKNOWN');
    if (!d.ok || d.state?.status !== 'dispatched') return no(d.error === 'NOT_RESERVED' ? 'duplicate' : 'denied', d.error ?? 'NOT_DISPATCHED');
    const maxCents = cents(d.state.max_krw);
    if (d.state.reservation_id !== id || !maxCents) return no('denied', 'DISPATCH_STATE_INVALID'); // DB expiry -> uncertain
    const sub = await this.o.provider.submitImage(input);
    if (sub.ok) return { ok: true, status: 'submitted', job: { reservationId: id, requestKey: key, taskId: sub.taskId, ratio: input.ratio, imageCount: n, maxCents } };
    const want = sub.billing === 'not_sent' && NOT_SENT_CODES.has(sub.code) ? 'released' : 'uncertain';
    const s = await this.settle(id, key, want, null, want === 'released' ? 'NOT_SENT' : sub.code);
    return no(s?.state?.reservation_id === id && s.state.status === want ? want : 'settle_unknown', sub.code, want === 'uncertain');
  }

  /** storable only when settle returns this reservation, committed, exact cents equal */
  async check(job: ImageJob): Promise<CheckResult> {
    if (!RUNWAY_LIVE_ENABLED) return { status: 'blocked', storable: false, code: 'RUNWAY_LIVE_BLOCKED' };
    const t = await this.o.provider.getTask(job.taskId);
    if (!t.ok) return { status: 'check_failed', storable: false, code: t.code };
    if (t.state === 'in_progress') return { status: 'pending', storable: false };
    // committed only for contract request + count + format; else uncertain (never 0 KRW)
    const shape = t.state === 'succeeded' && t.outputs.length === job.imageCount && !t.outputs.some((u) => /\.(gif|svg)$/i.test(u.split(/[?#]/)[0]));
    const ok = shape && priced(job.ratio, job.imageCount);
    const code = ok ? 'SETTLE' : shape ? 'PRICING_UNPROVEN' : t.state === 'succeeded' ? 'OUTPUT_UNPROVEN' : t.state === 'failed' ? `FAILED:${t.failureCode ?? '-'}` : t.state.toUpperCase();
    const s = await this.settle(job.reservationId, job.requestKey, ok ? 'committed' : 'uncertain', ok ? job.imageCount : null, ok ? null : code);
    const r = s?.state;
    if (!r) return { status: 'settle_unknown', storable: false, code };
    const bad = (c: string) => ({ status: 'settle_mismatch', storable: false, code: `${code}|${c}` }) as const;
    if (r.reservation_id !== job.reservationId) return bad('RESERVATION_MISMATCH');
    if (!ok) return r.status === 'uncertain' ? { status: 'uncertain', storable: false, code } : bad(`STATUS_${r.status.toUpperCase()}`);
    const actual = cents(r.actual_krw);
    if (r.status !== 'committed' || actual === null || actual !== job.maxCents) return bad(`STATUS_${r.status.toUpperCase()}`);
    return { status: 'committed', storable: true, outputs: t.outputs, actualKrw: actual / 100, firstSettle: s.applied === true };
  }
}
