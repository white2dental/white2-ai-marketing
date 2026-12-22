import { expect, it } from 'vitest';
import { observeVerifiedCi } from '../netlify/lib/devloop/ciObservation';
import { GitHubRestReader } from '../netlify/lib/devloop/github';

const [HEAD, BASE, OTHER, MERGE] = [...'abcd'].map((c) => c.repeat(40));
const WF = '.github/workflows/devloop-ci.yml';
const target = { repo: 'e/r', pr: 9, branch: 'dev', headSha: HEAD, baseSha: BASE };
const repo = { full_name: 'e/r' };
const done = { status: 'completed', conclusion: 'success', head_sha: HEAD, run_attempt: 1 };
const prs = (...n: number[]) => ({ pull_requests: n.map((number) => ({ number })) });
const run = { ...done, id: 3, name: 'devloop-ci', path: WF, event: 'pull_request', ...prs(9) };
const job = { ...done, id: 70, name: 'verify', run_id: 3 };
const pending = { status: 'in_progress', conclusion: null };
const failure = { conclusion: 'failure' };

type Api = Record<string, unknown>;
const RUNS = 'actions/runs?head_sha=H&per_page=20';
const JOBS = 'actions/runs/3/attempts/1/jobs?per_page=50';
const runs = (rows: object[], total: unknown = rows.length): Api => ({ [RUNS]: { total_count: total, workflow_runs: rows.map((r) => ({ ...run, ...r })) } });
const jobs = (rows: object[], total: unknown = rows.length, key = JOBS): Api => ({ [key]: { total_count: total, jobs: rows.map((r) => ({ ...job, ...r })) } });
const branch = (name: string, sha: string): Api => ({ [`branches/${name}`]: { commit: { sha } } });
const blob = (ref: string, sha = OTHER): Api => ({ [`contents/${WF}?ref=${ref}`]: { type: 'file', sha } });
const pull = (head: object = {}, ref = 'main', state = 'open'): Api => ({ 'pulls/9': { state, head: { sha: HEAD, ref: 'dev', repo, ...head }, base: { ref, repo } } });
const compare = (o: object = {}): Api => ({ 'compare/main...H?per_page=1': { merge_base_commit: { sha: BASE }, status: 'ahead', behind_by: 0, ...o } });
const merge = (...parents: string[]): Api => ({ 'git/commits/M': { sha: MERGE, parents: parents.map((sha) => ({ sha })) } });
const fetched = (pr = 9) => ` [command]/usr/bin/git fetch origin +${MERGE}:refs/remotes/pull/${pr}/merge\n`;
const log = (step: string, rest = '##[group]Run x\n', uses = 'actions/checkout@v4'): Api => ({ LOG: `##[group]Run ${uses}\n${step}${rest}` });
const rerun = (o: object = {}): Api => ({ ...runs([{ run_attempt: 2, ...o }]), ...jobs([{ id: 71, run_attempt: 2 }], 1, JOBS.replace('s/1', 's/2')) });
const newer: Api = { ...runs([{}, { id: 4 }]), ...jobs([{ id: 72, run_id: 4 }], 1, JOBS.replace('3', '4')) };
const healthy: Api = { ...pull(), ...compare(), ...branch('dev', HEAD), ...branch('main', BASE), ...blob('H'), ...blob('B'),
  ...runs([{}]), ...jobs([{}]), ...log(fetched()), ...merge(BASE, HEAD) };

/** key 의 nth 번째 응답 직후 change 적용 */
async function observe(start: Api = {}, at: readonly [key: string, nth: number, change: Api] = ['', 0, {}], t: object = {}) {
  let state: Api = { ...healthy, ...start };
  const calls: string[] = [];
  const reader = new GitHubRestReader('mock', async (url, init) => {
    expect(init.method).toBe('GET');
    const key = url.replace('https://api.github.com/repos/e/r/', '').replace(HEAD, 'H').replace(BASE, 'B').replace(MERGE, 'M');
    calls.push(key);
    if (key.endsWith('/logs')) return new Response(state.LOG as string, { status: state.LOG ? 206 : 410 });
    const body = state[key];
    if (at[0] === key && calls.filter((c) => c === key).length === at[1]) state = { ...state, ...at[2] };
    return Response.json(body ?? null, { status: body ? 200 : 404 });
  });
  return { result: await observeVerifiedCi(reader, { ...target, ...t }), calls };
}

it('검수는 판정하지 않으며 실행 목록으로 끝난다', async () => {
  const { result, calls } = await observe();
  expect(result).toEqual({ ok: true, value: { ...target, workflowBlob: OTHER, runId: 3, runAttempt: 1, verifyJobId: 70, runs: '3:1', mergeSha: MERGE, reviewApproval: 'not_evaluated' } });
  expect(calls.slice(-3)).toEqual([RUNS, JOBS, RUNS]);
});

