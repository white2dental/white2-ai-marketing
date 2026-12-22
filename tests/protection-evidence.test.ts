/** 보호 규칙·배포 잠금 증거 조회 코어 — 모의 응답만 사용(네트워크·토큰 없음) */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CompareInfo, GitHubReader } from '../netlify/lib/devloop/github';
import { collectEvidence, readBranchProtection, readChange, readDeployLock, ReadOnlyJson } from '../netlify/lib/devloop/protectionEvidence';

const SITE = '00000000-1111-4222-8333-444444444444';
const DEP = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const REPO = 'example/repo';
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
type Route = unknown | ((n: number) => unknown);

/** 경로별 모의 응답. Response 면 그대로, 함수면 호출 횟수(0부터)를 받는다. 없는 경로는 404 */
function api(kind: 'netlify' | 'github', routes: Record<string, Route>) {
  const calls: Array<{ method?: string; path: string }> = [];
  const base = kind === 'netlify' ? 'https://api.netlify.com/api/v1' as const : 'https://api.github.com' as const;
  const client = new ReadOnlyJson(base, 'mock', async (url, init) => {
    const path = url.slice(base.length);
    const n = calls.filter((c) => c.path === path).length;
    calls.push({ method: init.method, path });
    if (!(path in routes)) return new Response('{}', { status: 404 });
    const r = routes[path];
    const v = typeof r === 'function' ? (r as (n: number) => unknown)(n) : r;
    return v instanceof Response ? v : Response.json(v);
  });
  return { client, calls };
}
const S = `/sites/${SITE}`;
const L = `${S}/deploys?production=true&latest-published=true`;
const site = { id: SITE, published_deploy: { id: DEP } };
const dep = { id: DEP, site_id: SITE, state: 'ready', locked: true };
const netlify = (over: Record<string, Route> = {}) => api('netlify', { [S]: site, [L]: [dep], ...over });

describe('Netlify 배포 잠금', () => {
  it('게시본과 같은 배포의 locked === true 만 인정, GET 만 사용', async () => {
    const n = netlify();
    expect(await readDeployLock(n.client, SITE)).toEqual({ ok: true, value: { siteId: SITE, deployId: DEP } });
    expect(n.calls).toEqual([S, L, S, L].map((path) => ({ method: 'GET', path })));
  });
  it.each<[string, Record<string, Route>, string]>([
    ['잠금 해제', { [L]: [{ ...dep, locked: false }] }, 'NETLIFY_UNLOCKED'],
    ['locked 없음', { [L]: [{ ...dep, locked: undefined }] }, 'NETLIFY_LOCK_UNKNOWN'],
    ['locked 문자열', { [L]: [{ ...dep, locked: 'true' }] }, 'NETLIFY_LOCK_UNKNOWN'],
    ['다른 배포', { [L]: [{ ...dep, id: 'c'.repeat(24) }] }, 'NETLIFY_DEPLOY_MISMATCH'],
    ['다른 사이트의 배포', { [L]: [{ ...dep, site_id: 'other' }] }, 'NETLIFY_DEPLOY_MISMATCH'],
    ['준비되지 않은 배포', { [L]: [{ ...dep, state: 'processing' }] }, 'NETLIFY_DEPLOY_NOT_READY'],
    ['빈 목록', { [L]: [] }, 'NETLIFY_DEPLOYS_AMBIGUOUS'],
    ['여러 건', { [L]: [dep, dep] }, 'NETLIFY_DEPLOYS_AMBIGUOUS'],
    ['목록 아님', { [L]: dep }, 'NETLIFY_DEPLOYS_AMBIGUOUS'],
    ['권한 없음', { [L]: new Response('{}', { status: 401 }) }, 'NETLIFY_DEPLOYS_HTTP_401'],
    ['JSON 아님', { [L]: new Response('<html>') }, 'NETLIFY_DEPLOYS_UNREADABLE'],
    ['사이트 ID 불일치', { [S]: { ...site, id: 'other' } }, 'NETLIFY_SITE_MISMATCH'],
    ['게시본 없음', { [S]: { id: SITE } }, 'NETLIFY_PUBLISHED_UNKNOWN'],
    ['조회 중 게시본 변경', { [S]: (n: number) => (n ? { ...site, published_deploy: { id: 'c'.repeat(24) } } : site) }, 'NETLIFY_DEPLOY_MISMATCH'],
    ['조회 중 새 게시본도 잠김', { [S]: (n: number) => (n ? { ...site, published_deploy: { id: 'c'.repeat(24) } } : site),
      [L]: (n: number) => [n ? { ...dep, id: 'c'.repeat(24) } : dep] }, 'NETLIFY_PUBLISHED_CHANGED'],
    ['같은 배포에서 잠금만 해제', { [L]: (n: number) => [{ ...dep, locked: n === 0 }] }, 'NETLIFY_UNLOCKED'],
    ['잠금 재조회 실패', { [L]: (n: number) => (n ? new Response('{}', { status: 500 }) : [dep]) }, 'NETLIFY_DEPLOYS_HTTP_500'],
  ])('%s → 거부', async (_n, over, reason) => {
    expect(await readDeployLock(netlify(over).client, SITE)).toEqual({ ok: false, reason });
  });
  it('연결 실패와 잘못된 사이트 ID 거부', async () => {
    const down = new ReadOnlyJson('https://api.netlify.com/api/v1', 'mock', () => Promise.reject(new Error('mock-secret')));
    expect(await readDeployLock(down, SITE)).toEqual({ ok: false, reason: 'NETLIFY_SITE_UNREADABLE' });
    const n = netlify();
    expect((await readDeployLock(n.client, '../accounts')).ok).toBe(false);
    expect(n.calls).toEqual([]);
  });
});

