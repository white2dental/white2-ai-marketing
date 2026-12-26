/**
 * YouTube 비공개 영상 업로드 코어 — 서버 전용, 미연동. 계약: docs/YOUTUBE_OAUTH.md 6절
 *
 * 세션 시작(POST) 1회 → 세션 주소 저장 → 전체 파일 PUT 1회 → 응답의 채널·비공개 상태 확인.
 * - 어떤 Netlify 함수도 이 파일을 부르지 않는다. fetch 에 기본값이 없어 실수로도 실제 호출이 나가지 않는다.
 * - 공개·일부 공개·예약(publishAt)·구독자 알림은 선택할 수 없다. 공개 상태를 생략하면 public 이 되므로 항상 private 를 보낸다.
 * - PUT 을 시작한 뒤의 실패는 모두 uncertain 이다. 재시도·새 세션 생성은 하지 않는다.
 * - 토큰·세션 주소·Google 응답 원문·예외 내용은 결과와 로그에 남기지 않는다.
 */
import { detectSensitive } from '../devloop/sensitive.ts';
import { OFFICIAL_CHANNEL_ID, SCOPE as READONLY_SCOPE } from './oauth.ts';

export const UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
export const UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/youtube/v3/videos';
export const MAX_VIDEO_BYTES = 32 * 1024 * 1024;
const PART = 'snippet,status';
const INIT_TIMEOUT_MS = 10_000;
const PUT_TIMEOUT_MS = 120_000;

/**
 * 호출자(이후 작업)가 서버에서 확인해 넘기는 값. 브라우저가 보낸 값을 넣으면 안 된다.
 * 업로드 동의는 관리자의 별도 승인이 필요하고, 현재의 읽기 전용 토큰으로는 만들 수 없다.
 */
export interface UploadGrant {
  accessToken: string;
  /** 토큰 응답의 scope 원문. youtube.upload 와 채널 확인용 youtube.readonly 둘뿐이어야 한다 */
  scope: string;
  /** 바로 이 accessToken 으로 channels.list(mine=true)를 불러 확인한 채널 ID */
  verifiedChannelId: string;
}
export interface PrivateVideo { bytes: Uint8Array<ArrayBuffer>; title: string; description: string }
export interface UploadDeps {
  fetchFn: typeof fetch;
  /**
   * 파일을 보내기 전에 세션 주소를 저장한다(불확실할 때 같은 세션을 조회하기 위함). 구현은 아직 없다.
   * 이 주소는 업로드 권한이 있는 비밀이므로 암호화해 서버에만 두고, 실패하면 예외를 던져야 한다.
   */
  saveSession(sessionUrl: string): Promise<void>;
}
export type UploadResult =
  /** 요청 없음(blocked) 또는 파일을 보내지 않음(not_sent) */
  | { status: 'blocked' | 'not_sent'; code: string }
  /** 성공 아님. 다시 업로드하지 말고 저장한 같은 세션의 상태부터 확인한다. video_id 가 있으면 사람이 그 영상도 확인한다 */
  | { status: 'uncertain'; code: string; next: 'CHECK_SAME_SESSION'; video_id: string | null }
  | { status: 'uploaded_private'; code: 'PRIVATE_VERIFIED'; video_id: string };

function blockReason(g: UploadGrant, v: PrivateVideo): string | null {
  if (!/^[\x21-\x7e]+$/.test(g.accessToken)) return 'TOKEN_MISSING';
  if (g.scope.split(' ').sort().join(' ') !== [READONLY_SCOPE, UPLOAD_SCOPE].sort().join(' ')) return 'SCOPE_MISMATCH';
  if (g.verifiedChannelId !== OFFICIAL_CHANNEL_ID) return 'CHANNEL_NOT_VERIFIED';
  if (v.bytes.length > MAX_VIDEO_BYTES) return 'VIDEO_TOO_LARGE';
  if (v.bytes.length < 12 || String.fromCharCode(...v.bytes.subarray(4, 8)) !== 'ftyp') return 'NOT_MP4';
  if (!v.title.trim() || [...v.title].length > 100 || /[<>]/.test(v.title)) return 'TITLE_INVALID';
  if (Buffer.byteLength(v.description) > 5000 || /[<>]/.test(v.description)) return 'DESCRIPTION_INVALID';
  return detectSensitive(`${v.title}\n${v.description}`) ? 'SENSITIVE_TEXT' : null;
}

