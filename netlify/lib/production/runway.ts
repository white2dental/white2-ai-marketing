/**
 * Runway API 서버 전용 최소 어댑터 (제작 플랫폼 연동 1단계: 요청 형식·상태 판정만, 실제 호출 차단)
 *
 * 근거(관리자·GPT 2026-12-16 공식 문서 확인 전달, 이 세션은 문서를 직접 재확인하지 않음):
 *   https://docs.dev.runwayml.com/api/ · /guides/quickstart/ · /guides/pricing/ · /assets/outputs/
 *   POST /v1/text_to_image, POST /v1/image_to_video, GET /v1/tasks/{id}
 *   Authorization: Bearer <RUNWAYML_API_SECRET>, X-Runway-Version: 2024-11-06
 *
 * 경계
 *   - RUNWAY_LIVE_ENABLED=false: 운영 경로(createLiveRunwayAdapter)는 키를 읽거나 네트워크를 쓰기 전에 거부한다.
 *     연결·비용 가드 승인 + 계정에서 모델·비율·요금 실제 확인 전까지 유지. 시험은 fetch 대역(FetchLike)만 쓴다.
 *   - 제출 1회 → task_id 기록 → 상태는 별도 GET 1회(대기 루프·장시간 동기 대기 없음)
 *   - 같은 요청 키의 유료 POST 는 한 번만: 결과가 불명(시간 초과·연결 끊김·5xx 등)이면 키를 '불명'으로 묶어 자동 재제출 차단
 *   - 출력 URL 은 24~48시간 내 만료 → 후속 단계에서 private storage 저장 + MIME·크기·SHA 검증(이 어댑터 범위 밖)
 *   - 크레딧 추정은 참고값(verified=false)이며 운영 단가 등록이 아니다. 비율 미확인이면 보수적(큰) 값으로 추정해 과소 예약을 막는다.
 */

export const RUNWAY_LIVE_ENABLED = false as const;
export const RUNWAY_API_BASE = 'https://api.dev.runwayml.com';
export const RUNWAY_API_VERSION = '2024-11-06';
/** 서버 환경변수 이름만 고정. 값은 코드·로그·응답에 남기지 않는다 */
export const RUNWAY_KEY_ENV = 'RUNWAYML_API_SECRET';

export const RUNWAY_IMAGE_MODEL = 'gpt_image_2_6_flare';
export const RUNWAY_VIDEO_MODEL = 'gen4_turbo';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type RunwayErrorCode =
  | 'RUNWAY_LIVE_BLOCKED'
  | 'INVALID_REQUEST'
  | 'DUPLICATE_SUBMIT'
  | 'SUBMIT_UNCERTAIN_LOCKED'
  | 'TIMEOUT'
  | 'BODY_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'BAD_RESPONSE';

/** 과금 판정: 요청을 보내지 않았으면 not_sent, 공급사 처리 여부를 알 수 없으면 uncertain */
export type RunwayBilling = 'not_sent' | 'uncertain' | 'accepted';

export interface RunwayFailure {
  ok: false;
  code: RunwayErrorCode;
  billing: RunwayBilling;
  message: string;
  httpStatus: number | null;
}

export interface RunwaySubmitted {
  ok: true;
  taskId: string;
  billing: 'accepted';
}

export type RunwayTaskState = 'in_progress' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';

export interface RunwayTaskStatus {
  ok: true;
  taskId: string;
  state: RunwayTaskState;
  /** 공급사 원래 상태 문자열(표시용) */
  rawStatus: string;
  outputs: string[];
  failure: string | null;
  failureCode: string | null;
  /** 성공 시 출력 URL 을 안전 저장해야 하는 시한(가장 짧은 유효 기간 24시간 기준) */
  storeBy: string | null;
}

export interface TextToImageInput {
  /** 중복 제출 방지 키(작업·시도 단위로 호출 측이 고정) */
  requestKey: string;
  promptText: string;
  /** 공급사 비율 문자열(예: "1080:1350"). 모델별 지원 값은 계정·API 문서에서 확인 후 확정 */
  ratio: string;
  referenceImageCount?: number;
}

export interface ImageToVideoInput {
  requestKey: string;
  /** https URL 만 허용(이번 단계는 시험 대역 URL만 사용, 실제 이미지 데이터 전송 없음) */
  promptImage: string;
  promptText?: string;
  ratio: string;
  duration: number;
}

/** gen4_turbo 비율 후보(공식 문서 기준으로 알려진 값, 계정 확인 전 확정 아님) */
export const GEN4_TURBO_RATIOS = ['1280:720', '720:1280', '1104:832', '832:1104', '960:960', '1584:672'] as const;
export const GEN4_TURBO_DURATIONS = [5, 10] as const;

