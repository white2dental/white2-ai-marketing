/**
 * PR·head SHA·최신 main·전체 diff·CI 실행을 묶는 GET 전용 코어 (미연결, 승인·병합 기능 없음)
 * ok 는 조회 시점의 관측이다. 없음·불명확·조회 중 변경은 거부한다.
 */
import { createHash } from 'node:crypto';
import type { GitHubRestReader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

const SHA = /^[0-9a-f]{40}$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const MAX_CHANGE_DIFF_BYTES = 150_000;
/** 조회 상한. 가득 차면 누락일 수 있어 거부 */
const [RUNS_CAP, FILES_CAP] = [20, 300];

/** baseSha: 호출자가 고정한 최신 main */
export interface ChangeTarget {
  repo: string; pr: number; branch: string; headSha: string; baseBranch: string; baseSha: string; maxDiffBytes: number;
}
/** CI 성공은 검수 승인이 아니다 */
export interface ChangeEvidence extends Omit<ChangeTarget, 'maxDiffBytes'> {
  diffSha256: string; diffBytes: number; ciWorkflowBlob: string; ciRunId: number; ciRunAttempt: number; reviewApproval: 'not_evaluated';
}
export type ChangeResult = { ok: true; value: ChangeEvidence } | { ok: false; reason: string };
const deny = (reason: string) => ({ ok: false as const, reason: `CHANGE_${reason}` });

export interface ChangedFile {
  filename: string; previous_filename?: string; status: string; additions: number; deletions: number; patch?: string;
}
/** hunk 없이 온전한 머리: 빈 파일, 이름만 변경, 권한만 변경 */
const NO_HUNK = /\n(index (0+\.\.e69de29|e69de29\.\.0+)|similarity index 100%\n.+\nrename to .+|new mode \d+)$/;

/** hunk 들의 변경 줄(원문@줄 번호). 줄 수가 hunk 머리와 다르면 null */
function changedLines(hunks: string): string[] | null {
  const out: string[] = [];
  let o = 0, n = 0, oEnd = 0, nEnd = 0;
  for (const line of hunks.split('\n')) {
    const c = line[0];
    if (c === '\\') out.push(line);
    else if (o === oEnd && n === nEnd) {
      const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!h) return null;
      const [a, aLen, b, bLen] = h.slice(1).map((x) => Number(x ?? 1));
      [o, oEnd, n, nEnd] = [a, a + aLen, b, b + bLen];
    } else {
      if (c === '-') out.push(`${line}@${o++}`);
      else if (c === '+') out.push(`${line}@${n++}`);
      else if (c === ' ') { o++; n++; } else return null;
      if (o > oEnd || n > nEnd) return null;
    }
  }
  return o === oEnd && n === nEnd ? out : null;
}

/** 파일 목록과 순서·경로·변경 줄·증감 수가 모두 같은가(patch 는 인접 hunk 가 합쳐지기도 함). 바이너리·비ASCII 경로 등 확인 불가는 거부 */
export function isCompleteDiff(diff: string, files: ChangedFile[]): boolean {
  const GIT = 'diff --git ';
  if (!diff.startsWith(GIT) || !diff.endsWith('\n') || diff.includes('\uFFFD') || files.length >= FILES_CAP) return false;
  const parts = diff.slice(GIT.length, -1).split(`\n${GIT}`);
  return parts.length === files.length && files.every((f, i) => {
    const from = f.previous_filename ?? f.filename;
    const at = parts[i].indexOf('\n@@ ');
    const head = at < 0 ? parts[i] : parts[i].slice(0, at);
    if (!head.startsWith(`a/${from} b/${f.filename}\n`)) return false;
    if (at < 0) return !f.patch && f.additions === 0 && f.deletions === 0 && NO_HUNK.test(head);
    const [a, b] = [f.status === 'added' ? '/dev/null' : `a/${from}`, f.status === 'removed' ? '/dev/null' : `b/${f.filename}`];
    const lines = changedLines(parts[i].slice(at + 1));
    const count = (sign: string) => lines?.filter((l) => l[0] === sign).length;
    return head.endsWith(`\n--- ${a}\n+++ ${b}`) && !!lines && !!f.patch && lines.join('\n') === changedLines(f.patch)?.join('\n')
      && f.additions === count('+') && f.deletions === count('-');
  });
}

interface CiRow extends Record<string, unknown> { id: number; run_attempt: number; pull_requests: Array<{ number: number }> }