/** 요청한 주소와 글자까지 같은 호스트·경로, 알려진 query 만 허용. 하나라도 다르면 파일도 토큰도 보내지 않는다 */
export function isSessionUrl(raw: string | null): raw is string {
  if (!raw || raw.length > 2048 || !/^[\x21-\x7e]+$/.test(raw) || raw.includes('#') || !raw.startsWith(`${UPLOAD_ENDPOINT}?`)) return false;
  const entries = [...new URLSearchParams(raw.slice(UPLOAD_ENDPOINT.length + 1))];
  const q = new Map(entries);
  if (q.size !== entries.length) return false; // 같은 이름 반복
  for (const [k, value] of entries) {
    const ok = k === 'uploadType' ? value === 'resumable'
      : k === 'upload_id' ? /^[A-Za-z0-9_-]{1,1024}$/.test(value)
        : k === 'part' ? value === PART
          : k === 'notifySubscribers' && value === 'false';
    if (!ok) return false;
  }
  return q.has('uploadType') && q.has('upload_id');
}

function initFailure(status: number): string {
  if (status === 400) return 'REQUEST_REJECTED';
  if (status === 401) return 'TOKEN_INVALID';
  if (status === 403) return 'PERMISSION_OR_QUOTA';
  if (status === 429) return 'RATE_LIMITED';
  return status >= 500 ? 'API_UNAVAILABLE' : 'INIT_UNEXPECTED';
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const uncertain = (code: string, video_id: string | null = null): UploadResult => ({ status: 'uncertain', code, next: 'CHECK_SAME_SESSION', video_id });

function verifyVideo(body: unknown): UploadResult {
  const v = obj(body), snippet = obj(v.snippet), status = obj(v.status);
  const id = typeof v.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v.id) ? v.id : null;
  if (!id || v.error) return uncertain('BAD_RESPONSE', id);
  if (snippet.channelId !== OFFICIAL_CHANNEL_ID) return uncertain('CHANNEL_MISMATCH', id);
  if (status.privacyStatus !== 'private' || status.publishAt) return uncertain('NOT_PRIVATE', id);
  if (['failed', 'rejected', 'deleted'].includes(String(status.uploadStatus))) return uncertain('UPLOAD_NOT_ACCEPTED', id);
  return { status: 'uploaded_private', code: 'PRIVATE_VERIFIED', video_id: id };
}

export async function uploadPrivateVideo(grant: UploadGrant, video: PrivateVideo, { fetchFn, saveSession }: UploadDeps): Promise<UploadResult> {
  const blocked = blockReason(grant, video);
  if (blocked) return { status: 'blocked', code: blocked };
  const authorization = `Bearer ${grant.accessToken}`;
  const notSent = (code: string): UploadResult => ({ status: 'not_sent', code });

  let session: string | null;
  try {
    const query = new URLSearchParams({ uploadType: 'resumable', part: PART, notifySubscribers: 'false' });
    const res = await fetchFn(`${UPLOAD_ENDPOINT}?${query}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(INIT_TIMEOUT_MS),
      headers: {
        authorization, 'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(video.bytes.length),
      },
      body: JSON.stringify({ snippet: { title: video.title, description: video.description }, status: { privacyStatus: 'private' } }),
    });
    if (res.status !== 200) return notSent(initFailure(res.status));
    session = res.headers.get('location');
  } catch {
    return notSent('INIT_NO_RESPONSE'); // 세션이 생겼더라도 파일을 보내지 않았으므로 영상은 없다
  }
  if (!isSessionUrl(session)) return notSent('SESSION_URL_REJECTED');
  try {
    await saveSession(session);
  } catch {
    return notSent('SESSION_NOT_SAVED');
  }

  // 여기부터는 영상이 만들어졌을 수 있다
  try {
    const res = await fetchFn(session, {
      // manual: 따라가지 않으면서 308(미완료)을 연결 오류와 구분한다. 'error' 면 308 도 예외가 된다
      method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
      headers: { authorization, 'content-type': 'video/mp4' },
      body: video.bytes,
    });
    if (res.status === 308) return uncertain('UPLOAD_INCOMPLETE');
    if (res.status !== 200 && res.status !== 201) return uncertain('UPLOAD_REJECTED_OR_UNKNOWN');
    return verifyVideo(await res.json());
  } catch {
    return uncertain('NO_RESPONSE');
  }
}