const RATIO_RE = /^[1-9]\d{1,4}:[1-9]\d{1,4}$/;
const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const MAX_PROMPT = 1000;
const STORE_WINDOW_MS = 24 * 60 * 60 * 1000;

// ───────────────────────── 크레딧 추정(참고용) ─────────────────────────

export interface CreditEstimate {
  credits: number;
  usd: number;
  basis: string;
  /** 계정에서 실제 확인한 값이 아님 → 운영 단가로 쓰지 않는다 */
  verified: false;
}

const CREDIT_USD = 0.01;
/** GPT Image 2.6 Flare/Sunburst 1K high (2026-12-16 공식 가격 페이지, GPT 전달) */
const IMAGE_CREDITS_BY_ASPECT: Record<string, number> = { '4:5': 8, '9:16': 5, '1:1': 11 };
/** 비율 판정 불가 시 auto high 선예약 값(가장 큰 값) */
const IMAGE_CREDITS_FALLBACK = 19;
const IMAGE_CREDITS_PER_REFERENCE = 1;
const GEN4_TURBO_CREDITS_PER_SEC = 5;

/** "1080:1350" → "4:5" 처럼 대표 비율로 분류. 근사 오차 1% 이내만 인정, 그 외 null */
export function classifyAspect(ratio: string): string | null {
  if (!RATIO_RE.test(ratio)) return null;
  const [w, h] = ratio.split(':').map(Number);
  const r = w / h;
  const known: Array<[string, number]> = [['4:5', 4 / 5], ['9:16', 9 / 16], ['1:1', 1]];
  for (const [name, v] of known) if (Math.abs(r - v) / v <= 0.01) return name;
  return null;
}

export function estimateImageCredits(ratio: string, referenceImageCount = 0): CreditEstimate {
  const aspect = classifyAspect(ratio);
  const refs = Math.max(0, Math.floor(referenceImageCount)) * IMAGE_CREDITS_PER_REFERENCE;
  const base = aspect ? IMAGE_CREDITS_BY_ASPECT[aspect] : IMAGE_CREDITS_FALLBACK;
  const credits = base + refs;
  return {
    credits,
    usd: round2(credits * CREDIT_USD),
    basis: aspect
      ? `${RUNWAY_IMAGE_MODEL} 1K high ${aspect} ${base}크레딧 + 참조 ${refs}크레딧 (공식 가격 참고, 계정 미확인)`
      : `비율 판정 불가 → auto high 선예약 ${IMAGE_CREDITS_FALLBACK}크레딧 + 참조 ${refs}크레딧 (보수적 추정)`,
    verified: false,
  };
}

export function estimateVideoCredits(durationSec: number): CreditEstimate {
  const sec = Math.max(0, Math.ceil(durationSec));
  const credits = sec * GEN4_TURBO_CREDITS_PER_SEC;
  return {
    credits,
    usd: round2(credits * CREDIT_USD),
    basis: `${RUNWAY_VIDEO_MODEL} ${GEN4_TURBO_CREDITS_PER_SEC}크레딧/초 × ${sec}초 (공식 가격 참고, 계정 미확인)`,
    verified: false,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ───────────────────────── 요청 본문 생성·검증 ─────────────────────────

function invalid(message: string): RunwayFailure {
  return { ok: false, code: 'INVALID_REQUEST', billing: 'not_sent', message, httpStatus: null };
}

function checkPrompt(p: unknown, required: boolean): string | null {
  if (p === undefined && !required) return null;
  if (typeof p !== 'string' || !p.trim()) return '프롬프트가 비어 있습니다';
  if (p.length > MAX_PROMPT) return `프롬프트는 ${MAX_PROMPT}자 이하여야 합니다`;
  return null;
}

export function buildTextToImageBody(input: TextToImageInput): { ok: true; body: Record<string, unknown> } | RunwayFailure {
  const e = checkPrompt(input.promptText, true);
  if (e) return invalid(e);
  if (!RATIO_RE.test(input.ratio)) return invalid('비율 형식이 올바르지 않습니다 (예: 1080:1350)');
  // 참조 이미지 전송은 이번 단계 범위 밖(실제 이미지 데이터 전송 금지)
  if (input.referenceImageCount) return invalid('참조 이미지 전송은 아직 허용되지 않습니다');
  return { ok: true, body: { model: RUNWAY_IMAGE_MODEL, promptText: input.promptText, ratio: input.ratio } };
}

export function buildImageToVideoBody(input: ImageToVideoInput): { ok: true; body: Record<string, unknown> } | RunwayFailure {
  const e = checkPrompt(input.promptText, false);
  if (e) return invalid(e);
  if (!isHttpsUrl(input.promptImage)) return invalid('promptImage 는 https URL 만 허용합니다');
  if (!(GEN4_TURBO_RATIOS as readonly string[]).includes(input.ratio)) return invalid(`${RUNWAY_VIDEO_MODEL} 비율 후보가 아닙니다: ${input.ratio}`);
  if (!(GEN4_TURBO_DURATIONS as readonly number[]).includes(input.duration)) return invalid('영상 길이는 5초 또는 10초만 허용합니다');
  const body: Record<string, unknown> = { model: RUNWAY_VIDEO_MODEL, promptImage: input.promptImage, ratio: input.ratio, duration: input.duration };
  if (input.promptText !== undefined) body.promptText = input.promptText;
  return { ok: true, body };
}

function isHttpsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048) return false;
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
}

