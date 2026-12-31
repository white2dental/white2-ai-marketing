/**
 * 이미지 게시: Instagram·Threads(컨테이너 방식)와 Facebook 페이지. 릴스: Instagram(REELS 컨테이너)과 Facebook(video_reels).
 *   prepare: 계정·게시 권한·남은 한도 확인 → 매체가 이미지를 가져가게 함(아직 공개되지 않음)
 *   publish: 공개 요청 1회. 자동으로 다시 보내지 않는다
 *   check: 공식 계정에서 다시 읽기만 한다
 * 토큰은 Authorization 헤더로만 보내고, 응답 원문·임시 주소는 어디에도 남기지 않는다. 대상은 snsConnections.ts 의 국내 계정뿐이다.
 */
import { Rejected, Unsure, type Adapter, type Channel, type Checked, type CheckTarget, type Post } from './deliver.ts';
import { ApiFailure, checkSnsConnection, failureCode, FB, get, snsToken, TARGET, TH, type Json } from './snsConnections.ts';

export type MetaChannel = Extract<Channel, 'instagram' | 'facebook' | 'threads'>;
export const META_CHANNELS: readonly MetaChannel[] = ['instagram', 'facebook', 'threads'];
const RUPLOAD = `https://rupload.facebook.com/video-upload/${FB.split('/').pop()}`;
export type MetaDeps = { fetchFn: typeof fetch; pause: (ms: number) => Promise<void> };

/** refused: 매체가 분명히 거부해 게시물이 만들어지지 않았다고 볼 수 있음 */
class PostFailure extends Error {
  constructor(readonly code: string, readonly refused: boolean) { super(code); }
}
const KNOWN: Record<number, string> = { 9: 'QUOTA_REACHED', 9004: 'MEDIA_FETCH_FAILED', 9007: 'MEDIA_NOT_READY', 36001: 'MEDIA_REJECTED', 36003: 'MEDIA_REJECTED' };
const REFUSED = (c: number) => c in KNOWN || [4, 10, 17, 32, 100, 190, 613].includes(c) || (c >= 200 && c <= 299);
const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

async function call(d: MetaDeps, url: string, headers: Record<string, string>, params?: Record<string, string>): Promise<Json> {
  let status: number, body: Json | null;
  try {
    const r = await d.fetchFn(url, { method: 'POST', redirect: 'error', headers, ...(params ? { body: new URLSearchParams(params) } : {}), signal: AbortSignal.timeout(60_000) });
    status = r.status;
    body = (await r.json()) as Json | null;
  } catch {
    throw new PostFailure('NO_ANSWER', false);
  }
  const e = body?.error as Json | undefined, code = int(e?.code);
  if (e || status !== 200) {
    // 오류와 함께 다른 값이 오면 만들어졌을 수 있으므로 거부로 보지 않는다
    const refused = status >= 400 && status < 500 && code !== null && REFUSED(code) && Object.keys(body ?? {}).length === 1;
    throw new PostFailure(KNOWN[code ?? 0] ?? failureCode(status, code, int(e?.error_subcode)), refused);
  }
  if (!body) throw new PostFailure('BAD_RESPONSE', false);
  return body;
}
async function send(d: MetaDeps, token: string, url: string, params: Record<string, string>, id: RegExp): Promise<string> {
  const body = await call(d, url, { authorization: `Bearer ${token}` }, params);
  if (typeof body.id !== 'string' || !id.test(body.id)) throw new PostFailure('BAD_RESPONSE', false);
  return body.id;
}

/** 준비 단계의 실패는 모두 "보내지 않음"이다. 이유 코드만 넘긴다 */
const prepared = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw e instanceof PostFailure ? new Rejected(e.code) : e instanceof ApiFailure ? new Rejected(e.reason) : e;
  }
};
async function ready(d: MetaDeps, channel: MetaChannel, post: Post): Promise<{ id: string; token: string }> {
  if (!post.media.length || (post.kind === 'video' && (post.media.length > 1 || channel === 'threads'))) throw new Rejected('UNSUPPORTED');
  const c = await checkSnsConnection(channel, d.fetchFn);
  if (c.status !== 'connected' || !c.account) throw new Rejected(c.code);
  if (channel !== 'facebook' && c.publish_code !== 'PUBLISH_READY') throw new Rejected(c.publish_code ?? 'CHECK_FAILED');
  return { id: c.account.id, token: snsToken(channel) };
}
const NUM = /^\d{1,32}$/;
const link = (d: MetaDeps, token: string, url: string, field: string) =>
  get(d.fetchFn, url, field, token, AbortSignal.timeout(8000)).then((r) => (typeof r[field] === 'string' ? (r[field] as string) : null), () => null);

