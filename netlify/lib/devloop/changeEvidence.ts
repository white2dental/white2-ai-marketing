/** PR·SHA·최신 main·전체 diff·CI 실행을 묶는 GET 전용 코어(미연결). ok 는 관측일 뿐 승인·병합 판정이 아니다 */
import { createHash } from 'node:crypto';
import type { GitHubRestReader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

const SHA = /^[0-9a-f]{40}$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
/** 가득 차면 거부 */
const RUNS_CAP = 20;
const ZERO = '0'.repeat(40);
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** baseSha: 고정한 최신 main */
export interface ChangeTarget { repo: string; pr: number; branch: string; headSha: string; baseSha: string; maxDiffBytes: number }
const deny = (reason: string) => ({ ok: false as const, reason: `CHANGE_${reason}` });

interface ChangedFile { filename: string; additions: number; deletions: number; patch?: string }
/** 경로 → '모드 blob' */
type Tree = Map<string, string>;

/** 두 트리의 차이 = 파일 목록 = diff 인가. git 머리는 트리의 모드·blob, hunk 는 목록의 patch 와 대조. 이름 변경·바이너리·링크·생략된 patch 는 거부 */
function isCompleteDiff(diff: string, files: ChangedFile[], base: Tree, head: Tree): boolean {
  const [start, ...parts] = diff.split(/^diff --git /m);
  const changed = [...new Map([...base, ...head]).keys()].filter((p) => base.get(p) !== head.get(p));
  if (start || !diff.endsWith('\n') || diff.includes('\uFFFD') || parts.length !== files.length || changed.length !== files.length) return false;
  return files.every(({ filename: p, patch, additions, deletions }, i) => {
    const [[a, aSha], [b, bSha]] = [base, head].map((t) => (t.get(p) ?? ` ${ZERO}`).split(' '));
    const [, header, hunks] = /^(.*?)\n(@@ .*)?$/s.exec(parts[i])!;
    const [, old = ZERO, now = ZERO] = /\nindex (\w{7,})\.\.(\w{7,})/.exec(header) ?? [];
    const mode = !a ? `\nnew file mode ${b}` : !b ? `\ndeleted file mode ${a}` : a !== b ? `\nold mode ${a}\nnew mode ${b}` : '';
    const index = aSha === bSha ? '' : `\nindex ${aSha.slice(0, old.length)}..${bSha.slice(0, now.length)}${mode ? '' : ` ${a}`}`;
    const names = hunks ? `\n--- ${a ? `a/${p}` : '/dev/null'}\n+++ ${b ? `b/${p}` : '/dev/null'}` : '';
    const count = (sign: RegExp) => hunks?.match(sign)?.length ?? 0;
    return changed.includes(p) && /^(100(644|755))+$/.test(a + b) && header === `a/${p} b/${p}${mode}${index}${names}`
      && hunks === (patch && `${patch}\n`) && additions === count(/^\+/gm) && deletions === count(/^-/gm)
      // hunk 없음은 같은 내용·빈 파일만
      && (hunks || !index || [aSha, bSha].every((s) => s === ZERO || s === EMPTY_BLOB));
  });
}

interface CiRow extends Record<string, unknown> { id: number; run_attempt: number; pull_requests: Array<{ number: number }> }

/** 이 PR·SHA 의 최신 실행과 그 attempt 의 verify job 이 성공이면 [ID, attempt](재실행은 attempt 만 오름) */
async function passedRun(gh: GitHubRestReader, t: ChangeTarget) {
  const api = `/repos/${t.repo}/actions/runs`;
  const passed = (x: CiRow) => x.head_sha === t.headSha && x.status === 'completed' && x.conclusion === 'success';
  const all = (await gh['getJson']<{ workflow_runs: CiRow[] }>(`${api}?head_sha=${t.headSha}&per_page=${RUNS_CAP}`))!.workflow_runs;
  // PR 연결이 빈 실행도 이 PR 것일 수 있다
  const run = all.filter((r) => r.name === CI_WORKFLOW_NAME && r.path === CI_WORKFLOW_PATH && r.event === 'pull_request'
    && (r.pull_requests.length === 0 || r.pull_requests.some((p) => p.number === t.pr))).sort((a, b) => b.id - a.id)[0];
  if (all.length >= RUNS_CAP || !run || run.pull_requests.length !== 1 || !passed(run) || !positive(run.id) || !positive(run.run_attempt)) return null;
  const { id, run_attempt: attempt } = run;
  const j = (await gh['getJson']<{ total_count: number; jobs: CiRow[] }>(`${api}/${id}/attempts/${attempt}/jobs?per_page=50`))!;
  const [v, extra] = j.jobs.filter((x) => x.name === CI_VERIFY_JOB);
  return j.total_count === j.jobs.length && v && !extra && v.run_id === id && v.run_attempt === attempt && passed(v) ? [id, attempt] : null;
}

export async function readChange(gh: GitHubRestReader, t: ChangeTarget) {
  if (!SHA.test(t.headSha) || !SHA.test(t.baseSha) || t.headSha === t.baseSha || t.branch === 'main'
      || !positive(t.pr) || !positive(t.maxDiffBytes) || t.maxDiffBytes > 150_000) return deny('INVALID_TARGET');
  const { maxDiffBytes, ...bound } = t;
  const { repo, pr, branch, headSha, baseSha } = bound;
  const mismatch = async () => {
    const c = await gh.compareInfo(repo, 'main', headSha);
    if (c.status !== 'ahead' || !(c.aheadBy > 0) || c.behindBy !== 0 || c.mergeBase !== baseSha) return 'NOT_UP_TO_DATE';
    const p = await gh.pullRequest(repo, pr);
    if (p?.state !== 'open' || p.headSha !== headSha || p.headRef !== branch || p.headRepo !== repo
        || p.baseRepo !== repo || p.baseRef !== 'main') return 'PR_MISMATCH';
    if ((await gh.branchHead(repo, branch)) !== headSha) return 'HEAD_MISMATCH';
    return (await gh.branchHead(repo, 'main')) === baseSha ? null : 'BASE_MISMATCH';
  };
  try {
    const before = await mismatch();
    if (before) return deny(before);

    const d = await gh.compareDiff(repo, baseSha, headSha, maxDiffBytes);
    if ('tooLarge' in d) return deny('DIFF_TOO_LARGE');
    if (!d.diff.trim()) return deny('DIFF_EMPTY');
    const tree = async (commit: string): Promise<Tree> => {
      const r = await gh['getJson']<{ truncated: boolean; tree: Array<Record<string, string>> }>(`/repos/${repo}/git/trees/${commit}?recursive=1`);
      if (r?.truncated !== false) throw new Error('TREE_TRUNCATED');
      return new Map(r.tree.filter((e) => e.type !== 'tree').map((e) => [e.path, `${e.mode} ${e.sha}`]));
    };
    const list = await gh['getJson']<{ files: ChangedFile[] }>(`/repos/${repo}/compare/${baseSha}...${headSha}?per_page=1`);
    if (!isCompleteDiff(d.diff, list!.files, await tree(baseSha), await tree(headSha))) return deny('DIFF_INCOMPLETE');

    const blob = await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, headSha);
    if (!blob || blob !== (await gh.fileBlobSha(repo, CI_WORKFLOW_PATH, baseSha))) return deny('CI_WORKFLOW_UNTRUSTED');
    const ci = await passedRun(gh, t);
    if (!ci) return deny('CI_NOT_PASSED');

    if ((await passedRun(gh, t))?.join() !== ci.join() || (await mismatch())) return deny('MOVED');
    return { ok: true as const, value: { ...bound, diffBytes: d.bytes, diffSha256: createHash('sha256').update(d.diff).digest('hex'),
      ciWorkflowBlob: blob, ciRunId: ci[0], ciRunAttempt: ci[1], reviewApproval: 'not_evaluated' as const } };
  } catch {
    return deny('UNREADABLE');
  }
}
