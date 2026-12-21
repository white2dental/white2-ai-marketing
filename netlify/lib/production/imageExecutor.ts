/**
 * 이미지 실행기 start(check·정산은 다음 PR): 게이트→입력 검증→reserve(신규만)→단가 증빙→dispatch(이번 호출 전환만)→POST 1회.
 * 불명·경쟁·중복·재시작은 정산 없이 fail closed(DB 만료 처리), 명백 미전송만 released, 그 밖은 uncertain.
 * job: (reservationId, requestKey)=원장 키, taskId=공급사 UUID, maxCents=증빙 상한. 호출자는 check 전 job 을 지속 저장.
 * 운영 활성화는 지속 원장·정산·인증 연결과 별도 승인 전 금지.
 */
import type { Rpc } from '../worker/engine.ts';
import { detectSensitive } from '../devloop/sensitive.ts';
import { cents, fetchPriceProof } from './imagePriceProof.ts';
import { RUNWAY_IMAGE_MODEL as M, RUNWAY_LIVE_ENABLED, buildImageBody, type ImageInput, type RunwayAdapter } from './runway.ts';

export type ImageProvider = Pick<RunwayAdapter, 'submitImage'>;
const BODY = `{"model":"${M}","promptText":0,"ratio":0,"quality":"high","outputCount":1,"outputFormat":"png"}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9:_-]{8,128}$/;
type O = Record<string, unknown>;
export interface ImageJob { reservationId: string; requestKey: string; contentId: string; taskId: string; ratio: string; maxCents: number }
export type StartFail = { ok: false; status: string; sent: boolean; code: string };
export type StartResult = { ok: true; status: 'submitted'; job: ImageJob } | StartFail;

const no = (status: string, code: string, sent = false): StartFail => ({ ok: false, status, sent, code });
const obj = (v: unknown): O | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as O) : null);
/** POST 전 코드만(DUPLICATE_SUBMIT 등은 이전 POST 가능) */
const NOT_SENT_CODES = new Set(['INVALID_REQUEST', 'RUNWAY_LIVE_BLOCKED']);

/** RPC 전 입력 검증(형식 탐지는 보조) */
export function validateStart(contentId: unknown, input: ImageInput): string | null {
  if (typeof contentId !== 'string' || !UUID.test(contentId)) return 'INVALID_CONTENT_ID';
  if (!input || typeof input.requestKey !== 'string' || !KEY.test(input.requestKey)) return 'INVALID_REQUEST_KEY';
  const b = buildImageBody(input);
  if (!b.ok) return b.code;
  if (JSON.stringify({ ...b.body, promptText: 0, ratio: 0 }) !== BODY) return 'REQUEST_CONTRACT_UNPROVEN';
  return detectSensitive(input.promptText) ? 'SENSITIVE_INPUT' : null;
}

export class ImageExecutor {
  constructor(private readonly o: { rpc: Rpc; provider: ImageProvider }) {}

  private call(fn: string, args: O): Promise<O | null> {
    return this.o.rpc.call<unknown>(fn, args, { timeoutMs: 10_000 }).then(obj, () => null);
  }

  /** 이 예약·목표 상태(released 는 applied)까지 확인 */
  private async settle(id: string, key: string, to: 'released' | 'uncertain', code: string): Promise<StartFail> {
    const s = await this.call('svc_image_settle', { p_id: id, p_key: key, p_outcome: to, p_actual: null, p_code: to === 'released' ? 'NOT_SENT' : code });
    const st = obj(s?.state);
    const ok = s?.ok === true && s.error === null && st?.reservation_id === id && st.status === to && (to === 'uncertain' || s.applied === true);
    return no(ok ? to : 'settle_unknown', code, to === 'uncertain');
  }

  async start(contentId: string, input: ImageInput): Promise<StartResult> {
    if (!RUNWAY_LIVE_ENABLED) return no('blocked', 'RUNWAY_LIVE_BLOCKED');
    const bad = validateStart(contentId, input);
    if (bad) return no('invalid', bad);
    const key = input.requestKey, ratio = input.ratio;
    const r = await this.call('svc_image_reserve', {
      p_key: key, p_content: contentId, p_provider: 'runway', p_model: M, p_size: ratio.replace(':', 'x'), p_quality: 'high', p_count: 1,
    });
    if (!r) return no('rpc_error', 'RESERVE_UNKNOWN');
    if (r.reused !== undefined) return no('duplicate', r.error === 'REQUEST_KEY_USED' ? 'REQUEST_KEY_USED' : 'RESERVATION_REUSED');
    if (r.ok !== true || r.error !== null) return no('denied', typeof r.error === 'string' ? r.error : 'NOT_RESERVED');
    const rs = obj(r.state), id = rs?.reservation_id;
    if (typeof id !== 'string' || !UUID.test(id) || rs?.status !== 'reserved') return no('denied', 'RESERVE_STATE_INVALID');

    const p = await fetchPriceProof(this.o.rpc, { reservationId: id, requestKey: key, contentId, ratio, states: ['reserved'] });
    if (!p.ok || p.maxCents !== cents(rs.max_krw)) return this.settle(id, key, 'released', 'PRICE_PROOF_FAILED');

    const d = await this.call('svc_image_dispatch', { p_id: id, p_key: key });
    if (!d) return no('rpc_error', 'DISPATCH_UNKNOWN');
    // 소유권: 전환한 호출만 ok·error=null(아니면 NOT_RESERVED)
    if (d.ok !== true || d.error !== null) return no(d.error === 'NOT_RESERVED' ? 'duplicate' : 'denied', typeof d.error === 'string' ? d.error : 'NOT_DISPATCHED');
    const ds = obj(d.state);
    if (ds?.reservation_id !== id || ds.status !== 'dispatched' || cents(ds.max_krw) !== p.maxCents) return no('denied', 'DISPATCH_STATE_INVALID');

    const sub = await this.o.provider.submitImage(input).catch(() => null);
    if (!sub) return this.settle(id, key, 'uncertain', 'SUBMIT_THREW');
    if (sub.ok) {
      if (typeof sub.taskId !== 'string' || !UUID.test(sub.taskId)) return this.settle(id, key, 'uncertain', 'BAD_TASK_ID');
      return { ok: true, status: 'submitted', job: { reservationId: id, requestKey: key, contentId, taskId: sub.taskId, ratio, maxCents: p.maxCents } };
    }
    return this.settle(id, key, sub.billing === 'not_sent' && NOT_SENT_CODES.has(sub.code) ? 'released' : 'uncertain', sub.code);
  }
}
