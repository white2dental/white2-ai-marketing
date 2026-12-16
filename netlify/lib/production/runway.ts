/**
 * Runway API 서버 전용 최소 어댑터 (요청 형식·상태 판정만, 실제 호출 차단)
 * 근거: GPT 2026-12-16 공식 문서 확인 전달(docs.dev.runwayml.com), 이 세션 직접 재확인 못함
 * - RUNWAY_LIVE_ENABLED=false: 운영 경로는 키·네트워크 없이 거부. 시험은 fetch 대역만
 * - 제출 1회 → task id → 상태는 별도 GET 1회(대기 루프 없음)
 * - 같은 요청 키는 한 번만 POST, 결과 불명이면 잠가 자동 재제출 차단
 * - 출력 URL 24~48시간 만료 → 후속 private storage 저장·MIME·크기·SHA 검증(범위 밖)
 * - 크레딧 추정은 참고값. 비율 판정 불가면 큰 값으로 추정(과소 예약 방지)
 */

export const RUNWAY_LIVE_ENABLED = false as const;
export const RUNWAY_API_BASE = 'https://api.dev.runwayml.com';
export const RUNWAY_API_VERSION = '2024-11-06';
/** 서버 환경변수 이름만 고정(값은 남기지 않음) */
export const RUNWAY_KEY_ENV = 'RUNWAYML_API_SECRET';
export const RUNWAY_IMAGE_MODEL = 'gpt_image_2_6_flare';
export const RUNWAY_VIDEO_MODEL = 'gen4_turbo';
/** gen4_turbo 비율·길이 후보(계정 확인 전 확정 아님) */
export const GEN4_TURBO_RATIOS = ['1280:720', '720:1280', '1104:832', '832:1104', '960:960', '1584:672'];
export const GEN4_TURBO_DURATIONS = [5, 10];

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type RunwayBilling = 'not_sent' | 'uncertain' | 'accepted';

export interface RunwayFailure {
  ok: false;
  code: string;
  billing: RunwayBilling;
  message: string;
  httpStatus: number | null;
}
export interface RunwaySubmitted { ok: true; taskId: string; billing: 'accepted' }
export type RunwayTaskState = 'in_progress' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
export interface RunwayTaskStatus {
  ok: true;
  taskId: string;
  state: RunwayTaskState;
  rawStatus: string;
  outputs: string[];
  failure: string | null;
  failureCode: string | null;
  /** 출력 URL 안전 저장 시한(24시간) */
  storeBy: string | null;
}

/** requestKey: 중복 제출 방지 키(작업·시도 단위 고정). ratio 예 "1080:1350"(모델별 값은 계정 확인 후 확정) */
export interface TextToImageInput { requestKey: string; promptText: string; ratio: string; referenceImageCount?: number }
/** promptImage: https URL 만(실제 이미지 전송 없음) */
export interface ImageToVideoInput { requestKey: string; promptImage: string; promptText?: string; ratio: string; duration: number }

const RATIO_RE = /^[1-9]\d{1,4}:[1-9]\d{1,4}$/;
const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_PROMPT = 1000;
const STORE_WINDOW_MS = 24 * 3600 * 1000;

const fail = (code: string, billing: RunwayBilling, message: string, httpStatus: number | null = null): RunwayFailure =>
  ({ ok: false, code, billing, message, httpStatus });
const invalid = (message: string) => fail('INVALID_REQUEST', 'not_sent', message);

// ── 크레딧 추정(참고용, 2026-12-16 공식 가격 GPT 전달값) ──
export interface CreditEstimate { credits: number; usd: number; basis: string; verified: false }
const IMAGE_CREDITS: Record<string, number> = { '4:5': 8, '9:16': 5, '1:1': 11 }; // 1K high
const IMAGE_CREDITS_FALLBACK = 19; // auto high 선예약
const VIDEO_CREDITS_PER_SEC = 5;

/** "1080:1350" → "4:5" (오차 1% 이내) */
export function classifyAspect(ratio: string): string | null {
  if (!RATIO_RE.test(ratio)) return null;
  const [w, h] = ratio.split(':').map(Number);
  for (const [name, v] of [['4:5', 0.8], ['9:16', 9 / 16], ['1:1', 1]] as const) if (Math.abs(w / h - v) / v <= 0.01) return name;
  return null;
}

const estimate = (credits: number, basis: string): CreditEstimate => ({ credits, usd: Math.round(credits) / 100, basis, verified: false });

