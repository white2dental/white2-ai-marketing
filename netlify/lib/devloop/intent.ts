/** 승인 의사 기록: 저장된 검수 근거를 GitHub 실시간 값과 다시 대조한다. 병합·승인 상태 변경 기능 없음. 확인 불가 = 거부 */
import { createHash } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';
import type { GitHubReader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

interface Target { repo: string; pr: number; branch: string; head_sha: string; base_sha: string; diff_sha256: string; ci_run_id: number }
interface Reply { ok: boolean; error: string | null; target?: Target | null; max_diff_bytes?: number }

export async function liveDenial(gh: GitHubReader, t: Target, maxBytes: number): Promise<string | null> {
  const [wfHead, wfBase] = await Promise.all([t.head_sha, 'main'].map((ref) => gh.fileBlobSha(t.repo, CI_WORKFLOW_PATH, ref)));
  if (!wfBase || wfHead !== wfBase) return 'CI_WORKFLOW_CHANGED';
  const run = (await gh.ciRuns(t.repo, t.head_sha)).filter((r) => r.name === CI_WORKFLOW_NAME && r.path === CI_WORKFLOW_PATH
    && r.event === 'pull_request' && r.headSha === t.head_sha && r.prNumbers.includes(t.pr)).sort((a, b) => b.id - a.id)[0];
  if (run?.id !== t.ci_run_id || run.status !== 'completed' || run.conclusion !== 'success') return 'CI_NOT_PASSED';
  const job = (await gh.ciJobs(t.repo, run.id)).find((j) => j.name === CI_VERIFY_JOB && j.headSha === t.head_sha);
  if (job?.status !== 'completed' || job.conclusion !== 'success') return 'CI_JOB_NOT_PASSED';
  if ((await gh.compareInfo(t.repo, 'main', t.head_sha)).mergeBase !== t.base_sha) return 'BASE_CHANGED';
  const d = await gh.compareDiff(t.repo, t.base_sha, t.head_sha, maxBytes);
  if ('tooLarge' in d || createHash('sha256').update(d.diff, 'utf8').digest('hex') !== t.diff_sha256) return 'DIFF_MISMATCH';
  const p = await gh.pullRequest(t.repo, t.pr); // 마지막에 head 재확인
  return p && p.state === 'open' && p.headSha === t.head_sha && p.headRef === t.branch && p.headRepo === t.repo && p.baseRef === 'main'
    && p.baseRepo === t.repo ? null : 'PR_CHANGED';
}

export async function recordIntent(rpc: Rpc, gh: GitHubReader | null, token: string, task: string, head: string) {
  const call = (proof: object | null) =>
    rpc.call<Reply>('svc_devintent', { p_token: token, p_task: task, p_head: head, p_proof: proof }, { timeoutMs: 10_000 });
  let r = await call(null);
  if (r.ok) {
    const denied = !gh ? 'GITHUB_NOT_CONFIGURED' : !r.target || !r.max_diff_bytes ? 'NO_TARGET'
      : await liveDenial(gh, r.target, r.max_diff_bytes).catch(() => 'GITHUB_UNVERIFIED');
    r = await call(denied ? { denied } : r.target!);
  }
  // 보호 규칙 우회 목록·Netlify 게시 잠금은 서버가 확인할 수 없으므로 병합 권한은 항상 없음
  return { ok: r.ok, error: r.error, merge_allowed: false, unverified: ['main_bypass_actors', 'netlify_publish_lock'] };
}