// 끝난 재실행, 다른 PR, 취소된 이전 실행
it.each([
  [rerun(), '3:2'], [runs([{}, { id: 4, ...failure, ...prs(8) }]), '3:1'], [runs([{}, { id: 2, conclusion: 'cancelled' }]), '3:1,2:1'],
])('허용 %#', async (start, seen) => {
  expect((await observe(start)).result).toMatchObject({ ok: true, value: { runId: 3, runs: seen } });
});

const denied: Record<string, Api[]> = {
  TARGET_MISMATCH: [{ 'pulls/9': null }, pull({}, 'main', 'closed'), pull({ sha: OTHER }), pull({ ref: 'y' }), pull({ repo: null }), pull({}, 'x'),
    branch('dev', OTHER), branch('main', OTHER), compare({ behind_by: 1 }), compare({ merge_base_commit: { sha: OTHER } })],
  WORKFLOW_UNTRUSTED: [blob('H', HEAD)],
  CI_NOT_PASSED: [
    runs([]), rerun(pending),
    ...[{ head_sha: OTHER }, { event: 'push' }, { path: 'x' }, { name: 'x' }, { conclusion: 'skipped' }, prs(), prs(8), prs(8, 9)].map((o) => runs([o])),
    ...[pending, failure, prs()].map((o) => runs([{}, { id: 4, ...o }])),
    ...[pending, failure].map((o) => runs([{}, { id: 2, run_attempt: 2, ...o }])),
    jobs([]), jobs([{}, { id: 71 }]),
    ...[{ name: 'x' }, { conclusion: 'skipped' }, pending, { run_id: 4 }, { run_attempt: 2 }, { head_sha: OTHER }].map((o) => jobs([o])),
  ],
  CI_BASE_UNPROVEN: [
    // 이전 base 에서 성공한 뒤 head 그대로 main 만 전진(목록의 base 는 현재 값)
    { ...merge(OTHER, HEAD), ...runs([{ pull_requests: [{ number: 9, base: { ref: 'main', sha: BASE } }] }]) },
    merge(BASE, OTHER), merge(BASE), { 'git/commits/M': null }, { LOG: null }, log(''), log(fetched() + fetched()), log(fetched(8)),
    // 잘림, 다른 첫 단계, PR 코드가 흉내 낸 줄
    log(fetched(), ''), log(fetched(), undefined, 'x'), log('', `##[group]Run x\n${fetched()}`),
  ],
  UNREADABLE: [runs([{}], 2), runs([{}], null), jobs([{}], 51), jobs([{}], null), runs([{ run_attempt: null }]), { [RUNS]: null }, { [JOBS]: null }],
};
it.each(Object.entries(denied).flatMap(([reason, starts]) => starts.map((s) => [reason, s] as const)))('거부 %s %#', async (reason, s) => {
  expect((await observe(s)).result).toEqual({ ok: false, reason });
});

it.each([{ headSha: 'main' }, { baseSha: 'main' }, { baseSha: HEAD }, { branch: 'main' }, { pr: 0 }])('대상 오류는 요청 없이 거부 %#', async (t) => {
  expect(await observe({}, undefined, t)).toEqual({ result: { ok: false, reason: 'INVALID_TARGET' }, calls: [] });
});

// 대상 재조회의 처음·끝과 마지막 CI 조회 중
const during = [['pulls/9', 2], ['branches/main', 2], [RUNS, 3], [JOBS, 2]] as const;
const older = (run_attempt: number) => runs([{}, { id: 2, run_attempt }]);
// 재실행 시작·성공, 새 실행, 이전 ID 재실행 성공
const changes = [[rerun(pending)], [rerun()], [newer], [older(2), older(1)]] as const;
it.each(during.flatMap(([key, nth]) => changes.map((c) => [key, nth, ...c] as const)))('재실행 탐지: %s %#', async (key, nth, change, start?: Api) => {
  expect((await observe(start, [key, nth, change])).result).toEqual({ ok: false, reason: 'CI_MOVED' });
});

it.each([
  ...[pull({ sha: OTHER }), pull({}, 'x'), branch('dev', OTHER), branch('main', OTHER)].map((c) => [RUNS, 2, c, 'TARGET_MOVED'] as const),
  [JOBS, 1, rerun(), 'CI_NOT_PASSED'] as const, ['branches/main', 2, jobs([]), 'CI_MOVED'] as const,
])('도중 변경 거부: %s #%i', async (key, nth, change, reason) => {
  expect((await observe({}, [key, nth, change])).result).toEqual({ ok: false, reason });
});
