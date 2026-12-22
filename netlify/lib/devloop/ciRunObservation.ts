/**
 * 같은 head 의 CI 관측(미연결): 실행 목록 → 최신 실행의 정확한 attempt job → 목록 재조회.
 * "CI 성공 후보"일 뿐 base·checkout·워크플로 blob·독립 검수·승인 증명이 아니다(승인 판정 연결 금지).
 * 마지막 조회 뒤 재실행은 알 수 없다.
 */
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

/** GET 1회. link 는 Link 헤더 원문(없을 때만 null) */
export type ReadGitHub = (path: string) => Promise<{ status: number; link: string | null; body: unknown }>;
export interface CiRunTarget { repo: string; pr: number; branch: string; headSha: string }
export type CiRunDenial = 'INVALID_TARGET' | 'UNREADABLE' | 'LATEST_AMBIGUOUS' | 'RUN_NOT_PASSED' | 'JOB_NOT_PASSED' | 'RUNS_CHANGED';

type Row = Record<string, unknown>;
const PAGE = 100;
/** 허용 상태·결론. 그 밖(startup_failure 포함)은 거부 */
const PENDING = ['queued', 'in_progress', 'waiting', 'requested', 'pending'];
const JOB_END = ['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required'];
const END = { workflow_runs: [...JOB_END, 'stale'], jobs: JOB_END };
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^(?!\.+\/)[\w.-]{1,100}\/(?!\.+$)[\w.-]{1,100}$/;
/** `[owner/repo/].github/workflows/x.yml[@ref]` 또는 `dynamic/...` */
const WORKFLOW = /^(?:dynamic\/.+|(?:([\w.-]+\/[\w.-]+)\/)?(\.github\/workflows\/[^/@]+\.ya?ml)(?:@[^\s@]+)?)$/;

const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isTime = (v: unknown): v is string => isText(v) && Date.parse(v) > 0 && new Date(v).toISOString() === v.replace('Z', '.000Z');
const passed = (r: Row) => r.status === 'completed' && r.conclusion === 'success';
const deny = (reason: CiRunDenial) => ({ ok: false as const, reason });

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error();
}

async function readAll(read: ReadGitHub, path: string, key: keyof typeof END, headSha: string): Promise<Row[]> {
  const { status, link, body } = await read(`${path}per_page=${PAGE}`);
  // Link 가 있거나 미전달(undefined)이면 완결 불명
  check(status === 200 && link === null && isRow(body));
  const rows = body[key];
  check(Array.isArray(rows) && rows.length <= PAGE && body.total_count === rows.length);
  for (const r of rows as unknown[]) {
    check(isRow(r) && isId(r.id) && isId(r.run_attempt) && r.head_sha === headSha && isText(r.name));
    check(r.status === 'completed' ? END[key].includes(r.conclusion as string) : PENDING.includes(r.status as string) && r.conclusion === null);
  }
  check(new Set(rows.map((r: Row) => r.id)).size === rows.length);
  return rows as Row[];
}

/** 이 PR 의 실행(PR 불명 포함), 생성 최신순(ID 순서는 미보장) */
async function readRuns(read: ReadGitHub, t: CiRunTarget) {
  const rows = await readAll(read, `/repos/${t.repo}/actions/runs?head_sha=${t.headSha}&`, 'workflow_runs', t.headSha);
  const all = rows.map((r) => {
    const { path, event, workflow_id: workflow, created_at: created, head_branch: branch, repository, head_repository: headRepo } = r;
    const prs = r.pull_requests ?? [];
    check(isText(path) && isText(event) && Array.isArray(prs) && prs.every((p) => isRow(p) && isId(p.number)));
    check(isRow(repository) && repository.full_name === t.repo && isId(workflow) && isTime(created));
    const m = WORKFLOW.exec(path);
    check(m !== null);
    const ci = m[2] === CI_WORKFLOW_PATH && (m[1] ?? t.repo).toLowerCase() === t.repo.toLowerCase();
    return { id: r.id as number, attempt: r.run_attempt as number, name: r.name, path, ci, workflow, created, event, branch, status: r.status,
             conclusion: r.conclusion, headRepo: isRow(headRepo) ? headRepo.full_name : null, prs: prs.map((p: Row) => p.number as number) };
  });
  // 경로와 workflow_id 가 어긋나면 거부
  const id = all.find((r) => r.ci)?.workflow;
  check(all.every((r) => r.ci === (r.workflow === id)));
  return all.filter((r) => r.ci && r.event === 'pull_request' && (r.prs.length === 0 || r.prs.includes(t.pr)))
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created) || b.id - a.id);
}

export async function observeCiRun(read: ReadGitHub, target: CiRunTarget) {
  const t = { ...target };
  if (!isText(t.repo) || !REPO.test(t.repo) || !isId(t.pr) || !isText(t.branch) || !isText(t.headSha) || !SHA.test(t.headSha)) return deny('INVALID_TARGET');
  try {
    const runs = await readRuns(read, t);
    const [run, ...older] = runs;
    if (run && older[0]?.created === run.created) return deny('LATEST_AMBIGUOUS');
    if (!run || !passed(run) || run.name !== CI_WORKFLOW_NAME || run.branch !== t.branch || run.headRepo !== t.repo || run.prs.length !== 1) {
      return deny('RUN_NOT_PASSED');
    }
    // 이전 실행도 완료여야 하고, 재실행됐다면 성공이어야 한다
    if (!older.every((r) => r.status === 'completed' && (r.attempt === 1 || passed(r)))) return deny('RUN_NOT_PASSED');

    const jobs = await readAll(read, `/repos/${t.repo}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?`, 'jobs', t.headSha);
    check(jobs.every((j) => j.run_id === run.id && j.run_attempt === run.attempt));
    const [job, extra] = jobs.filter((j) => j.name === CI_VERIFY_JOB);
    if (!job || extra || !passed(job)) return deny('JOB_NOT_PASSED');

    if (JSON.stringify(await readRuns(read, t)) !== JSON.stringify(runs)) return deny('RUNS_CHANGED');
    return { ok: true as const, value: { ...t, runId: run.id, runAttempt: run.attempt, verifyJobId: job.id as number, scope: 'ci_candidate_only' as const } };
  } catch {
    return deny('UNREADABLE');
  }
}
