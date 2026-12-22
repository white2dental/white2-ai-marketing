import { expect, it } from 'vitest';
import { observeVerifiedCi } from '../netlify/lib/devloop/ciObservation';
import { GitHubRestReader } from '../netlify/lib/devloop/github';

const [HEAD, BASE, OTHER] = ['a', 'b', 'c'].map((c) => c.repeat(40));
const WF = '.github/workflows/devloop-ci.yml';
const target = { repo: 'example/repo', pr: 9, branch: 'dev-x', headSha: HEAD, baseSha: BASE };
const repo = { full_name: target.repo };
const done = { status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 };
const run = { ...done, id: 3, name: 'devloop-ci', path: WF, event: 'pull_request', pull_requests: [{ number: 9 }] };
const job = { ...done, id: 70, name: 'verify', run_id: 3 };

/** 요청 경로(HEAD → H, BASE → B) → 응답 */
type Api = Record<string, unknown>;
const RUNS = 'actions/runs?head_sha=H&per_page=20';
const JOBS = 'actions/runs/3/attempts/1/jobs?per_page=50';
const runs = (rows: object[], total_count: unknown = rows.length): Api => ({ [RUNS]: { total_count, workflow_runs: rows.map((r) => ({ ...run, ...r })) } });
const jobs = (rows: object[], total_count: unknown = rows.length, key = JOBS): Api => ({ [key]: { total_count, jobs: rows.map((r) => ({ ...job, ...r })) } });
const branch = (name: string, sha: string): Api => ({ [`branches/${name}`]: { commit: { sha } } });
const blob = (ref: string, sha: string): Api => ({ [`contents/${WF}?ref=${ref}`]: { type: 'file', sha } });
const pull = (head: object = {}, o: object = {}): Api =>
  ({ 'pulls/9': { state: 'open', head: { sha: HEAD, ref: 'dev-x', repo, ...head }, base: { ref: 'main', repo }, ...o } });
const compare = (o: object = {}): Api =>
  ({ 'compare/main...H?per_page=1': { merge_base_commit: { sha: BASE }, status: 'ahead', ahead_by: 1, behind_by: 0, ...o } });
const rerun = (o: object = {}): Api => ({ ...runs([{ run_attempt: 2, ...o }]), ...jobs([{ id: 71, run_attempt: 2 }], 1, JOBS.replace('attempts/1', 'attempts/2')) });
const newer: Api = { ...runs([{}, { id: 4 }]), ...jobs([{ id: 72, run_id: 4 }], 1, JOBS.replace('runs/3', 'runs/4')) };
const running = rerun({ status: 'in_progress', conclusion: null });
const healthy: Api = { ...pull(), ...compare(), ...branch('dev-x', HEAD), ...branch('main', BASE), ...blob('H', OTHER), ...blob('B', OTHER), ...runs([{}]), ...jobs([{}]) };

/** event: key 의 nth 번째 응답 직후 change 적용 */
async function observe(start: Api = {}, event?: { key: string; nth: number; change: Api }, t: object = {}) {
  let state: Api = { ...healthy, ...start };
  const calls: string[] = [];
  const methods = new Set<unknown>();
  const reader = new GitHubRestReader('mock', async (url, init) => {
    methods.add(init.method);
    const key = url.replace('https://api.github.com/repos/example/repo/', '').replace(HEAD, 'H').replace(BASE, 'B');
    calls.push(key);
    const body = state[key];
    if (event?.key === key && calls.filter((c) => c === key).length === event.nth) state = { ...state, ...event.change };
    return Response.json(body ?? null, { status: body ? 200 : 404 });
  });
  return { result: await observeVerifiedCi(reader, { ...target, ...t }), calls, methods };
}

it('GET 만 쓰고 검수는 판정하지 않으며 실행 목록으로 끝난다', async () => {
  const { result, calls, methods } = await observe();
  expect(result).toEqual({ ok: true, value: { ...target, workflowBlob: OTHER, runId: 3, runAttempt: 1, verifyJobId: 70, reviewApproval: 'not_evaluated' } });
  expect([...methods]).toEqual(['GET']);
  expect(calls.slice(-3)).toEqual([RUNS, JOBS, RUNS]);
});

it.each([
  ['끝난 재실행', rerun(), { runAttempt: 2, verifyJobId: 71 }],
  ['다른 PR 의 새 실행 무시', runs([{}, { id: 4, conclusion: 'failure', pull_requests: [{ number: 8 }] }]), { runId: 3 }],
  ['취소된 이전 실행 무시', runs([{}, { id: 2, conclusion: 'cancelled' }]), { runId: 3 }],
])('허용: %s', async (_, start, value) => {
  expect((await observe(start)).result).toMatchObject({ ok: true, value });
});

