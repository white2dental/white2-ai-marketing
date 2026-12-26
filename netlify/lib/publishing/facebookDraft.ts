/** Facebook 국내 페이지 "미게시(published=false)" 텍스트 초안 전송 코어 — 미연동.
 * 어떤 Netlify 함수도 이 파일을 부르지 않으며, 저장소(DraftStore) 구현도 아직 없다(docs/SNS_CONNECTIONS.md "초안 전송").
 * 공개 게시·예약 게시·이미지 첨부 기능은 없다. 승인 판정은 기존 studio_publish_check 결과를 그대로 쓴다.
 */
import { createHash } from 'node:crypto';
import { postText } from '../../../src/lib/studio/postText.ts';
import type { PublishCheck, PublishPlan } from '../../../src/lib/studio/types.ts';
import { detectSensitive } from '../devloop/sensitive.ts';
import { checkSnsConnection, failureCode, FB, get, SNS_ENV, TARGET } from './snsConnections.ts';

/** studio_publish_plans.snapshot (w2.publish_plan.v1) 중 전송에 쓰는 부분 */
export type PlanSnapshot = Pick<PublishPlan, 'channel' | 'account_ref' | 'caption' | 'hashtags' | 'link_url' | 'cta'> & {
  schema: string; content_id: string; manifest_id: string; manifest_sha256: string; version_id: string;
};
/** 서버가 DB에서 한 번에 읽은 현재 상태. 브라우저가 보낸 값을 넣지 않는다 */
export interface DraftState {
  campaign: { content_id: string; status: string; publish_plan_id: string | null };
  plan: { id: string; content_id: string; manifest_id: string; status: string; snapshot: PlanSnapshot; snapshot_sha256: string };
  /** DB가 지금 다시 계산한 private.studio_sha256(snapshot) */
  snapshot_sha256_now: string;
  /** 같은 콘텐츠·facebook_page 의 가장 최근 draft 발행 준비 */
  latest_plan_id: string | null;
  /** private.studio_publish_check(content_id): 승인·철회·현재 버전·본문 지문 */
  check: PublishCheck;
}
export type AttemptEnd = { status: 'draft_created' | 'not_sent' | 'uncertain'; code: string; post_id: string | null };
export interface DraftStore {
  load(planId: string): Promise<DraftState | null>;
  /** 승인본(manifest) 1개당 전송 1건을 원자적으로 선점해 영구 저장한다. 이미 있으면 false.
   *  끝이 not_sent 인 기록만 다시 선점할 수 있고, 진행 중(응답 없이 끊긴 것 포함)·uncertain·draft_created 는 항상 false */
  claim(a: { manifest_id: string; plan_id: string; message_sha256: string }): Promise<boolean>;
  finish(manifestId: string, end: AttemptEnd): Promise<void>;
}
export type DraftResult = AttemptEnd | { status: 'blocked'; code: string; post_id: null };

/** 전송하면 안 되는 이유 코드. 없으면 null */
export function draftBlock(s: DraftState | null, planId: string): string | null {
  if (!s) return 'PLAN_NOT_FOUND';
  const { campaign: c, plan: p, check: k } = s, n = p.snapshot;
  if (c.status !== 'ready' || c.publish_plan_id !== planId || p.id !== planId || c.content_id !== p.content_id) return 'CAMPAIGN_NOT_READY';
  if (p.status !== 'draft') return 'PLAN_CANCELLED';
  if (s.latest_plan_id !== planId) return 'PLAN_SUPERSEDED';
  if (k.ok !== true || !k.manifest_id || !k.version_id || !k.manifest_sha256) return 'NOT_PUBLISHABLE';
  if (s.snapshot_sha256_now !== p.snapshot_sha256) return 'SNAPSHOT_CHANGED';
  if (n.schema !== 'w2.publish_plan.v1' || n.content_id !== p.content_id || p.manifest_id !== k.manifest_id
    || n.manifest_id !== k.manifest_id || n.manifest_sha256 !== k.manifest_sha256 || n.version_id !== k.version_id) return 'NOT_CURRENT_APPROVAL';
  if (n.channel !== 'facebook_page') return 'WRONG_CHANNEL';
  if (n.account_ref !== null && n.account_ref !== TARGET.facebook) return 'WRONG_ACCOUNT';
  const text = postText(n);
  if (!text.trim()) return 'EMPTY_TEXT';
  return detectSensitive(text) ? 'SENSITIVE_TEXT' : null;
}

