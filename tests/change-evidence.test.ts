import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { GitHubRestReader } from '../netlify/lib/devloop/github';
import { isCompleteDiff, readChange, type ChangedFile } from '../netlify/lib/devloop/changeEvidence';

const [HEAD, BASE, OTHER] = ['a', 'b', 'c'].map((c) => c.repeat(40));
const WF = '.github/workflows/devloop-ci.yml';
const GIT = 'diff --git a/x b/x\n';
const FILE = `${GIT}index 1..2 100644\n--- a/x\n+++ b/x\n`;
const PATCH = '@@ -1,2 +1,2 @@\n 가\n-b\n+c';
const DIFF = `${FILE}${PATCH}\n`;
const file = (o: Partial<ChangedFile> = {}): ChangedFile => ({ filename: 'x', status: '', additions: 1, deletions: 1, patch: PATCH, ...o });
const Y = file({ filename: 'y' });
const two = { additions: 2, deletions: 2 };
const TWO = file({ ...two, patch: `${PATCH}\n@@ -9 +9 @@\n-d\n+e` });
const bound = { repo: 'example/repo', pr: 9, branch: 'dev-x', headSha: HEAD, baseBranch: 'main', baseSha: BASE };
const repo = { full_name: bound.repo };
const job = { name: 'verify', status: 'completed', conclusion: 'success', head_sha: HEAD, run_id: 3, run_attempt: 1 };
const run = { ...job, id: 3, name: 'devloop-ci', path: WF, event: 'pull_request', pull_requests: [{ number: 9 }] };
/** 키는 요청 경로(HEAD → H, BASE → B) */
const sha = (branch: string, s: string) => ({ [`branches/${branch}`]: { commit: { sha: s } } });
const blob = (ref: string, s: string) => ({ [`contents/${WF}?ref=${ref}`]: { type: 'file', sha: s } });
const diff = (d: string) => ({ 'compare/B...H': d });
const files = (...f: ChangedFile[]) => ({ 'compare/B...H?per_page=1': { files: f } });
const runs = (...o: object[]) => ({ 'actions/runs?head_sha=H&per_page=20': { workflow_runs: o.map((x) => ({ ...run, ...x })) } });
const jobs = (o: object[], at = '3/attempts/1', total_count = o.length) =>
  ({ [`actions/runs/${at}/jobs?per_page=50`]: { total_count, jobs: o.map((x) => ({ ...job, ...x })) } });
