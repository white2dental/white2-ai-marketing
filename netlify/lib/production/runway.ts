/**
 * Runway 서버 전용 최소 어댑터 — 첫 실증용 text_to_image 요청·상태 판정만(영상은 후속).
 * 근거: GPT 2026-12-16 공식 문서 확인 전달값. 이 세션은 문서 호스트 접근 불가로 직접 재확인 못함.
 * RUNWAY_LIVE_ENABLED=false: 운영 경로 차단. 시험은 fetch 대역만. 메모리 원장으로 운영 활성화 금지.
 */

export const RUNWAY_LIVE_ENABLED = false as const;
export const RUNWAY_API_BASE = 'https://api.dev.runwayml.com';
export const RUNWAY_API_VERSION = '2024-11-06';
export const RUNWAY_KEY_ENV = 'RUNWAYML_API_SECRET';
export const RUNWAY_IMAGE_MODEL = 'gpt_image_2_6_flare';

/** 1K high 정확 픽셀 규격 → 크레딧(공식 가격 전달값). 그 밖의 비율은 거부(임의 비율 단가 산정 금지) */
export const IMAGE_RATIO_CREDITS: Readonly<Record<string, number>> = { '1536:1920': 8, '1088:1920': 5 };
/** 품질 필드 미확인 → auto high 선예약 상한 */
export const IMAGE_RESERVE_CREDITS = 19;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type Billing = 'not_sent' | 'uncertain' | 'accepted';
export interface RunwayFailure { ok: false; code: string; billing: Billing; message: string }
export interface RunwaySubmitted { ok: true; taskId: string; billing: 'accepted' }
export type TaskState = 'in_progress' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export interface RunwayTask { ok: true; taskId: string; state: TaskState; outputs: string[]; failureCode: string | null }
export interface ImageInput { requestKey: string; promptText: string; ratio: string }

const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const fail = (code: string, billing: Billing, message: string): RunwayFailure => ({ ok: false, code, billing, message });

export function estimateImageCredits(ratio: string): { credits: number; reserveCredits: number } | null {
  return Object.hasOwn(IMAGE_RATIO_CREDITS, ratio) ? { credits: IMAGE_RATIO_CREDITS[ratio], reserveCredits: IMAGE_RESERVE_CREDITS } : null;
}

export function buildImageBody(input: ImageInput): { ok: true; body: Record<string, string> } | RunwayFailure {
  const p = input.promptText;
  if (typeof p !== 'string' || !p.trim() || p.length > 1000) return fail('INVALID_REQUEST', 'not_sent', '프롬프트는 1~1000자');
  if (!Object.hasOwn(IMAGE_RATIO_CREDITS, input.ratio)) return fail('INVALID_REQUEST', 'not_sent', `허용 비율 아님: ${String(input.ratio)}`);
  return { ok: true, body: { model: RUNWAY_IMAGE_MODEL, promptText: p, ratio: input.ratio } };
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

/** HTTP 1회. 응답 본문까지 하나의 deadline, 만료 시 abort. 결과 불명은 모두 uncertain */
async function send(fetchFn: FetchLike, url: string, init: RequestInit, ms: number): Promise<{ body: unknown } | RunwayFailure> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, rej) => {
    timer = setTimeout(() => (ctrl.abort(), rej(new Error('timeout'))), ms);
  });
  try {
    const text = await Promise.race([
      (async () => {
        const res = await fetchFn(url, { ...init, signal: ctrl.signal });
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
    const msg = e instanceof Error && e.message.startsWith('HTTP ') ? e.message : '공급사 연결 실패';
    return fail(msg.startsWith('HTTP ') ? 'HTTP_ERROR' : 'NETWORK_ERROR', 'uncertain', msg);
  } finally {
    clearTimeout(timer);
  }
}

export class RunwayAdapter {
  private readonly ms: number;
  constructor(private readonly o: { apiKey: string; fetchFn: FetchLike; ledger: SubmitLedger; timeoutMs?: number }) {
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
    const { ledger } = this.o;
    if (!ledger.acquire(key)) {
      const locked = ledger.get(key)?.state === 'uncertain';
      return fail(locked ? 'SUBMIT_UNCERTAIN_LOCKED' : 'DUPLICATE_SUBMIT', 'not_sent', locked ? '이전 결과 불명 — 관리자 확인 전 재제출 금지' : '이미 제출된 요청');
    }
    const init = { method: 'POST', headers: { ...this.headers(), 'content-type': 'application/json' }, body: JSON.stringify(built.body) };
    const r = await send(this.o.fetchFn, `${RUNWAY_API_BASE}/v1/text_to_image`, init, this.ms);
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
    const r = await send(this.o.fetchFn, `${RUNWAY_API_BASE}/v1/tasks/${taskId}`, { method: 'GET', headers: this.headers() }, this.ms);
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

/** 운영 경로: 승인 전 항상 거부(미연동) */
export function createLiveRunwayAdapter(): RunwayFailure {
  return fail('RUNWAY_LIVE_BLOCKED', 'not_sent', 'Runway 실제 호출은 연결·비용 가드 승인 전까지 차단(미연동)');
}