const RULES = `/repos/${REPO}/rules/branches/main?per_page=100`;
const SET = `/repos/${REPO}/rulesets/7`;
const from = { ruleset_source_type: 'Repository', ruleset_source: REPO, ruleset_id: 7 };
const prRule = { type: 'pull_request', ...from };
const ciRule = (check: object) => ({ type: 'required_status_checks', parameters: { required_status_checks: [check] }, ...from });
const verify = { context: 'verify', integration_id: 15368 };
const set = { id: 7, source: REPO, source_type: 'Repository', target: 'branch', enforcement: 'active', bypass_actors: [] as unknown[],
              conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] as string[] } },
              rules: [{ type: 'pull_request' }, { type: 'required_status_checks', parameters: { required_status_checks: [verify] } }] };
const refs = (include: string[], exclude: string[] = []) => ({ [SET]: { ...set, conditions: { ref_name: { include, exclude } } } });
const github = (over: Record<string, Route> = {}) => api('github', { [RULES]: [prRule, ciRule(verify)], [SET]: set, ...over });
const hiddenSet = { ...set, bypass_actors: undefined }; // JSON 직렬화 때 필드가 사라진다

describe('GitHub 보호 규칙', () => {
  it('PR·CI 필수 + 우회 목록이 빈 배열로 보일 때만 통과', async () => {
    const g = github();
    expect(await readBranchProtection(g.client, REPO, 'main')).toEqual({ ok: true, value: { rulesetIds: [7] } });
    expect(g.calls).toEqual([RULES, SET, RULES].map((path) => ({ method: 'GET', path })));
    expect((await readBranchProtection(github(refs(['refs/heads/main'])).client, REPO, 'main')).ok).toBe(true);
  });
  it.each<[string, Record<string, Route>, string]>([
    ['bypass_actors 미표시(읽기 토큰)', { [SET]: hiddenSet }, 'GITHUB_BYPASS_NOT_VISIBLE'],
    ['bypass_actors null', { [SET]: { ...set, bypass_actors: null } }, 'GITHUB_BYPASS_NOT_VISIBLE'],
    ['우회 주체 있음', { [SET]: { ...set, bypass_actors: [{ actor_id: 5 }] } }, 'GITHUB_BYPASS_PRESENT'],
    ['평가 모드', { [SET]: { ...set, enforcement: 'evaluate' } }, 'GITHUB_RULESET_NOT_ACTIVE'],
    ['다른 ruleset', { [SET]: { ...set, id: 8 } }, 'GITHUB_RULESET_MISMATCH'],
    ['ruleset 조회 거부', { [SET]: new Response('{}', { status: 403 }) }, 'GITHUB_RULESET_HTTP_403'],
    ['PR 규칙 없음', { [RULES]: [ciRule(verify)] }, 'GITHUB_PR_NOT_REQUIRED'],
    ['CI 규칙 없음(현재 운영 상태)', { [RULES]: [prRule] }, 'GITHUB_CI_NOT_REQUIRED'],
    ['다른 검사 이름', { [RULES]: [prRule, ciRule({ ...verify, context: 'lint' })] }, 'GITHUB_CI_NOT_REQUIRED'],
    ['출처 앱 미지정', { [RULES]: [prRule, ciRule({ context: 'verify' })] }, 'GITHUB_CI_NOT_REQUIRED'],
    ['조직 ruleset', { [RULES]: [{ ...prRule, ruleset_source_type: 'Organization' }, ciRule(verify)] }, 'GITHUB_RULESET_SOURCE_UNVERIFIED'],
    ['규칙 목록 형식 오류', { [RULES]: {} }, 'GITHUB_RULES_MALFORMED'],
    ['목록이 한 쪽을 가득 채움', { [RULES]: Array(100).fill(prRule) }, 'GITHUB_RULES_INCOMPLETE'],
    ['목록 조회 뒤 상세에서 verify 제거', { [SET]: { ...set, rules: [{ type: 'pull_request' }] } }, 'GITHUB_RULESET_RULES_MISMATCH'],
    ['목록 조회 뒤 상세에서 PR 필수 제거', { [SET]: { ...set, rules: set.rules.slice(1) } }, 'GITHUB_RULESET_RULES_MISMATCH'],
    ['상세 규칙 없음', { [SET]: { ...set, rules: undefined } }, 'GITHUB_RULESET_RULES_MISMATCH'],
    ['적용 대상이 다른 브랜치로 변경', refs(['refs/heads/dev']), 'GITHUB_RULESET_TARGET_UNVERIFIED'],
    ['main 제외 추가', refs(['~ALL'], ['refs/heads/main']), 'GITHUB_RULESET_TARGET_UNVERIFIED'],
    ['적용 조건 없음', { [SET]: { ...set, conditions: undefined } }, 'GITHUB_RULESET_TARGET_UNVERIFIED'],
    ['최종 목록에서 verify 제거', { [RULES]: (n: number) => (n ? [prRule] : [prRule, ciRule(verify)]) }, 'GITHUB_RULES_CHANGED'],
    ['최종 목록 확인 불가', { [RULES]: (n: number) => (n ? new Response('{}', { status: 503 }) : [prRule, ciRule(verify)]) }, 'GITHUB_RULES_HTTP_503'],
  ])('%s → 거부', async (_n, over, reason) => {
    expect(await readBranchProtection(github(over).client, REPO, 'main')).toEqual({ ok: false, reason });
  });
});