/** 이 PR·SHA 의 최신 실행과 그 attempt 의 verify job 이 모두 성공이면 [ID, attempt](재실행은 attempt 만 오름) */
async function passedRun(gh: GitHubRestReader, t: ChangeTarget) {
  const api = `/repos/${t.repo}/actions/runs`;
  const passed = (x: CiRow) => x.head_sha === t.headSha && x.status === 'completed' && x.conclusion === 'success';
  const all = (await gh['getJson']<{ workflow_runs: CiRow[] }>(`${api}?head_sha=${t.headSha}&per_page=${RUNS_CAP}`))!.workflow_runs;
  // PR 연결이 빈 실행도 이 PR 의 최신 실행일 수 있다
  const run = all.filter((r) => r.name === CI_WORKFLOW_NAME && r.path === CI_WORKFLOW_PATH && r.event === 'pull_request'
    && (r.pull_requests.length === 0 || r.pull_requests.some((p) => p.number === t.pr))).sort((a, b) => b.id - a.id)[0];
  if (all.length >= RUNS_CAP || !run || run.pull_requests.length !== 1 || !passed(run)) return null;
  const { id, run_attempt: attempt } = run;
  if (!positive(id) || !positive(attempt)) return null;
  const j = (await gh['getJson']<{ total_count: number; jobs: CiRow[] }>(`${api}/${id}/attempts/${attempt}/jobs?per_page=50`))!;
  const [v, extra] = j.jobs.filter((x) => x.name === CI_VERIFY_JOB);
  if (j.total_count !== j.jobs.length || !v || extra) return null;
  return v.run_id === id && v.run_attempt === attempt && passed(v) ? [id, attempt] : null;
}

export async function readChange(gh: GitHubRestReader, t: ChangeTarget): Promise<ChangeResult> {
  if (!SHA.test(t.headSha) || !SHA.test(t.baseSha) || t.headSha === t.baseSha || t.branch === t.baseBranch
      || !positive(t.pr) || !positive(t.maxDiffBytes) || t.maxDiffBytes > MAX_CHANGE_DIFF_BYTES) return deny('INVALID_TARGET');
  const { repo, pr, branch, headSha, baseBranch, baseSha } = t;
  const mismatch = async () => {
    const c = await gh.compareInfo(repo, baseBranch, headSha);
    if (c.status !== 'ahead' || !(c.aheadBy > 0) || c.behindBy !== 0 || c.mergeBase !== baseSha) return 'NOT_UP_TO_DATE';
    const p = await gh.pullRequest(repo, pr);
    if (p?.state !== 'open' || p.headSha !== headSha || p.headRef !== branch || p.headRepo !== repo
        || p.baseRepo !== repo || p.baseRef !== baseBranch) return 'PR_MISMATCH';
    if ((await gh.branchHead(repo, branch)) !== headSha) return 'HEAD_MISMATCH';
    return (await gh.branchHead(repo, baseBranch)) === baseSha ? null : 'BASE_MISMATCH';
  };
  try {
    const before = await mismatch();
    if (before) return deny(before);

    const d = await gh.compareDiff(repo, baseSha, headSha, t.maxDiffBytes);
    if ('tooLarge' in d) return deny('DIFF_TOO_LARGE');
    if (!d.diff.trim()) return deny('DIFF_EMPTY');
    const list = await gh['getJson']<{ files: ChangedFile[] }>(`/repos/${repo}/compare/${baseSha}...${headSha}?per_page=1`);
    if (!isCompleteDiff(d.diff, list!.files)) return deny('DIFF_INCOMPLETE');

    const blob = await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, headSha);
    if (!blob || blob !== (await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, baseSha))) return deny('CI_WORKFLOW_UNTRUSTED');
    const ci = await passedRun(gh, t);
    if (!ci) return deny('CI_NOT_PASSED');

    if ((await passedRun(gh, t))?.join() !== ci.join() || (await mismatch())) return deny('MOVED');
    return { ok: true, value: { repo, pr, branch, headSha, baseBranch, baseSha, diffBytes: d.bytes,
      ciWorkflowBlob: blob, ciRunId: ci[0], ciRunAttempt: ci[1], diffSha256: createHash('sha256').update(d.diff).digest('hex'), reviewApproval: 'not_evaluated' } };
  } catch {
    return deny('UNREADABLE');
  }
}