const pr = (head: object, o: object = {}) => ({ 'pulls/9': { state: 'open', head: { sha: HEAD, ref: 'dev-x', repo, ...head }, base: { ref: 'main', repo }, ...o } });
const compared = (o: object) => ({ 'compare/main...H?per_page=1': { merge_base_commit: { sha: BASE }, status: 'ahead', ahead_by: 1, behind_by: 0, ...o } });
const ok: Record<string, unknown> = {
  ...compared({}), ...pr({}), ...sha('dev-x', HEAD), ...sha('main', BASE), ...files(file()), ...diff(DIFF), ...blob('H', OTHER), ...blob('B', OTHER),
  ...runs({}), ...jobs([{}]), ...jobs([{ run_attempt: 2 }], '3/attempts/2'), ...jobs([{ run_id: 4 }], '4/attempts/1'),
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

const denied: Record<string, object[][]> = {
  PR_MISMATCH: [[{ 'pulls/9': null }], [pr({}, { state: 'closed' })], [pr({ sha: BASE })], [pr({ ref: 'y' })], [pr({ repo: null })],
    [pr({}, { base: { ref: 'dev', repo } })]],
  HEAD_MISMATCH: [[sha('dev-x', OTHER)], [{ 'branches/dev-x': null }]],
  BASE_MISMATCH: [[sha('main', OTHER)]],
  NOT_UP_TO_DATE: [[compared({ behind_by: 1 })], [compared({ merge_base_commit: { sha: OTHER } })]],
  DIFF_TOO_LARGE: [[diff('+'.repeat(1001))]],
  DIFF_EMPTY: [[diff(' ')]],
  // 잘림, 마지막 파일·hunk 누락
  DIFF_INCOMPLETE: [[diff(DIFF.slice(0, -3))], [files(file(), Y)], [files(TWO)]],
  CI_WORKFLOW_UNTRUSTED: [[blob('H', HEAD)], [{ [`contents/${WF}?ref=H`]: null }]],
  CI_NOT_PASSED: [[runs()], [runs({}, ...Array(19).fill({ name: 'x' }))],
    ...[{ head_sha: OTHER }, { event: 'push' }, { path: 'x' }, { pull_requests: [{ number: 8 }] }, { pull_requests: [{ number: 8 }, { number: 9 }] },
      { run_attempt: 2, status: 'in_progress' }, { run_attempt: null }].map((o) => [runs(o)]),
    ...[{ pull_requests: [] }, { status: 'in_progress' }, { conclusion: 'failure' }].map((o) => [runs({}, { id: 4, ...o })]),
    ...[{ conclusion: 'skipped' }, { name: 'x' },
      { head_sha: OTHER }, { run_attempt: 2 }].map((o) => [jobs([o])]), [jobs([{}, {}])], [jobs([{}], undefined, 2)]],
  // 끝: attempt 만 바뀐 성공
  MOVED: [pr({ sha: BASE }), sha('dev-x', OTHER), sha('main', OTHER), compared({ behind_by: 1 }),
    runs({ status: 'in_progress' }), runs({}, { id: 4 }), runs({ run_attempt: 2 })].map((later) => [{}, later]),
  UNREADABLE: [[{ 'compare/B...H?per_page=1': null }]],
  INVALID_TARGET: [{ headSha: 'main' }, { baseSha: 'main' }, { baseSha: HEAD }, { branch: 'main' }, { pr: 0 }, { maxDiffBytes: NaN }, { maxDiffBytes: 150_001 }].map((t) => [{}, {}, t]),
};
it.each(Object.entries(denied).flatMap(([reason, rows]) => rows.map((args) => ({ reason, args }))))('거부 $reason %#', async ({ reason, args }) => {
  expect(await check(...args)).toEqual({ ok: false, reason: `CHANGE_${reason}` });
});

const none = { additions: 0, deletions: 0, patch: undefined };
const NOEOL = '@@ -1 +1 @@\n--- a\n\\ No newline\n+++ b\n\\ No newline';
const [ADD, DEL] = ['@@ -0,0 +1 @@\n+b', '@@ -1 +0,0 @@\n-b'];
const SECOND = DIFF.replaceAll('/x', '/y');
it.each<[number, string, ...ChangedFile[]]>([
  [1, `${FILE}${NOEOL}\n${SECOND}`, file({ patch: NOEOL }), Y],
  // patch 만 hunk 합침
  [1, `${FILE}@@ -1 +1 @@\n-a\n+b\n@@ -3 +3 @@\n-c\n+d\n`, file({ ...two, patch: '@@ -1,3 +1,3 @@\n-a\n+b\n m\n-c\n+d' })],
  [1, `${GIT}new file mode 100644\nindex 0000000..e69de29\n`, file(none)],
  [1, 'diff --git a/w b/x\nsimilarity index 100%\nrename from w\nrename to x\n', file({ ...none, previous_filename: 'w' })],
  [1, `${GIT}index 0..1\n--- /dev/null\n+++ b/x\n${ADD}\n`, file({ status: 'added', deletions: 0, patch: ADD })],
  [1, `${GIT}index 1..0\n--- a/x\n+++ /dev/null\n${DEL}\n`, file({ status: 'removed', additions: 0, patch: DEL })],
  [1, `${GIT}old mode 100644\nnew mode 100755\n`, file(none)],
  [0, DIFF], [0, DIFF + SECOND, file()], [0, DIFF, file({ additions: 2 })], [0, DIFF, file({ patch: undefined })],
  [0, DIFF.replace('+c', '+z'), file()], [0, DIFF.replace('-1,2 +1,2', '-5,2 +5,2'), file()],
  [0, DIFF.slice(0, -1), file()], [0, `${DIFF}+d\n`, file()], [0, FILE, file(none)],
  [0, `${GIT}new file mode 100644\nindex 0000000..2\n`, file(none)], [0, `${GIT}index 1..2\nBinary files a/x and b/x differ\n`, file(none)],
  [0, DIFF.replace('가', '\uFFFD'), file()], [0, '<html>\n', file()],
])('diff 완결성 %i %#', (want, d, ...list) => expect(isCompleteDiff(d, list)).toBe(want === 1));

it('미연결, 환경변수·직접 전송 없음', () => {
  const own = 'lib/devloop/changeEvidence.ts';
  const read = (f: string) => readFileSync(`netlify/${f}`, 'utf8');
  const all = (readdirSync('netlify', { recursive: true }) as string[]).filter((f) => /\.ts$/.test(f) && f !== own);
  expect(all.length).toBeGreaterThan(10);
  expect(all.some((f) => read(f).includes('changeEvidence'))).toBe(false);
  expect(read(own)).not.toMatch(/process\.env|Netlify\.env|fetch\(/);
});