const target = { repo: REPO, pr: 9, headSha: HEAD, baseBranch: 'main', maxDiffBytes: 1000 };
const pull = { state: 'open', headSha: HEAD, headRef: 'x', headRepo: REPO, baseRef: 'main', baseRepo: REPO };
const run = { id: 3, name: 'devloop-ci', path: '.github/workflows/devloop-ci.yml', event: 'pull_request', status: 'completed',
              conclusion: 'success' as string | null, headSha: HEAD, prNumbers: [9] };
const job = { name: 'verify', status: 'completed', conclusion: 'success' as string | null, headSha: HEAD };
const cmp = { mergeBase: BASE, status: 'ahead' as const, aheadBy: 1, behindBy: 0 };
const reader = (over: Partial<GitHubReader> = {}): GitHubReader => ({
  branchHead: async () => HEAD, pullRequest: async () => pull, compareInfo: async () => cmp,
  compareDiff: async () => ({ diff: 'diff --git a b', bytes: 14 }), fileBlobSha: async () => BASE,
  ciRuns: async () => [run], ciJobs: async () => [job], ...over,
});
/** 첫 호출과 이후 호출의 값이 다른 조회 */
const then = <T>(a: T, b: T) => { let n = 0; return async () => (n++ ? b : a); };

describe('PR·diff·CI 결합', () => {
  it('같은 repo·PR·head SHA 로 묶는다', async () => {
    expect(await readChange(reader(), target)).toMatchObject({ ok: true, value: { repo: REPO, pr: 9, headSha: HEAD, mergeBase: BASE, ciRunId: 3 } });
  });
  it.each<[string, Partial<GitHubReader>, string]>([
    ['PR 없음', { pullRequest: async () => null }, 'CHANGE_PR_MISMATCH'],
    ['다른 head', { pullRequest: async () => ({ ...pull, headSha: BASE }) }, 'CHANGE_PR_MISMATCH'],
    ['fork PR', { pullRequest: async () => ({ ...pull, headRepo: 'other/repo' }) }, 'CHANGE_PR_MISMATCH'],
    ['main 보다 뒤처짐', { compareInfo: async () => ({ ...cmp, status: 'diverged', behindBy: 1 }) }, 'CHANGE_NOT_UP_TO_DATE'],
    ['diff 초과', { compareDiff: async () => ({ tooLarge: true, bytes: 9999 }) }, 'CHANGE_DIFF_TOO_LARGE'],
    ['빈 diff', { compareDiff: async () => ({ diff: ' ', bytes: 1 }) }, 'CHANGE_DIFF_EMPTY'],
    ['워크플로 변경', { fileBlobSha: async (_r, _p, ref) => (ref === 'main' ? BASE : HEAD) }, 'CHANGE_CI_WORKFLOW_UNTRUSTED'],
    ['다른 PR 의 실행', { ciRuns: async () => [{ ...run, prNumbers: [8] }] }, 'CHANGE_CI_NOT_PASSED'],
    ['최신 실행 진행 중', { ciRuns: async () => [run, { ...run, id: 4, status: 'in_progress', conclusion: null }] }, 'CHANGE_CI_NOT_PASSED'],
    ['verify 건너뜀', { ciJobs: async () => [{ ...job, conclusion: 'skipped' }] }, 'CHANGE_CI_NOT_PASSED'],
    ['조회 중 새 push', { pullRequest: then(pull, { ...pull, headSha: BASE }) }, 'CHANGE_MOVED'],
    ['조회 중 기준 변경', { compareInfo: then(cmp, { ...cmp, mergeBase: HEAD }) }, 'CHANGE_MOVED'],
    ['조회 중 main 전진(merge-base 는 그대로)', { compareInfo: then<CompareInfo>(cmp, { ...cmp, status: 'diverged', behindBy: 1 }) }, 'CHANGE_MOVED'],
    ['조회 실패', { ciRuns: () => Promise.reject(new Error('x')) }, 'CHANGE_UNREADABLE'],
  ])('%s → 거부', async (_n, over, reason) => {
    expect(await readChange(reader(over), target)).toEqual({ ok: false, reason });
  });
});

