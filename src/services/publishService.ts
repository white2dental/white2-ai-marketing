import { rasterize, toPostJpeg } from '../lib/studio/export';
import { renderPage } from '../lib/studio/render';
import { requireSupabase } from '../lib/supabase';
import { DataError, toDataError } from './errors';
import { loadDraft } from './roomService';

/** 업로드 꾸러미: 완성된 이미지·영상과 글. 이미지는 Instagram·Facebook·Threads, 영상은 Instagram·Facebook 릴스로 보낼 수 있다(그 밖은 미연동) */
export const CHANNELS = ['instagram', 'facebook', 'threads', 'youtube', 'tiktok'] as const;
export type PostChannel = (typeof CHANNELS)[number];
export type PostKind = 'image' | 'video';
export interface PostMedia { id: string; path: string; mime: string; size: number; check: 'pending' | 'verified' | 'failed'; error: string | null; width: number | null; height: number | null; duration_ms: number | null }
export interface PostDelivery { id: string; channel: PostChannel; status: 'preparing' | 'sending' | 'published' | 'not_sent' | 'rejected' | 'uncertain'; permalink: string | null; error: string | null; started_at: string; updated_at?: string; tracked?: boolean; public_state?: 'public' | 'not_public' | 'processing' | 'unknown' | null; public_checked_at?: string | null }
export interface PublishPost {
  id: string;
  kind: PostKind;
  title: string;
  body: string;
  status: 'draft' | 'confirmed';
  source_room_id: string | null;
  source_round: number | null;
  confirmed_at: string | null;
  /** 확정할 때 함께 승인한 매체 */
  approved_channels?: PostChannel[] | null;
  /** 확정할 때마다 바뀌는 번호 */
  confirm_id?: string | null;
  updated_at: string;
  issues: { common: string[]; channels: Record<PostChannel, string[]> };
  media: PostMedia[];
  deliveries: PostDelivery[];
}

/** 보내는 기능이 연결된 매체. 영상은 릴스로 올라간다 */
export const SENDABLE: Record<PostKind, readonly PostChannel[]> = { image: ['instagram', 'facebook', 'threads'], video: ['instagram', 'facebook'] };
const BUCKET = 'publish-media';
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await requireSupabase().rpc(fn, args);
  if (!error) return data as T;
  if (error.message.includes('personal data')) throw new DataError('invalid', '휴대폰 번호·주민등록번호 형태는 넣을 수 없습니다. 환자 정보는 적지 마십시오.');
  if (error.message === 'no proof of failure') throw new DataError('invalid', '매체가 실패를 알려 주지 않아 나중에 올라갈 수 있습니다. “매체에서 다시 확인”을 눌러 주세요.');
  if (error.message.includes('already sent')) throw new DataError('invalid', '이미 보냈거나 보내는 중인 매체가 있어 바꿀 수 없습니다.');
  const why = /^not ready: (.+)/.exec(error.message)?.[1];
  if (why) throw new DataError('invalid', why);
  if (/^post is /.test(error.message)) throw new DataError('conflict', '그사이 상태가 바뀌었습니다. 새로고침한 뒤 다시 해 주세요.');
  throw toDataError(error);
}

export const listPosts = () => rpc<PublishPost[]>('publish_list');
export const savePost = (id: string, title: string, body: string) => rpc<string>('publish_save', { p_id: id, p_kind: null, p_title: title, p_body: body });
/** channels: 확정과 함께 올리기를 승인한 매체. seenAt: 화면에서 본 내용의 시각(그사이 바뀌었으면 거부). 이번 확정의 번호를 돌려준다 */
export const confirmPost = (id: string, noPatient: boolean, channels: PostChannel[] = [], seenAt?: string) =>
  rpc<string>('publish_confirm', { p_post_id: id, p_no_patient: noPatient, ...(channels.length ? { p_channels: channels, p_seen_at: seenAt } : {}) });
export const closePost = (id: string, to: 'draft' | 'cancelled') => rpc<void>('publish_close', { p_post_id: id, p_to: to });

/** 결과를 모르는 전송을 매체에서 직접 보고 정리한다 */
export const resolveDelivery = (id: string, published: boolean) => rpc<void>('publish_resolve', { p_delivery_id: id, p_published: published });

