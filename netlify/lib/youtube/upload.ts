/**
 * 비공개 시험 업로드 실행 — 서버 전용. 전송 자체는 승인된 코어(private-upload.ts)를 그대로 부른다. 계약: docs/YOUTUBE_UPLOAD.md
 *
 * - 올릴 수 있는 것은 서버에 고정된 합성 MP4 1개뿐이다. 브라우저는 파일·제목·공개 범위를 보낼 수 없다.
 * - 순서: 관리자 세션 → 잠금 → 자산 대조 → 저장 토큰 → 같은 토큰으로 공식 채널 재확인 → 원장 시작(중복 거부) → 코어 → 결과 기록.
 * - 재조회는 저장한 같은 세션(또는 이미 아는 영상 ID)의 상태만 읽는다. 파일을 다시 보내거나 새 세션을 만들지 않는다.
 * - 토큰·세션 주소·Google 응답 원문은 응답과 로그에 남기지 않는다.
 */
import { bearer, json } from '../worker/server.ts';
import { OFFICIAL_CHANNEL_ID, SITE_ORIGIN, TOKEN_AAD, adminSession, checkChannel, client, uploadEnabled } from './oauth.ts';
import { UPLOAD_ENDPOINT, isSessionUrl, uploadPrivateVideo, type UploadGrant } from './private-upload.ts';
import { openSecret, sealSecret } from './secret-box.ts';
import { TEST_ASSET, loadTestAsset } from './test-asset.ts';
import type { Actor, Outcome, RecheckOutcome, UploadStore } from './upload-store.ts';

export interface UploadDeps { store: UploadStore | null; fetchFn?: typeof fetch }

const VIDEOS_URL = 'https://youtube.googleapis.com/youtube/v3/videos';
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
/** 코어의 제한(120초)은 함수 실행 한도보다 길다. 끊기기 전에 결과를 기록할 시간을 남긴다 */
const CALL_TIMEOUT_MS = 15_000;
const sessionAad = (id: string) => `upload-session:${id}`;
const uncertain = (code: string, video_id: string | null = null): RecheckOutcome => ({ status: 'uncertain', code, video_id });
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** GET 상태 / POST { action: 'upload', asset_sha256, confirm: true } / POST { action: 'recheck', upload_id } / POST { action: 'forget' } 저장 토큰 삭제 */
export async function handleUpload(req: Request, { store, fetchFn = fetch }: UploadDeps): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const login = bearer(req);
  if (!login) return json(401, { ok: false, error: 'unauthorized' });
  const actor = await adminSession(login, fetchFn);
  if (actor === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!actor) return json(403, { ok: false, error: 'forbidden' });

  const google = client();
  if (req.method === 'GET') {
    const base = { ok: true, configured: !!google && !!store, enabled: uploadEnabled(), asset: { ...TEST_ASSET, valid: loadTestAsset() !== null } };
    if (!google || !store) return json(200, { ...base, grant: null, grant_stored: false, uploads: [] });
    try {
      const s = await store.status();
      return json(200, { ...base, grant: s.grant, grant_stored: s.grant_stored, uploads: s.uploads });
    } catch {
      return json(502, { ok: false, error: 'UPLOAD_STORE_UNREACHABLE' });
    }
  }

  if (!store) return json(503, { ok: false, error: 'NOT_CONFIGURED' });
  if (new URL(req.url).origin !== SITE_ORIGIN) return json(409, { ok: false, error: 'WRONG_HOST' });
  const body = obj(await req.json().catch(() => null));
  try {
    // 잠겼거나 OAuth 설정을 뺀 뒤에도 토큰은 지울 수 있다. Google 은 부르지 않는다
    if (body.action === 'forget') {
      const r = await store.deleteGrant(actor);
      return r.ok ? json(200, { ok: true }) : json(409, { ok: false, error: r.error });
    }
    if (!google) return json(503, { ok: false, error: 'NOT_CONFIGURED' });
    if (body.action === 'upload' && body.confirm === true && body.asset_sha256 === TEST_ASSET.sha256) {
      if (!uploadEnabled()) return json(503, { ok: false, error: 'UPLOAD_LOCKED' });
      return await upload(actor, store, google.secret, fetchFn);
    }
    if (body.action === 'recheck' && typeof body.upload_id === 'string' && UUID_RE.test(body.upload_id)) {
      return await recheck(actor, store, google.secret, fetchFn, body.upload_id);
    }
  } catch {
    // 저장소 오류. 이미 보낸 뒤라면 원장에 sending 으로 남아 다시 올릴 수 없고 재조회만 된다
    return json(502, { ok: false, error: 'UPLOAD_STORE_UNREACHABLE' });
  }
  return json(400, { ok: false, error: 'INVALID_INPUT' });
}