describe('종합', () => {
  const all = (g = github(), n = netlify()) =>
    collectEvidence({ github: g.client, netlify: n.client, reader: reader() }, { ...target, siteId: SITE });
  it('병합 증거가 모두 있어도 승인 가능으로 바뀌지 않는다', async () => {
    const r = await all();
    expect(r.merge).toEqual({ evidenceComplete: true, reasons: [] });
    expect(r.approval).toEqual({ possible: false, reasons: ['ACTOR_NOT_AUTHENTICATED', 'REVIEWER_IDENTITY_UNVERIFIED'] });
  });
  it('불명확한 보호·잠금은 병합 증거 불충분', async () => {
    const r = await all(github({ [SET]: hiddenSet }), netlify({ [L]: [] }));
    expect(r.merge).toEqual({ evidenceComplete: false, reasons: ['GITHUB_BYPASS_NOT_VISIBLE', 'NETLIFY_DEPLOYS_AMBIGUOUS'] });
  });
  it('어디에도 연결되지 않았고 환경변수·쓰기 메서드를 쓰지 않는다', () => {
    const files = (readdirSync('netlify', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('protectionEvidence.ts'));
    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((f) => readFileSync(join('netlify', f), 'utf8').includes('protectionEvidence'))).toEqual([]);
    const src = readFileSync('netlify/lib/devloop/protectionEvidence.ts', 'utf8');
    expect(src).not.toMatch(/process\.env|Netlify\.env|method: '(?!GET')/);
  });
});