export interface PublishSwitches { publishing: boolean; review: boolean }
/** 운영 설정의 "발행"과 "품질 검수". 검수를 통과해야 올릴 수 있어 둘 다 필요하다 */
export async function publishSwitches(): Promise<PublishSwitches> {
  const { data, error } = await requireSupabase().from('system_settings').select('value').eq('key', 'automation.switches').limit(1);
  if (error) throw toDataError(error);
  const v = data?.[0]?.value as { publishing?: unknown; quality_review?: unknown } | undefined;
  return { publishing: v?.publishing === true, review: v?.quality_review === true };
}

const SEND_ERROR: Record<string, string> = {
  NOT_REVIEWED: '지금 내용이 실제 파일 검수를 통과하지 않아 올릴 수 없습니다.', REVIEW_OFF: '설정의 "품질 검수"가 꺼져 있어 이어서 올리지 않았습니다.', SWITCH_OFF: '업로드 스위치가 꺼져 있습니다.', NOT_CONFIGURED: '이 매체의 계정 토큰이나 서버 설정이 없습니다.', NOT_PRODUCTION: '운영 사이트에서만 올릴 수 있습니다.',
  CHANGED: '그사이 내용이나 상태가 바뀌었습니다. 새로고침한 뒤 다시 해 주세요.', START_FAILED: '올리기를 시작하지 못했습니다. 올라간 것은 없습니다.', ALREADY_SENT: '이미 올렸거나 올리는 중입니다.',
};
/**
 * 매체 1곳에 올리기 시작한다. confirmId 는 화면에서 본(또는 방금 한) 확정의 번호로, 그사이 다시 확정됐으면 서버가 거부한다.
 * automatic: 확정하면서 이어서 올리는 요청. 사람이 따로 누른 것이 아니므로 공개 직전까지 "품질 검수"도 켜져 있어야 한다.
 * approved: 확정할 때 이미 승인한 매체라 다시 묻지 않은 요청. 결과는 목록의 전송 기록에 남는다
 */
export async function sendPost(postId: string, channel: PostChannel, confirmId: string | null | undefined, approved: boolean, automatic = false): Promise<void> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new DataError('forbidden', '로그인이 필요합니다.');
  const res = await fetch('/api/publish-send', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ post_id: postId, channel, confirm_id: confirmId, approved, automatic }) })
    .catch(() => { throw new DataError('network', '응답을 받지 못했습니다. 이미 시작됐을 수 있으니 아래 상태를 먼저 확인해 주세요.'); });
  if (res.ok) return;
  const b = (await res.json().catch(() => null)) as { error?: string; why?: string } | null;
  throw new DataError('invalid', b?.why ?? SEND_ERROR[b?.error ?? ''] ?? `올리기를 시작하지 못했습니다(${res.status}). 아래 상태를 확인해 주세요.`);
}

/** 공식 계정에서 게시물이 보이는지 다시 읽는다. 결과를 모르던 전송은 올라간 것이 확인되면 정리된다 */
export async function recheckDelivery(id: string): Promise<void> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new DataError('forbidden', '로그인이 필요합니다.');
  const res = await fetch('/api/publish-recheck', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ delivery_id: id }) }).catch(() => null);
  if (!res?.ok) throw new DataError('network', '매체에서 다시 확인하지 못했습니다. 잠시 뒤 다시 눌러 주세요.');
}

/** 남길 파일을 원하는 순서로. 빠진 파일은 저장소에서도 지운다 */
export async function arrangeMedia(id: string, mediaIds: string[]): Promise<void> {
  const gone = await rpc<string[]>('publish_arrange', { p_post_id: id, p_ids: mediaIds });
  if (gone.length) await requireSupabase().storage.from(BUCKET).remove(gone);
}

export async function mediaBlob(path: string): Promise<Blob> {
  const { data, error } = await requireSupabase().storage.from(BUCKET).download(path);
  if (error || !data) throw new DataError('forbidden', '파일을 불러올 수 없습니다.');
  return data;
}

