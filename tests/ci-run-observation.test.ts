import { expect, it } from 'vitest';
import { observeCiRun, type CiRunTarget } from '../netlify/lib/devloop/ciRunObservation';

const [HEAD, OTHER] = [...'ab'].map((c) => c.repeat(40));
const target = { repo: 'e/r', pr: 9, branch: 'dev', headSha: HEAD };
const repo = { full_name: 'e/r' };
const CI = '.github/workflows/devloop-ci.yml';
const prs = (...n: number[]) => ({ pull_requests: n.map((number) => ({ number })) });
const at = (minute: unknown) => ({ created_at: `2026-01-01T00:0${minute}:00Z` });
const done = { status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 };
const run = { ...done, ...at(3), id: 3, name: 'devloop-ci', path: CI, workflow_id: 50, event: 'pull_request',
  head_branch: 'dev', repository: repo, head_repository: repo, ...prs(9) };
const job = { ...done, id: 70, name: 'verify', run_id: 3 };
const pending = { status: 'in_progress', conclusion: null };
const failure = { conclusion: 'failure' };
const badState = [{ conclusion: 'typo' }, { conclusion: 'Success' }, { conclusion: ['success'] }, { conclusion: null }, { status: 'typo', conclusion: null },
  { status: null, conclusion: null }, { status: 'queued' }];
const other = { path: '.github/workflows/x.yml', workflow_id: 51 };

const RUNS = `/repos/e/r/actions/runs?head_sha=${HEAD}&per_page=100`;
const jobsPath = (id = 3, attempt = 1) => `/repos/e/r/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`;
const runs = (rows: object[], total_count: unknown = rows.length) => ({ total_count, workflow_runs: rows.map((r) => ({ ...run, ...r })) });
const jobs = (rows: object[], total_count: unknown = rows.length) => ({ total_count, jobs: rows.map((r) => ({ ...job, ...r })) });
/** 성공한 3 + ID 순서대로 생성된 실행들 */
const withRuns = (...rows: Record<string, unknown>[]) => runs([{}, ...rows.map((r) => ({ ...at(r.id), ...r }))]);
const many = (length: number, o = {}) => Array.from({ length }, (_, i) => ({ ...o, id: i + 100 }));

interface Case { first?: unknown; job?: unknown; jobAt?: string; again?: unknown; status?: number; links?: unknown[] }
async function observe({ first = runs([{}]), job: j = jobs([{}]), jobAt = jobsPath(), again = first, status = 200, links = [null, null, null] }: Case = {}, t = {}) {
  const calls: string[] = [];
  const result = await observeCiRun(async (path) => {
    const link = links[calls.push(path) - 1] as null;
    return { status, link, body: path === jobAt ? j : path === RUNS ? (calls.length === 1 ? first : again) : null };
  }, { ...target, ...t } as CiRunTarget);
  return { result, calls };
}

it('목록 → 정확한 attempt job → 재조회', async () => {
  const { result, calls } = await observe();
  expect(result).toEqual({ ok: true, value: { ...target, runId: 3, runAttempt: 1, verifyJobId: 70, scope: 'ci_candidate_only' } });
  expect(calls).toEqual([RUNS, jobsPath(), RUNS]);
});

it.each<[string, Case, object?]>([
  ['재실행 성공', { first: runs([{ run_attempt: 2 }]), jobAt: jobsPath(3, 2), job: jobs([{ id: 71, run_attempt: 2 }]) }, { runAttempt: 2, verifyJobId: 71 }],
  ['목록 순서 무관', { first: runs([failure, { id: 4, ...at(4) }]), jobAt: jobsPath(4), job: jobs([{ run_id: 4 }]) }, { runId: 4 }],
  ['ID·생성 순서 역전', { first: runs([{ id: 4, ...at(1), ...failure }, {}]) }],
  ['저장소·ref 경로', { first: runs([{ path: `e/r/${CI}@refs/pull/9/merge` }]) }],
  ['정확히 100개', { first: runs([{}, ...many(99, other)]), job: jobs([{}, ...many(99, { name: 'x' })]) }],
  ['이전 취소·재실행 성공', { first: withRuns({ id: 1, conclusion: 'cancelled' }, { id: 2, run_attempt: 2 }) }],
  ['무관한 실행', { first: withRuns({ id: 4, ...failure, ...prs(8) }, { id: 5, ...pending, ...other }, { id: 6, ...failure, event: 'push' },
    { id: 7, ...failure, ...other, path: `f/r/${CI}@main` }, { id: 8, ...failure, ...other, path: 'dynamic/x' }) }],
  ['이전 실행의 계약 내 결론', { first: withRuns(...['neutral', 'skipped', 'timed_out', 'action_required', 'stale'].map((conclusion, i) => ({ id: i + 10, ...at(i % 3), conclusion }))) }],
  ['무관한 job', { job: jobs([{}, { id: 71, name: 'x', ...failure }]) }],
])('허용: %s', async (_, c, value = { runId: 3, verifyJobId: 70 }) => {
  expect((await observe(c)).result).toMatchObject({ ok: true, value });
});