// ───────────────────────── 중복 제출 방지 ─────────────────────────

export type LedgerState = 'in_flight' | 'accepted' | 'uncertain';

/** 요청 키별 제출 기록. 운영에서는 DB 원장으로 대체(후속 비용 가드), 지금은 메모리 구현만 */
export interface SubmitLedger {
  /** 키가 비어 있으면 in_flight 로 잡고 true, 이미 있으면 false (원자적이어야 함) */
  acquire(key: string): boolean;
  set(key: string, state: LedgerState, taskId?: string): void;
  /** 요청을 보내지 않은 실패에서만 호출 */
  release(key: string): void;
  get(key: string): { state: LedgerState; taskId: string | null } | null;
}

export function memoryLedger(): SubmitLedger {
  const m = new Map<string, { state: LedgerState; taskId: string | null }>();
  return {
    acquire(key) {
      if (m.has(key)) return false;
      m.set(key, { state: 'in_flight', taskId: null });
      return true;
    },
    set(key, state, taskId) {
      m.set(key, { state, taskId: taskId ?? m.get(key)?.taskId ?? null });
    },
    release(key) {
      m.delete(key);
    },
    get(key) {
      return m.get(key) ?? null;
    },
  };
}

// ───────────────────────── HTTP 1회 (절대 deadline) ─────────────────────────

const TIMED_OUT = Symbol('timed-out');

async function send(fetchFn: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; body: unknown } | RunwayFailure> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve(TIMED_OUT);
    }, Math.max(0, timeoutMs));
  });
  const race = <T>(p: Promise<T>) => Promise.race([p, expired]);
  const uncertain = (code: RunwayErrorCode, message: string, httpStatus: number | null = null): RunwayFailure =>
    ({ ok: false, code, billing: 'uncertain', message, httpStatus });
  try {
    let res: Response;
    try {
      const r = await race(fetchFn(url, { ...init, signal: ctrl.signal }));
      if (r === TIMED_OUT) return uncertain('TIMEOUT', `응답 시간 초과 (${timeoutMs}ms)`);
      res = r;
    } catch (e) {
      const aborted = ctrl.signal.aborted || (e instanceof Error && e.name === 'AbortError');
      return uncertain(aborted ? 'TIMEOUT' : 'NETWORK_ERROR', aborted ? `응답 시간 초과 (${timeoutMs}ms)` : '공급사 연결 실패');
    }
    let text: string | typeof TIMED_OUT;
    try {
      text = await race(res.text());
    } catch {
      if (!ctrl.signal.aborted) return uncertain('NETWORK_ERROR', '응답 본문 수신 중 연결이 끊겼습니다', res.status);
      text = TIMED_OUT;
    }
    if (text === TIMED_OUT) {
      res.body?.cancel().catch(() => undefined);
      return uncertain('BODY_TIMEOUT', `응답 본문 수신 시간 초과 (${timeoutMs}ms)`, res.status);
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const msg = typeof body === 'object' && body !== null ? String((body as { error?: unknown }).error ?? '').slice(0, 200) : '';
      // HTTP 오류의 과금 여부는 공식 근거로 확인하지 못했으므로 불명으로 둔다(재제출 차단)
      return uncertain('HTTP_ERROR', `HTTP ${res.status}${msg ? `: ${msg}` : ''}`, res.status);
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// ───────────────────────── 어댑터 ─────────────────────────

export interface RunwayAdapterOptions {
  apiKey: string;
  fetchFn: FetchLike;
  ledger: SubmitLedger;
  timeoutMs?: number;
  now?: () => Date;
}

export class RunwayAdapter {
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(private readonly opts: RunwayAdapterOptions) {
    this.timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 15_000, 1), 25_000);
    this.now = opts.now ?? (() => new Date());
  }

  private headers(withBody: boolean): Record<string, string> {
    const h: Record<string, string> = {
      authorization: `Bearer ${this.opts.apiKey}`,
      'x-runway-version': RUNWAY_API_VERSION,
    };
    if (withBody) h['content-type'] = 'application/json';
    return h;
  }

  submitTextToImage(input: TextToImageInput): Promise<RunwaySubmitted | RunwayFailure> {
    const b = buildTextToImageBody(input);
    return b.ok ? this.submit('/v1/text_to_image', input.requestKey, b.body) : Promise.resolve(b);
  }

  submitImageToVideo(input: ImageToVideoInput): Promise<RunwaySubmitted | RunwayFailure> {
    const b = buildImageToVideoBody(input);
    return b.ok ? this.submit('/v1/image_to_video', input.requestKey, b.body) : Promise.resolve(b);
  }

  private async submit(path: string, requestKey: string, body: Record<string, unknown>): Promise<RunwaySubmitted | RunwayFailure> {
    if (typeof requestKey !== 'string' || !REQUEST_KEY_RE.test(requestKey)) return invalid('요청 키 형식이 올바르지 않습니다');
    const { ledger } = this.opts;
    if (!ledger.acquire(requestKey)) {
      const prev = ledger.get(requestKey);
      const locked = prev?.state === 'uncertain';
      return {
        ok: false,
        code: locked ? 'SUBMIT_UNCERTAIN_LOCKED' : 'DUPLICATE_SUBMIT',
        billing: 'not_sent',
        message: locked
          ? '이전 제출 결과가 불명입니다. 관리자 확인 전 같은 요청을 다시 보내지 않습니다'
          : `이미 제출된 요청입니다${prev?.taskId ? ` (task ${prev.taskId})` : ''}`,
        httpStatus: null,
      };
    }
    const r = await send(this.opts.fetchFn, `${RUNWAY_API_BASE}${path}`, { method: 'POST', headers: this.headers(true), body: JSON.stringify(body) }, this.timeoutMs);
    if ('ok' in r) {
      ledger.set(requestKey, 'uncertain');
      return r;
    }
    const id = (r.body as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !TASK_ID_RE.test(id)) {
      ledger.set(requestKey, 'uncertain');
      return { ok: false, code: 'BAD_RESPONSE', billing: 'uncertain', message: '응답에 올바른 task id 가 없습니다', httpStatus: r.status };
    }
    ledger.set(requestKey, 'accepted', id);
    return { ok: true, taskId: id, billing: 'accepted' };
  }

  /** 상태 1회 조회(대기 없음). 호출 측이 간격을 두고 다시 부른다 */
  async getTask(taskId: string): Promise<RunwayTaskStatus | RunwayFailure> {
    if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) return invalid('task id 형식이 올바르지 않습니다');
    const r = await send(this.opts.fetchFn, `${RUNWAY_API_BASE}/v1/tasks/${taskId}`, { method: 'GET', headers: this.headers(false) }, this.timeoutMs);
    if ('ok' in r) return r;
    return parseTask(taskId, r.body, this.now());
  }
}

