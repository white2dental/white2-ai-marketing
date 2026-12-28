/**
 * GET /api/youtube-stats — 공식 채널의 공개 통계(구독자·조회수·최근 영상). admin 이상, 읽기 전용. (docs/YOUTUBE_STATS.md)
 * 공개 정보라 Google 로그인 없이 API 키만 쓴다. 키는 헤더로만 보내고 응답·로그에 남기지 않는다. 결과는 저장하지 않는다.
 */
import { bearer, json, verifyAdmin } from '../worker/server.ts';
import { OFFICIAL_CHANNEL_ID } from './oauth.ts';

const API = 'https://youtube.googleapis.com/youtube/v3';
const RECENT = 10;
const TIMEOUT_MS = 8000;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

type Obj = Record<string, unknown>;
export interface YouTubeVideoStats { id: string; title: string; published_at: string; views: number | null; likes: number | null; comments: number | null }
export interface YouTubeStats {
  channel: { id: string; title: string; subscribers: number | null; views: number | null; videos: number | null };
  recent: YouTubeVideoStats[];
}
/** 정해진 코드만 담는 오류(공급사 원문은 버린다) */
class Fail extends Error {}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
/** 통계는 문자열 정수로 온다. 숨김·미제공은 0 이 아니라 null */
const count = (v: unknown): number | null => (typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : null);
const text = (v: unknown, max = 200): string => {
  if (typeof v !== 'string' || !v) throw new Fail('BAD_RESPONSE');
  return v.slice(0, max);
};
const items = (b: Obj): Obj[] => {
  if (!Array.isArray(b.items)) throw new Fail('BAD_RESPONSE');
  return b.items.filter(isObj);
};

function failure(status: number, body: unknown): string {
  const e = obj(obj(body).error);
  const reasons = [...(Array.isArray(e.details) ? e.details : []), ...(Array.isArray(e.errors) ? e.errors : [])].map((d) => obj(d).reason);
  const has = (...r: string[]) => r.some((x) => reasons.includes(x));
  if (has('API_KEY_INVALID', 'keyInvalid', 'keyExpired')) return 'KEY_INVALID';
  if (has('SERVICE_DISABLED', 'accessNotConfigured')) return 'API_DISABLED';
  if (has('API_KEY_SERVICE_BLOCKED', 'API_KEY_HTTP_REFERRER_BLOCKED', 'API_KEY_IP_ADDRESS_BLOCKED')) return 'KEY_RESTRICTED';
  if (status === 429 || has('quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'RATE_LIMIT_EXCEEDED')) return 'QUOTA_EXCEEDED';
  return status >= 500 ? 'API_UNAVAILABLE' : 'API_ERROR';
}

export async function readYouTubeStats(key: string, fetchFn: typeof fetch): Promise<YouTubeStats> {
  const get = async (path: string, params: Record<string, string>): Promise<Obj> => {
    let res: Response, body: unknown;
    try {
      res = await fetchFn(`${API}/${path}?${new URLSearchParams(params)}`, {
        headers: { 'x-goog-api-key': key }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      body = await res.json().catch(() => null);
    } catch {
      throw new Fail('API_UNREACHABLE');
    }
    if (!res.ok) throw new Fail(failure(res.status, body));
    if (!isObj(body)) throw new Fail('BAD_RESPONSE');
    return body;
  };

  const found = items(await get('channels', { part: 'snippet,statistics,contentDetails', id: OFFICIAL_CHANNEL_ID }));
  if (found.length !== 1 || found[0].id !== OFFICIAL_CHANNEL_ID) throw new Fail('CHANNEL_NOT_FOUND');
  const ch = found[0], s = obj(ch.statistics);
  const channel = {
    id: OFFICIAL_CHANNEL_ID, title: text(obj(ch.snippet).title),
    subscribers: s.hiddenSubscriberCount === true ? null : count(s.subscriberCount), views: count(s.viewCount), videos: count(s.videoCount),
  };
  if (channel.videos === 0) return { channel, recent: [] }; // 영상이 없으면 업로드 목록 조회가 404 가 된다

  const uploads = text(obj(obj(ch.contentDetails).relatedPlaylists).uploads);
  const ids = items(await get('playlistItems', { part: 'contentDetails', playlistId: uploads, maxResults: String(RECENT) }))
    .map((i) => obj(i.contentDetails).videoId).filter((v): v is string => typeof v === 'string' && VIDEO_ID.test(v));
  if (ids.length === 0) return { channel, recent: [] };

  const recent = items(await get('videos', { part: 'snippet,statistics,status', id: ids.join(',') }))
    // 공개 상태가 명시된 공식 채널의 요청 영상만 표시한다(일부공개·비공개·누락 제외).
    .filter((v) => ids.includes(v.id as string) && obj(v.snippet).channelId === OFFICIAL_CHANNEL_ID && obj(v.status).privacyStatus === 'public')
    .map((v) => {
      const n = obj(v.snippet), t = obj(v.statistics);
      return { id: v.id as string, title: text(n.title), published_at: text(n.publishedAt), views: count(t.viewCount), likes: count(t.likeCount), comments: count(t.commentCount) };
    })
    .sort((a, b) => b.published_at.localeCompare(a.published_at));
  return { channel, recent };
}

export async function handleYouTubeStats(req: Request, fetchFn: typeof fetch = fetch): Promise<Response> {
  if (req.method !== 'GET') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });
  const user = await verifyAdmin(token, fetchFn);
  if (user === 'unreachable') return json(502, { ok: false, error: 'AUTH_UNREACHABLE' });
  if (!user || (user.role !== 'admin' && user.role !== 'owner')) return json(403, { ok: false, error: 'forbidden' });

  const key = (process.env.YOUTUBE_DATA_API_KEY ?? '').trim();
  if (!key) return json(503, { ok: false, error: 'NOT_CONFIGURED' });
  try {
    return json(200, { ok: true, fetched_at: new Date().toISOString(), ...(await readYouTubeStats(key, fetchFn)) });
  } catch (e) {
    const code = e instanceof Fail ? e.message : 'BAD_RESPONSE';
    console.warn(JSON.stringify({ event: 'youtube_stats', code }));
    return json(502, { ok: false, error: code });
  }
}
