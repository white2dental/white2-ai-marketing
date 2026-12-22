/**
 * Netlify 게시본 잠금 조회 (읽기 전용, 미연결 — 어떤 함수·예약 작업에서도 부르지 않는다)
 *   - GET 만 보낸다. 잠금 API(POST /deploys/{id}/lock)는 미게시 배포를 먼저 게시할 수 있으므로 절대 부르지 않는다.
 *   - 여러 조회는 원자적이지 않다. ok 는 조회 시점의 관측 증거일 뿐이며 단독으로 승인·병합 허용 근거가 될 수 없다.
 *   - 응답이 없거나 형식이 불명확하면 모두 거부한다(fail-closed). 결과에는 사유 코드만 담고 원문·토큰은 담지 않는다.
 *   - 토큰은 호출자가 주입하며 여기서 환경변수를 읽지 않는다.
 * 근거: Netlify OpenAPI 3.2.0 getSite(published_deploy)·listSiteDeploys(production, latest-published)·lockDeploy
 */
import type { FetchLike } from '../worker/providers.ts';

const BASE = 'https://api.netlify.com/api/v1';
const ID = /^[A-Za-z0-9-]{8,64}$/;

export type Evidence<T> = { ok: true; value: T } | { ok: false; reason: string };
export interface NetlifyRead { token: string; fetchFn: FetchLike; timeoutMs?: number }

const deny = (reason: string) => ({ ok: false as const, reason });
const obj = (v: unknown): Record<string, unknown> | null =>
  (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** GET 전용 JSON 조회. 200 이 아니면(202·404 포함) 거부 */
async function getJson(api: NetlifyRead, path: string): Promise<Evidence<unknown>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), api.timeoutMs ?? 10_000);
  try {
    const res = await api.fetchFn(`${BASE}${path}`, {
      method: 'GET', redirect: 'error', signal: ctrl.signal,
      headers: { accept: 'application/json', authorization: `Bearer ${api.token}`, 'user-agent': 'white2-ai-marketing-devloop' },
    });
    if (res.status !== 200) return deny(`HTTP_${res.status}`);
    return { ok: true, value: await res.json() };
  } catch {
    return deny('UNREADABLE');
  } finally {
    clearTimeout(timer);
  }
}

/** 게시본 ID 와 목록의 배포가 같고 locked === true 인지 한 번 읽는다 */
async function readOnce(api: NetlifyRead, siteId: string): Promise<Evidence<string>> {
  const r = await getJson(api, `/sites/${siteId}`);
  if (!r.ok) return deny(`NETLIFY_SITE_${r.reason}`);
  const site = obj(r.value);
  if (site?.id !== siteId) return deny('NETLIFY_SITE_MISMATCH');
  const id = obj(site.published_deploy)?.id;
  if (typeof id !== 'string' || !ID.test(id)) return deny('NETLIFY_PUBLISHED_UNKNOWN');

  const list = await getJson(api, `/sites/${siteId}/deploys?production=true&latest-published=true`);
  if (!list.ok) return deny(`NETLIFY_DEPLOYS_${list.reason}`);
  if (!Array.isArray(list.value) || list.value.length !== 1) return deny('NETLIFY_DEPLOYS_AMBIGUOUS');
  const d = obj(list.value[0]);
  if (!d || d.id !== id || d.site_id !== siteId) return deny('NETLIFY_DEPLOY_MISMATCH');
  if (d.state !== 'ready') return deny('NETLIFY_DEPLOY_NOT_READY');
  if (d.locked !== true) return deny(d.locked === false ? 'NETLIFY_UNLOCKED' : 'NETLIFY_LOCK_UNKNOWN');
  return { ok: true, value: id };
}

/** 지금 게시된 배포가 잠겨 있고, 재조회에서도 같은 게시본·잠금이 그대로일 때만 ok. 호출할 때마다 새로 조회한다 */
export async function readDeployLock(api: NetlifyRead, siteId: string): Promise<Evidence<{ siteId: string; deployId: string }>> {
  if (!ID.test(siteId)) return deny('NETLIFY_INVALID_SITE');
  const before = await readOnce(api, siteId);
  if (!before.ok) return before;
  // 게시 ID 가 그대로여도 잠금만 풀릴 수 있으므로 잠금까지 다시 읽는다
  const after = await readOnce(api, siteId);
  if (!after.ok) return after;
  if (after.value !== before.value) return deny('NETLIFY_PUBLISHED_CHANGED');
  return { ok: true, value: { siteId, deployId: before.value } };
}
