/**
 * TikTok Sandbox 초안 영상 전송 코어 — 서버 전용, 미연동. 계약: docs/TIKTOK.md "2단계"
 *
 * 초안 생성(POST) 1회 → publish_id 저장 → 파일 PUT 1회. 초안 도착 여부는 publish_id 로 따로 조회한다.
 * - 어떤 Netlify 함수도 이 파일을 부르지 않는다. fetch 에 기본값이 없어 실수로도 실제 호출이 나가지 않는다.
 * - FILE_UPLOAD 초안만 있다. Direct Post·PULL_FROM_URL·자동 공개는 없고, 최종 게시는 사용자가 TikTok 앱에서 한다.
 * - 생성·전송은 재시도하지 않는다. 토큰·업로드 주소·공급사 원문·예외 내용은 결과와 로그에 남기지 않는다.
 */
const API = 'https://open.tiktokapis.com/v2/post/publish';
const UPLOAD_PREFIX = 'https://open-upload.tiktokapis.com/video/?';
const SCOPES = ['user.info.basic', 'video.upload'];
export const MIN_VIDEO_BYTES = 1_000_000;
export const MAX_VIDEO_BYTES = 10_000_000;
const API_TIMEOUT_MS = 10_000;
const PUT_TIMEOUT_MS = 60_000;

/** 호출자(이후 작업)가 서버에서 확인해 넘기는 값. 브라우저가 보낸 값을 넣으면 안 된다. 1단계 user.info.basic 토큰은 쓸 수 없다. */
export interface DraftGrant {
  accessToken: string;
  /** 토큰 응답의 scope 원문(쉼표 구분). video.upload 가 있어야 하고 위 두 권한 밖의 것은 거부 */
  scope: string;
  /** 바로 이 토큰으로 조회한 open_id 와, owner 가 확정한 open_id */
  verifiedOpenId: string;
  approvedOpenId: string;
}
/** patientFree: 환자가 나오지 않는 영상임을 사람이 확인했다는 표시. 코드는 영상 내용을 판별하지 못한다 */
export interface DraftVideo { bytes: Uint8Array<ArrayBuffer>; patientFree: boolean }
export interface DraftDeps {
  fetchFn: typeof fetch;
  /** 파일을 보내기 전에 publish_id 를 저장한다. 실패하면 예외를 던져야 한다. 구현은 아직 없다 */
  savePublishId(publishId: string): Promise<void>;
}
export type DraftResult =
  /** 요청 없음 / TikTok 이 생성을 거부함 */
  | { status: 'blocked' | 'rejected'; code: string }
  /** 생성은 됐지만 파일은 보내지 않음 */
  | { status: 'not_sent'; code: string; publish_id: string }
  /** 성공 아님. 다시 보내지 않는다. publish_id 가 있으면 상태 조회, 없으면 사람이 확인한다 */
  | { status: 'uncertain'; code: string; publish_id: string | null }
  /** 파일 전송만 끝남. 초안 도착이 아니다 */
  | { status: 'file_sent'; code: 'CHECK_STATUS'; publish_id: string };
export type DraftStatus =
  | { status: 'processing' | 'in_inbox' | 'published_by_user' }
  | { status: 'failed'; code: string }
  /** 조회 실패 또는 모르는 상태. 전송 실패라는 뜻이 아니다 */
  | { status: 'unknown'; code: string };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const isPublishId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.~-]{1,64}$/.test(v);

function grantProblem(g: DraftGrant): string | null {
  if (!/^[\x21-\x7e]+$/.test(g.accessToken)) return 'TOKEN_MISSING';
  const scopes = g.scope.split(',').map((s) => s.trim());
  if (!scopes.includes('video.upload')) return 'SCOPE_MISSING';
  if (scopes.some((s) => !SCOPES.includes(s))) return 'SCOPE_EXCESS';
  return g.approvedOpenId && g.verifiedOpenId === g.approvedOpenId ? null : 'ACCOUNT_NOT_VERIFIED';
}

interface Box { type: string; start: number; end: number }
const VIDEO_CODECS = ['avc1', 'avc3', 'hvc1', 'hev1', 'vp08', 'vp09'];

/** [from, to) 를 빈틈없이 채우는 MP4 상자 목록. 크기가 맞지 않으면 예외 */
function readBoxes(v: DataView, from: number, to: number): Box[] {
  const list: Box[] = [];
  for (let at = from; at < to;) {
    const size32 = v.getUint32(at);
    const size = size32 === 1 ? Number(v.getBigUint64(at + 8)) : size32 === 0 ? to - at : size32;
    const start = at + (size32 === 1 ? 16 : 8);
    if (at + size < start || at + size > to) throw new RangeError('box');
    list.push({ type: fourcc(v, at + 4), start, end: at + size });
    at += size;
  }
  return list;
}
const fourcc = (v: DataView, at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => v.getUint8(at + i)));

