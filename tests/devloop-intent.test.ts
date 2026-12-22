import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GitHubReader } from '../netlify/lib/devloop/github';
import { recordIntent } from '../netlify/lib/devloop/intent';
import type { Rpc } from '../netlify/lib/worker/engine';

const H = 'b'.repeat(40), MB = 'c'.repeat(40), DIFF = '+x\n';
const target = { repo: 'o/r', pr: 3, branch: 'claude/devloop-1', head_sha: H, base_sha: MB, ci_run_id: 1,
  diff_sha256: createHash('sha256').update(DIFF).digest('hex') };
const run = { id: 1, name: 'devloop-ci', path: '.github/workflows/devloop-ci.yml', event: 'pull_request', status: 'completed',
  conclusion: 'success', headSha: H, prNumbers: [3] };
const pr = { state: 'open', headSha: H, headRef: target.branch, headRepo: 'o/r', baseRef: 'main', baseRepo: 'o/r' };
const gh = (over: Partial<GitHubReader> = {}): GitHubReader => ({
  branchHead: async () => H, pullRequest: async () => pr, ciRuns: async () => [run], fileBlobSha: async () => 'f'.repeat(40),
  compareInfo: async () => ({ mergeBase: MB, status: 'ahead', aheadBy: 1, behindBy: 0 }),
  compareDiff: async () => ({ diff: DIFF, bytes: 3 }),
  ciJobs: async () => [{ name: 'verify', status: 'completed', conclusion: 'success', headSha: H }], ...over });
const exec = async (reader: GitHubReader | null, first: object = { ok: true, error: null, target, max_diff_bytes: 1000 }) => {
  const proofs: unknown[] = [];
  const rpc: Rpc = { async call<X>(_f: string, a: Record<string, unknown>) {
    proofs.push(a.p_proof);
    const denied = (a.p_proof as { denied?: string } | null)?.denied;
    return (a.p_proof === null ? first : { ok: !denied, error: denied ?? null }) as X;
  } };
  return { r: await recordIntent(rpc, reader, 't', 'id', H), proofs };
};

describe('승인 의사 실시간 확인', () => {
  it('모두 일치하면 기록, 병합 권한은 항상 없음', async () => {
    const { r, proofs } = await exec(gh());
    expect(r).toMatchObject({ ok: true, merge_allowed: false });
    expect(proofs).toEqual([null, target]);
  });
  it('사전 확인이 거부되면 GitHub·기록 호출 없음', async () => {
    expect((await exec(gh(), { ok: false, error: 'INVALID_TOKEN' })).proofs).toEqual([null]);
  });
  it.each<[string, GitHubReader | null]>([
    ['GITHUB_NOT_CONFIGURED', null],
    ['GITHUB_UNVERIFIED', gh({ ciRuns: async () => { throw new Error('x'); } })],
    ['CI_WORKFLOW_CHANGED', gh({ fileBlobSha: async (_r, _p, ref) => ref })],
    ['CI_WORKFLOW_CHANGED', gh({ fileBlobSha: async () => null })],
    ['CI_NOT_PASSED', gh({ ciRuns: async () => [run, { ...run, id: 2, conclusion: 'failure' }] })],
    ['CI_NOT_PASSED', gh({ ciRuns: async () => [{ ...run, prNumbers: [9] }] })],
    ['CI_JOB_NOT_PASSED', gh({ ciJobs: async () => [] })],
    ['BASE_CHANGED', gh({ compareInfo: async () => ({ mergeBase: H, status: 'ahead', aheadBy: 1, behindBy: 0 }) })],
    ['DIFF_MISMATCH', gh({ compareDiff: async () => ({ diff: '+y\n', bytes: 3 }) })],
    ['DIFF_MISMATCH', gh({ compareDiff: async () => ({ tooLarge: true, bytes: 9999 }) })],
    ['PR_CHANGED', gh({ pullRequest: async () => ({ ...pr, headSha: MB }) })],
    ['PR_CHANGED', gh({ pullRequest: async () => ({ ...pr, state: 'closed' }) })],
  ])('%s → 거부 감사만', async (code, reader) => {
    const { r, proofs } = await exec(reader);
    expect(r).toMatchObject({ ok: false, error: code });
    expect(proofs).toEqual([null, { denied: code }]);
  });
});
