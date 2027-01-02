/** 업로드 파일 저장소(비공개 버킷 publish-media): 서버 확인과 매체용 임시 주소. 설정은 호출자가 넣어 준다 */
import { createHash } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';
import { readMedia } from './mediaInfo.ts';

export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
export type StoreDeps = { fetchFn: typeof fetch; supabaseUrl: string; serviceKey: string };

const BASE = '/storage/v1/object';
const headers = (d: StoreDeps): Record<string, string> => ({ apikey: d.serviceKey, ...(d.serviceKey.startsWith('eyJ') ? { authorization: `Bearer ${d.serviceKey}` } : {}) });

/** 비공개 파일을 내려받는다. 크기가 등록된 값과 다르면 쓰지 않고 이유를 돌려준다 */
export async function loadMedia(d: StoreDeps, path: string, size: number): Promise<{ bytes: Uint8Array; etag: string | null } | string> {
  const res = await d.fetchFn(`${d.supabaseUrl}${BASE}/authenticated/publish-media/${path}`, { headers: headers(d), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return `STORAGE_HTTP_${res.status}`;
  if (Number(res.headers.get('content-length') ?? size) !== size) return 'OBJECT_CHANGED';
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length === size ? { bytes, etag: res.headers.get('etag') } : 'OBJECT_CHANGED';
}

export async function checkMedia(d: StoreDeps & { rpc: Rpc }, mediaId: string, userId: string): Promise<{ ok: boolean; error: string | null }> {
  const t = await d.rpc.call<{ path: string; etag: string; size: number; mime: string }>('svc_publish_media_target', { p_media_id: mediaId, p_user: userId }, { timeoutMs: 8000 });
  if (!(t.size > 0 && t.size <= MAX_MEDIA_BYTES)) return { ok: false, error: 'TOO_LARGE' };
  const got = await loadMedia(d, t.path, t.size);
  if (typeof got === 'string') return { ok: false, error: got };
  const { bytes, etag } = got;
  const info = readMedia(bytes, t.mime);
  const status = await d.rpc.call<string>('svc_publish_media_checked', {
    p_media_id: mediaId, p_user: userId, p_etag: etag, p_size: bytes.length,
    p_info: 'error' in info ? info : { ...info, sha256: createHash('sha256').update(bytes).digest('hex') },
  }, { timeoutMs: 8000 });
  return { ok: status === 'verified', error: 'error' in info ? info.error : null };
}

/**
 * 매체 서버가 파일을 가져갈 임시 주소(기본 1시간). 주소를 아는 사람은 그동안 파일을 볼 수 있으므로
 * 확정된 꾸러미를 보낼 때만 만들고, DB·로그·응답에 남기지 않는다.
 */
export async function mediaUrl(d: StoreDeps, path: string, seconds = 3600): Promise<string> {
  const res = await d.fetchFn(`${d.supabaseUrl}${BASE}/sign/publish-media/${path}`, {
    method: 'POST', headers: { ...headers(d), 'content-type': 'application/json' }, body: JSON.stringify({ expiresIn: seconds }), signal: AbortSignal.timeout(8000),
  });
  const signed = res.ok ? ((await res.json()) as { signedURL?: string }).signedURL : undefined;
  if (!signed?.startsWith('/object/sign/publish-media/')) throw new Error('SIGN_FAILED');
  return `${d.supabaseUrl}/storage/v1${signed}`;
}