/** 처리 상태를 다시 읽는 간격. 모두 합쳐 5분 */
const WAITS = [2, 3, 5, 10, 20, 20, 60, 60, 60, 60].map((s) => s * 1000);
const missing = (e: unknown) => e instanceof ApiFailure && e.apiCode === 100;
const UNKNOWN: Checked = { published: false, state: 'unknown' };
type Container = { user: string; token: string; container: string };

function containerAdapter(channel: 'instagram' | 'threads', d: MetaDeps): Adapter<Container> {
  const ig = channel === 'instagram', base = ig ? FB : TH, field = ig ? 'status_code' : 'status', text = ig ? 'caption' : 'text';
  // 다른 컨테이너의 응답이면 읽지 못한 것으로 본다. 릴스는 번호가 빠진 응답도 믿지 않는다
  const status = async (token: string, id: string, kind: Post['kind']) => {
    const r = await get(d.fetchFn, `${base}/${id}`, `id,${field}`, token, AbortSignal.timeout(8000));
    if (r.id !== id && (kind === 'video' || r.id !== undefined)) throw new ApiFailure('BAD_RESPONSE');
    return r[field];
  };
  return {
    channel,
    prepare: (post, url) => prepared(async () => {
      const { id: user, token } = await ready(d, channel, post);
      const make = (p: Record<string, string>) => send(d, token, `${base}/${user}/${ig ? 'media' : 'threads'}`, p, NUM);
      const waits = [...WAITS];
      const finished = async (id: string) => {
        for (;;) {
          const s = await status(token, id, post.kind).catch(() => null); // 한 번 못 읽은 것은 다음에 다시 읽는다
          if (s === 'FINISHED') return;
          if (s === 'ERROR' || s === 'EXPIRED') throw new Rejected('MEDIA_REJECTED');
          const ms = waits.shift();
          if (ms === undefined) throw new Rejected('PROCESSING_TIMEOUT');
          await d.pause(ms);
        }
      };
      const type: Record<string, string> = ig ? {} : { media_type: 'IMAGE' };
      const words: Record<string, string> = post.body ? { [text]: post.body } : {};
      let container: string;
      if (post.kind === 'video') {
        container = await make({ media_type: 'REELS', video_url: await url(post.media[0].path), share_to_feed: 'true', ...words });
      } else if (post.media.length === 1) {
        container = await make({ ...type, image_url: await url(post.media[0].path), ...words });
      } else {
        const children: string[] = [];
        for (const m of post.media) children.push(await make({ ...type, image_url: await url(m.path), is_carousel_item: 'true' }));
        for (const c of children) await finished(c);
        container = await make({ media_type: 'CAROUSEL', children: children.join(','), ...words });
      }
      await finished(container);
      return { user, token, container };
    }),
    ref: (p) => p.container,
    check: async (t) => {
      const token = snsToken(channel);
      const read = (path: string, fields: string) => get(d.fetchFn, `${base}/${path}`, fields, token, AbortSignal.timeout(8000));
      const id = t.external_id;
      if (!id || !NUM.test(id)) {
        const ref = id?.startsWith('container:') ? id.slice(10) : t.ref;
        if (!ref || !NUM.test(ref)) return UNKNOWN;
        const s = await status(token, ref, t.kind).catch(() => null);
        // 컨테이너는 게시물 번호를 알려주지 않는다. 비슷한 게시물을 찾아 짐작하지 않고, 올라간 사실만 기록한다(공개 확인은 못 함)
        if (s === 'PUBLISHED') return { published: true, state: 'unknown', external_id: `container:${ref}` };
        // 매체가 분명히 알려 준 실패·만료(24시간 안에 게시되지 않음)만 '올라가지 않음'의 근거가 된다
        return !id && (s === 'ERROR' || s === 'EXPIRED') ? { published: false, state: 'not_public' } : UNKNOWN;
      }
      try {
        const r = await read(id, 'id,username,permalink');
        if (r.id !== id || r.username !== 'white2dental') return { published: true, state: 'unknown' };
        return { published: true, state: 'public', external_id: id, permalink: typeof r.permalink === 'string' ? r.permalink : null };
      } catch (e) {
        return { published: true, state: missing(e) ? 'not_public' : 'unknown', external_id: id };
      }
    },
    publish: async (post, { user, token, container }) => {
      try {
        const id = await send(d, token, `${base}/${user}/${ig ? 'media_publish' : 'threads_publish'}`, { creation_id: container }, NUM);
        return { external_id: id, permalink: await link(d, token, `${base}/${id}`, 'permalink') };
      } catch (e) {
        // 답이 없거나 오류여도 실제로는 올라갔을 수 있다. 다시 보내지 않고 컨테이너 상태만 읽어 판단한다
        let last: unknown = null;
        for (let i = 0; i < 3; i++) {
          await d.pause(5000);
          last = await status(token, container, post.kind).catch(() => null);
          if (last === 'PUBLISHED') return { external_id: `container:${container}`, permalink: null };
        }
        if (e instanceof PostFailure && e.refused) {
          // 릴스는 매체가 실패·만료를 분명히 알려 줄 때만 거부로 본다. FINISHED 는 "공개 준비 완료"일 뿐 올라가지 않았다는 증거가 아니다
          if (post.kind === 'video' ? last === 'ERROR' || last === 'EXPIRED' : typeof last === 'string') throw new Rejected(e.code);
          if (post.kind === 'video') throw new Unsure(e.code);
        }
        throw e;
      }
    },
  };
}