export function parseTask(taskId: string, body: unknown, now: Date): RunwayTaskStatus {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const raw = typeof b.status === 'string' ? b.status : '';
  const base: RunwayTaskStatus = { ok: true, taskId, state: 'unknown', rawStatus: raw || '(없음)', outputs: [], failure: null, failureCode: null, storeBy: null };
  if (typeof b.id === 'string' && b.id !== taskId) return base; // 다른 작업 응답 → 불명
  switch (raw) {
    case 'PENDING':
    case 'THROTTLED':
    case 'RUNNING':
      return { ...base, state: 'in_progress' };
    case 'SUCCEEDED': {
      const outs = Array.isArray(b.output) ? b.output : [];
      const urls = outs.filter(isHttpsUrl);
      // 출력이 없거나 형식이 다르면 성공으로 단정하지 않는다
      if (urls.length === 0 || urls.length !== outs.length) return base;
      return { ...base, state: 'succeeded', outputs: urls, storeBy: new Date(now.getTime() + STORE_WINDOW_MS).toISOString() };
    }
    case 'FAILED':
      return {
        ...base,
        state: 'failed',
        failure: typeof b.failure === 'string' ? b.failure.slice(0, 300) : null,
        failureCode: typeof b.failureCode === 'string' ? b.failureCode.slice(0, 100) : null,
      };
    case 'CANCELLED':
      return { ...base, state: 'cancelled' };
    default:
      return base;
  }
}

/**
 * 운영 경로. 연결·비용 가드 승인 전에는 키를 읽거나 네트워크를 쓰기 전에 거부한다.
 * 승인 후에도 이 함수만 열고, 키는 process.env[RUNWAY_KEY_ENV] 에서만 읽는다(DB·요청 값 사용 금지).
 */
export function createLiveRunwayAdapter(): RunwayFailure {
  // RUNWAY_LIVE_ENABLED 가 false 인 동안 항상 차단. 키 읽기·네트워크 없음
  return {
    ok: false,
    code: 'RUNWAY_LIVE_BLOCKED',
    billing: 'not_sent',
    message: `Runway 실제 호출은 연결·비용 가드 승인 전까지 차단됩니다 (미연동, live=${String(RUNWAY_LIVE_ENABLED)})`,
    httpStatus: null,
  };
}
