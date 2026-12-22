/**
 * 같은 head 의 CI 실행·attempt 관측 순수 코어(미연결). 전송은 주입된 읽기 전용 함수만 쓴다.
 *
 * 순서: 실행 목록 → 최신 실행의 정확한 attempt 의 job 목록 → 실행 목록 재조회(증거가 같아야 함).
 * 결과는 "CI 성공 후보가 일관됨"뿐이다. 실행 당시 base·checkout·워크플로 blob·독립 검수·승인은 증명하지 않으며,
 * 그 증거 없이 승인 판정에 연결하면 안 된다. 원자적이지 않아 마지막 조회 뒤의 재실행은 알 수 없다.
 */
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

/** GitHub REST GET 1회. path 는 `/repos/...` */
export type ReadGitHub = (path: string) => Promise<{ status: number; body: unknown }>;
export interface CiRunTarget { repo: string; pr: number; branch: string; headSha: string }
export type CiRunDenial = 'INVALID_TARGET' | 'UNREADABLE' | 'RUN_NOT_PASSED' | 'JOB_NOT_PASSED' | 'RUNS_CHANGED';

type Row = Record<string, unknown>;
/** API 의 한 페이지 최대값. 한 페이지에 다 담기지 않으면 거부한다 */
const PAGE = 100;
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^(?!\.+\/)[\w.-]{1,100}\/(?!\.+$)[\w.-]{1,100}$/;

const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const deny = (reason: CiRunDenial) => ({ ok: false as const, reason });

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error('응답이 계약과 다름');
}

/** 빠짐·중복이 없고 모두 같은 head 인 목록만 돌려준다 */
async function readAll(read: ReadGitHub, path: string, key: string, headSha: string): Promise<Row[]> {
  const { status, body } = await read(path);
  check(status === 200 && isRow(body));
  const rows = body[key];
  check(Array.isArray(rows) && rows.length <= PAGE && body.total_count === rows.length);
  for (const r of rows as unknown[]) {
    check(isRow(r) && isId(r.id) && isId(r.run_attempt) && r.head_sha === headSha && isText(r.name) && isText(r.status));
    check(r.status === 'completed' ? isText(r.conclusion) : r.conclusion === null);
  }
  check(new Set(rows.map((r: Row) => r.id)).size === rows.length);
  return rows as Row[];
}

const passed = (r: Row) => r.status === 'completed' && r.conclusion === 'success';

/** 이 PR 의 실행(PR 연결이 비어 알 수 없는 것 포함)을 최신순으로 */
async function readRuns(read: ReadGitHub, t: CiRunTarget) {
  const rows = await readAll(read, `/repos/${t.repo}/actions/runs?head_sha=${t.headSha}&per_page=${PAGE}`, 'workflow_runs', t.headSha);
  return rows.map((r) => {
    const { path, event, head_branch: branch, repository, head_repository: headRepo } = r;
    const prs = r.pull_requests ?? [];
    check(isText(path) && isText(event) && Array.isArray(prs) && prs.every((p) => isRow(p) && isId(p.number)));
    check(isRow(repository) && repository.full_name === t.repo);
    return { id: r.id as number, attempt: r.run_attempt as number, name: r.name, path, event, branch, status: r.status, conclusion: r.conclusion,
             headRepo: isRow(headRepo) ? headRepo.full_name : null, prs: prs.map((p: Row) => p.number as number) };
  }).filter((r) => r.path === CI_WORKFLOW_PATH && r.event === 'pull_request' && (r.prs.length === 0 || r.prs.includes(t.pr)))
    .sort((a, b) => b.id - a.id);
}

export async function observeCiRun(read: ReadGitHub, target: CiRunTarget) {
  const t = { ...target };
  if (!isText(t.repo) || !REPO.test(t.repo) || !isId(t.pr) || !isText(t.branch) || !isText(t.headSha) || !SHA.test(t.headSha)) return deny('INVALID_TARGET');
  try {
    const runs = await readRuns(read, t);
    const [run, ...older] = runs;
    if (!run || !passed(run) || run.name !== CI_WORKFLOW_NAME || run.branch !== t.branch || run.headRepo !== t.repo || run.prs.length !== 1) {
      return deny('RUN_NOT_PASSED');
    }
    // 이전 ID 를 나중에 재실행했을 수 있다. 재실행된 것은 성공해야 하고, 진행 중인 것은 없어야 한다
    if (!older.every((r) => r.status === 'completed' && (r.attempt === 1 || passed(r)))) return deny('RUN_NOT_PASSED');

    const jobs = await readAll(read, `/repos/${t.repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=${PAGE}`, 'jobs', t.headSha);
    check(jobs.every((j) => j.run_id === run.id && j.run_attempt === run.attempt));
    const [job, extra] = jobs.filter((j) => j.name === CI_VERIFY_JOB);
    if (!job || extra || !passed(job)) return deny('JOB_NOT_PASSED');

    if (JSON.stringify(await readRuns(read, t)) !== JSON.stringify(runs)) return deny('RUNS_CHANGED');
    return { ok: true as const, value: { ...t, runId: run.id, runAttempt: run.attempt, verifyJobId: job.id as number,
                                         scope: 'ci_candidate_only' as const } };
  } catch {
    return deny('UNREADABLE');
  }
}
