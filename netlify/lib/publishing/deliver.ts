/**
 * 확정된 꾸러미를 매체 1곳에 보내는 공통 절차. 매체별 코드는 Adapter 만 구현하면 된다.
 *
 *   선점(DB) → prepare(공개 전 준비) → 전송 기록 → publish(되돌릴 수 없는 공개 요청) → 결과 기록
 *
 * publish 가 분명한 거부(Rejected)가 아닌 이유로 끝나면 올라갔을 수 있다고 보고 uncertain 으로 막는다. 자동 재전송은 없다.
 * 연결된 매체: meta.ts(Instagram·Facebook·Threads 이미지). 시작은 send.ts
 */
import type { Rpc } from '../worker/engine.ts';

export type Channel = 'instagram' | 'facebook' | 'threads' | 'youtube' | 'tiktok';
export type PostFile = { path: string; mime: 'image/jpeg' | 'video/mp4'; size: number; width: number; height: number; duration_ms: number | null; sha256: string };
export type Post = { delivery_id: string; kind: 'image' | 'video'; title: string; body: string; media: PostFile[] };
export type Published = { external_id: string; permalink: string | null };

/** 매체가 게시를 분명히 거부했을 때만 던진다. code 에는 토큰·응답 원문을 넣지 않는다 */
export class Rejected extends Error {
  constructor(readonly code: string) { super(code); }
}
export interface Adapter<T = unknown> {
  channel: Channel;
  /** 파일 전달 등 공개되지 않는 준비. 여기서 실패하면 보내지 않은 것이 확실해야 한다 */
  prepare(post: Post, url: (path: string) => Promise<string>): Promise<T>;
  publish(post: Post, prepared: T): Promise<Published>;
}
export type Outcome = { status: 'published' | 'not_sent' | 'rejected' | 'uncertain'; permalink: string | null; error: string | null } | { status: 'blocked'; by: string };

export type SendDeps = { rpc: Rpc; url: (path: string) => Promise<string> };
const codeOf = (e: unknown, fallback: string) => (e instanceof Rejected && /^[A-Z0-9_]{1,60}$/.test(e.code) ? e.code : fallback);

export const claimPost = (rpc: Rpc, channel: Channel, postId: string, userId: string) =>
  rpc.call<Post | { blocked: string }>('svc_publish_claim', { p_post_id: postId, p_channel: channel, p_user: userId }, { timeoutMs: 8000 });

export async function deliver<T>(d: SendDeps, adapter: Adapter<T>, postId: string, userId: string): Promise<Outcome> {
  const post = await claimPost(d.rpc, adapter.channel, postId, userId);
  return 'blocked' in post ? { status: 'blocked', by: post.blocked } : sendClaimed(d, adapter, post);
}

/** 선점한 전송 1건을 끝까지 보낸다. 같은 선점을 두 번 넣어도 svc_publish_sending 이 한 번만 통과시킨다 */
export async function sendClaimed<T>(d: SendDeps, adapter: Adapter<T>, post: Post): Promise<Outcome> {
  const finish = async (status: 'published' | 'not_sent' | 'rejected' | 'uncertain', r: Published | null, error: string | null): Promise<Outcome> => {
    const permalink = r?.permalink?.startsWith('https://') ? r.permalink : null;
    for (let left = 2; ; left--) {
      try {
        await d.rpc.call('svc_publish_finish', { p_delivery_id: post.delivery_id, p_status: status, p_external_id: r?.external_id ?? null, p_permalink: permalink, p_error: error }, { timeoutMs: 8000 });
        return { status, permalink, error };
      } catch (e) {
        // 끝내 남기지 못하면 'sending' 으로 남아 다시 보내지 않는다
        if (!left) throw e;
      }
    }
  };

  let prepared: T;
  try {
    prepared = await adapter.prepare(post, d.url);
  } catch (e) {
    return finish('not_sent', null, codeOf(e, 'PREPARE_FAILED'));
  }
  try {
    await d.rpc.call('svc_publish_sending', { p_delivery_id: post.delivery_id }, { timeoutMs: 8000 });
  } catch {
    // 기록이 됐는지 모를 뿐 공개 요청은 하지 않았다. 'sending' 으로 남았다면 finish 가 거부되고 15분 뒤 uncertain 이 된다
    return finish('not_sent', null, 'NOT_RECORDED');
  }
  let r: Published;
  try {
    r = await adapter.publish(post, prepared);
  } catch (e) {
    return e instanceof Rejected ? finish('rejected', null, codeOf(e, 'REJECTED')) : finish('uncertain', null, 'NO_ANSWER');
  }
  // 게시물 번호가 없으면 성공으로 보지 않는다
  return r.external_id ? finish('published', r, null) : finish('uncertain', null, 'NO_ID');
}
