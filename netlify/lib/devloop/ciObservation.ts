/**
 * 같은 SHA 의 CI(verify job) 성공을 재실행 경합까지 확인하는 GET 전용 관측(미연결). 검수·승인 판정이 아니다.
 *
 * 실행 목록의 base 는 현재 값이라 증거가 아니다. 실행 당시 base SHA 는 checkout 한 merge 커밋의 부모로,
 * base ref 는 지금 main 이고 PR 이력에 base 변경이 없음으로 확인한다.
 *
 * 원자적이지 않다. CI 는 마지막 응답, 대상은 그 앞 재조회까지만 보장하므로 사용 직전에 다시 호출한다.
 */
import type { GitHubRestReader as Reader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

const SHA = /^[0-9a-f]{40}$/;
const BASE_BRANCH = 'main';
const LOG_BYTES = 65_536;

export interface CiTarget { repo: string; pr: number; branch: string; headSha: string; baseSha: string }

type Row = Record<'id' | 'run_id' | 'run_attempt', number> & Record<'name' | 'status' | 'conclusion' | 'head_sha' | 'path' | 'event', string>
  & { pull_requests: Array<{ number: number }> };

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const deny = <R extends string>(reason: R) => ({ ok: false as const, reason });

async function wholePage(gh: Reader, path: string, key: string, cap: number) {
  const j = await gh['getJson']<Record<string, unknown>>(`${path}per_page=${cap}`);
  const rows = j?.[key] as Row[];
  if (j?.total_count !== rows.length || rows.length > cap || !rows.every((r) => positive(r.id) && positive(r.run_attempt))) throw new Error('목록 불완전');
  return rows;
}

async function targetMatches(gh: Reader, t: CiTarget) {
  const p = await gh.pullRequest(t.repo, t.pr);
  if (p?.state !== 'open' || p.headSha !== t.headSha || p.headRef !== t.branch || p.headRepo !== t.repo
      || p.baseRef !== BASE_BRANCH || p.baseRepo !== t.repo || (await gh.branchHead(t.repo, t.branch)) !== t.headSha) return false;
  const events = await gh['getJson']<Array<{ event: string }>>(`/repos/${t.repo}/issues/${t.pr}/events?per_page=100`);
  if (!events || events.length >= 100) throw new Error('이력 불완전');
  if (events.some((e) => e.event.includes('base'))) return false;
  const c = await gh.compareInfo(t.repo, BASE_BRANCH, t.headSha);
  return c.status === 'ahead' && c.mergeBase === t.baseSha && (await gh.branchHead(t.repo, BASE_BRANCH)) === t.baseSha;
}

async function latestRun(gh: Reader, t: CiTarget) {
  const rows = (await wholePage(gh, `/repos/${t.repo}/actions/runs?head_sha=${t.headSha}&`, 'workflow_runs', 20))
    .filter((r) => r.path === CI_WORKFLOW_PATH && r.event === 'pull_request'
      && (r.pull_requests.length === 0 || r.pull_requests.some((p) => p.number === t.pr)))
    .sort((a, b) => b.id - a.id);
  const [run, ...older] = rows;
  if (!run || run.name !== CI_WORKFLOW_NAME || run.pull_requests.length !== 1 || !passed(run, t)) return null;
  // 이전 ID 의 재실행도 끝나고 성공해야 한다
  if (!older.every((r) => r.status === 'completed' && (r.run_attempt === 1 || r.conclusion === 'success'))) return null;
  return { runId: run.id, runAttempt: run.run_attempt, runs: rows.map((r) => `${r.id}:${r.run_attempt}`).join() };
}

const passed = (r: Row, t: CiTarget) => r.head_sha === t.headSha && r.status === 'completed' && r.conclusion === 'success';

async function observeCi(gh: Reader, t: CiTarget) {
  const { runs, runId, runAttempt } = (await latestRun(gh, t)) ?? {};
  if (!runId) return null;
  const [job, extra] = (await wholePage(gh, `/repos/${t.repo}/actions/runs/${runId}/attempts/${runAttempt}/jobs?`, 'jobs', 50))
    .filter((x) => x.name === CI_VERIFY_JOB);
  if (!job || extra || job.run_id !== runId || job.run_attempt !== runAttempt || !passed(job, t)) return null;
  return (await latestRun(gh, t))?.runs === runs ? { runId, runAttempt, verifyJobId: job.id, runs } : null;
}

/** job 이 받은 merge 커밋. PR 코드가 돌기 전인 checkout 로그만 믿는다 */
async function provenMerge(gh: Reader, t: CiTarget, jobId: number) {
  const res = await gh['fetchFn'](`https://api.github.com/repos/${t.repo}/actions/jobs/${jobId}/logs`, {
    method: 'GET', headers: { authorization: `Bearer ${gh['token']}` }, signal: AbortSignal.timeout(15_000) });
  if (res.status !== 200 || !res.body) return null;
  // Range 는 무시될 수 있어 직접 끊는다
  let text = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    text += Buffer.from(chunk).toString('latin1');
    if (text.length >= LOG_BYTES) break;
  }
  // 다음 단계 시작까지 읽혀야 온전하다
  const [, step, next] = text.slice(0, LOG_BYTES).split('##[group]Run ');
  if (!step?.startsWith('actions/checkout@') || next === undefined) return null;
  const [got, extra] = [...step.matchAll(/ \[command\]\S*git .*fetch .* \+([0-9a-f]{40}):refs\/remotes\/pull\/(\d+)\/merge\r?$/gm)];
  if (!got || extra || Number(got[2]) !== t.pr) return null;
  const c = await gh['getJson']<{ sha: string; parents: Array<{ sha: string }> }>(`/repos/${t.repo}/git/commits/${got[1]}`);
  return c?.sha === got[1] && c.parents.map((p) => p.sha).join() === `${t.baseSha},${t.headSha}` ? c.sha : null;
}

export async function observeVerifiedCi(gh: Reader, target: CiTarget) {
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
    const final = await observeCi(gh, t);
    if (!final || final.runs !== ci.runs || final.verifyJobId !== ci.verifyJobId) return deny('CI_MOVED');
    return { ok: true as const, value: { ...t, workflowBlob, ...ci, mergeSha, reviewApproval: 'not_evaluated' as const } };
  } catch {
    return deny('UNREADABLE');
  }
}
