import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { GitHubRestReader } from '../netlify/lib/devloop/github';
import { readChange } from '../netlify/lib/devloop/changeEvidence';

const [HEAD, BASE, OTHER] = ['a', 'b', 'c'].map((c) => c.repeat(40));
const WF = '.github/workflows/devloop-ci.yml';
const GIT = 'diff --git a/x b/x\n';
const INDEX = 'index 1111111..2222222 100644\n';
const FILE = `${GIT}${INDEX}--- a/x\n+++ b/x\n`;
const PATCH = '@@ -1,2 +1,2 @@\n 가\n-b\n+c';
const DIFF = `${FILE}${PATCH}\n`;
const file = (o: object = {}) => ({ filename: 'x', additions: 1, deletions: 1, patch: PATCH, ...o });
const [V1, V2] = ['x 644 1', 'x 644 2'];
const bound = { repo: 'example/repo', pr: 9, branch: 'dev-x', headSha: HEAD, baseSha: BASE };
const repo = { full_name: bound.repo };
const job = { name: 'verify', status: 'completed', conclusion: 'success', head_sha: HEAD, run_id: 3, run_attempt: 1 };
const run = { ...job, id: 3, name: 'devloop-ci', path: WF, event: 'pull_request', pull_requests: [{ number: 9 }] };
/** 키는 요청 경로(HEAD → H, BASE → B) */
const sha = (branch: string, s: string) => ({ [`branches/${branch}`]: { commit: { sha: s } } });
const blob = (ref: string, s: string) => ({ [`contents/${WF}?ref=${ref}`]: { type: 'file', sha: s } });
const diff = (d: string) => ({ 'compare/B...H': d });
const files = (...f: object[]) => ({ 'compare/B...H?per_page=1': { files: f } });
/** list: '경로 모드 blob' 을 쉼표로 나열 */
const tree = (ref: string, list: string, truncated = false) => ({ [`git/trees/${ref}?recursive=1`]: { truncated,
  tree: (list.match(/[^,]+/g) ?? []).map((e) => e.split(' ')).map(([path, m, c]) => ({ path, mode: m.padStart(6, '100'), sha: c.padEnd(40, c) })) } });
const runs = (...o: object[]) => ({ 'actions/runs?head_sha=H&per_page=20': { workflow_runs: o.map((x) => ({ ...run, ...x })) } });
const jobs = (o: object[], at = '3/attempts/1', total_count = o.length) =>
  ({ [`actions/runs/${at}/jobs?per_page=50`]: { total_count, jobs: o.map((x) => ({ ...job, ...x })) } });
const pr = (head: object, o: object = {}) => ({ 'pulls/9': { state: 'open', head: { sha: HEAD, ref: 'dev-x', repo, ...head }, base: { ref: 'main', repo }, ...o } });
const compared = (o: object) => ({ 'compare/main...H?per_page=1': { merge_base_commit: { sha: BASE }, status: 'ahead', ahead_by: 1, behind_by: 0, ...o } });
const ok: Record<string, unknown> = {
  ...compared({}), ...pr({}), ...sha('dev-x', HEAD), ...sha('main', BASE), ...files(file()), ...diff(DIFF), ...tree('B', V1), ...tree('H', V2),
  ...blob('H', OTHER), ...blob('B', OTHER), ...runs({}), ...jobs([{}]), ...jobs([{ run_attempt: 2 }], '3/attempts/2'), ...jobs([{ run_id: 4 }], '4/attempts/1'),
};
const methods = new Set<unknown>();
/** now: 응답 대체(null → 404), later: 두 번째 조회부터 */
const check = (now: object = {}, later: object = {}, t: object = {}) => {
  const seen = new Set<string>();
  const reader = new GitHubRestReader('mock', async (url, init) => {
    methods.add(init.method);
    const key = url.replace('https://api.github.com/repos/example/repo/', '').replace(HEAD, 'H').replace(BASE, 'B');
    const body = ({ ...ok, ...now, ...(seen.has(key) ? later : {}) } as typeof ok)[key];
    seen.add(key);
    return typeof body === 'string' ? new Response(body) : Response.json(body, { status: body ? 200 : 404 });
  });
  return readChange(reader, { ...bound, maxDiffBytes: 1000, ...t });
};

it('GET 만 쓰고 승인은 판정하지 않는다', async () => {
  const value = { ...bound, ciRunId: 3, ciRunAttempt: 1, ciWorkflowBlob: OTHER, reviewApproval: 'not_evaluated',
    diffBytes: Buffer.byteLength(DIFF), diffSha256: createHash('sha256').update(DIFF).digest('hex') };
  expect(await check()).toEqual({ ok: true, value });
  expect(await check(runs({ run_attempt: 2 }))).toEqual({ ok: true, value: { ...value, ciRunAttempt: 2 } });
  expect([...methods]).toEqual(['GET']);
});

const count = (additions: number, deletions: number, patch?: string) => file({ additions, deletions, patch });
const none = count(0, 0);
const NOEOL = '@@ -1 +1 @@\n--- a\n\\ No\n+++ b\n\\ No';
const [SECOND, Y] = [DIFF.replaceAll('/x', '/y'), file({ filename: 'y' })];
const NEW = `${GIT}new file mode 100644\nindex 0000000..`;
const MODES = 'old mode 100644\nnew mode 100755\n';
const row = (d: string, f: object, base = V1, head = V2) => [{ ...diff(d), ...files(f), ...tree('B', base), ...tree('H', head) }];
/** 권한만, 권한+내용 */
const chmod = (modes: string) => [row(GIT + modes, none, V1, 'x 755 1'),
  row(DIFF.replace(' 100644', '').replace('index', `${modes}index`), file(), V1, 'x 755 2')];