const denied: Record<string, Case[]> = {
  RUN_NOT_PASSED: [
    runs([]),
    ...[{ event: 'push' }, other, { name: 'x' }, { head_branch: 'x' }, { head_repository: null }, { head_repository: { full_name: 'f/r' } },
      { conclusion: 'skipped' }, { pull_requests: null }, prs(), prs(8), prs(8, 9), pending].map((o) => runs([o])),
    // ref·작은 ID 의 최신 실패
    ...[pending, failure, prs(), { ...failure, path: `${CI}@main` }, { ...failure, path: `e/r/${CI}@main` }].map((o) => withRuns({ id: 4, ...o })),
    withRuns({ id: 2, ...at(4), ...failure }),
    // 이전 실행 경합
    ...[{ run_attempt: 2, ...pending }, { run_attempt: 2, ...failure }, pending].map((o) => withRuns({ id: 2, ...o })),
  ].map((first) => ({ first })),
  LATEST_AMBIGUOUS: [{}, failure].map((o) => ({ first: withRuns({ id: 4, ...at(3), ...o }) })),
  JOB_NOT_PASSED: [jobs([]), jobs([{}, { id: 71 }]), ...[{ name: 'x' }, { conclusion: 'skipped' }, failure, pending].map((o) => jobs([o]))].map((j) => ({ job: j })),
  UNREADABLE: [
    ...[null, [], {}, { total_count: 1, workflow_runs: [null] },
      runs([{}], 2), runs([{}], '1'), runs(many(101)), runs(many(100), 101), runs([{}, {}]),
      withRuns({ id: 4, workflow_id: 51 }), withRuns({ id: 4, path: other.path }),
      ...[{ id: '3' }, { run_attempt: 0 }, { head_sha: OTHER }, ...badState, { name: null }, { path: null }, { path: 'x' }, { path: `${CI}@` }, { workflow_id: null }, { event: 1 },
        ...[null, '2026-01-01', '2026-02-30T00:00:00Z'].map((created_at) => ({ created_at })),
        { repository: { full_name: 'x/y' } }, { pull_requests: {} }, { pull_requests: [{ number: '9' }] }].map((o) => runs([o])),
    ].map((first) => ({ first })),
    ...[null, jobs([{}], 2), jobs(many(101)), jobs(many(100), 101), jobs([{}, {}]), jobs([{}, { name: 'x' }]),
      ...[{ run_id: 4 }, { run_attempt: 2 }, { head_sha: OTHER }, ...badState, { conclusion: 'stale' }].map((o) => jobs([o])),
      ...badState.map((o) => jobs([{}, { id: 71, name: 'x', ...o }]))].map((j) => ({ job: j })),
    // 이전 실행 오류: 둘 다·최초만·재조회만
    ...badState.map((o) => withRuns({ id: 2, ...o })).flatMap((bad) => [{ first: bad }, { first: bad, again: withRuns({ id: 2 }) }, { first: withRuns({ id: 2 }), again: bad }]),
    ...[null, runs([{}], 2)].map((again) => ({ again })),
    { status: 206 }, { status: 500 },
    // 다음 페이지·Link 미전달
    ...['<https://x/?page=2>; rel="next"', undefined].flatMap((l) => [[l, null, null], [null, l, null], [null, null, l]]).map((links) => ({ links })),
  ],
  RUNS_CHANGED: [
    ...[[{ run_attempt: 2, ...pending }], [{ run_attempt: 2 }], [{}, { id: 4, ...at(4) }], [failure], [at(4)], [prs(8, 9)], []].map((r) => ({ again: runs(r) })),
    { first: withRuns({ id: 2, ...failure }), again: withRuns({ id: 2, run_attempt: 2 }) },
  ],
};
it.each(Object.entries(denied).flatMap(([reason, cs]) => cs.map((c) => [reason, c] as const)))('거부: %s %#', async (reason, c) => {
  expect((await observe(c)).result).toEqual({ ok: false, reason });
});

it('전송 예외', async () => {
  expect(await observeCiRun(() => Promise.reject(new Error('x')), target)).toEqual({ ok: false, reason: 'UNREADABLE' });
});

it.each([{ headSha: 'main' }, { headSha: [HEAD] }, { pr: 0 }, { pr: '9' }, { branch: '' }, { repo: 'e' }, { repo: '../r' }, { repo: 'e/..' }])('대상 오류 %#', async (t) => {
  expect(await observe({}, t)).toEqual({ result: { ok: false, reason: 'INVALID_TARGET' }, calls: [] });
});