/**
 * 릴스 처리 상태(공식 문서의 id·status 만 사용). 번호가 다르면 읽지 못한 것으로 본다.
 * published: 게시됨이고 어느 단계에도 오류가 없음 / error: 오류 표시가 있음(게시됨과 함께 와도) / pending: 그 밖
 * 오류가 최종이라는 공식 근거를 찾지 못했으므로, 공개 요청 뒤의 error 는 "올라가지 않음"의 증거로 쓰지 않는다.
 */
async function reel(d: MetaDeps, token: string, id: string): Promise<{ uploaded: boolean; state: 'published' | 'error' | 'pending' }> {
  const r = await get(d.fetchFn, `${FB}/${id}`, 'id,status', token, AbortSignal.timeout(8000));
  const s = r.status as Record<string, Json> | undefined, phase = (k: string) => s?.[`${k}_phase`];
  const all = String(s?.video_status ?? '');
  if (r.id !== id || !all) throw new ApiFailure('BAD_RESPONSE');
  const bad = ['error', 'upload_failed', 'expired'].includes(all) || ['uploading', 'processing', 'publishing'].some((k) => phase(k)?.status === 'error') || phase('publishing')?.publish_status === 'error';
  return {
    uploaded: phase('uploading')?.status === 'complete' || ['upload_complete', 'processing', 'ready'].includes(all),
    state: bad ? 'error' : phase('publishing')?.publish_status === 'published' ? 'published' : 'pending',
  };
}
/** 영상의 주인과 주소. from 이 항상 온다는 근거가 없어 상태와 따로 읽는다. 다른 번호·다른 주인은 other, 확인할 수 없으면 unknown. 주소는 우리 것일 때만 쓴다 */
async function reelOwner(d: MetaDeps, token: string, id: string): Promise<{ owner: 'ours' | 'other' | 'unknown'; permalink: string | null }> {
  const r = await get(d.fetchFn, `${FB}/${id}`, 'id,from,permalink_url', token, AbortSignal.timeout(8000)).catch(() => null);
  const from = (r?.from as Json | undefined)?.id, path = r?.permalink_url;
  if ((r?.id !== undefined && r.id !== id) || (from !== undefined && from !== TARGET.facebook)) return { owner: 'other', permalink: null };
  if (r?.id === undefined || from === undefined) return { owner: 'unknown', permalink: null };
  return {
    owner: 'ours',
    permalink: typeof path !== 'string' ? null : path.startsWith('/') ? `https://www.facebook.com${path}` : path,
  };
}

