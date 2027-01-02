/**
 * 올리기 시작: 관리자 확인·선점(일반 함수) → 서명한 요청 → 실제 전송(백그라운드 함수).
 * 확정할 때 승인한 매체는 실제 파일 검수를 통과한 순간 서버가 이어서 올린다(sendApproved). 어느 쪽이든 검수를 통과하지 않은 내용은 DB 가 거부한다.
 * 선점을 먼저 하므로 올릴 수 없는 이유는 화면에 바로 알리고, 선점한 뒤에는 브라우저를 닫아도 진행된다.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';
import { signTrigger, TRIGGER_MAX_AGE_MS, TRIGGER_SEND_TIMEOUT_MS, validSecret } from '../worker/scheduler.ts';
import { bearer, json, verifyAdmin } from '../worker/server.ts';
import { claimPost, recheck, sendClaimed, type CheckTarget, type Post, type SendDeps } from './deliver.ts';
import { META_CHANNELS, metaAdapter, type MetaChannel, type MetaDeps } from './meta.ts';
import { snsConfigured } from './snsConnections.ts';

export const SEND_RUN_PATH = '/api/publish-send-run';
export const SEND_SIGNATURE_HEADER = 'x-w2-publish-signature';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BODY = 65_536;
const sign = (secret: string, body: string) => signTrigger(secret, `publish:${body}`);

export interface StartDeps { rpc: Rpc | null; secret: string | null; fetchFn: typeof fetch; now: () => number; deployContext: string | null }

export async function startSend(req: Request, d: StartDeps): Promise<Response> {
  const token = bearer(req);
  if (!token) return json(401, { error: 'unauthorized' });
  const b = (await req.json().catch(() => null)) as { post_id?: unknown; channel?: unknown; confirm_id?: unknown; approved?: unknown; automatic?: unknown } | null;
  const channel = META_CHANNELS.find((c) => c === b?.channel);
  if (typeof b?.post_id !== 'string' || !UUID.test(b.post_id) || !channel) return json(400, { error: 'INVALID_INPUT' });
  const user = await verifyAdmin(token, d.fetchFn);
  if (user === 'unreachable') return json(502, { error: 'AUTH_UNREACHABLE' });
  if (!user) return json(401, { error: 'unauthorized' });
  if (user.role !== 'admin' && user.role !== 'owner') return json(403, { error: 'forbidden' });
  // 어느 확정본을 보고 누른 것인지 모르면 올리지 않는다
  if (typeof b.confirm_id !== 'string' || !UUID.test(b.confirm_id)) return json(409, { error: 'CHANGED' });
  // 미리보기 배포에서 실제 계정에 올리지 않게 한다
  if (d.deployContext !== 'production') return json(409, { error: 'NOT_PRODUCTION' });
  if (!d.rpc || !validSecret(d.secret) || !snsConfigured(channel)) return json(503, { error: 'NOT_CONFIGURED' });

  let post: Post;
  try {
    const r = await claimPost(d.rpc, channel, b.post_id, user.userId, { id: b.confirm_id, approved: b.approved === true, automatic: b.automatic === true });
    if ('blocked' in r) return json(409, { error: 'ALREADY_SENT', by: r.blocked });
    post = r;
  } catch (e) {
    const m = e instanceof Error ? e.message : '';
    const why = /^not (?:ready|fit): (.+)/.exec(m)?.[1];
    if (why) return json(409, { error: 'NOT_READY', why });
    if (m === 'not reviewed') return json(409, { error: 'NOT_REVIEWED' });
    if (m === 'review is off') return json(409, { error: 'REVIEW_OFF' });
    if (m === 'publishing is off') return json(409, { error: 'SWITCH_OFF' });
    if (/^post is |^content changed/.test(m)) return json(409, { error: 'CHANGED' });
    return json(502, { error: 'CLAIM_FAILED' });
  }

  return await launch({ ...d, rpc: d.rpc, secret: d.secret }, req.url, channel, post) ? json(202, { ok: true }) : json(502, { error: 'START_FAILED' });
}

/** 선점한 전송을 서명한 요청으로 시작한다. false 면 보내지 않은 것이 확실하다 */
async function launch(d: { rpc: Rpc; secret: string; fetchFn: typeof fetch; now: () => number }, site: string, channel: MetaChannel, post: Post): Promise<boolean> {
  const body = JSON.stringify({ channel, post, ts: d.now() });
  const started = await d.fetchFn(new URL(SEND_RUN_PATH, site).toString(), {
    method: 'POST', headers: { 'content-type': 'application/json', [SEND_SIGNATURE_HEADER]: sign(d.secret, body) }, body, redirect: 'manual', signal: AbortSignal.timeout(TRIGGER_SEND_TIMEOUT_MS),
  }).then((r) => r.status === 202, () => false);
  if (started) return true;
  // 응답만 늦고 실제로는 시작했을 수 있다. "안 보냄"은 공개 요청 전일 때만 DB 가 받아 주고, 받으면 뒤늦은 실행도 멈춘다
  const stopped = await d.rpc.call('svc_publish_finish', { p_delivery_id: post.delivery_id, p_status: 'not_sent', p_external_id: null, p_permalink: null, p_error: 'START_FAILED' }, { timeoutMs: 8000 }).then(() => true, () => false);
  return !stopped;
}