const denied: Record<string, Api[]> = {
  PR_MISMATCH: [{ 'pulls/9': null }, pull({}, { state: 'closed' }), pull({ sha: OTHER }), pull({ ref: 'y' }), pull({ repo: null }), pull({}, { base: { ref: 'dev', repo } })],
  HEAD_MISMATCH: [branch('dev-x', OTHER), { 'branches/dev-x': null }],
  BASE_MISMATCH: [branch('main', OTHER)],
  NOT_UP_TO_DATE: [compare({ status: 'diverged', behind_by: 1 }), compare({ merge_base_commit: { sha: OTHER } })],
  WORKFLOW_UNTRUSTED: [blob('H', HEAD), { [`contents/${WF}?ref=H`]: null }],
  CI_NOT_PASSED: [
    runs([]), running,
    ...[{ head_sha: OTHER }, { event: 'push' }, { path: 'x' }, { name: 'x' }, { conclusion: 'skipped' }, { pull_requests: [] },
      { pull_requests: [{ number: 8 }] }, { pull_requests: [{ number: 8 }, { number: 9 }] }].map((o) => runs([o])),
    // 더 새 실행
    ...[{ status: 'queued', conclusion: null }, { conclusion: 'failure' }, { pull_requests: [] }].map((o) => runs([{}, { id: 4, ...o }])),
    // 이전 ID 의 재실행
    ...[{ status: 'in_progress', conclusion: null }, { conclusion: 'failure' }].map((o) => runs([{}, { id: 2, run_attempt: 2, ...o }])),
    jobs([]), jobs([{}, { id: 71 }]),
    ...[{ name: 'x' }, { conclusion: 'skipped' }, { status: 'in_progress', conclusion: null }, { run_id: 4 }, { run_attempt: 2 }, { head_sha: OTHER }].map((o) => jobs([o])),
  ],
  UNREADABLE: [runs([{}], 2), runs([{}], null), jobs([{}], 51), jobs([{}], null), runs([{ run_attempt: null }]), runs([{ pull_requests: null }]), { [RUNS]: null }, { [JOBS]: null }],
};
it.each(Object.entries(denied).flatMap(([reason, starts]) => starts.map((s) => [reason, s] as const)))('거부 %s %#', async (reason, start) => {
  expect((await observe(start)).result).toEqual({ ok: false, reason });
});

it.each([{ headSha: 'main' }, { baseSha: 'main' }, { baseSha: HEAD }, { branch: 'main' }, { pr: 0 }])('대상 오류는 요청 없이 거부 %#', async (t) => {
  const { result, calls } = await observe({}, undefined, t);
  expect(result).toEqual({ ok: false, reason: 'INVALID_TARGET' });
  expect(calls).toEqual([]);
});

// 대상 재조회의 처음(PR)·끝(main)과 마지막 CI 조회 중의 재실행
const during = [['pulls/9', 2], ['branches/main', 2], [RUNS, 3], [JOBS, 2]] as const;
const changes = [['시작', running], ['성공', rerun()], ['새 실행', newer]] as const;
it.each(during.flatMap(([key, nth]) => changes.map(([what, change]) => [key, nth, what, change] as const)))(
  '재조회 중 재실행 탐지: %s #%i %s', async (key, nth, _, change) => {
    expect((await observe({}, { key, nth, change })).result).toEqual({ ok: false, reason: 'CI_MOVED' });
  });

it.each([
  ['PR head', pull({ sha: OTHER })], ['PR base', pull({}, { base: { ref: 'dev', repo } })], ['PR 닫힘', pull({}, { state: 'closed' })],
  ['브랜치 머리', branch('dev-x', OTHER)], ['main', branch('main', OTHER)], ['merge-base', compare({ behind_by: 1 })],
])('첫 CI 확인 뒤 대상 변경 거부: %s', async (_, change) => {
  expect((await observe({}, { key: RUNS, nth: 2, change })).result).toEqual({ ok: false, reason: 'TARGET_MOVED' });
});

it.each([
  ['첫 job 조회 중 재실행', JOBS, 1, rerun(), 'CI_NOT_PASSED'], ['마지막 job 누락', 'branches/main', 2, jobs([]), 'CI_MOVED'],
])('거부: %s', async (_, key, nth, change, reason) => {
  expect((await observe({}, { key, nth, change })).result).toEqual({ ok: false, reason });
});