type Page = { token: string; photos: string[]; video: string | null };
function facebookAdapter(d: MetaDeps): Adapter<Page> {
  const page = `${FB}/${TARGET.facebook}`;
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  return {
    channel: 'facebook',
    prepare: (post, url) => prepared(async () => {
      const { token } = await ready(d, 'facebook', post);
      if (post.kind === 'video') {
        const s = await call(d, `${page}/video_reels`, auth(token), { upload_phase: 'start' });
        const video = typeof s.video_id === 'string' && NUM.test(s.video_id) ? s.video_id : null;
        if (!video) throw new Rejected('BAD_RESPONSE');
        // 응답의 upload_url 을 따라가지 않고 공식 주소를 직접 만든다. 이 주소만 OAuth 표기를 쓴다
        const up = await call(d, `${RUPLOAD}/${video}`, { authorization: `OAuth ${token}`, file_url: await url(post.media[0].path) });
        if (up.success !== true) throw new Rejected('MEDIA_FETCH_FAILED');
        for (const ms of [...WAITS, null]) {
          const v = await reel(d, token, video).catch(() => null);
          if (v?.state === 'error') throw new Rejected('MEDIA_REJECTED'); // 공개 요청 전이라 안 보낸 것이 확실하다
          if (v?.uploaded) return { token, photos: [], video };
          if (ms !== null) await d.pause(ms);
        }
        throw new Rejected('PROCESSING_TIMEOUT');
      }
      const photos: string[] = [];
      for (const m of post.media) photos.push(await send(d, token, `${page}/photos`, { url: await url(m.path), published: 'false' }, NUM));
      return { token, photos, video: null };
    }),
    ref: (p) => p.video,
    check: async (t: CheckTarget): Promise<Checked> => {
      const token = snsToken('facebook'), id = t.external_id ?? t.ref;
      if (!id) return UNKNOWN;
      const known = !!t.external_id;
      try {
        if (t.kind === 'video') {
          const v = await reel(d, token, id);
          if (v.state !== 'published') return { published: known, state: v.state === 'pending' ? 'processing' : 'unknown' };
          const o = await reelOwner(d, token, id);
          if (o.owner === 'other') return { published: known, state: 'unknown' };
          // 번호는 우리 페이지에서 시작한 업로드의 것이다. 다만 공식 계정의 게시물이라는 확인(from)이 있어야 공개 확인으로 본다
          return { published: true, state: o.owner === 'ours' ? 'public' : 'unknown', external_id: id, permalink: o.permalink };
        }
        const r = await get(d.fetchFn, `${FB}/${id}`, 'id,is_published,permalink_url', token, AbortSignal.timeout(8000));
        if (r.id !== id || typeof r.is_published !== 'boolean') return { published: known, state: 'unknown' };
        return { published: known, state: r.is_published ? 'public' : 'not_public', permalink: typeof r.permalink_url === 'string' ? r.permalink_url : null };
      } catch (e) {
        return { published: known, state: known && missing(e) ? 'not_public' : 'unknown' };
      }
    },
    publish: async (post, { token, photos, video }) => {
      if (video) {
        let answered = false, trouble = false;
        try {
          answered = (await call(d, `${page}/video_reels`, auth(token), { video_id: video, upload_phase: 'finish', video_state: 'PUBLISHED', ...(post.body ? { description: post.body } : {}) })).success === true;
        } catch {
          // 거부·오류 응답이어도 올라갔을 수 있다. 아래에서 상태만 읽는다
        }
        // 다시 요청하지 않고 같은 영상의 상태만 읽는다. 게시됨이 확인되지 않으면 거부·오류·대기 표시가 있어도 결과 모름이다(재전송 차단)
        for (const ms of answered ? [...WAITS.slice(0, -1), null] : [5000, 5000, 5000, null]) {
          const v = await reel(d, token, video).catch(() => null);
          if (v) trouble = v.state === 'error';
          if (v?.state === 'published') {
            const o = await reelOwner(d, token, video);
            if (o.owner !== 'other') return { external_id: video, permalink: o.permalink };
          }
          if (ms !== null) await d.pause(ms);
        }
        throw new Unsure(trouble ? 'MEDIA_ERROR' : answered ? 'STILL_PROCESSING' : 'NO_ANSWER');
      }
      const media = Object.fromEntries(photos.map((id, i) => [`attached_media[${i}]`, JSON.stringify({ media_fbid: id })]));
      try {
        const id = await send(d, token, `${page}/feed`, { ...(post.body ? { message: post.body } : {}), ...media }, new RegExp(`^${TARGET.facebook}_\\d{1,32}$`));
        return { external_id: id, permalink: await link(d, token, `${FB}/${id}`, 'permalink_url') };
      } catch (e) {
        throw e instanceof PostFailure && e.refused ? new Rejected(e.code) : e;
      }
    },
  };
}

export const metaAdapter = (channel: MetaChannel, d: MetaDeps): Adapter => (channel === 'facebook' ? facebookAdapter(d) : containerAdapter(channel, d)) as Adapter;
