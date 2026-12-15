/**
 * 이미지 비용 가드 실행 순서(서버 전용): reserve → dispatch(권위 있는 값 확인) → 공급사 호출(제한 시간) → settle.
 * 예약·dispatch 실패 시 호출 없음. 전송 전 중단이 확실할 때만 released, 그 밖의 오류·시간 초과·사용량 거부는 uncertain.
 * 실제 공급사는 미연동(imageProviders.ts) — 가짜 공급사로만 시험된다. 설계: docs/CONTENT_STUDIO.md 7절
 */
import { assertExternalTransferAllowed, buildBackgroundPrompt, type AssetRef } from '../../../src/lib/studio/imageAdapter.ts';
import type { Rpc } from '../worker/engine.ts';

/** 과금 단위별 실제 사용량 (DB image_price_book.billing_unit 과 같은 이름) */
export type BillingUsage = { images: number } | { input_tokens: number; output_tokens: number } | { credits: number };

export interface GuardedImageRequest {
  requestKey: string;
  contentId: string;
  provider: string;
  modelCode: string;
  size: string;
  quality: string;
  imageCount: number;
  concept: string;
  references?: AssetRef[];
  requestedBy?: string | null;
}

export interface GuardedProviderCall {
  model: string;
  size: string;
  quality: string;
  count: number;
  prompt: string;
  signal: AbortSignal;
}

export interface GuardedProviderResult {
  images: Array<{ bytes?: Uint8Array; mime?: string }>;
  usage: BillingUsage;
  providerRequestId?: string;
}

export interface GuardedImageProvider {
  id: string;
  generate(call: GuardedProviderCall): Promise<GuardedProviderResult>;
}

/** sent: 'not_sent' = 요청이 공급사로 나가지 않았음이 확실(과금 없음) / 'unknown' = 나갔을 수 있음 */
export class ImageCallError extends Error {
  constructor(readonly code: string, readonly sent: 'not_sent' | 'unknown', message?: string) {
    super(message ?? code);
  }
}

export type GuardedOutcome =
  | { ok: true; reservationId: string; result: GuardedProviderResult; settle: Record<string, unknown> }
  | { ok: false; stage: 'precheck' | 'reserve' | 'dispatch' | 'call' | 'settle'; error: string; reservationId?: string; billing?: string };

interface ReserveResp { ok: boolean; error?: string; reservation_id?: string; status?: string; reused?: boolean }
interface DispatchResp {
  ok: boolean;
  error?: string;
  provider?: string;
  model_code?: string;
  size?: string;
  quality?: string;
  image_count?: number;
  timeout_seconds?: number;
}

const errCode = (e: unknown) => (e instanceof ImageCallError ? e.code : e instanceof Error && e.name === 'AbortError' ? 'TIMEOUT' : 'PROVIDER_ERROR');

export async function runGuardedImageCall(
  rpc: Rpc,
  provider: GuardedImageProvider,
  req: GuardedImageRequest,
  opts: { maxTimeoutMs?: number } = {},
): Promise<GuardedOutcome> {
  let prompt: string;
  try {
    assertExternalTransferAllowed(req.references);
    prompt = buildBackgroundPrompt(req.concept);
  } catch (e) {
    return { ok: false, stage: 'precheck', error: (e as { code?: string }).code ?? 'PRECHECK_FAILED' };
  }
  if (provider.id !== req.provider) return { ok: false, stage: 'precheck', error: 'PROVIDER_MISMATCH' };

  const reserved = await rpc.call<ReserveResp>('svc_image_reserve', {
    p_request_key: req.requestKey,
    p_content_id: req.contentId,
    p_provider: req.provider,
    p_model_code: req.modelCode,
    p_size: req.size,
    p_quality: req.quality,
    p_image_count: req.imageCount,
    p_requested_by: req.requestedBy ?? null,
    // 비어 있으면 생략(DB 기본값 '{}'). 보호 자산은 위에서 이미 거부되며 DB 도 외부 전송 불가 자산을 다시 거부한다
    ...(req.references?.length ? { p_reference_asset_ids: req.references.map((r) => r.id) } : {}),
  });
  if (!reserved.ok || !reserved.reservation_id) return { ok: false, stage: 'reserve', error: reserved.error ?? 'RESERVE_FAILED' };
  const id = reserved.reservation_id;
  const settle = (outcome: 'committed' | 'released' | 'uncertain', extra: Record<string, unknown> = {}) =>
    rpc.call<Record<string, unknown>>('svc_image_settle', {
      p_reservation_id: id,
      p_request_key: req.requestKey,
      p_outcome: outcome,
      p_actual: null,
      p_provider_request_id: null,
      p_error_code: null,
      ...extra,
    });

  const d = await rpc.call<DispatchResp>('svc_image_dispatch', { p_reservation_id: id, p_request_key: req.requestKey });
  if (!d.ok) return { ok: false, stage: 'dispatch', error: d.error ?? 'DISPATCH_FAILED', reservationId: id };
  if (d.provider !== req.provider || d.model_code !== req.modelCode || d.size !== req.size || d.quality !== req.quality
      || d.image_count !== req.imageCount) {
    await settle('released', { p_error_code: 'NOT_SENT' });
    return { ok: false, stage: 'dispatch', error: 'DISPATCH_PARAMS_MISMATCH', reservationId: id, billing: 'released' };
  }

  // 제한 시간: 서버 설정값과 호출자 상한 중 작은 값. dispatch 만료(설정 + 60초)보다 반드시 짧다
  const timeoutMs = Math.min((d.timeout_seconds ?? 120) * 1000, opts.maxTimeoutMs ?? Number.POSITIVE_INFINITY);
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let result: GuardedProviderResult;
  try {
    result = await Promise.race([
      // 값은 dispatch 응답과 같음을 위에서 확인했다
      provider.generate({ model: req.modelCode, size: req.size, quality: req.quality, count: req.imageCount, prompt, signal: ac.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new ImageCallError('TIMEOUT', 'unknown'));
          ac.abort();
        }, timeoutMs);
      }),
    ]);
  } catch (e) {
    const notSent = !timedOut && e instanceof ImageCallError && e.sent === 'not_sent';
    const code = timedOut ? 'TIMEOUT' : errCode(e);
    await settle(notSent ? 'released' : 'uncertain', { p_error_code: notSent ? 'NOT_SENT' : code });
    return { ok: false, stage: 'call', error: code, reservationId: id, billing: notSent ? 'released' : 'uncertain' };
  } finally {
    if (timer) clearTimeout(timer);
  }

  try {
    const s = await settle('committed', { p_actual: result.usage, p_provider_request_id: result.providerRequestId ?? null });
    return { ok: true, reservationId: id, result, settle: s };
  } catch {
    // 사용량 형식 불일치 등으로 정산 거부 → 과금은 있었을 수 있으므로 최대 비용 uncertain (대사 필요)
    try {
      await settle('uncertain', { p_error_code: 'USAGE_REJECTED', p_provider_request_id: result.providerRequestId ?? null });
    } catch {
      /* 정산 기록 실패 → dispatched 만료 시 서버가 uncertain 으로 기록 */
    }
    return { ok: false, stage: 'settle', error: 'USAGE_REJECTED', reservationId: id, billing: 'uncertain' };
  }
}
