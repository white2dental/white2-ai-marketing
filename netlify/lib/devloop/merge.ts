/**
 * 저위험 변경 자동 병합 (기본 OFF). DB 가 자동 승인한 검수 1건만, 검수한 그 커밋 그대로 병합한다.
 *
 * 별도 쓰기 토큰 DEVLOOP_GITHUB_MERGE_TOKEN(대상 저장소 1개, Contents·Pull requests 쓰기)이 없으면 아무것도 하지 않는다.
 * 순서: svc_devloop_merge_begin(스위치·비상 정지·자동 승인·1회 제한) → PR·main 재확인 → (초안이면) 검토 준비 전환 → sha 고정 병합 → 결과 기록
 * main 이 검수 뒤 전진했으면 병합하지 않는다(CI 가 그 조합을 보지 않았음). 병합 요청의 응답을 모르면 재시도하지 않고 unknown 으로 남긴다.
 * 배포는 하지 않는다. 단 Netlify 자동 게시가 잠겨 있지 않으면 main 병합이 운영 게시로 이어지므로 켜기 전에 잠금을 확인해야 한다.
 */
import type { Rpc } from '../worker/engine.ts';
import type { FetchLike } from '../worker/providers.ts';
import type { GitHubReader } from './github.ts';

export const MERGE_TOKEN_ENV = 'DEVLOOP_GITHUB_MERGE_TOKEN';
const API = 'https://api.github.com';
const RPC_TIMEOUT_MS = 10_000;

export interface MergeDeps {
  rpc: Rpc;
  github: GitHubReader;
  token: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}
interface MergeBegin { ok: boolean; error?: string; repo: string; pr: number; branch: string; base_branch: string; head_sha: string }
export interface MergeResult { status: 'skipped' | 'merged' | 'failed' | 'unknown'; reason: string | null }

export async function mergeApproved(deps: MergeDeps, reviewId: string): Promise<MergeResult> {
  let b: MergeBegin;
  try {
    b = await deps.rpc.call<MergeBegin>('svc_devloop_merge_begin', { p_review_id: reviewId }, { timeoutMs: RPC_TIMEOUT_MS });
  } catch {
    return { status: 'skipped', reason: 'MERGE_BEGIN_FAILED' };
  }
  if (!b?.ok) return { status: 'skipped', reason: b?.error ?? 'MERGE_REJECTED' };

  const done = async (status: 'merged' | 'failed' | 'unknown', reason: string | null, mergeSha: string | null = null): Promise<MergeResult> => {
    try {
      await deps.rpc.call('svc_devloop_merge_finish', { p_review_id: reviewId, p_status: status, p_merge_sha: mergeSha, p_error: reason },
                          { timeoutMs: RPC_TIMEOUT_MS });
    } catch { /* 기록 실패: merge_status 가 started 로 남아 다시 병합하지 않는다 */ }
    return { status, reason };
  };
  const send = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> => {
    const res = await (deps.fetchFn ?? fetch)(`${API}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${deps.token}`, 'content-type': 'application/json',
                 'x-github-api-version': '2022-11-28', 'user-agent': 'white2-ai-marketing-devloop' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  };

  let requested = false;
  try {
    const cmp = await deps.github.compareInfo(b.repo, b.base_branch, b.head_sha);
    if (cmp.status !== 'ahead' || cmp.behindBy !== 0) return await done('failed', 'BASE_ADVANCED');
    const pr = await send('GET', `/repos/${b.repo}/pulls/${b.pr}`);
    const p = pr.json as { state?: string; draft?: boolean; node_id?: string; head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
                           base?: { ref?: string; repo?: { full_name?: string } } } | null;
    if (pr.status !== 200 || p?.state !== 'open' || p.head?.sha !== b.head_sha || p.head?.ref !== b.branch || p.head?.repo?.full_name !== b.repo
        || p.base?.ref !== b.base_branch || p.base?.repo?.full_name !== b.repo) return await done('failed', 'PR_CHANGED');
    if (p.draft) {
      const r = await send('POST', '/graphql', {
        query: 'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}', variables: { id: p.node_id },
      });
      const isDraft = (r.json as { data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: boolean } } } } | null)
        ?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft;
      if (isDraft !== false) return await done('failed', 'READY_FAILED');
    }
    requested = true;
    const m = await send('PUT', `/repos/${b.repo}/pulls/${b.pr}/merge`, { sha: b.head_sha, merge_method: 'merge' });
    if (m.status === 200 && m.json?.merged === true && typeof m.json.sha === 'string') return await done('merged', null, m.json.sha);
    if (m.status >= 400 && m.status < 500) return await done('failed', `MERGE_HTTP_${m.status}`);
    return await done('unknown', `MERGE_HTTP_${m.status}`);
  } catch {
    return await done(requested ? 'unknown' : 'failed', requested ? 'MERGE_RESPONSE_UNKNOWN' : 'MERGE_CHECK_FAILED');
  }
}