export function estimateImageCredits(ratio: string, referenceImageCount = 0): CreditEstimate {
  const aspect = classifyAspect(ratio);
  const refs = Math.max(0, Math.floor(referenceImageCount));
  const base = aspect ? IMAGE_CREDITS[aspect] : IMAGE_CREDITS_FALLBACK;
  return estimate(base + refs, `${aspect ? `1K high ${aspect}` : '비율 판정 불가 → auto high 선예약'} ${base} + 참조 ${refs} (계정 미확인)`);
}

export function estimateVideoCredits(durationSec: number): CreditEstimate {
  const sec = Math.max(0, Math.ceil(durationSec));
  return estimate(sec * VIDEO_CREDITS_PER_SEC, `${RUNWAY_VIDEO_MODEL} ${VIDEO_CREDITS_PER_SEC}/초 × ${sec}초 (계정 미확인)`);
}

// ── 요청 본문 검증 ──
type Built = { ok: true; body: Record<string, unknown> } | RunwayFailure;

function promptError(p: unknown, required: boolean): string | null {
  if (p === undefined && !required) return null;
  if (typeof p !== 'string' || !p.trim()) return '프롬프트가 비어 있습니다';
  return p.length > MAX_PROMPT ? `프롬프트는 ${MAX_PROMPT}자 이하` : null;
}

function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048) return false;
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildTextToImageBody(input: TextToImageInput): Built {
  const e = promptError(input.promptText, true);
  if (e) return invalid(e);
  if (!RATIO_RE.test(input.ratio)) return invalid('비율 형식 오류 (예: 1080:1350)');
  if (input.referenceImageCount) return invalid('참조 이미지 전송은 아직 허용되지 않습니다');
  return { ok: true, body: { model: RUNWAY_IMAGE_MODEL, promptText: input.promptText, ratio: input.ratio } };
}

export function buildImageToVideoBody(input: ImageToVideoInput): Built {
  const e = promptError(input.promptText, false);
  if (e) return invalid(e);
  if (!isHttpsUrl(input.promptImage)) return invalid('promptImage 는 https URL 만 허용');
  if (!GEN4_TURBO_RATIOS.includes(input.ratio)) return invalid(`${RUNWAY_VIDEO_MODEL} 비율 후보 아님: ${input.ratio}`);
  if (!GEN4_TURBO_DURATIONS.includes(input.duration)) return invalid('영상 길이는 5 또는 10초');
  const body: Record<string, unknown> = { model: RUNWAY_VIDEO_MODEL, promptImage: input.promptImage, ratio: input.ratio, duration: input.duration };
  if (input.promptText !== undefined) body.promptText = input.promptText;
  return { ok: true, body };
}

// ── 중복 제출 원장(운영 전 DB 원장으로 대체 필요) ──
export type LedgerState = 'in_flight' | 'accepted' | 'uncertain';
export interface SubmitLedger {
  /** 비었으면 in_flight 로 잡고 true(원자적) */
  acquire(key: string): boolean;
  set(key: string, state: LedgerState, taskId?: string): void;
  get(key: string): { state: LedgerState; taskId: string | null } | null;
}

export function memoryLedger(): SubmitLedger {
  const m = new Map<string, { state: LedgerState; taskId: string | null }>();
  return {
    acquire: (key) => !m.has(key) && !!m.set(key, { state: 'in_flight', taskId: null }),
    set: (key, state, taskId) => void m.set(key, { state, taskId: taskId ?? null }),
    get: (key) => m.get(key) ?? null,
  };
}

// ── HTTP 1회: 본문 파싱까지 하나의 deadline + abort ──
const TIMED_OUT = Symbol('timed-out');