/** 저장 토큰을 열고, 바로 그 토큰으로 공식 채널을 다시 확인한다 */
async function verifiedGrant(store: UploadStore, secret: string, fetchFn: typeof fetch, minSeconds: number): Promise<UploadGrant | Response> {
  const sealed = await store.grant(minSeconds);
  const opened = sealed ? openSecret(sealed, TOKEN_AAD, secret) : null;
  if (!opened) return json(409, { ok: false, error: 'CONSENT_REQUIRED' });
  const { accessToken, scope } = JSON.parse(opened) as { accessToken: string; scope: string };
  const rejected = await checkChannel(accessToken, fetchFn);
  return rejected ? json(409, { ok: false, error: rejected }) : { accessToken, scope, verifiedChannelId: OFFICIAL_CHANNEL_ID };
}

async function upload(actor: Actor, store: UploadStore, secret: string, fetchFn: typeof fetch): Promise<Response> {
  const bytes = loadTestAsset();
  if (!bytes) return json(500, { ok: false, error: 'ASSET_INVALID' });
  const grant = await verifiedGrant(store, secret, fetchFn, 120);
  if (grant instanceof Response) return grant;

  const started = await store.begin(actor, TEST_ASSET.sha256, TEST_ASSET.bytes);
  if (!started.ok) return json(409, { ok: false, error: started.error });
  const { id } = started;

  let shape: SessionShape | null = null;
  const limited = (async (url: string, init: RequestInit) => {
    const res = await fetchFn(url, { ...init, signal: AbortSignal.any([init.signal!, AbortSignal.timeout(CALL_TIMEOUT_MS)]) });
    if (init.method === 'POST') shape = sessionShape(res.headers.get('location'));
    return res;
  }) as typeof fetch;
  const r = await uploadPrivateVideo(grant, {
    bytes,
    // 결과가 불확실할 때 사람이 Studio 에서 찾을 수 있게 원장 번호를 붙인다
    title: `[비공개 시험] 마케팅센터 업로드 확인 ${id.slice(0, 8)}`,
    description: '화이트이치과 AI 마케팅센터의 업로드 연결 시험용 합성 영상입니다. 실제 콘텐츠가 아닙니다.',
  }, {
    fetchFn: limited,
    saveSession: async (url) => {
      if (!(await store.saveSession(id, sealSecret(url, sessionAad(id), secret)))) throw new Error('session not saved');
    },
  });
  const outcome: Outcome = {
    status: r.status === 'blocked' ? 'not_sent' : r.status, code: r.code, video_id: 'video_id' in r ? r.video_id : null,
  };
  const recorded = await store.finish(id, outcome).catch(() => null);
  return json(200, { ok: true, upload_id: id, ...outcome, ...(recorded && { status: recorded }), recorded: recorded !== null, ...(r.code === 'SESSION_URL_REJECTED' && { session_shape: shape }) });
}

interface SessionShape { host: string; same_path: boolean; params: string[] }
/** 세션 주소가 허용 규칙과 다를 때 원인을 알 수 있도록 호스트와 query "이름"만 남긴다. 값(upload_id 등)은 담지 않는다 */
function sessionShape(raw: string | null): SessionShape | null {
  try {
    const u = new URL(raw ?? '');
    return {
      host: /^[a-z0-9.-]{1,100}$/.test(u.host) ? u.host : 'other', same_path: u.pathname === new URL(UPLOAD_ENDPOINT).pathname,
      params: [...u.searchParams.keys()].slice(0, 20).map((k) => (/^[A-Za-z_]{1,30}$/.test(k) ? k : 'other')),
    };
  } catch {
    return null;
  }
}

