/**
 * Runway 서버 전용 최소 어댑터 — 첫 실증용 text_to_image 요청·상태 판정만(영상은 후속).
 * 근거: GPT 2026-12-16 공식 문서 확인 전달값(guides/pricing, api-details/api_changelog 11/5 GPT Image 2.6 Flare).
 * 이 세션은 문서 호스트 접근 불가로 직접 재확인 못함.
 * 전송 차단: 모든 POST·GET 은 send() 를 거치고, send() 는 RUNWAY_LIVE_ENABLED=false 면 fetch 를 부르지 않는다.
 * 전송 함수 주입 경로 없음(공개 생성자 포함). 메모리 원장으로 운영 활성화 금지.
 */
import { RUNWAY_LIVE_ENABLED } from './runway-gate';

export { RUNWAY_LIVE_ENABLED };
export const RUNWAY_API_BASE = 'https://api.dev.runwayml.com';
export const RUNWAY_API_VERSION = '2024-11-06';
export const RUNWAY_KEY_ENV = 'RUNWAYML_API_SECRET';
export const RUNWAY_IMAGE_MODEL = 'gpt_image_2_6_flare';

/** 요청에 명시하는 품질·장수(공식: quality low|medium|high 기본 high, outputCount 기본 1). 참조 이미지 없음 */
export const IMAGE_QUALITY = 'high';
export const IMAGE_OUTPUT_COUNT = 1;
/** 위 조건(1K·high·1장·참조 없음)의 정확 픽셀 규격 → 크레딧. 그 밖의 비율은 거부(임의 비율 단가 산정 금지) */
export const IMAGE_RATIO_CREDITS: Readonly<Record<string, number>> = { '1536:1920': 8, '1088:1920': 5 };

export type Billing = 'not_sent' | 'uncertain' | 'accepted';
export interface RunwayFailure { ok: false; code: string; billing: Billing; message: string }
export interface RunwaySubmitted { ok: true; taskId: string; billing: 'accepted' }
export type TaskState = 'in_progress' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export interface RunwayTask { ok: true; taskId: string; state: TaskState; outputs: string[]; failureCode: string | null }
export interface ImageInput { requestKey: string; promptText: string; ratio: string }

const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const fail = (code: string, billing: Billing, message: string): RunwayFailure => ({ ok: false, code, billing, message });

/** buildImageBody 가 만드는 요청(quality high·outputCount 1·참조 없음) 1건의 크레딧. 허용 밖 비율은 null */
export function estimateImageCredits(ratio: string): { credits: number } | null {
  return Object.hasOwn(IMAGE_RATIO_CREDITS, ratio) ? { credits: IMAGE_RATIO_CREDITS[ratio] } : null;
}

export type ImageBody = { model: string; promptText: string; ratio: string; quality: typeof IMAGE_QUALITY; outputCount: number; outputFormat: 'png' };
export function buildImageBody(input: ImageInput): { ok: true; body: ImageBody } | RunwayFailure {
  const p = input.promptText;
  if (typeof p !== 'string' || !p.trim() || p.length > 1000) return fail('INVALID_REQUEST', 'not_sent', '프롬프트는 1~1000자');
  if (!Object.hasOwn(IMAGE_RATIO_CREDITS, input.ratio)) return fail('INVALID_REQUEST', 'not_sent', `허용 비율 아님: ${String(input.ratio)}`);
  return { ok: true, body: { model: RUNWAY_IMAGE_MODEL, promptText: p, ratio: input.ratio, quality: IMAGE_QUALITY, outputCount: IMAGE_OUTPUT_COUNT, outputFormat: 'png' } };
}

/** 중복 제출 원장. acquire 는 비었을 때만 잡고 true(원자적). 운영 전 DB 원장으로 대체 */
export interface SubmitLedger {
  acquire(key: string): boolean;
  set(key: string, state: 'accepted' | 'uncertain', taskId?: string): void;
  get(key: string): { state: string; taskId: string | null } | null;
}
export function memoryLedger(): SubmitLedger {
  const m = new Map<string, { state: string; taskId: string | null }>();
  return {
    acquire: (k) => !m.has(k) && !!m.set(k, { state: 'in_flight', taskId: null }),
    set: (k, state, taskId) => void m.set(k, { state, taskId: taskId ?? null }),
    get: (k) => m.get(k) ?? null,
  };
}

const blocked = () => fail('RUNWAY_LIVE_BLOCKED', 'not_sent', 'Runway 실제 호출은 연결·비용 가드 승인 전까지 차단(미연동)');