/**
 * 전송 전 구조 검사: ftyp·moov·mdat 가 있고, 영상 트랙의 표본이 mdat 안의 실제 데이터를 가리켜야 한다.
 * 디코딩은 하지 않으므로 재생 가능 여부·길이·해상도는 보장하지 않는다. 조각 MP4(moof)와 MOV 는 받지 않는다.
 */
function mp4Problem(bytes: Uint8Array): string | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = readBoxes(v, 0, v.byteLength);
  const moov = top.filter((b) => b.type === 'moov');
  if (top[0]?.type !== 'ftyp' || fourcc(v, top[0].start) === 'qt  ' || moov.length !== 1) return 'NOT_MP4';
  const mdats = top.filter((b) => b.type === 'mdat');

  const hasVideo = (trak: Box): boolean => {
    /** 경로의 상자를 1개씩 따라간다. 없으면 예외 */
    const find = (parent: Box, ...path: string[]): Box => path.reduce((p, type) => {
      const hit = readBoxes(v, p.start, p.end).find((b) => b.type === type);
      if (!hit) throw new RangeError(type);
      return hit;
    }, parent);
    const mdia = find(trak, 'mdia');
    if (fourcc(v, find(mdia, 'hdlr').start + 8) !== 'vide') return false;
    const stbl = find(mdia, 'minf', 'stbl');
    const inside = readBoxes(v, stbl.start, stbl.end);
    /** 표 상자의 n번째 32비트 값. 상자 밖을 읽으면 예외 */
    const u32 = (box: Box, n: number) => {
      if (box.start + n * 4 + 4 > box.end) throw new RangeError(box.type);
      return v.getUint32(box.start + n * 4);
    };

    const stsd = find(stbl, 'stsd');
    if (u32(stsd, 1) < 1 || !VIDEO_CODECS.includes(readBoxes(v, stsd.start + 8, stsd.end)[0]?.type ?? '')) return false;

    const stsz = find(stbl, 'stsz');
    const [fixed, samples] = [u32(stsz, 1), u32(stsz, 2)];
    if (samples < 1) return false;
    const first = fixed || u32(stsz, 3);
    let total = fixed * samples;
    if (!fixed) for (let i = 0; i < samples; i++) total += u32(stsz, 3 + i);
    if (first < 1 || total > mdats.reduce((sum, m) => sum + m.end - m.start, 0)) return false;

    const table = inside.find((b) => b.type === 'stco' || b.type === 'co64');
    const chunks = table ? u32(table, 1) : 0;
    if (!table || chunks < 1) return false;
    const wide = table.type === 'co64';
    const offset = (i: number) => (wide ? u32(table, 2 + i * 2) * 2 ** 32 + u32(table, 3 + i * 2) : u32(table, 2 + i));
    const inMdat = (from: number, size: number) => mdats.some((m) => from >= m.start && from + size <= m.end);
    for (let i = 0; i < chunks; i++) if (!inMdat(offset(i), 1)) return false;
    return inMdat(offset(0), first) && bytes.subarray(offset(0), offset(0) + first).some((b) => b !== 0);
  };
  return readBoxes(v, moov[0].start, moov[0].end).filter((b) => b.type === 'trak').some(hasVideo) ? null : 'NO_VIDEO_TRACK';
}

function videoProblem({ bytes, patientFree }: DraftVideo): string | null {
  if (patientFree !== true) return 'PATIENT_CHECK_MISSING';
  if (bytes.length < MIN_VIDEO_BYTES || bytes.length > MAX_VIDEO_BYTES) return 'VIDEO_SIZE';
  try {
    return mp4Problem(bytes);
  } catch {
    return 'NOT_MP4'; // 상자 크기가 어긋나거나 파일이 잘림
  }
}

/** 공식 호스트·경로와 글자까지 같고 정규화해도 바뀌지 않는 주소만 허용. 다르면 파일을 보내지 않는다 */
export function isUploadUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 256 || !raw.startsWith(UPLOAD_PREFIX) || raw.includes('#')) return false;
  const url = URL.canParse(raw) ? new URL(raw) : null;
  return url?.href === raw && ['upload_id', 'upload_token'].every((k) => url.searchParams.getAll(k).length === 1 && !!url.searchParams.get(k));
}

/** 공급사 오류 코드 → 정해진 코드. 표에 없는 값은 옮기지 않는다 */
const ERRORS = new Map([
  ['scope_not_authorized', 'SCOPE_NOT_AUTHORIZED'], ['access_token_invalid', 'TOKEN_INVALID'], ['rate_limit_exceeded', 'RATE_LIMITED'],
  ['spam_risk_too_many_pending_share', 'TOO_MANY_PENDING_DRAFTS'], ['invalid_param', 'INVALID_PARAMS'], ['invalid_params', 'INVALID_PARAMS'],
  ['invalid_publish_id', 'PUBLISH_ID_INVALID'], ['token_not_authorized_for_specified_publish_id', 'PUBLISH_ID_OTHER_ACCOUNT'],
]);

