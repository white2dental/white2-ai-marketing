/** PR·SHA·diff·CI 결합 코어 — 모의 응답만 사용 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GitHubRestReader, type CompareInfo, type GitHubReader } from '../netlify/lib/devloop/github';
import { isCompleteDiff, MAX_CHANGE_DIFF_BYTES, readChange } from '../netlify/lib/devloop/changeEvidence';

const REPO = 'example/repo';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const WF = '.github/workflows/devloop-ci.yml';
const GIT = 'diff --git a/x b/x\n';
const FILE = `${GIT}index 1..2 100644\n--- a/x\n+++ b/x\n`;
const DIFF = `${FILE}@@ -1,2 +1,2 @@\n 가\n-b\n+c\n`;
const bound = { repo: REPO, pr: 9, branch: 'claude/devloop-x', headSha: HEAD, baseBranch: 'main', baseSha: BASE };
const target = { ...bound, maxDiffBytes: 1000 };
const pull = { state: 'open', headSha: HEAD, headRef: target.branch, headRepo: REPO as string | null, baseRef: 'main', baseRepo: REPO };
const run = { id: 3, name: 'devloop-ci', path: WF, event: 'pull_request', status: 'completed',
              conclusion: 'success' as string | null, headSha: HEAD, prNumbers: [9] };
const job = { name: 'verify', status: 'completed', conclusion: 'success' as string | null, headSha: HEAD };
const cmp: CompareInfo = { mergeBase: BASE, status: 'ahead', aheadBy: 1, behindBy: 0 };
const diffOf = (diff: string, bytes = Buffer.byteLength(diff)) => ({ compareDiff: async () => ({ diff, bytes }) });
const heads = (head: () => string | null, base: () => string | null = () => BASE): Partial<GitHubReader> =>
  ({ branchHead: async (_r, b) => (b === 'main' ? base() : head()) });
const reader = (over: Partial<GitHubReader> = {}): GitHubReader => ({
  ...heads(() => HEAD) as Pick<GitHubReader, 'branchHead'>, pullRequest: async () => pull, compareInfo: async () => cmp,
  ...diffOf(DIFF), fileBlobSha: async () => OTHER, ciRuns: async () => [run], ciJobs: async () => [job], ...over,
});
const pr = (o: Partial<typeof pull>) => ({ pullRequest: async () => ({ ...pull, ...o }) });
const runs = (...o: Partial<typeof run>[]) => ({ ciRuns: async () => o.map((x) => ({ ...run, ...x })) });
const jobs = (...o: Partial<typeof job>[]) => ({ ciJobs: async () => o.map((x) => ({ ...job, ...x })) });
const compared = (o: Partial<CompareInfo>) => ({ compareInfo: async () => ({ ...cmp, ...o }) });
const seq = <T>(a: T, b: T) => { let n = 0; return () => (n++ ? b : a); };
const then = <T>(a: T, b: T) => { const s = seq(a, b); return async () => s(); };
const moved = (o: Partial<CompareInfo>) => ({ compareInfo: then(cmp, { ...cmp, ...o }) });
const rerun = (...o: Partial<typeof run>[]) => ({ ciRuns: then([run], o.map((x) => ({ ...run, ...x }))) });
const evidence = { ...bound, ciRunId: 3, ciWorkflowBlob: OTHER, reviewApproval: 'not_evaluated',
                   diffBytes: Buffer.byteLength(DIFF), diffSha256: createHash('sha256').update(DIFF).digest('hex') };

describe('PR·diff·CI 결합', () => {
  it('한 대상으로 묶고 승인은 판정하지 않는다', async () => {
    expect(await readChange(reader(), target)).toEqual({ ok: true, value: evidence });
  });
  const denied: Record<string, Array<[string, Partial<GitHubReader>]>> = {
    PR_MISMATCH: [['PR 없음', { pullRequest: async () => null }], ['닫힌 PR', pr({ state: 'closed' })], ['다른 head', pr({ headSha: BASE })],
      ['다른 브랜치', pr({ headRef: 'y' })], ['fork PR', pr({ headRepo: 'other/repo' })], ['다른 기준 브랜치', pr({ baseRef: 'dev' })]],
    HEAD_MISMATCH: [['머리 불일치', heads(() => OTHER)], ['브랜치 없음', heads(() => null)]],
    BASE_MISMATCH: [['다른 main', heads(() => HEAD, () => OTHER)]],
    NOT_UP_TO_DATE: [['main 보다 뒤처짐', compared({ status: 'diverged', behindBy: 1 })], ['merge-base 불일치', compared({ mergeBase: OTHER })]],
    DIFF_TOO_LARGE: [['diff 초과', { compareDiff: async () => ({ tooLarge: true, bytes: 9999 }) }], ['조회기 상한 위반', diffOf('+'.repeat(1001))]],
    DIFF_EMPTY: [['빈 diff', diffOf(' ')]],
    DIFF_INCOMPLETE: [['잘린 diff', diffOf(DIFF.slice(0, -3))], ['바이트 수 불일치', diffOf(DIFF, 1)]],
    CI_WORKFLOW_UNTRUSTED: [['워크플로 변경', { fileBlobSha: async (_r, _p, ref) => (ref === BASE ? BASE : HEAD) }],
      ['워크플로 없음', { fileBlobSha: async () => null }]],
    CI_NOT_PASSED: [['실행 없음', runs()], ['다른 SHA 의 실행', runs({ headSha: OTHER })], ['다른 이벤트', runs({ event: 'push' })],
      ['다른 경로', runs({ path: 'x.yml' })], ['다른 PR 의 실행', runs({ prNumbers: [8] })], ['여러 PR 의 실행', runs({ prNumbers: [8, 9] })],
      ['PR 불명 새 실행', runs({}, { id: 4, prNumbers: [] })], ['최신 진행 중', runs({}, { id: 4, status: 'in_progress', conclusion: null })],
      ['최신 실패', runs({}, { id: 4, conclusion: 'failure' })], ['목록 가득 참', runs({}, ...Array(19).fill({ name: 'x' }))],
      ['verify 건너뜀', jobs({ conclusion: 'skipped' })], ['verify 누락', jobs({ name: 'lint' })], ['verify 다른 SHA', jobs({ headSha: OTHER })],
      ['verify 둘', jobs({}, { conclusion: 'failure' })]],
    MOVED: [['PR head 변경', { pullRequest: then(pull, { ...pull, headSha: BASE }) }], ['새 push', heads(seq(HEAD, OTHER))],
      ['main SHA 변경', heads(() => HEAD, seq(BASE, OTHER))], ['기준 변경', moved({ mergeBase: HEAD })],
      ['main 전진', moved({ status: 'diverged', behindBy: 1 })], ['재실행 시작', rerun({ status: 'in_progress', conclusion: null })],
      ['새 성공 실행', rerun({}, { id: 4 })]],
    UNREADABLE: [['조회 실패', { ciRuns: () => Promise.reject(new Error('mock-detail')) }]],
  };
  it.each(Object.entries(denied).flatMap(([reason, rows]) => rows.map((x) => [reason, ...x] as const)))('%s: %s', async (reason, _n, over) => {
    expect(await readChange(reader(over), target)).toEqual({ ok: false, reason: `CHANGE_${reason}` });
  });
  it.each([{ headSha: 'main' }, { baseSha: 'main' }, { baseSha: HEAD }, { branch: 'main' }, { pr: 0 }, { maxDiffBytes: NaN },
    { maxDiffBytes: MAX_CHANGE_DIFF_BYTES + 1 }])('잘못된 대상 %o 거부', async (over) => {
    expect(await readChange(reader(), { ...target, ...over })).toEqual({ ok: false, reason: 'CHANGE_INVALID_TARGET' });
  });
});

describe('diff 완결성', () => {
  it.each([
    DIFF,
    `${FILE}@@ -1 +1 @@\n--- a\n\\ No newline\n+++ b\n\\ No newline\n${DIFF}`,
    `${GIT}new file mode 100644\nindex 0000000..e69de29\n`,
    `${GIT}similarity index 100%\nrename from x\nrename to y\n`,
    `${GIT}old mode 100644\nnew mode 100755\n`,
  ])('인정 %j', (d) => expect(isCompleteDiff(d)).toBe(true));
  it.each([
    DIFF.slice(0, -1), DIFF.replace('+c\n', ''), `${DIFF}+d\n`, DIFF.replace('+c\n', '') + DIFF, FILE,
    `${GIT}new file mode 100644\nindex 0000000..2\n`,
    `${GIT}index 1..2\nBinary files a/x and b/x differ\n`,
    DIFF.replace('가', '\uFFFD'), '<html>\n',
  ])('거부 %j', (d) => expect(isCompleteDiff(d)).toBe(false));
});

describe('경계', () => {
  it('GitHubRestReader 와 결합해도 GET 만 보낸다', async () => {
    const R = `https://api.github.com/repos/${REPO}/`;
    const repo = { full_name: REPO };
    const routes: Record<string, unknown> = {
      [`compare/main...${HEAD}?per_page=1`]: { merge_base_commit: { sha: BASE }, status: 'ahead', ahead_by: 1, behind_by: 0 },
      'pulls/9': { state: 'open', head: { sha: HEAD, ref: target.branch, repo }, base: { ref: 'main', repo } },
      [`branches/${encodeURIComponent(target.branch)}`]: { commit: { sha: HEAD } },
      'branches/main': { commit: { sha: BASE } },
      [`contents/${WF}?ref=${HEAD}`]: { type: 'file', sha: OTHER },
      [`contents/${WF}?ref=${BASE}`]: { type: 'file', sha: OTHER },
      [`actions/runs?head_sha=${HEAD}&per_page=20`]: { workflow_runs: [{ ...run, head_sha: HEAD, pull_requests: [{ number: 9 }] }] },
      'actions/runs/3/jobs?per_page=50': { jobs: [{ ...job, head_sha: HEAD }] },
    };
    const methods: unknown[] = [];
    const gh = new GitHubRestReader('mock', async (url, init) => {
      methods.push(init.method);
      const path = url.slice(R.length);
      if (path === `compare/${BASE}...${HEAD}`) return new Response(DIFF);
      return path in routes ? Response.json(routes[path]) : new Response('{}', { status: 404 });
    });
    expect(await readChange(gh, target)).toEqual({ ok: true, value: evidence });
    expect([...new Set(methods)]).toEqual(['GET']);
  });
  it('미연결, 환경변수·직접 전송 없음', () => {
    const own = 'lib/devloop/changeEvidence.ts';
    const files = (readdirSync('netlify', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && f !== own);
    const read = (f: string) => readFileSync(`netlify/${f}`, 'utf8');
    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((f) => read(f).includes('changeEvidence'))).toEqual([]);
    expect(read(own)).not.toMatch(/process\.env|Netlify\.env|fetch\(/);
  });
});