it.each([
  ...chmod(MODES), row(`${FILE}${NOEOL}\n`, count(1, 1, NOEOL)),
  [{ ...diff(DIFF + SECOND), ...files(file(), Y), ...tree('B', `${V1},y 644 1`), ...tree('H', `${V2},y 644 2`) }],
  row(`${NEW}e69de29\n`, none, '', 'x 644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'),
  row(`${NEW}2222222\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+b\n`, count(1, 0, '@@ -0,0 +1 @@\n+b'), ''),
  row(`${GIT}deleted file mode 100644\nindex 1111111..0000000\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-b\n`, count(0, 1, '@@ -1 +0,0 @@\n-b'), V1, ''),
])('온전한 diff %#', async (o) => expect(await check(o)).toMatchObject({ ok: true }));

const denied: Record<string, object[][]> = {
  PR_MISMATCH: [[{ 'pulls/9': null }], [pr({}, { state: 'closed' })], [pr({ sha: BASE })], [pr({ ref: 'y' })], [pr({ repo: null })],
    // 나머지가 모두 일치하는 비-main PR
    [{ ...pr({}, { base: { ref: 'dev', repo } }), ...sha('dev', BASE) }]],
  HEAD_MISMATCH: [[sha('dev-x', OTHER)], [{ 'branches/dev-x': null }]],
  BASE_MISMATCH: [[sha('main', OTHER)]],
  NOT_UP_TO_DATE: [[compared({ behind_by: 1 })], [compared({ merge_base_commit: { sha: OTHER } })]],
  DIFF_TOO_LARGE: [[diff('+'.repeat(1001))]],
  DIFF_EMPTY: [[diff(' ')]],
  DIFF_INCOMPLETE: [
    // 잘림, 마지막 파일·hunk 누락
    ...[DIFF.slice(0, -3), DIFF.slice(0, -1), `${DIFF}+d\n`, `${DIFF}\n`, DIFF.replace(' 가\n', ''), '<html>\n', DIFF + SECOND,
      DIFF.replace('+c', '+z'), DIFF.replaceAll('1,2', '5,2'), DIFF.replace('가', '\uFFFD'), DIFF.replace('644', '755'), DIFF.replace('..2', '..3')].map((d) => [diff(d)]),
    [files(file(), Y)], [files(count(2, 2, `${PATCH}\n@@ -9 +9 @@\n-d\n+e`))], [files(count(2, 1, PATCH))], [files(count(1, 1))], [tree('H', `${V2},y 644 1`)], row(DIFF, file(), V1, 'x 120000 2'),
    // 모드 줄 누락(둘 다·이전), 틀린 이전·이후 모드
    ...['', 'new mode 100755\n', MODES.replace('644', '600'), MODES.replace('755', '644')].flatMap(chmod),
    row(GIT + INDEX, none), row(`${GIT}${INDEX}Binary files a/x and b/x differ\n`, none),
    row(`${NEW}2222222\n`, none, ''), row('diff --git a/w b/x\nsimilarity index 100%\nrename from w\nrename to x\n', none, 'w 644 1'),
  ],
  CI_WORKFLOW_UNTRUSTED: [[blob('H', HEAD)], [{ [`contents/${WF}?ref=H`]: null }]],
  CI_NOT_PASSED: [[runs()], [runs({}, ...Array(19).fill({ name: 'x' }))],
    ...[{ head_sha: OTHER }, { event: 'push' }, { path: 'x' }, { pull_requests: [{ number: 8 }] }, { pull_requests: [{ number: 8 }, { number: 9 }] },
      { run_attempt: 2, status: 'in_progress' }, { run_attempt: null }].map((o) => [runs(o)]),
    ...[{ pull_requests: [] }, { status: 'in_progress' }, { conclusion: 'failure' }].map((o) => [runs({}, { id: 4, ...o })]),
    ...[{ conclusion: 'skipped' }, { name: 'x' }, { head_sha: OTHER }, { run_attempt: 2 }].map((o) => [jobs([o])]), [jobs([{}, {}])], [jobs([{}], undefined, 2)]],
  // 끝: attempt 만 바뀐 성공
  MOVED: [pr({ sha: BASE }), sha('dev-x', OTHER), sha('main', OTHER), compared({ behind_by: 1 }),
    runs({ status: 'in_progress' }), runs({}, { id: 4 }), runs({ run_attempt: 2 })].map((later) => [{}, later]),
  UNREADABLE: [[{ 'compare/B...H?per_page=1': null }], [tree('H', V2, true)], [{ 'git/trees/B?recursive=1': null }]],
  INVALID_TARGET: [{ headSha: 'main' }, { baseSha: 'main' }, { baseSha: HEAD }, { branch: 'main' }, { pr: 0 }, { maxDiffBytes: NaN }, { maxDiffBytes: 150_001 }].map((t) => [{}, {}, t]),
};
it.each(Object.entries(denied).flatMap(([reason, rows]) => rows.map((args) => [reason, args] as const)))('거부 %s %#', async (reason, args) => {
  expect(await check(...args)).toEqual({ ok: false, reason: `CHANGE_${reason}` });
});

it('미연결, 환경변수·직접 전송 없음', () => {
  const read = (f: string) => readFileSync(`netlify/${f}`, 'utf8');
  const users = (readdirSync('netlify', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && read(f).includes('changeEvidence'));
  expect(users).toEqual([]);
  expect(read('lib/devloop/changeEvidence.ts')).not.toMatch(/process\.env|Netlify\.env|fetch\(/);
});
