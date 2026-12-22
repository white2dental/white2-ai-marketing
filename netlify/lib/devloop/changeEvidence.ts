/**
 * 같은 저장소·PR·head SHA 에 최신 main·전체 diff·CI 실행을 묶는 관측 코어 (미연결)
 * GET 전용 GitHubReader 만 쓴다. 승인·병합 기능이 없고 결과는 독립 검수·승인 상태와 별개다.
 * 조회는 원자적이지 않아 ok 는 조회 시점의 관측일 뿐이다. 없음·불명확·조회 중 변경은 거부한다.
 */
import { createHash } from 'node:crypto';
import type { GitHubReader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

const SHA = /^[0-9a-f]{40}$/;
export const MAX_CHANGE_DIFF_BYTES = 150_000;
/** GitHubRestReader 의 한 쪽 크기. 가득 차면 거부 */
const RUNS_PAGE = 20;
const JOBS_PAGE = 50;

export interface ChangeTarget {
  repo: string; pr: number; branch: string; headSha: string; baseBranch: string; maxDiffBytes: number;
  /** 호출자가 고정한 최신 main SHA */
  baseSha: string;
}
export interface ChangeEvidence extends Omit<ChangeTarget, 'maxDiffBytes'> {
  diffSha256: string; diffBytes: number; ciWorkflowBlob: string; ciRunId: number;
  /** CI 성공은 검수 승인이 아니다 */
  reviewApproval: 'not_evaluated';
}
export type ChangeResult = { ok: true; value: ChangeEvidence } | { ok: false; reason: string };
const deny = (reason: string) => ({ ok: false as const, reason: `CHANGE_${reason}` });

/** hunk 없이도 온전한 구간: 빈 파일, 내용이 같은 이름 변경·복사, 권한만 변경 */
const NO_HUNK = /\n(?:index (?:0+\.\.e69de29[0-9a-f]*|e69de29[0-9a-f]*\.\.0+)|similarity index 100%\n(rename|copy) from .+\n\1 to .+|old mode \d+\nnew mode \d+)$/;

/** hunk 줄 수로 잘림을 찾고 바이너리·깨진 문자도 거부한다. 파일·hunk 경계에서 잘린 경우는 구분할 수 없다 */
export function isCompleteDiff(diff: string): boolean {
  if (!diff.endsWith('\n') || diff.includes('\uFFFD')) return false;
  let header = '', hunks = 0, oldLeft = 0, newLeft = 0;
  const closed = () => oldLeft === 0 && newLeft === 0 && (hunks > 0 || NO_HUNK.test(header));
  for (const line of diff.slice(0, -1).split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === '\\') continue;
      if (c !== ' ' && c !== '-' && c !== '+') return false;
      if (c !== '+') oldLeft--;
      if (c !== '-') newLeft--;
      if (oldLeft < 0 || newLeft < 0) return false;
    } else if (line.startsWith('diff --git ')) {
      if (header && !closed()) return false;
      header = line;
      hunks = 0;
    } else {
      const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (h && /\n--- .+\n\+\+\+ .+$/.test(header)) {
        oldLeft = Number(h[1] ?? 1);
        newLeft = Number(h[2] ?? 1);
        hunks++;
      } else if (hunks === 0 && header) {
        header += `\n${line}`;
      } else if (hunks === 0 || !line.startsWith('\\ ')) {
        return false;
      }
    }
  }
  return header !== '' && closed();
}

/** 이 PR·SHA 의 최신 실행과 verify job 이 모두 성공이면 실행 ID (조건은 review.ts + 불명확 거부) */
async function passedRunId(gh: GitHubReader, t: ChangeTarget): Promise<number | null> {
  const all = await gh.ciRuns(t.repo, t.headSha);
  if (all.length >= RUNS_PAGE) return null;
  // PR 연결이 빈 실행은 이 PR 의 더 새 실행일 수 있어 후보에 둔다
  const latest = all
    .filter((r) => r.name === CI_WORKFLOW_NAME && r.path === CI_WORKFLOW_PATH && r.event === 'pull_request' && r.headSha === t.headSha
                   && (r.prNumbers.length === 0 || r.prNumbers.includes(t.pr)))
    .sort((a, b) => b.id - a.id)[0];
  if (!latest || !Number.isSafeInteger(latest.id) || latest.id <= 0 || latest.prNumbers.length !== 1
      || latest.status !== 'completed' || latest.conclusion !== 'success') return null;
  const jobs = await gh.ciJobs(t.repo, latest.id);
  const [v, extra] = jobs.filter((j) => j.name === CI_VERIFY_JOB);
  if (jobs.length >= JOBS_PAGE || !v || extra) return null;
  return v.headSha === t.headSha && v.status === 'completed' && v.conclusion === 'success' ? latest.id : null;
}

export async function readChange(gh: GitHubReader, t: ChangeTarget): Promise<ChangeResult> {
  if (!SHA.test(t.headSha) || !SHA.test(t.baseSha) || t.headSha === t.baseSha || t.branch === t.baseBranch
      || !Number.isSafeInteger(t.pr) || t.pr <= 0
      || !Number.isSafeInteger(t.maxDiffBytes) || t.maxDiffBytes <= 0 || t.maxDiffBytes > MAX_CHANGE_DIFF_BYTES) {
    return deny('INVALID_TARGET');
  }
  const { repo, pr, branch, headSha, baseBranch, baseSha } = t;
  const mismatch = async (): Promise<string | null> => {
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
    const diffBytes = Buffer.byteLength(d.diff, 'utf8');
    if (diffBytes > t.maxDiffBytes) return deny('DIFF_TOO_LARGE');
    if (d.bytes !== diffBytes || !isCompleteDiff(d.diff)) return deny('DIFF_INCOMPLETE');

    const blob = await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, headSha);
    if (!blob || blob !== (await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, baseSha))) return deny('CI_WORKFLOW_UNTRUSTED');
    const ciRunId = await passedRunId(gh, t);
    if (ciRunId === null) return deny('CI_NOT_PASSED');

    if ((await passedRunId(gh, t)) !== ciRunId || (await mismatch())) return deny('MOVED');
    return { ok: true, value: { repo, pr, branch, headSha, baseBranch, baseSha, diffBytes, ciWorkflowBlob: blob, ciRunId,
                                diffSha256: createHash('sha256').update(d.diff, 'utf8').digest('hex'), reviewApproval: 'not_evaluated' } };
  } catch {
    return deny('UNREADABLE');
  }
}