async function recheck(actor: Actor, store: UploadStore, secret: string, fetchFn: typeof fetch, id: string): Promise<Response> {
  const target = await store.recheck(actor, id);
  if (!target.ok) return json(409, { ok: false, error: target.error });
  const grant = await verifiedGrant(store, secret, fetchFn, 30);
  if (grant instanceof Response) return grant;

  const authorization = `Bearer ${grant.accessToken}`;
  let outcome: RecheckOutcome;
  if (target.video_id) {
    outcome = await readVideo(target.video_id, authorization, fetchFn);
  } else {
    const url = openSecret(target.session_enc, sessionAad(id), secret);
    outcome = isSessionUrl(url) ? await readSession(url, target.bytes, authorization, fetchFn) : uncertain('SESSION_UNREADABLE');
  }
  const saved = await store.resolve(actor, id, outcome);
  if (!saved.ok) return json(409, { ok: false, error: saved.error });
  return json(200, { ok: true, upload_id: id, status: saved.status, code: saved.code, video_id: saved.video_id, recorded: true });
}

/** 재개 가능한 업로드의 상태 질의: 본문 없는 PUT + Content-Range: bytes 별표/전체. 파일 바이트를 보내지 않는다 */
async function readSession(url: string, total: number, authorization: string, fetchFn: typeof fetch): Promise<RecheckOutcome> {
  try {
    const res = await fetchFn(url, {
      method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      headers: { authorization, 'content-range': `bytes */${total}` },
    });
    // 받은 범위가 모자라도 앞서 보낸 전체 PUT 이 끝내 완료되지 않는다는 근거는 아니다. 계속 불확실로 둔다
    if (res.status === 308) return uncertain('UPLOAD_INCOMPLETE');
    if (res.status === 200 || res.status === 201) return judge(await res.json());
    if (res.status === 404 || res.status === 410) return uncertain('SESSION_GONE');
    return uncertain('CHECK_REJECTED');
  } catch {
    return uncertain('CHECK_NO_RESPONSE');
  }
}

async function readVideo(videoId: string, authorization: string, fetchFn: typeof fetch): Promise<RecheckOutcome> {
  try {
    const res = await fetchFn(`${VIDEOS_URL}?${new URLSearchParams({ part: 'snippet,status', id: videoId })}`, {
      redirect: 'error', signal: AbortSignal.timeout(CALL_TIMEOUT_MS), headers: { authorization },
    });
    if (res.status !== 200) return uncertain('CHECK_REJECTED', videoId);
    const { items } = obj(await res.json());
    if (!Array.isArray(items) || items.length !== 1 || obj(items[0]).id !== videoId) return uncertain('VIDEO_NOT_FOUND', videoId);
    return judge(items[0]);
  } catch {
    return uncertain('CHECK_NO_RESPONSE', videoId);
  }
}

/** 코어의 응답 확인과 같은 기준(코어는 승인본 그대로 두려고 내보내지 않음). tests/youtube-upload.test.ts 가 두 판정을 대조한다 */
function judge(body: unknown): RecheckOutcome {
  const v = obj(body), snippet = obj(v.snippet), status = obj(v.status);
  const id = typeof v.id === 'string' && VIDEO_ID_RE.test(v.id) ? v.id : null;
  if (!id || v.error) return uncertain('BAD_RESPONSE', id);
  if (snippet.channelId !== OFFICIAL_CHANNEL_ID) return uncertain('CHANNEL_MISMATCH', id);
  if (status.privacyStatus !== 'private' || status.publishAt) return uncertain('NOT_PRIVATE', id);
  if (['failed', 'rejected', 'deleted'].includes(String(status.uploadStatus))) return uncertain('UPLOAD_NOT_ACCEPTED', id);
  return { status: 'uploaded_private', code: 'PRIVATE_VERIFIED', video_id: id };
}
