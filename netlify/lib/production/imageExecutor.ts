/**
 * 이미지 실행기 2B-1 — start 만(1회 제출). check·늦은 응답 committed 정산·결과 저장은 후속 PR.
 * 순서: 게이트 → 입력 검증(비환자·PNG high 1장 계약) → reserve(신규만) → 단가 증빙(fetchPriceProof/verifyPriceProof)
 *   → 원자적 dispatch(이번 호출이 reserved→dispatched 전환한 경우만) → 공급사 POST 1회.
 * 실패 처리: 게이트 OFF·입력 오류는 RPC/fetch 0회. RPC 응답 불명·경쟁·중복·재시작(reused)은 정산 없이 fail closed
 *   (DB 만료가 reserved→released, dispatched→uncertain 처리). 명백한 미전송(증빙 실패, 어댑터 not_sent+INVALID_REQUEST/
 *   RUNWAY_LIVE_BLOCKED)만 released, 그 밖의 전송 후 실패는 uncertain.
 *
 * 반환 job 계약: (reservationId, requestKey) 가 원장 키, taskId 는 공급사 작업 id(UUID), maxCents 는 증빙·dispatch 가
 *   일치한 상한(원×100). 호출자는 후속 check 전에 job 전체를 지속 저장해야 한다(저장 실패 시 job 을 버리지 말고 관리자
 *   확인 — 원장은 10분 뒤 uncertain 으로 남는다). 운영 활성화는 지속 원장·check/정산·인증 경로 연결과 별도 승인 전 금지.
 */
import type { Rpc } from '../worker/engine.ts';
import { detectSensitive } from '../devloop/sensitive.ts';
import { cents, fetchPriceProof } from './imagePriceProof.ts';
import { RUNWAY_IMAGE_MODEL as M, RUNWAY_LIVE_ENABLED, buildImageBody, type ImageInput, type RunwayAdapter } from './runway.ts';