async function post(fetchFn: typeof fetch, path: string, token: string, body: unknown) {
  const res = await fetchFn(`${API}${path}`, {
    // manual: 따라가지 않으면서 리디렉션 응답을 연결 오류와 구분한다
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(API_TIMEOUT_MS),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body),
  });
  const json = obj(await res.json().catch(() => null));
  const code = obj(json.error).code;
  return { http: res.status, ok: res.status === 200 && code === 'ok', data: obj(json.data), known: ERRORS.get(String(code)) };
}

export async function sendDraft(grant: DraftGrant, video: DraftVideo, { fetchFn, savePublishId }: DraftDeps): Promise<DraftResult> {
  const blocked = grantProblem(grant) ?? videoProblem(video);
  if (blocked) return { status: 'blocked', code: blocked };
  const size = video.bytes.length;

  let init: Awaited<ReturnType<typeof post>>;
  try {
    init = await post(fetchFn, '/inbox/video/init/', grant.accessToken,
      { source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: size, total_chunk_count: 1 } });
  } catch {
    return { status: 'uncertain', code: 'INIT_NO_RESPONSE', publish_id: null };
  }
  if (!init.ok) {
    // 3xx 는 본문에 알려진 오류 코드가 있어도 처리 여부를 알 수 없다
    if (init.http >= 300 && init.http < 400) return { status: 'uncertain', code: 'INIT_REDIRECTED', publish_id: null };
    // 5xx·408 은 처리됐을 수 있으므로 오류 코드가 있어도 거부로 단정하지 않는다
    if (init.http < 500 && init.http !== 408 && (init.known || init.http >= 400)) return { status: 'rejected', code: init.known ?? 'INIT_REJECTED' };
    return { status: 'uncertain', code: 'INIT_UNCLEAR', publish_id: null };
  }
  const { publish_id, upload_url } = init.data;
  if (!isPublishId(publish_id)) return { status: 'uncertain', code: 'PUBLISH_ID_MALFORMED', publish_id: null };
  if (!isUploadUrl(upload_url)) return { status: 'not_sent', code: 'UPLOAD_URL_REJECTED', publish_id };
  try {
    await savePublishId(publish_id);
  } catch {
    return { status: 'not_sent', code: 'PUBLISH_ID_NOT_SAVED', publish_id };
  }

  // 여기부터는 초안이 만들어졌을 수 있다. 201 이 아니면 모두 불확실
  let code = 'UPLOAD_NO_RESPONSE';
  try {
    const res = await fetchFn(upload_url, {
      method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(PUT_TIMEOUT_MS), body: video.bytes,
      // 업로드 주소 자체가 권한이므로 Bearer 토큰은 보내지 않는다
      headers: { 'content-type': 'video/mp4', 'content-length': String(size), 'content-range': `bytes 0-${size - 1}/${size}` },
    });
    if (res.status === 201) return { status: 'file_sent', code: 'CHECK_STATUS', publish_id };
    code = res.status === 206 ? 'UPLOAD_INCOMPLETE' : res.status >= 300 && res.status < 400 ? 'UPLOAD_REDIRECTED' : 'UPLOAD_NOT_CONFIRMED';
  } catch { /* 원문은 버린다 */ }
  return { status: 'uncertain', code, publish_id };
}

const FAIL_REASONS = new Set(['file_format_check_failed', 'duration_check_failed', 'frame_rate_check_failed', 'picture_size_check_failed', 'internal', 'publish_cancelled', 'auth_removed']);

/** 저장된 publish_id 의 상태 조회(읽기 전용이라 다시 불러도 된다). 새 초안을 만들지 않는다 */
export async function fetchDraftStatus(grant: DraftGrant, publishId: string, fetchFn: typeof fetch): Promise<DraftStatus> {
  const problem = grantProblem(grant) ?? (isPublishId(publishId) ? null : 'PUBLISH_ID_MALFORMED');
  if (problem) return { status: 'unknown', code: problem };
  try {
    const r = await post(fetchFn, '/status/fetch/', grant.accessToken, { publish_id: publishId });
    if (!r.ok) return { status: 'unknown', code: r.known ?? 'STATUS_UNAVAILABLE' };
    switch (r.data.status) {
      case 'PROCESSING_UPLOAD': return { status: 'processing' };
      case 'SEND_TO_USER_INBOX': return { status: 'in_inbox' };
      case 'PUBLISH_COMPLETE': return { status: 'published_by_user' };
      case 'FAILED': {
        const reason = String(r.data.fail_reason);
        return { status: 'failed', code: FAIL_REASONS.has(reason) ? reason.toUpperCase() : 'OTHER' };
      }
      default: return { status: 'unknown', code: 'STATUS_UNEXPECTED' };
    }
  } catch {
    return { status: 'unknown', code: 'STATUS_NO_RESPONSE' };
  }
}
