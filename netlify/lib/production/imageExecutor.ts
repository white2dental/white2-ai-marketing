/** 이미지 start: reserve→증빙→dispatch(소유)→POST 1회→task 원장 등록, 불명 fail closed. 운영 활성화 별도 승인.
 * 호출자: 서버 검증 비환자 입력·서버 발급 불투명 requestKey 만(형식 탐지≠출처 검증). */
import type { Rpc } from '../worker/engine.ts';
import { detectSensitive } from '../devloop/sensitive.ts';
import { cents, fetchPriceProof } from './imagePriceProof.ts';
import { RUNWAY_IMAGE_MODEL as M, RUNWAY_LIVE_ENABLED, buildImageBody, type ImageInput, type RunwayAdapter } from './runway.ts';

export type ImageProvider = Pick<RunwayAdapter, 'submitImage'>;
const BODY = `{"model":"${M}","promptText":0,"ratio":0,"quality":"high","outputCount":1,"outputFormat":"png"}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9:_-]{8,128}$/;
type O = Record<string, unknown>;
/** reservationId=원장 예약(requestKey 1:1), taskId=그 공급사 작업(소문자). submitted 는 원장 등록(late 아님) 확인 뒤에만, 실패·재시작 시 재제출 말고 uncertain 정산 */
export interface ImageJob { reservationId: string; requestKey: string; contentId: string; taskId: string; ratio: string; maxCents: number }
export type StartFail = { ok: false; status: string; sent: boolean; code: string };
export type StartResult = { ok: true; status: 'submitted'; job: ImageJob } | StartFail;

const no = (status: string, code: string, sent = false): StartFail => ({ ok: false, status, sent, code });
const obj = (v: unknown): O | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as O) : null);

export function validateStart(contentId: unknown, input: ImageInput): string | null {
  if (typeof contentId !== 'string' || !UUID.test(contentId)) return 'INVALID_CONTENT_ID';
  if (!input || typeof input.requestKey !== 'string' || !KEY.test(input.requestKey)) return 'INVALID_REQUEST_KEY';
  const b = buildImageBody(input);
  if (!b.ok) return b.code;
  if (JSON.stringify({ ...b.body, promptText: 0, ratio: 0 }) !== BODY) return 'REQUEST_CONTRACT_UNPROVEN';
  return detectSensitive(input.promptText) ? 'SENSITIVE_INPUT' : null;
}

export class ImageExecutor {
  constructor(private readonly o: { rpc: Rpc; provider: ImageProvider; /** svc_image_dispatch 와 같은 인자·응답에 호출자의 허가 재확인을 더한 RPC */ dispatchFn?: string }) {}

  // 동기 throw·reject → null
  private async call(fn: string, args: O): Promise<O | null> {
    try { return obj(await this.o.rpc.call<unknown>(fn, args, { timeoutMs: 10_000 })); } catch { return null; }
  }

  /** settle(20261217000100): dispatched→released 는 NOT_SENT 만, 그 외 해제는 reserved 행만 */
  private async settle(id: string, key: string, to: 'released' | 'uncertain', code: string, pCode = code): Promise<StartFail> {
    const s = await this.call('svc_image_settle', { p_id: id, p_key: key, p_outcome: to, p_actual: null, p_code: pCode });
    const st = obj(s?.state);
    const ok = s?.ok === true && s.error === null && st?.reservation_id === id && st.status === to && (to === 'uncertain' || s.applied === true);
    return no(ok ? to : 'settle_unknown', code, to === 'uncertain');
  }

  /** svc_imgjob_register(20261221000100) 호출·응답 엄격 검증. 통과 null, 아니면 정산 코드 */
  private async register(j: ImageJob): Promise<string | null> {
    const size = j.ratio.replace(':', 'x'), max = (j.maxCents / 100).toFixed(2);
    const r = await this.call('svc_imgjob_register', { p_id: j.reservationId, p_key: j.requestKey, p_content: j.contentId, p_task: j.taskId,
      p_provider: 'runway', p_model: M, p_size: size, p_quality: 'high', p_count: 1, p_max_krw: max });
    if (!r) return 'JOB_REGISTER_UNKNOWN';
    if (r.ok !== true || r.error !== null) return typeof r.error === 'string' && /^[A-Z_]{1,40}$/.test(r.error) ? r.error : 'JOB_REGISTER_DENIED';
    const g = obj(r.job), low = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : null);
    if (!g || low(g.reservation_id) !== j.reservationId.toLowerCase() || low(g.content_id) !== j.contentId.toLowerCase()
      || low(g.provider_task_id) !== j.taskId || g.provider !== 'runway' || g.model_code !== M || g.size !== size
      || g.quality !== 'high' || g.image_count !== 1 || cents(g.max_krw) !== j.maxCents) return 'JOB_STATE_INVALID';
    return g.late === false ? null : 'JOB_LATE';
  }

  async start(contentId: string, input: ImageInput): Promise<StartResult> {
    if (!RUNWAY_LIVE_ENABLED) return no('blocked', 'RUNWAY_LIVE_BLOCKED');
    const { requestKey: key, promptText, ratio } = input ?? ({} as ImageInput), i = { requestKey: key, promptText, ratio }; // 첫 await 전 스냅샷
    const bad = validateStart(contentId, i);
    if (bad) return no('invalid', bad);
    const r = await this.call('svc_image_reserve', { p_key: key, p_content: contentId, p_provider: 'runway', p_model: M, p_size: ratio.replace(':', 'x'), p_quality: 'high', p_count: 1 });
    if (!r) return no('rpc_error', 'RESERVE_UNKNOWN');
    if (r.reused !== undefined) return no('duplicate', r.error === 'REQUEST_KEY_USED' ? 'REQUEST_KEY_USED' : 'RESERVATION_REUSED');
    if (r.ok !== true || r.error !== null) return no('denied', typeof r.error === 'string' ? r.error : 'NOT_RESERVED');
    const rs = obj(r.state), id = rs?.reservation_id;
    if (typeof id !== 'string' || !UUID.test(id) || rs?.status !== 'reserved') return no('denied', 'RESERVE_STATE_INVALID');

    const p = await fetchPriceProof(this.o.rpc, { reservationId: id, requestKey: key, contentId, ratio, states: ['reserved'] });
    if (!p.ok || p.maxCents !== cents(rs.max_krw)) return this.settle(id, key, 'released', 'PRICE_PROOF_FAILED');

    const d = await this.call(this.o.dispatchFn ?? 'svc_image_dispatch', { p_id: id, p_key: key });
    if (!d) return no('rpc_error', 'DISPATCH_UNKNOWN');
    // dispatch(20261217000100): 행 잠금, reserved 만 전환 → ok=이번 호출 소유
    if (d.ok !== true || d.error !== null) return no(d.error === 'NOT_RESERVED' ? 'duplicate' : 'denied', typeof d.error === 'string' ? d.error : 'NOT_DISPATCHED');
    if ('applied' in d && d.applied !== true) return no('duplicate', 'DISPATCH_NOT_APPLIED');
    const ds = obj(d.state);
    if (ds?.reservation_id !== id || ds.status !== 'dispatched' || cents(ds.max_krw) !== p.maxCents) return no('denied', 'DISPATCH_STATE_INVALID');

    let sub; try { sub = await this.o.provider.submitImage(i); } catch { sub = null; }
    if (!sub) return this.settle(id, key, 'uncertain', 'SUBMIT_THREW');
    if (sub.ok) {
      if (typeof sub.taskId !== 'string' || !UUID.test(sub.taskId)) return this.settle(id, key, 'uncertain', 'BAD_TASK_ID');
      const job = { reservationId: id, requestKey: key, contentId, taskId: sub.taskId.toLowerCase(), ratio, maxCents: p.maxCents };
      const reg = await this.register(job); // 수신 즉시 원장 등록. 실패·불명·late 는 재POST 없이 uncertain
      return reg ? this.settle(id, key, 'uncertain', reg) : { ok: true, status: 'submitted', job };
    }
    const notSent = sub.billing === 'not_sent' && ['INVALID_REQUEST', 'RUNWAY_LIVE_BLOCKED'].includes(sub.code);
    return this.settle(id, key, notSent ? 'released' : 'uncertain', sub.code, notSent ? 'NOT_SENT' : sub.code);
  }
}
