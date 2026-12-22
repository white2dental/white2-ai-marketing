/**
 * 같은 SHA 의 CI(verify job) 성공을 재실행 경합까지 확인하는 GET 전용 관측(미연결). 검수·승인 판정이 아니다.
 * 순서: 대상(PR·브랜치·main) → 워크플로 → CI → 실행 당시 base → 대상 재조회 → CI 재조회. 이전 실행의 ID·attempt 도 같아야 한다.
 *
 * 실행 목록의 pull_requests[].base 는 현재 값으로 바뀌므로, 실행 당시 base 는 checkout 로그의 merge 커밋 부모로 확인한다.
 * Re-run 도 옛 merge 커밋을 쓰므로 main 이 전진하면 새 커밋이 필요하다.
 *
 * 원자적이지 않다. CI 는 마지막 응답, 대상은 그 앞 재조회까지만 보장하므로 사용 직전에 다시 호출해 같은 값인지 확인한다.
 */
import type { GitHubRestReader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

const SHA = /^[0-9a-f]{40}$/;
const BASE_BRANCH = 'main';
const LOG_BYTES = 65_536;

export interface CiTarget { repo: string; pr: number; branch: string; headSha: string; baseSha: string }

interface Row { id: number; name: string; status: string; conclusion: string | null; head_sha: string; run_attempt: number }
interface RunRow extends Row { path: string; event: string; pull_requests: Array<{ number: number }> }

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const deny = <R extends string>(reason: R) => ({ ok: false as const, reason });

async function wholePage<T extends Row>(gh: GitHubRestReader, path: string, key: string, cap: number): Promise<T[]> {
  const j = await gh['getJson']<Record<string, unknown>>(`${path}per_page=${cap}`);
  const rows = j?.[key] as T[];
  if (j?.total_count !== rows.length || rows.length > cap || !rows.every((r) => positive(r.id) && positive(r.run_attempt))) throw new Error('한 페이지에 전부 담기지 않음');
  return rows;
}

async function targetMatches(gh: GitHubRestReader, t: CiTarget): Promise<boolean> {
  const p = await gh.pullRequest(t.repo, t.pr);
  if (p?.state !== 'open' || p.headSha !== t.headSha || p.headRef !== t.branch || p.headRepo !== t.repo
      || p.baseRef !== BASE_BRANCH || p.baseRepo !== t.repo || (await gh.branchHead(t.repo, t.branch)) !== t.headSha) return false;
  const c = await gh.compareInfo(t.repo, BASE_BRANCH, t.headSha);
  return c.status === 'ahead' && c.behindBy === 0 && c.mergeBase === t.baseSha && (await gh.branchHead(t.repo, BASE_BRANCH)) === t.baseSha;
}

/** 재실행은 ID 가 그대로이고 attempt 만 오른다 */
async function latestRun(gh: GitHubRestReader, t: CiTarget) {
  // PR 연결이 빈 실행도 이 PR 것일 수 있다
  const rows = (await wholePage<RunRow>(gh, `/repos/${t.repo}/actions/runs?head_sha=${t.headSha}&`, 'workflow_runs', 20))
    .filter((r) => r.path === CI_WORKFLOW_PATH && r.event === 'pull_request'
      && (r.pull_requests.length === 0 || r.pull_requests.some((p) => p.number === t.pr)))
    .sort((a, b) => b.id - a.id);
  const [run, ...older] = rows;
  if (!run || run.name !== CI_WORKFLOW_NAME || run.pull_requests.length !== 1 || !passed(run, t)) return null;
  // 이전 ID 의 재실행이 진행 중·실패면 최신 결과가 불명확하다
  if (!older.every((r) => r.status === 'completed' && (r.run_attempt === 1 || r.conclusion === 'success'))) return null;
  return { runId: run.id, runAttempt: run.run_attempt, runs: rows.map((r) => `${r.id}:${r.run_attempt}`).join() };
}

const passed = (r: Row, t: CiTarget) => r.head_sha === t.headSha && r.status === 'completed' && r.conclusion === 'success';

async function observeCi(gh: GitHubRestReader, t: CiTarget) {
  const latest = await latestRun(gh, t);
  if (!latest) return null;
  const { runs, runId, runAttempt } = latest;
  const [job, extra] = (await wholePage<Row & { run_id: number }>(gh, `/repos/${t.repo}/actions/runs/${runId}/attempts/${runAttempt}/jobs?`, 'jobs', 50))
    .filter((x) => x.name === CI_VERIFY_JOB);
  if (!job || extra || job.run_id !== runId || job.run_attempt !== runAttempt || !passed(job, t)) return null;
  return (await latestRun(gh, t))?.runs === runs ? { runId, runAttempt, verifyJobId: job.id, runs } : null;
}

/** job 이 받은 PR merge 커밋. PR 코드가 돌기 전인 첫 단계(checkout) 로그만 믿는다 */
async function provenMerge(gh: GitHubRestReader, t: CiTarget, jobId: number) {
  // 로그 저장소로 리디렉션될 때 fetch 가 authorization 을 제거한다(다른 출처)
  const res = await gh['fetchFn'](`https://api.github.com/repos/${t.repo}/actions/jobs/${jobId}/logs`, {
    method: 'GET', headers: { authorization: `Bearer ${gh['token']}`, range: `bytes=0-${LOG_BYTES}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return null;
  const [, step, next] = (await res.text()).slice(0, LOG_BYTES).split('##[group]Run ');
  if (!step?.startsWith('actions/checkout@') || next === undefined) return null;
  const [got, extra] = [...step.matchAll(/ \[command\]\S*git .*fetch .* \+([0-9a-f]{40}):refs\/remotes\/pull\/(\d+)\/merge\r?$/gm)];
  if (!got || extra || Number(got[2]) !== t.pr) return null;
  const c = await gh['getJson']<{ sha: string; parents: Array<{ sha: string }> }>(`/repos/${t.repo}/git/commits/${got[1]}`);
  return c?.sha === got[1] && c.parents.map((p) => p.sha).join() === `${t.baseSha},${t.headSha}` ? c.sha : null;
}

export async function observeVerifiedCi(gh: GitHubRestReader, target: CiTarget) {
  const t = { ...target };
  if (!SHA.test(t.headSha) || !SHA.test(t.baseSha) || t.headSha === t.baseSha || t.branch === BASE_BRANCH || !positive(t.pr)) return deny('INVALID_TARGET');
  try {
    if (!(await targetMatches(gh, t))) return deny('TARGET_MISMATCH');
    const workflowBlob = await gh.fileBlobSha(t.repo, CI_WORKFLOW_PATH, t.headSha);
    if (!workflowBlob || workflowBlob !== (await gh.fileBlobSha(t.repo, CI_WORKFLOW_PATH, t.baseSha))) return deny('WORKFLOW_UNTRUSTED');
    const ci = await observeCi(gh, t);
    if (!ci) return deny('CI_NOT_PASSED');
    const mergeSha = await provenMerge(gh, t, ci.verifyJobId);
    if (!mergeSha) return deny('CI_BASE_UNPROVEN');

    if (!(await targetMatches(gh, t))) return deny('TARGET_MOVED');
    // 반드시 마지막
    const final = await observeCi(gh, t);
    if (final?.runs !== ci.runs || final.verifyJobId !== ci.verifyJobId) return deny('CI_MOVED');
    return { ok: true as const, value: { ...t, workflowBlob, ...ci, mergeSha, reviewApproval: 'not_evaluated' as const } };
  } catch {
    return deny('UNREADABLE');
  }
}