/** 유일한 전송 지점. 차단 중이면 fetch 호출 0회. HTTP 1회, 응답 본문까지 하나의 deadline·abort. 결과 불명은 uncertain */
async function send(url: string, init: RequestInit, ms: number): Promise<{ body: unknown } | RunwayFailure> {
  if (!RUNWAY_LIVE_ENABLED) return blocked();
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, rej) => {
    timer = setTimeout(() => (ctrl.abort(), rej(new Error('timeout'))), ms);
  });
  try {
    const text = await Promise.race([
      (async () => {
        // redirect 는 따라가지 않는다(POST 본문 재전송 차단) → 거부되면 결과 불명(uncertain)
        const res = await globalThis.fetch(url, { ...init, redirect: 'error', signal: ctrl.signal });
        if (res.redirected || res.type === 'opaqueredirect') throw new Error('redirect');
        const t = await res.text();
        return res.ok ? t : Promise.reject(new Error(`HTTP ${res.status}`));
      })(),
      deadline,
    ]);
    try {
      return { body: text ? JSON.parse(text) : null };
    } catch {
      return { body: null };
    }
  } catch (e) {
    if (ctrl.signal.aborted) return fail('TIMEOUT', 'uncertain', `응답 시간 초과 (${ms}ms)`);
    if (e instanceof Error && e.message === 'redirect') return fail('REDIRECT_BLOCKED', 'uncertain', '공급사 redirect 거부');
    const msg = e instanceof Error && e.message.startsWith('HTTP ') ? e.message : '공급사 연결 실패';
    return fail(msg.startsWith('HTTP ') ? 'HTTP_ERROR' : 'NETWORK_ERROR', 'uncertain', msg);
  } finally {
    clearTimeout(timer);
  }
}

export class RunwayAdapter {
  private readonly ms: number;
  constructor(private readonly o: { apiKey: string; ledger: SubmitLedger; timeoutMs?: number }) {
    this.ms = Math.min(Math.max(o.timeoutMs ?? 15_000, 1), 25_000);
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.o.apiKey}`, 'x-runway-version': RUNWAY_API_VERSION };
  }

  /** 제출 1회 → task id. 같은 요청 키는 한 번만 POST, 결과 불명이면 잠금(자동 재제출 없음) */
  async submitImage(input: ImageInput): Promise<RunwaySubmitted | RunwayFailure> {
    const built = buildImageBody(input);
    if (!built.ok) return built;
    const key = input.requestKey;
    if (typeof key !== 'string' || !KEY_RE.test(key)) return fail('INVALID_REQUEST', 'not_sent', '요청 키 형식 오류');
    if (!RUNWAY_LIVE_ENABLED) return blocked(); // 원장도 잡지 않음
    const { ledger } = this.o;
    if (!ledger.acquire(key)) {
      const locked = ledger.get(key)?.state === 'uncertain';
      return fail(locked ? 'SUBMIT_UNCERTAIN_LOCKED' : 'DUPLICATE_SUBMIT', 'not_sent', locked ? '이전 결과 불명 — 관리자 확인 전 재제출 금지' : '이미 제출된 요청');
    }
    const init = { method: 'POST', headers: { ...this.headers(), 'content-type': 'application/json' }, body: JSON.stringify(built.body) };
    const r = await send(`${RUNWAY_API_BASE}/v1/text_to_image`, init, this.ms);
    const id = 'ok' in r ? null : (r.body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !TASK_ID_RE.test(id)) {
      ledger.set(key, 'uncertain');
      return 'ok' in r ? r : fail('BAD_RESPONSE', 'uncertain', '응답에 올바른 task id 없음');
    }
    ledger.set(key, 'accepted', id);
    return { ok: true, taskId: id, billing: 'accepted' };
  }

  /** 상태 1회 조회(대기 루프 없음) */
  async getTask(taskId: string): Promise<RunwayTask | RunwayFailure> {
    if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) return fail('INVALID_REQUEST', 'not_sent', 'task id 형식 오류');
    const r = await send(`${RUNWAY_API_BASE}/v1/tasks/${taskId}`, { method: 'GET', headers: this.headers() }, this.ms);
    return 'ok' in r ? r : parseTask(taskId, r.body);
  }
}

const isHttps = (v: unknown) => {
  try {
    return typeof v === 'string' && new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
};

/** 출력 URL 은 24~48시간 내 만료 → 후속 private storage 저장·MIME·크기·SHA 검증 필요(범위 밖) */
export function parseTask(taskId: string, body: unknown): RunwayTask {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const t: RunwayTask = { ok: true, taskId, state: 'unknown', outputs: [], failureCode: null };
  if (b.id !== taskId) return t;
  switch (b.status) {
    case 'PENDING':
    case 'THROTTLED':
    case 'RUNNING':
      return { ...t, state: 'in_progress' };
    case 'SUCCEEDED': {
      const out = Array.isArray(b.output) ? b.output : [];
      return out.length && out.every(isHttps) ? { ...t, state: 'succeeded', outputs: out as string[] } : t;
    }
    case 'FAILED':
      return { ...t, state: 'failed', failureCode: typeof b.failureCode === 'string' ? b.failureCode.slice(0, 100) : null };
    case 'CANCELLED':
      return { ...t, state: 'cancelled' };
    default:
      return t;
  }
}