async function send(fetchFn: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; body: unknown } | RunwayFailure> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve(TIMED_OUT);
    }, timeoutMs);
  });
  const race = <T>(p: Promise<T>) => Promise.race([p, expired]);
  const unsure = (code: string, message: string, status: number | null = null) => fail(code, 'uncertain', message, status);
  try {
    let res: Response | typeof TIMED_OUT;
    try {
      res = await race(fetchFn(url, { ...init, signal: ctrl.signal }));
    } catch {
      if (!ctrl.signal.aborted) return unsure('NETWORK_ERROR', '공급사 연결 실패');
      res = TIMED_OUT;
    }
    if (res === TIMED_OUT) return unsure('TIMEOUT', `응답 시간 초과 (${timeoutMs}ms)`);
    let text: string | typeof TIMED_OUT;
    try {
      text = await race(res.text());
    } catch {
      if (!ctrl.signal.aborted) return unsure('NETWORK_ERROR', '응답 본문 수신 중 연결 끊김', res.status);
      text = TIMED_OUT;
    }
    if (text === TIMED_OUT) {
      res.body?.cancel().catch(() => undefined);
      return unsure('BODY_TIMEOUT', `응답 본문 수신 시간 초과 (${timeoutMs}ms)`, res.status);
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const msg = typeof body === 'object' && body !== null ? String((body as { error?: unknown }).error ?? '').slice(0, 200) : '';
      // HTTP 오류 과금 여부 미확인 → 불명
      return unsure('HTTP_ERROR', `HTTP ${res.status}${msg ? `: ${msg}` : ''}`, res.status);
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// ── 어댑터 ──
export class RunwayAdapter {
  private readonly timeoutMs: number;
  constructor(private readonly opts: { apiKey: string; fetchFn: FetchLike; ledger: SubmitLedger; timeoutMs?: number; now?: () => Date }) {
    this.timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 15_000, 1), 25_000);
  }

  private headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = { authorization: `Bearer ${this.opts.apiKey}`, 'x-runway-version': RUNWAY_API_VERSION };
    if (json) h['content-type'] = 'application/json';
    return h;
  }

  submitTextToImage(input: TextToImageInput) {
    return this.submit('/v1/text_to_image', input.requestKey, buildTextToImageBody(input));
  }

  submitImageToVideo(input: ImageToVideoInput) {
    return this.submit('/v1/image_to_video', input.requestKey, buildImageToVideoBody(input));
  }

  private async submit(path: string, key: string, built: Built): Promise<RunwaySubmitted | RunwayFailure> {
    if (!built.ok) return built;
    if (typeof key !== 'string' || !REQUEST_KEY_RE.test(key)) return invalid('요청 키 형식 오류');
    const { ledger } = this.opts;
    if (!ledger.acquire(key)) {
      const prev = ledger.get(key);
      return prev?.state === 'uncertain'
        ? fail('SUBMIT_UNCERTAIN_LOCKED', 'not_sent', '이전 제출 결과 불명 — 관리자 확인 전 재제출하지 않습니다')
        : fail('DUPLICATE_SUBMIT', 'not_sent', `이미 제출된 요청${prev?.taskId ? ` (task ${prev.taskId})` : ''}`);
    }
    const r = await send(this.opts.fetchFn, RUNWAY_API_BASE + path, { method: 'POST', headers: this.headers(true), body: JSON.stringify(built.body) }, this.timeoutMs);
    const id = 'ok' in r ? null : (r.body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !TASK_ID_RE.test(id)) {
      ledger.set(key, 'uncertain');
      return 'ok' in r ? r : fail('BAD_RESPONSE', 'uncertain', '응답에 올바른 task id 없음', r.status);
    }
    ledger.set(key, 'accepted', id);
    return { ok: true, taskId: id, billing: 'accepted' };
  }

  /** 상태 1회 조회(대기 없음) */
  async getTask(taskId: string): Promise<RunwayTaskStatus | RunwayFailure> {
    if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) return invalid('task id 형식 오류');
    const r = await send(this.opts.fetchFn, `${RUNWAY_API_BASE}/v1/tasks/${taskId}`, { method: 'GET', headers: this.headers(false) }, this.timeoutMs);
    return 'ok' in r ? r : parseTask(taskId, r.body, (this.opts.now ?? (() => new Date()))());
  }
}

export function parseTask(taskId: string, body: unknown, now: Date): RunwayTaskStatus {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const raw = typeof b.status === 'string' ? b.status : '';
  const base: RunwayTaskStatus = { ok: true, taskId, state: 'unknown', rawStatus: raw || '(없음)', outputs: [], failure: null, failureCode: null, storeBy: null };
  if (typeof b.id === 'string' && b.id !== taskId) return base; // 다른 작업 응답 → 불명
  const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : null);
  switch (raw) {
    case 'PENDING':
    case 'THROTTLED':
    case 'RUNNING':
      return { ...base, state: 'in_progress' };
    case 'SUCCEEDED': {
      const outs: unknown[] = Array.isArray(b.output) ? b.output : [];
      if (outs.length === 0 || !outs.every(isHttpsUrl)) return base;
      return { ...base, state: 'succeeded', outputs: outs as string[], storeBy: new Date(now.getTime() + STORE_WINDOW_MS).toISOString() };
    }
    case 'FAILED':
      return { ...base, state: 'failed', failure: str(b.failure, 300), failureCode: str(b.failureCode, 100) };
    case 'CANCELLED':
      return { ...base, state: 'cancelled' };
    default:
      return base;
  }
}

/** 운영 경로: 승인 전 항상 거부(미연동) */
export function createLiveRunwayAdapter(): RunwayFailure {
  return fail('RUNWAY_LIVE_BLOCKED', 'not_sent', `Runway 실제 호출은 연결·비용 가드 승인 전까지 차단 (미연동, live=${String(RUNWAY_LIVE_ENABLED)})`);
}