/** 고른 파일들의 종류. 섞였거나 쓸 수 없으면 이유를 던진다 */
export function kindOf(files: Pick<File, 'type' | 'size'>[]): PostKind {
  if (!files.length) throw new DataError('invalid', '이미지나 영상을 골라 주세요.');
  if (files.every((f) => ['image/png', 'image/jpeg', 'image/webp'].includes(f.type))) {
    if (files.length > 10) throw new DataError('invalid', '이미지는 10장까지 넣을 수 있습니다.');
    return 'image';
  }
  if (files.length > 1 || files[0].type !== 'video/mp4') throw new DataError('invalid', '이미지(PNG·JPG·WEBP) 여러 장 또는 MP4 영상 1개만 넣을 수 있습니다.');
  if (files[0].size > MAX_VIDEO_BYTES) throw new DataError('invalid', '영상은 50MB까지 넣을 수 있습니다.');
  return 'video';
}

/** 서버가 실제 파일을 확인한다. 쓸 수 없는 파일이면 목록에 표시되므로 여기서는 연결 실패만 던진다 */
export async function checkMedia(mediaId: string): Promise<void> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new DataError('forbidden', '로그인이 필요합니다.');
  let res: Response;
  try {
    res = await fetch('/api/publish-media-check', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ media_id: mediaId }) });
  } catch {
    throw new DataError('network', '파일 확인 서버에 연결할 수 없습니다. "파일 다시 확인"을 눌러 주세요.');
  }
  if (!res.ok && res.status !== 409) throw new DataError('network', `파일을 확인하지 못했습니다(${res.status}). "파일 다시 확인"을 눌러 주세요.`);
}

export async function addFiles(postId: string, kind: PostKind, files: Blob[]): Promise<void> {
  for (const f of files) {
    const blob = kind === 'image' ? await toPostJpeg(f) : f;
    const path = `${postId}/${crypto.randomUUID()}.${kind === 'image' ? 'jpg' : 'mp4'}`;
    const { error } = await requireSupabase().storage.from(BUCKET).upload(path, blob, { contentType: kind === 'image' ? 'image/jpeg' : 'video/mp4', upsert: false });
    if (error) throw new DataError('forbidden', `파일을 올리지 못했습니다: ${error.message}`);
    await checkMedia(await rpc<string>('publish_add_media', { p_post_id: postId, p_path: path }));
  }
}

export async function createPost(title: string, body: string, files: File[]): Promise<void> {
  const kind = kindOf(files);
  await addFiles(await rpc<string>('publish_save', { p_id: null, p_kind: kind, p_title: title, p_body: body }), kind, files);
}

/**
 * 단톡방에서 확정한 초안을 업로드 준비로 옮긴다. 이미 확정한 내용이라 다시 묻지 않고 확정까지 한다.
 * 도중에 끊겼으면 다시 불러 이어서 마칠 수 있다.
 */
export async function preparePostFromRoom(room: { id: string; round: number }, c: { id: string; content_id: string; title: string }): Promise<void> {
  const { body, post } = await loadDraft(c.id, c.content_id);
  if (!body?.pages.length) throw new DataError('invalid', '초안 이미지가 없습니다.');
  // 단톡방 자동 제작본은 사진 없는 문자 카드다. 사진이 있으면 빠진 채 올라가지 않게 멈춘다
  if (body.brand.logo_asset_id || body.pages.some((p) => p.background?.asset_id || p.photo?.asset_id)) throw new DataError('invalid', '사진이 들어간 초안은 결과 보기에서 내려받아 업로드 준비에 넣어 주세요.');
  const text = [post?.caption, post?.cta, post?.hashtags?.map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ')].filter(Boolean).join('\n\n');
  const id = await rpc<string>('publish_save', { p_id: null, p_kind: 'image', p_title: c.title.slice(0, 100), p_body: text, p_room_id: room.id, p_round: room.round });
  const now = (await listPosts()).find((p) => p.id === id);
  if (now?.status === 'confirmed') return;
  if (now?.media.length) await arrangeMedia(id, []);
  const { width, height } = body.format;
  const none = { url: () => null, isMock: () => false };
  const pages: Blob[] = [];
  for (let i = 0; i < body.pages.length; i++) pages.push(await rasterize(renderPage(body, i, none).svg, width, height, 'image/jpeg'));
  await addFiles(id, 'image', pages);
  await confirmPost(id, true);
}
