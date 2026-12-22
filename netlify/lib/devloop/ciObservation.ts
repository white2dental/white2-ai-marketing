/**
 * 같은 SHA 의 CI(verify job) 성공을 재실행 경합까지 확인하는 GET 전용 관측(미연결).
 *
 * 순서: 대상(PR·브랜치·main) → 워크플로 정의 → CI → 대상 재조회 → CI 재조회.
 * CI 조회 한 번은 실행 목록 → verify job → 실행 목록이다.
 *
 * 원자적 관측이 아니다. CI 는 마지막 실행 목록 응답 시점, PR·브랜치·main 은 그보다 앞선 재조회 시점까지만 보장한다.
 * 그 뒤의 재실행·push 는 알 수 없으므로 사용 직전에 다시 호출해 같은 값인지 확인해야 한다.
 * ok 는 CI 관측일 뿐 검수 통과·승인·병합 판정이 아니다.
 */
import type { GitHubRestReader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

const SHA = /^[0-9a-f]{40}$/;
const BASE_BRANCH = 'main';
const [RUNS_PAGE, JOBS_PAGE] = [20, 50];

/** baseSha: 고정한 최신 main. head 가 이를 포함해야 merge ref 의 CI 가 head 내용과 같다 */
export interface CiTarget { repo: string; pr: number; branch: string; headSha: string; baseSha: string }
export type CiDenyReason =
  | 'INVALID_TARGET' | 'PR_MISMATCH' | 'HEAD_MISMATCH' | 'BASE_MISMATCH' | 'NOT_UP_TO_DATE' | 'WORKFLOW_UNTRUSTED'
  | 'CI_NOT_PASSED' | 'TARGET_MOVED' | 'CI_MOVED' | 'UNREADABLE';
export interface CiObservation extends CiTarget {
  workflowBlob: string; runId: number; runAttempt: number; verifyJobId: number; reviewApproval: 'not_evaluated';
}

interface Row { id: number; name: string; status: string; conclusion: string | null; head_sha: string; run_attempt: number }
interface RunRow extends Row { path: string; event: string; pull_requests: Array<{ number: number }> }

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const deny = (reason: CiDenyReason) => ({ ok: false as const, reason });

/** 한 페이지에 전부 담겼음이 분명할 때만 돌려준다 */
function wholePage<T extends Row>(total: unknown, rows: T[] | undefined, cap: number): T[] {
  if (!Array.isArray(rows) || total !== rows.length || rows.length > cap
      || !rows.every((r) => positive(r.id) && positive(r.run_attempt))) throw new Error('PAGE_UNCLEAR');
  return rows;
}

async function targetMismatch(gh: GitHubRestReader, t: CiTarget): Promise<CiDenyReason | null> {
  const p = await gh.pullRequest(t.repo, t.pr);
  if (p?.state !== 'open' || p.headSha !== t.headSha || p.headRef !== t.branch || p.headRepo !== t.repo
      || p.baseRef !== BASE_BRANCH || p.baseRepo !== t.repo) return 'PR_MISMATCH';
  if ((await gh.branchHead(t.repo, t.branch)) !== t.headSha) return 'HEAD_MISMATCH';
  const c = await gh.compareInfo(t.repo, BASE_BRANCH, t.headSha);
  if (c.status !== 'ahead' || c.behindBy !== 0 || c.mergeBase !== t.baseSha) return 'NOT_UP_TO_DATE';
  return (await gh.branchHead(t.repo, BASE_BRANCH)) === t.baseSha ? null : 'BASE_MISMATCH';
}

/** 이 PR·SHA 의 최신 실행. 재실행은 ID 가 그대로이고 attempt 만 오른다 */
async function latestRun(gh: GitHubRestReader, t: CiTarget): Promise<RunRow | null> {
  const j = await gh['getJson']<{ total_count: number; workflow_runs: RunRow[] }>(
    `/repos/${t.repo}/actions/runs?head_sha=${t.headSha}&per_page=${RUNS_PAGE}`);
  // PR 연결이 빈 실행도 이 PR 것일 수 있다
  const [run, ...older] = wholePage(j?.total_count, j?.workflow_runs, RUNS_PAGE)
    .filter((r) => r.path === CI_WORKFLOW_PATH && r.event === 'pull_request'
      && (r.pull_requests.length === 0 || r.pull_requests.some((p) => p.number === t.pr)))
    .sort((a, b) => b.id - a.id);
  if (!run || run.name !== CI_WORKFLOW_NAME || run.pull_requests.length !== 1 || !passed(run, t)) return null;
  // 이전 ID 의 재실행이 진행 중·실패면 어느 결과가 최신인지 불명확하다
  return older.every((r) => r.status === 'completed' && (r.run_attempt === 1 || r.conclusion === 'success')) ? run : null;
}

const passed = (r: Row, t: CiTarget) => r.head_sha === t.headSha && r.status === 'completed' && r.conclusion === 'success';

async function observeCi(gh: GitHubRestReader, t: CiTarget) {
  const run = await latestRun(gh, t);
  if (!run) return null;
  const { id: runId, run_attempt: runAttempt } = run;
  const j = await gh['getJson']<{ total_count: number; jobs: Array<Row & { run_id: number }> }>(
    `/repos/${t.repo}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=${JOBS_PAGE}`);
  const [job, extra] = wholePage(j?.total_count, j?.jobs, JOBS_PAGE).filter((x) => x.name === CI_VERIFY_JOB);
  if (!job || extra || job.run_id !== runId || job.run_attempt !== runAttempt || !passed(job, t)) return null;
  const last = await latestRun(gh, t);
  return last?.id === runId && last.run_attempt === runAttempt ? { runId, runAttempt, verifyJobId: job.id } : null;
}

export async function observeVerifiedCi(gh: GitHubRestReader, target: CiTarget): Promise<{ ok: true; value: CiObservation } | { ok: false; reason: CiDenyReason }> {
  const { repo, pr, branch, headSha, baseSha } = target;
  const t = { repo, pr, branch, headSha, baseSha };
  if (!SHA.test(headSha) || !SHA.test(baseSha) || headSha === baseSha || branch === BASE_BRANCH || !positive(pr)) return deny('INVALID_TARGET');
  try {
    const mismatch = await targetMismatch(gh, t);
    if (mismatch) return deny(mismatch);
    const workflowBlob = await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, headSha);
    if (!workflowBlob || workflowBlob !== (await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, baseSha))) return deny('WORKFLOW_UNTRUSTED');
    const ci = await observeCi(gh, t);
    if (!ci) return deny('CI_NOT_PASSED');

    if (await targetMismatch(gh, t)) return deny('TARGET_MOVED');
    // 반드시 마지막: 위 재조회 중의 재실행까지 잡는다
    const final = await observeCi(gh, t);
    if (final?.runId !== ci.runId || final.runAttempt !== ci.runAttempt || final.verifyJobId !== ci.verifyJobId) return deny('CI_MOVED');
    return { ok: true, value: { ...t, workflowBlob, ...ci, reviewApproval: 'not_evaluated' } };
  } catch {
    return deny('UNREADABLE');
  }
}
