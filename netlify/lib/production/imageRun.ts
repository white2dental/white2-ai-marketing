/**
 * AI 이미지 1건: 시작 요청(관리자) → 예산 예약 → 공급사 요청 1회 → 작업 번호 등록 → 같은 번호로 확인 → 비용 확정
 * → 원본 PNG 검증·보관 → 게시용 JPEG 저장 → 발행 꾸러미(편집 중) 연결.
 * 새 요청은 svc_imgrun_take 가 한 번 허락할 때만 보낸다. 끊긴 뒤의 재실행은 등록된 작업 번호를 확인할 뿐 다시 요청하지 않는다.
 * 예약·제출·확인·수신은 기존 ImageExecutor·ImageChecker·fetchResult 를 그대로 쓴다. RUNWAY_LIVE_ENABLED=false 인 동안 시작되지 않는다(미연동).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';
import { signTrigger, TRIGGER_MAX_AGE_MS, TRIGGER_SEND_TIMEOUT_MS, validSecret } from '../worker/scheduler.ts';
import { bearer, json, verifyAdmin } from '../worker/server.ts';
import { readMedia } from '../publishing/mediaInfo.ts';
import type { StoreDeps } from '../publishing/mediaStore.ts';
import { ImageChecker } from './imageCheck.ts';
import { ImageExecutor, type ImageJob } from './imageExecutor.ts';
import { cents } from './imagePriceProof.ts';
import { pngToJpeg } from './pngToJpeg.ts';
import type { RunwayAdapter } from './runway.ts';
import { RUNWAY_LIVE_ENABLED } from './runway-gate.ts';
import { fetchResult } from './runwayResult.ts';

export const IMAGE_RUN_PATH = '/api/image-run-work';
export const IMAGE_RUN_SIGNATURE_HEADER = 'x-w2-image-run-signature';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sign = (secret: string, body: string) => signTrigger(secret, `image-run:${body}`);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** 한 번 실행에서 확인하는 간격과 횟수(약 10분). 그 뒤에는 "이어서 확인"으로 계속한다 */
const POLL_MS = 10_000, POLLS = 60;
/** 결과 주소가 만료됐거나 파일 자체를 쓸 수 없는 경우. 그 밖의 실패(네트워크·저장소)는 이어서 다시 받을 수 있다 */
const FINAL = /^(RESULT_HTTP_4\d\d|MIME_NOT_ALLOWED|TOO_LARGE|IMAGE_INVALID|SIZE_MISMATCH|FORMAT_UNSUPPORTED)$/;

export interface RunDeps {
  rpc: Rpc;
  store: StoreDeps;
  provider: Pick<RunwayAdapter, 'submitImage' | 'getTask'>;
  pause: (ms: number) => Promise<void>;
  fetchImage?: (url: string) => ReturnType<typeof fetchResult>;
}
type State = { status: 'wait' } | { status: 'done' | 'failed'; note: string | null }
  | { status: 'running'; ratio: string; content_id: string; post_id: string; file_id: string; reservation_id: string; request_key: string; task_id: string; max_krw: unknown };

