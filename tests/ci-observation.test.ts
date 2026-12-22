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
const list = (key: string, field: string, base: object, rows: object[], total_count: unknown): Api =>
  ({ [key]: { total_count, [field]: rows.map((r) => ({ ...base, ...r })) } });
const runs = (rows: object[], total: unknown = rows.length) => list(RUNS, 'workflow_runs', run, rows, total);
const jobs = (rows: object[], total: unknown = rows.length, key = JOBS) => list(key, 'jobs', job, rows, total);
const branch = (name: string, sha: string) => ({ [`branches/${name}`]: { commit: { sha } } });
const blob = (ref: string, sha = OTHER) => ({ [`contents/${WF}?ref=${ref}`]: { type: 'file', sha } });
const pull = (head: object = {}, ref = 'main', state = 'open') => ({ 'pulls/9': { state, head: { sha: HEAD, ref: 'dev', repo, ...head }, base: { ref, repo } } });
const events = (...names: string[]) => ({ 'issues/9/events?per_page=100': names.map((event) => ({ event })) });
const compare = (o: object = {}) => ({ 'compare/main...H?per_page=1': { merge_base_commit: { sha: BASE }, status: 'ahead', ...o } });
const merge = (...parents: string[]) => ({ 'git/commits/M': { sha: MERGE, parents: parents.map((sha) => ({ sha })) } });
const fetched = (pr = 9) => ` [command]/usr/bin/git fetch origin +${MERGE}:refs/remotes/pull/${pr}/merge\n`;
const log = (step: string, rest = '##[group]Run x\n', uses = 'actions/checkout@v4'): Api => ({ LOG: `##[group]Run ${uses}\n${step}${rest}` });
const rerun = (o: object = {}) => ({ ...runs([{ run_attempt: 2, ...o }]), ...jobs([{ id: 71, run_attempt: 2 }], 1, JOBS.replace('s/1', 's/2')) });
const newer: Api = { ...runs([{}, { id: 4 }]), ...jobs([{ id: 72, run_id: 4 }], 1, JOBS.replace('3', '4')) };
const healthy: Api = { ...pull(), ...events('renamed'), ...compare(), ...branch('dev', HEAD), ...branch('main', BASE), ...blob('H'), ...blob('B'),
  ...runs([{}]), ...jobs([{}]), ...log(fetched()), STATUS: 200, ...merge(BASE, HEAD) };

/** nth 번째 key 응답 직후 change 적용 */
async function observe(start: Api = {}, at: [string, number, Api] = ['', 0, {}], t: object = {}) {
  let state: Api = { ...healthy, ...start };
  const calls: string[] = [];
  const reader = new GitHubRestReader('mock', async (url, init) => {
    expect(init.method).toBe('GET');
    const key = url.replace('https://api.github.com/repos/e/r/', '').replace(HEAD, 'H').replace(BASE, 'B').replace(MERGE, 'M');
    calls.push(key);
    if (key.endsWith('/logs')) return new Response(state.LOG as BodyInit, { status: state.STATUS as number });
    const body = state[key];
    if (at[0] === key && calls.filter((c) => c === key).length === at[1]) state = { ...state, ...at[2] };
    return Response.json(body ?? null, { status: body ? 200 : 404 });
  });
  return { result: await observeVerifiedCi(reader, { ...target, ...t }), calls };
}
const denies = async (reason: string, ...args: Parameters<typeof observe>) =>
  expect((await observe(...args)).result).toEqual({ ok: false, reason });

it('성공', async () => {
  const { result, calls } = await observe();
  expect(result).toEqual({ ok: true, value: { ...target, workflowBlob: OTHER, runId: 3, runAttempt: 1, verifyJobId: 70, runs: '3:1', mergeSha: MERGE, reviewApproval: 'not_evaluated' } });
  expect(calls.slice(-3)).toEqual([RUNS, JOBS, RUNS]);
});

it('로그는 상한까지만 읽는다', async () => {
  let sent = 0;
  const LOG = new ReadableStream({ pull: (c) => { sent += 1; c.enqueue(new Uint8Array(16_384)); } });
  await denies('CI_BASE_UNPROVEN', { LOG });
  expect(sent).toBeLessThan(8);
});

it.each([
  [rerun(), '3:2'], [runs([{}, { id: 4, ...failure, ...prs(8) }]), '3:1'], [runs([{}, { id: 2, conclusion: 'cancelled' }]), '3:1,2:1'],
])('허용 %#', async (start, seen) => {
  expect((await observe(start)).result).toMatchObject({ ok: true, value: { runId: 3, runs: seen } });
});

it.each(Object.entries<Api[]>({
  TARGET_MISMATCH: [{ 'pulls/9': null }, pull({}, 'main', 'closed'), pull({ sha: OTHER }), pull({ ref: 'y' }), pull({ repo: null }), pull({}, 'x'),
    branch('dev', OTHER), branch('main', OTHER), compare({ status: 'diverged' }), compare({ merge_base_commit: { sha: OTHER } }),
    // main 과 SHA 가 같은 다른 브랜치에서 성공한 뒤 base ref 만 main 으로 바뀜
    events('base_ref_changed'), events('automatic_base_change_succeeded')],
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
    // 이전 base 에서 성공한 뒤 main 만 전진
    merge(OTHER, HEAD), merge(BASE, OTHER), merge(BASE), { 'git/commits/M': null }, log(''), log(fetched() + fetched()), log(fetched(8)),
    // 잘림, 다른 단계, PR 코드의 흉내
    { STATUS: 206 }, { STATUS: 410 }, log(fetched() + 'x'.repeat(65_536)), log(fetched(), ''), log(fetched(), undefined, 'x'), log('', `##[group]Run x\n${fetched()}`),
  ],
  UNREADABLE: [runs([{}], 2), runs([{}], null), jobs([{}], 51), runs([{ run_attempt: null }]), { [RUNS]: null }, { [JOBS]: null },
    events(...Array<string>(100).fill('x')), { 'issues/9/events?per_page=100': null }],
}).flatMap(([reason, starts]) => starts.map((s) => [reason, s] as const)))('거부 %s %#', denies);

it.each([{ headSha: 'main' }, { baseSha: 'main' }, { baseSha: HEAD }, { branch: 'main' }, { pr: 0 }])('대상 오류 %#', (t) => denies('INVALID_TARGET', {}, undefined, t));

type Case = [string, number, string, Api, Api?];
const older = (run_attempt: number) => runs([{}, { id: 2, run_attempt }]);
// 재실행 시작·성공, 새 실행, 이전 ID 재실행 성공
const changes: Array<[Api, Api?]> = [[rerun(pending)], [rerun()], [newer], [older(2), older(1)]];
it.each<Case>([
  // 대상 재조회·마지막 CI 조회 중
  ...([['pulls/9', 2], ['branches/main', 2], [RUNS, 3], [JOBS, 2]] as const).flatMap(([key, nth]) => changes.map((c): Case => [key, nth, 'CI_MOVED', ...c])),
  ...[pull({ sha: OTHER }), pull({}, 'x'), events('base_ref_changed'), branch('dev', OTHER), branch('main', OTHER)].map((c): Case => [RUNS, 2, 'TARGET_MOVED', c]),
  [JOBS, 1, 'CI_NOT_PASSED', rerun()], ['branches/main', 2, 'CI_MOVED', jobs([])],
])('도중 변경 %s #%i %s', (key, nth, reason, change, start) => denies(reason, start, [key, nth, change]));