/** 검수를 통과하면, 확정할 때 관리자가 승인한 매체에 이어서 올린다. 매체마다 따로 선점하므로 한 곳이 안 되어도 나머지는 간다. 다시 시도하지 않는다 */
export async function sendApproved(reviewId: string, site: string, d: { rpc: Rpc; secret: string; fetchFn: typeof fetch; now: () => number }): Promise<string> {
  const t = await d.rpc.call<{ post_id: string; confirm_id: string; user_id: string; channels: string[] } | null>('svc_publish_approved', { p_review_id: reviewId }, { timeoutMs: 8000 });
  if (!t) return 'not_approved';
  const out: string[] = [];
  for (const channel of META_CHANNELS.filter((c) => t.channels.includes(c))) {
    if (!snsConfigured(channel)) { out.push(`${channel} NOT_CONFIGURED`); continue; }
    try {
      const r = await claimPost(d.rpc, channel, t.post_id, t.user_id, { id: t.confirm_id, approved: true, automatic: true });
      out.push(`${channel} ${'blocked' in r ? r.blocked : await launch(d, site, channel, r) ? 'started' : 'START_FAILED'}`);
    } catch (e) {
      out.push(`${channel} ${e instanceof Error ? e.message.slice(0, 80) : 'CLAIM_FAILED'}`);
    }
  }
  return out.join(', ');
}

/** 올린 뒤 공식 계정에서 다시 읽는다(읽기 전용). 결과를 모르던 전송은 올라간 것이 확인될 때만 정리된다 */
export async function checkSent(req: Request, d: { rpc: Rpc | null } & MetaDeps): Promise<Response> {
  const token = bearer(req);
  if (!token) return json(401, { error: 'unauthorized' });
  const b = (await req.json().catch(() => null)) as { delivery_id?: unknown } | null;
  if (typeof b?.delivery_id !== 'string' || !UUID.test(b.delivery_id)) return json(400, { error: 'INVALID_INPUT' });
  const user = await verifyAdmin(token, d.fetchFn);
  if (user === 'unreachable') return json(502, { error: 'AUTH_UNREACHABLE' });
  if (!user) return json(401, { error: 'unauthorized' });
  if (user.role !== 'admin' && user.role !== 'owner') return json(403, { error: 'forbidden' });
  if (!d.rpc) return json(503, { error: 'NOT_CONFIGURED' });
  try {
    const t = await d.rpc.call<CheckTarget & { channel: string }>('svc_publish_check_target', { p_delivery_id: b.delivery_id, p_user: user.userId }, { timeoutMs: 8000 });
    const channel = META_CHANNELS.find((c) => c === t.channel);
    if (!channel) return json(409, { error: 'UNSUPPORTED' });
    if (!snsConfigured(channel)) return json(503, { error: 'NOT_CONFIGURED' });
    return json(200, await recheck(d.rpc, metaAdapter(channel, d), b.delivery_id, t));
  } catch (e) {
    return e instanceof Error && e.message === 'nothing to check' ? json(409, { error: 'NOTHING_TO_CHECK' }) : json(502, { error: 'CHECK_FAILED' });
  }
}

export async function runSend(req: Request, d: { send: SendDeps | null; secret: string | null; now: number } & MetaDeps): Promise<string> {
  if (!d.send || !validSecret(d.secret)) return 'NOT_CONFIGURED';
  const body = await req.text();
  if (body.length > MAX_BODY) return 'TOO_LARGE';
  const given = Buffer.from(req.headers.get(SEND_SIGNATURE_HEADER) ?? ''), expected = Buffer.from(sign(d.secret, body));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'BAD_SIGNATURE';
  const p = JSON.parse(body) as { channel: MetaChannel; post: Post; ts: number };
  if (Math.abs(d.now - p.ts) > TRIGGER_MAX_AGE_MS) return 'STALE';
  const r = await sendClaimed(d.send, metaAdapter(p.channel, d), p.post);
  return `${p.channel} ${r.status}${'error' in r && r.error ? ` ${r.error}` : ''}`;
}