/** 덮어쓰지 않고 저장한다. 이미 있으면(이전 시도) 내려받아 같은 파일인지 본다. 항상 저장된 바이트의 해시로 확인한다 */
async function put(d: StoreDeps, bucket: string, path: string, bytes: Uint8Array, mime: string): Promise<boolean> {
  const headers: Record<string, string> = { apikey: d.serviceKey, ...(d.serviceKey.startsWith('eyJ') ? { authorization: `Bearer ${d.serviceKey}` } : {}) };
  const base = `${d.supabaseUrl}/storage/v1/object`;
  await d.fetchFn(`${base}/${bucket}/${path}`, { method: 'POST', headers: { ...headers, 'content-type': mime, 'x-upsert': 'false' }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(30_000) }).catch(() => null);
  const back = await d.fetchFn(`${base}/authenticated/${bucket}/${path}`, { headers, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  return !!back?.ok && sha(new Uint8Array(await back.arrayBuffer())) === sha(bytes);
}

/** 등록된 작업을 끝까지 확인한다. 공급사에는 조회만 한다 */
export async function collect(id: string, d: RunDeps): Promise<string> {
  const call = <T>(fn: string, args: Record<string, unknown>) => d.rpc.call<T>(fn, args, { timeoutMs: 10_000 });
  const note = async (code: string, failed = false) => (await call('svc_imgrun_note', { p_id: id, p_code: code, p_failed: failed }), `${failed ? 'failed' : 'waiting'} ${code}`);
  const s = await call<State | null>('svc_imgrun_job', { p_id: id });
  if (!s) return 'not_found';
  if (s.status !== 'running') return s.status === 'wait' ? 'waiting' : `${s.status} ${s.note ?? ''}`.trim();
  const job: ImageJob = { reservationId: s.reservation_id, requestKey: s.request_key, contentId: s.content_id, taskId: s.task_id, ratio: s.ratio, maxCents: cents(s.max_krw) ?? 0 };
  const checker = new ImageChecker({ rpc: d.rpc, provider: d.provider });
  for (let n = 0; ; n++) {
    const c = await checker.check(job);
    let url = c.ok ? c.outputs[0] : null;
    if (!c.ok && c.code === 'ALREADY_COMMITTED') {
      // 비용은 이미 확정됐고 파일만 남았다
      const t = await d.provider.getTask(job.taskId).catch(() => null);
      url = t?.ok && t.taskId === job.taskId && t.state === 'succeeded' && t.outputs.length === 1 ? t.outputs[0] : null;
    }
    if (url) {
      const r = await receive(id, s.ratio, s.post_id, s.file_id, url, d);
      return r === null ? 'done' : note(r, FINAL.test(r));
    }
    if (!c.ok && ['PROVIDER_FAILED', 'PROVIDER_CANCELLED', 'OUTPUT_COUNT_MISMATCH', 'OUTPUT_INVALID'].includes(c.code)) return note(c.code, true);
    const again = !c.ok && ['pending', 'unknown', 'duplicate', 'settle_unknown'].includes(c.status);
    if (!again || n + 1 >= POLLS) return note(c.ok ? 'OUTPUT_INVALID' : c.code);
    await d.pause(POLL_MS);
  }
}

/** 결과 파일을 받아 저장하고 꾸러미에 잇는다. 성공하면 null, 아니면 이유 */
async function receive(id: string, ratio: string, postId: string, fileId: string, url: string, d: RunDeps): Promise<string | null> {
  const got = await (d.fetchImage ?? fetchResult)(url);
  if (!got.ok) return got.code;
  if (`${got.width}:${got.height}` !== ratio) return 'SIZE_MISMATCH';
  const jpg = pngToJpeg(got.bytes);
  const info = jpg && readMedia(jpg, 'image/jpeg');
  if (!jpg || !info || 'error' in info || `${info.width}:${info.height}` !== ratio) return 'FORMAT_UNSUPPORTED';
  if (!await put(d.store, 'generated-media', `${id}.png`, got.bytes, 'image/png')) return 'STORE_FAILED';
  if (!await put(d.store, 'publish-media', `${postId}/${fileId}.jpg`, jpg, 'image/jpeg')) return 'STORE_FAILED';
  try {
    await d.rpc.call('svc_imgrun_done', { p_id: id, p_source: { sha256: got.sha256, size: got.bytes.length }, p_media: { sha256: sha(jpg), size: jpg.length, width: info.width, height: info.height } }, { timeoutMs: 10_000 });
    return null;
  } catch {
    return 'LINK_FAILED';
  }
}

export async function runImage(id: string, d: RunDeps): Promise<string> {
  if (!RUNWAY_LIVE_ENABLED) return 'blocked RUNWAY_LIVE_BLOCKED';
  const t = await d.rpc.call<{ content_id: string; request_key: string; prompt: string; ratio: string } | null>('svc_imgrun_take', { p_id: id }, { timeoutMs: 10_000 });
  if (t) {
    const r = await new ImageExecutor({ rpc: d.rpc, provider: d.provider, dispatchFn: 'svc_imgrun_dispatch' }).start(t.content_id, { requestKey: t.request_key, promptText: t.prompt, ratio: t.ratio });
    if (!r.ok) {
      // 보냈는지 모르면 원장을 먼저 본다: 번호가 등록돼 있으면 이어서 확인하고, 없으면 끝낸다(다시 요청하지 않음)
      const s = r.sent || r.status === 'rpc_error' || r.status === 'settle_unknown' ? await d.rpc.call<State | null>('svc_imgrun_job', { p_id: id }, { timeoutMs: 10_000 }) : null;
      if (s?.status !== 'running') {
        await d.rpc.call('svc_imgrun_note', { p_id: id, p_code: r.code, p_failed: true }, { timeoutMs: 10_000 });
        return `failed ${r.code}`;
      }
    }
  }
  return collect(id, d);
}

export interface StartRunDeps { rpc: Rpc | null; secret: string | null; fetchFn: typeof fetch; now: () => number; deployContext: string | null; keySet: boolean }

/** 본문 { content_id, prompt, ratio, no_patient: true, brief_version } 은 새로 시작, { run_id } 는 이어서 확인 */
export async function startImageRun(req: Request, d: StartRunDeps): Promise<Response> {
  const token = bearer(req);
  if (!token) return json(401, { error: 'unauthorized' });
  const b = (await req.json().catch(() => null)) as { content_id?: unknown; prompt?: unknown; ratio?: unknown; no_patient?: unknown; brief_version?: unknown; run_id?: unknown } | null;
  const resume = typeof b?.run_id === 'string' && UUID.test(b.run_id) ? b.run_id : null;
  if (!resume && (typeof b?.content_id !== 'string' || !UUID.test(b.content_id) || typeof b.prompt !== 'string' || typeof b.ratio !== 'string' || typeof b.brief_version !== 'string')) return json(400, { error: 'INVALID_INPUT' });
  // 글이 외부로 나가기 전에 관리자가 환자 정보 없음을 명시해야 한다. DB 가 같은 조건을 다시 본다
  if (!resume && b?.no_patient !== true) return json(400, { error: 'PATIENT_CHECK_REQUIRED' });
  const user = await verifyAdmin(token, d.fetchFn);
  if (user === 'unreachable') return json(502, { error: 'AUTH_UNREACHABLE' });
  if (!user) return json(401, { error: 'unauthorized' });
  if (user.role !== 'admin' && user.role !== 'owner') return json(403, { error: 'forbidden' });
  if (d.deployContext !== 'production') return json(409, { error: 'NOT_PRODUCTION' });
  if (!RUNWAY_LIVE_ENABLED || !d.rpc || !validSecret(d.secret) || !d.keySet) return json(503, { error: 'NOT_CONNECTED' });
  let id = resume;
  if (!id) {
    const r = await d.rpc.call<{ id?: string; error?: string }>('svc_imgrun_begin', { p_content: b!.content_id, p_user: user.userId, p_prompt: b!.prompt, p_ratio: b!.ratio, p_no_patient: true, p_brief_version: b!.brief_version }, { timeoutMs: 8000 }).catch(() => null);
    if (!r?.id) return json(r?.error ? 409 : 502, { error: r?.error ?? 'BEGIN_FAILED' });
    id = r.id;
  }
  const body = JSON.stringify({ id, ts: d.now() });
  const started = await d.fetchFn(new URL(IMAGE_RUN_PATH, req.url).toString(), {
    method: 'POST', headers: { 'content-type': 'application/json', [IMAGE_RUN_SIGNATURE_HEADER]: sign(d.secret, body) }, body, redirect: 'manual', signal: AbortSignal.timeout(TRIGGER_SEND_TIMEOUT_MS),
  }).then((x) => x.status === 202, () => false);
  // 시작 신호가 실패해도 실행 기록은 남아 있어 같은 id 로 이어서 할 수 있다(제출은 여전히 한 번)
  return started ? json(202, { ok: true, id }) : json(502, { error: 'START_FAILED', id });
}

export async function handleImageRun(req: Request, d: { deps: RunDeps | null; secret: string | null; now: number }): Promise<string> {
  if (!d.deps || !validSecret(d.secret)) return 'NOT_CONFIGURED';
  const body = (await req.text()).slice(0, 1024);
  const given = Buffer.from(req.headers.get(IMAGE_RUN_SIGNATURE_HEADER) ?? ''), expected = Buffer.from(sign(d.secret, body));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'BAD_SIGNATURE';
  const p = JSON.parse(body) as { id: string; ts: number };
  if (Math.abs(d.now - p.ts) > TRIGGER_MAX_AGE_MS) return 'STALE';
  return runImage(p.id, d.deps);
}