/** 게시물이 만들어지지 않았다고 볼 수 있는 Meta 거부(인증·권한·잘못된 요청·호출 한도). 나머지 실패는 모두 결과 불확실 */
const REFUSED = (c: number) => [4, 10, 17, 32, 100, 190, 613].includes(c) || (c >= 200 && c <= 299);
const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

async function post(f: typeof fetch, token: string, message: string): Promise<AttemptEnd> {
  let status: number;
  let body: { id?: unknown; error?: { code?: unknown; error_subcode?: unknown } } | null;
  try {
    const r = await f(`${FB}/${TARGET.facebook}/feed`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message, published: false }),
    });
    status = r.status;
    body = (await r.json()) as typeof body;
  } catch { return { status: 'uncertain', code: 'NO_RESPONSE', post_id: null }; }
  const code = int(body?.error?.code);
  // 거부로 보려면 본문이 오류뿐이어야 한다. id 등 다른 값이 섞이면 글이 만들어졌을 수 있어 재전송을 막는다
  if (status >= 400 && status < 500 && code !== null && REFUSED(code) && Object.keys(body ?? {}).length === 1) {
    return { status: 'not_sent', code: failureCode(status, code, int(body?.error?.error_subcode)), post_id: null };
  }
  const id = typeof body?.id === 'string' && new RegExp(`^${TARGET.facebook}_\\d{1,32}$`).test(body.id) ? body.id : null;
  // 모순된 응답이라도 이 페이지의 글 ID 가 있으면 사람이 확인할 수 있게 남긴다
  if (status !== 200 || body?.error || !id) return { status: 'uncertain', code: 'BAD_RESPONSE', post_id: id };
  // 만들어진 글이 정말 미게시인지 다시 읽는다. 읽기 실패는 전송 실패가 아니므로 재전송하지 않는다
  let seen = 'DRAFT_UNVERIFIED';
  try {
    const r = await get(f, `${FB}/${id}`, 'id,is_published', token, AbortSignal.timeout(8000));
    if (r.id === id && r.is_published === false) seen = 'DRAFT_VERIFIED';
    else if (r.is_published === true) seen = 'UNEXPECTEDLY_PUBLISHED';
  } catch { /* DRAFT_UNVERIFIED */ }
  return { status: 'draft_created', code: seen, post_id: id };
}

/** fetchFn 에 기본값을 두지 않는다: 연결 작업 전에는 실수로도 실제 호출이 나가지 않는다 */
export async function sendFacebookDraft(planId: string, store: DraftStore, fetchFn: typeof fetch): Promise<DraftResult> {
  const blocked = (code: string): DraftResult => ({ status: 'blocked', code, post_id: null });
  const token = (process.env[SNS_ENV.facebook[0]] ?? '').trim();
  if (!token) return blocked('NOT_CONFIGURED');
  const load = () => store.load(planId).then((s) => ({ s, no: draftBlock(s, planId) }), () => ({ s: null, no: 'STATE_UNAVAILABLE' }));
  const first = await load();
  if (first.no || !first.s) return blocked(first.no ?? 'STATE_UNAVAILABLE');
  const page = await checkSnsConnection('facebook', fetchFn);
  if (page.status !== 'connected' || page.account?.id !== TARGET.facebook) return blocked(page.code);

  const { plan } = first.s, message = postText(plan.snapshot);
  try {
    const message_sha256 = createHash('sha256').update(message).digest('hex');
    if (!(await store.claim({ manifest_id: plan.manifest_id, plan_id: planId, message_sha256 }))) return blocked('ALREADY_ATTEMPTED');
  } catch { return blocked('CLAIM_FAILED'); }
  // 선점하는 사이의 철회·취소·새 버전을 보내기 직전에 다시 확인한다
  const again = await load();
  const stale = again.no ?? (again.s?.plan.snapshot_sha256 !== plan.snapshot_sha256 ? 'SNAPSHOT_CHANGED' : null);
  const end: AttemptEnd = stale ? { status: 'not_sent', code: stale, post_id: null } : await post(fetchFn, token, message);
  try {
    await store.finish(plan.manifest_id, end);
  } catch {
    // 선점 기록이 진행 중으로 남아 다음 전송은 막힌다. 글이 만들어졌으면 ID 를 돌려줘 사람이 확인할 수 있게 한다
    return { status: 'uncertain', code: 'RESULT_NOT_SAVED', post_id: end.post_id };
  }
  return end;
}
