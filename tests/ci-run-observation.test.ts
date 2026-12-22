import { expect, it } from 'vitest';
import { observeCiRun, type CiRunTarget } from '../netlify/lib/devloop/ciRunObservation';

const [HEAD, OTHER] = [...'ab'].map((c) => c.repeat(40));
const target = { repo: 'e/r', pr: 9, branch: 'dev', headSha: HEAD };
const repo = { full_name: 'e/r' };
const prs = (...n: number[]) => ({ pull_requests: n.map((number) => ({ number })) });
const done = { status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 };
const run = { ...done, id: 3, name: 'devloop-ci', path: '.github/workflows/devloop-ci.yml', event: 'pull_request',
  head_branch: 'dev', repository: repo, head_repository: repo, ...prs(9) };
const job = { ...done, id: 70, name: 'verify', run_id: 3 };
const pending = { status: 'in_progress', conclusion: null };
const failure = { conclusion: 'failure' };

const RUNS = `/repos/e/r/actions/runs?head_sha=${HEAD}&per_page=100`;
const jobsPath = (id = 3, attempt = 1) => `/repos/e/r/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`;
const runs = (rows: object[], total_count: unknown = rows.length) => ({ total_count, workflow_runs: rows.map((r) => ({ ...run, ...r })) });
const jobs = (rows: object[], total_count: unknown = rows.length) => ({ total_count, jobs: rows.map((r) => ({ ...job, ...r })) });

interface Case { first?: unknown; job?: unknown; jobAt?: string; again?: unknown; status?: number }
/** 호출 순서대로 응답한다. 예상 밖 경로는 404 */
async function observe({ first = runs([{}]), job: j = jobs([{}]), jobAt = jobsPath(), again = first, status = 200 }: Case = {}, t: object = {}) {
  const calls: string[] = [];
  const result = await observeCiRun(async (path) => {
    calls.push(path);
    const body = path === jobAt ? j : path === RUNS ? (calls.length === 1 ? first : again) : null;
    return { status: body === null ? 404 : status, body };
  }, { ...target, ...t } as CiRunTarget);
  return { result, calls };
}

it('성공: 목록 → 정확한 attempt 의 job → 목록 재조회, 후보 일관성만 반환', async () => {
  const { result, calls } = await observe();
  expect(result).toEqual({ ok: true, value: { ...target, runId: 3, runAttempt: 1, verifyJobId: 70, scope: 'ci_candidate_only' } });
  expect(calls).toEqual([RUNS, jobsPath(), RUNS]);
});

it.each<[string, Case, object]>([
  ['재실행 성공', { first: runs([{ run_attempt: 2 }]), jobAt: jobsPath(3, 2), job: jobs([{ id: 71, run_attempt: 2 }]) }, { runAttempt: 2, verifyJobId: 71 }],
  ['순서와 무관하게 가장 큰 ID', { first: runs([{ ...failure }, { id: 4 }]), jobAt: jobsPath(4), job: jobs([{ run_id: 4 }]) }, { runId: 4 }],
  ['이전 실행 취소', { first: runs([{}, { id: 2, conclusion: 'cancelled' }]) }, { runId: 3 }],
  ['이전 실행 재실행 성공', { first: runs([{}, { id: 2, run_attempt: 2 }]) }, { runId: 3 }],
  ['다른 PR·워크플로·이벤트의 실패는 무관', { first: runs([{}, { id: 4, ...failure, ...prs(8) }, { id: 5, ...pending, path: 'x' }, { id: 6, ...failure, event: 'push' }]) }, { runId: 3 }],
  ['다른 job 은 무관', { job: jobs([{}, { id: 71, name: 'x', ...failure }]) }, { verifyJobId: 70 }],
])('허용: %s', async (_, c, value) => {
  expect((await observe(c)).result).toMatchObject({ ok: true, value });
});

const full = Array.from({ length: 101 }, (_, i) => ({ id: i + 1 }));
const denied: Record<string, Case[]> = {
  RUN_NOT_PASSED: [
    runs([]),
    ...[{ event: 'push' }, { path: 'x' }, { name: 'x' }, { head_branch: 'x' }, { head_repository: null }, { head_repository: { full_name: 'f/r' } },
      { conclusion: 'skipped' }, { pull_requests: null }, prs(), prs(8), prs(8, 9), pending].map((o) => runs([o])),
    // 최신이 진행·실패·PR 불명
    ...[pending, failure, prs()].map((o) => runs([{}, { id: 4, ...o }])),
    // 이전 ID 의 재실행이 진행·실패, 또는 첫 실행이 아직 진행
    ...[{ run_attempt: 2, ...pending }, { run_attempt: 2, ...failure }, pending].map((o) => runs([{}, { id: 2, ...o }])),
  ].map((first) => ({ first })),
  JOB_NOT_PASSED: [jobs([]), jobs([{}, { id: 71 }]), ...[{ name: 'x' }, { conclusion: 'skipped' }, failure, pending].map((o) => jobs([o]))].map((j) => ({ job: j })),
  UNREADABLE: [
    ...[null, [], {}, { total_count: 0, workflow_runs: {} }, { total_count: 1, workflow_runs: [null] },
      runs([{}], 2), runs([{}], 0), runs([{}], '1'), runs(full), runs([{}, {}]),
      ...[{ id: '3' }, { id: 0 }, { run_attempt: null }, { run_attempt: 0 }, { head_sha: OTHER }, { status: null }, { conclusion: null },
        { status: 'queued' }, { name: null }, { path: null }, { event: 1 }, { repository: { full_name: 'x/y' } },
        { pull_requests: {} }, { pull_requests: [{ number: '9' }] }].map((o) => runs([o])),
    ].map((first) => ({ first })),
    ...[null, jobs([{}], 2), jobs(full), jobs([{}, {}]), jobs([{}, { name: 'x' }]),
      ...[{ run_id: 4 }, { run_attempt: 2 }, { head_sha: OTHER }, { conclusion: null }].map((o) => jobs([o]))].map((j) => ({ job: j })),
    ...[null, runs([{}], 2)].map((again) => ({ again })),
    { status: 206 }, { status: 500 },
  ],
  // job 조회 도중: 같은 ID 재실행 시작·성공, 새 실행, 이전 ID 재실행 성공, 결론·PR 연결 변화, 사라짐
  RUNS_CHANGED: [
    ...[[{ run_attempt: 2, ...pending }], [{ run_attempt: 2 }], [{}, { id: 4 }], [{}, { id: 2 }], [failure], [prs(8, 9)], []].map((r) => ({ again: runs(r) })),
    { first: runs([{}, { id: 2, ...failure }]), again: runs([{}, { id: 2, run_attempt: 2 }]) },
  ],
};
it.each(Object.entries(denied).flatMap(([reason, cs]) => cs.map((c) => [reason, c] as const)))('거부: %s %#', async (reason, c) => {
  expect((await observe(c)).result).toEqual({ ok: false, reason });
});

it('전송 예외는 UNREADABLE', async () => {
  expect(await observeCiRun(() => Promise.reject(new Error('x')), target)).toEqual({ ok: false, reason: 'UNREADABLE' });
});

it.each([{ headSha: 'main' }, { headSha: [HEAD] }, { pr: 0 }, { pr: '9' }, { branch: '' }, { repo: 'e' }, { repo: '../r' }, { repo: 'e/..' }])('대상 오류는 호출 없이 거부 %#', async (t) => {
  expect(await observe({}, t)).toEqual({ result: { ok: false, reason: 'INVALID_TARGET' }, calls: [] });
});