export type ImageProvider = Pick<RunwayAdapter, 'submitImage'>;
/** 요청 계약: high·png·1장·참조 없음(프롬프트·비율 제외 본문이 정확히 이것이어야 함) */
const BODY = `{"model":"${M}","promptText":0,"ratio":0,"quality":"high","outputCount":1,"outputFormat":"png"}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9:_-]{8,128}$/; // 어댑터와 동일(DB 허용 범위보다 좁음 → dispatch 후 형식 거부 없음)

type O = Record<string, unknown>;
export interface ImageJob { reservationId: string; requestKey: string; contentId: string; taskId: string; ratio: string; maxCents: number }
export type StartFail = { ok: false; status: string; sent: boolean; code: string };
export type StartResult = { ok: true; status: 'submitted'; job: ImageJob } | StartFail;

const no = (status: string, code: string, sent = false): StartFail => ({ ok: false, status, sent, code });
const obj = (v: unknown): O | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as O) : null);
/** 명백한 미전송 코드(어댑터가 POST 전에 반환). DUPLICATE_SUBMIT·SUBMIT_UNCERTAIN_LOCKED 는 이전 POST 가능성 → 제외 */
const NOT_SENT_CODES = new Set(['INVALID_REQUEST', 'RUNWAY_LIVE_BLOCKED']);

/** 입력 검증(RPC 전). 형식 탐지는 보조 — 환자 정보를 프롬프트에 넣지 않는 운영 경계가 1차 방어 */
export function validateStart(contentId: unknown, input: ImageInput): string | null {
  if (typeof contentId !== 'string' || !UUID.test(contentId)) return 'INVALID_CONTENT_ID';
  if (!input || typeof input.requestKey !== 'string' || !KEY.test(input.requestKey)) return 'INVALID_REQUEST_KEY';
  const built = buildImageBody(input);
  if (!built.ok) return built.code;
  if (JSON.stringify({ ...built.body, promptText: 0, ratio: 0 }) !== BODY) return 'REQUEST_CONTRACT_UNPROVEN';
  if (detectSensitive(input.promptText)) return 'SENSITIVE_INPUT';
  return null;
}

export class ImageExecutor {
  constructor(private readonly o: { rpc: Rpc; provider: ImageProvider }) {}

  /** RPC 응답 객체, 예외·시간 초과·비객체는 null(불명) */
  private call(fn: string, args: O): Promise<O | null> {
    return this.o.rpc.call<unknown>(fn, args, { timeoutMs: 10_000 }).then(obj, () => null);
  }

  /** 이 예약을 released 로 정산하고 이번 호출이 적용했는지 확인. 아니면 settle_unknown */
  private async release(id: string, key: string, code: string, rpcCode: string): Promise<StartFail> {
    const s = await this.call('svc_image_settle', { p_id: id, p_key: key, p_outcome: 'released', p_actual: null, p_code: rpcCode });
    const st = obj(s?.state);
    const ok = s?.ok === true && s.error === null && s.applied === true && st?.reservation_id === id && st.status === 'released';
    return no(ok ? 'released' : 'settle_unknown', code, false);
  }

  private async uncertain(id: string, key: string, code: string): Promise<StartFail> {
    const s = await this.call('svc_image_settle', { p_id: id, p_key: key, p_outcome: 'uncertain', p_actual: null, p_code: code });
    const st = obj(s?.state);
    const ok = s?.ok === true && s.error === null && st?.reservation_id === id && st.status === 'uncertain';
    return no(ok ? 'uncertain' : 'settle_unknown', code, true);
  }

  async start(contentId: string, input: ImageInput): Promise<StartResult> {
    if (!RUNWAY_LIVE_ENABLED) return no('blocked', 'RUNWAY_LIVE_BLOCKED');
    const bad = validateStart(contentId, input);
    if (bad) return no('invalid', bad);
    const key = input.requestKey, ratio = input.ratio;

    const res = await this.call('svc_image_reserve', {
      p_key: key, p_content: contentId, p_provider: 'runway', p_model: M, p_size: ratio.replace(':', 'x'), p_quality: 'high', p_count: 1,
    });
    if (!res) return no('rpc_error', 'RESERVE_UNKNOWN');
    if (res.reused !== undefined) return no('duplicate', res.error === 'REQUEST_KEY_USED' ? 'REQUEST_KEY_USED' : 'RESERVATION_REUSED');
    const rs = obj(res.state);
    if (res.ok !== true || res.error !== null) return no('denied', typeof res.error === 'string' ? res.error : 'NOT_RESERVED');
    const id = rs?.reservation_id;
    if (typeof id !== 'string' || !UUID.test(id) || rs?.status !== 'reserved' || cents(rs.max_krw) === null) return no('denied', 'RESERVE_STATE_INVALID');

    const proof = await fetchPriceProof(this.o.rpc, { reservationId: id, requestKey: key, contentId, ratio, states: ['reserved'] });
    if (!proof.ok || proof.maxCents !== cents(rs.max_krw)) return this.release(id, key, 'PRICE_PROOF_FAILED', 'PRICE_PROOF_FAILED');

    const d = await this.call('svc_image_dispatch', { p_id: id, p_key: key });
    if (!d) return no('rpc_error', 'DISPATCH_UNKNOWN'); // 적용 여부 불명 → 전송·정산 없음
    const ds = obj(d.state);
    // 이번 호출의 소유권: reserved→dispatched 전환은 ok=true·error=null 로만 반환(이미 전환된 예약은 NOT_RESERVED)
    if (d.ok !== true || d.error !== null) return no(d.error === 'NOT_RESERVED' ? 'duplicate' : 'denied', typeof d.error === 'string' ? d.error : 'NOT_DISPATCHED');
    if (ds?.reservation_id !== id || ds.status !== 'dispatched' || cents(ds.max_krw) !== proof.maxCents) return no('denied', 'DISPATCH_STATE_INVALID');

    let sub: Awaited<ReturnType<ImageProvider['submitImage']>>;
    try {
      sub = await this.o.provider.submitImage(input);
    } catch {
      return this.uncertain(id, key, 'SUBMIT_THREW');
    }
    if (sub.ok) {
      if (typeof sub.taskId !== 'string' || !UUID.test(sub.taskId)) return this.uncertain(id, key, 'BAD_TASK_ID');
      return { ok: true, status: 'submitted', job: { reservationId: id, requestKey: key, contentId, taskId: sub.taskId, ratio, maxCents: proof.maxCents } };
    }
    if (sub.billing === 'not_sent' && NOT_SENT_CODES.has(sub.code)) return this.release(id, key, sub.code, 'NOT_SENT');
    return this.uncertain(id, key, sub.code);
  }
}
