/** GitHub 보호 규칙 조회 — 모의 응답만 사용(네트워크·토큰 없음) */
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { readBranchProtection, type GitHubRead } from '../netlify/lib/devloop/branchProtection';

const BASE = 'https://api.github.com';
const REPO = 'example/repo';
const INFO = `/repos/${REPO}`;
const RULES = `${INFO}/rules/branches/main?per_page=100`;
const SET = `${INFO}/rulesets/7`;
const from = { ruleset_source_type: 'Repository', ruleset_source: REPO, ruleset_id: 7 };
const pr = { type: 'pull_request', ...from };
const checks = (...list: unknown[]) => ({ type: 'required_status_checks', parameters: { required_status_checks: list }, ...from });
const verify = { context: 'verify', integration_id: 15368 };
const good = [pr, checks(verify)];
const set = { id: 7, source: REPO, source_type: 'Repository', target: 'branch', enforcement: 'active', bypass_actors: [],
              conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: good };
const info = { full_name: REPO, default_branch: 'main' };
type Routes = Record<string, unknown>;
const status = (code: number) => new Response('{}', { status: code });
const rules = (...list: unknown[]): Routes => ({ [RULES]: list });
const detail = (over: object): Routes => ({ [SET]: { ...set, ...over } });
const refs = (include: unknown[], exclude: string[] = []) => detail({ conditions: { ref_name: { include, exclude } } });
const repo = (over: object): Routes => ({ [INFO]: { ...info, ...over } });
const later = (path: string, first: unknown, next: unknown): Routes => ({ [path]: (n: number) => (n ? next : first) });

/** 경로별 모의 응답(함수면 0부터 센 호출 횟수를 받음) */
function github(over: Routes = {}) {
  const routes: Routes = { [RULES]: good, [SET]: set, [INFO]: info, ...over };
  const calls: unknown[][] = [];
  const api: GitHubRead = { token: 'mock', fetchFn: async (url, init) => {
    const n = calls.filter((c) => c[1] === url).length;
    calls.push([init.method, url, init.redirect, new Headers(init.headers).get('x-github-api-version')]);
    const r = routes[url.slice(BASE.length)] ?? status(404);
    const v = typeof r === 'function' ? r(n) : r;
    return v instanceof Response ? v : Response.json(v);
  } };
  return { api, calls };
}
const read = (over: Routes) => readBranchProtection(github(over).api, REPO, 'main');
const denied = (reason: string) => ({ ok: false, reason: `GITHUB_${reason}` });

it('PR·CI 필수·빈 우회 목록이면 통과, 버전 고정 GET 6회만 사용', async () => {
  const g = github();
  expect(await readBranchProtection(g.api, REPO, 'main')).toEqual({ ok: true, value: { rulesetIds: [7] } });
  expect(g.calls).toEqual([RULES, SET, INFO, RULES, SET, INFO].map((p) => ['GET', BASE + p, 'error', '2026-03-10']));
});
it.each(['refs/heads/main', '~ALL'])('조건 %s 은 저장소 조회 없이 인정', async (v) => {
  expect((await read({ ...refs([v]), [INFO]: status(500) })).ok).toBe(true);
});

it.each<[string, unknown]>([
  ['null', null], ['문자열', 'deletion'], ['배열', []], ['type 없음', from], ['type 숫자', { ...from, type: 1 }],
  ['parameters 문자열', { ...from, type: 'deletion', parameters: 'x' }], ['출처 없음', { type: 'deletion' }],
  ['ruleset_id 문자열', { ...from, type: 'deletion', ruleset_id: '7' }], ['검사 항목 null', checks(verify, null)],
  ['앱 ID 문자열', checks({ ...verify, integration_id: '15368' })], ['검사 목록 없음', { ...checks(), parameters: {} }],
])('정상 규칙 옆의 잘못된 목록 항목(%s) → 거부', async (_n, bad) => {
  expect(await read(rules(...good, bad))).toEqual(denied('RULES_MALFORMED'));
});
it.each([null, 1, {}, '', '~OTHER', 'main'])('유효한 조건 옆의 잘못된 include 원소(%j) → 거부', async (bad) => {
  for (const ok of ['refs/heads/main', '~ALL', '~DEFAULT_BRANCH']) expect(await read(refs([ok, bad]))).toEqual(denied('RULESET_TARGET_UNVERIFIED'));
});

const cases: Record<string, Record<string, Routes>> = {
  BYPASS_NOT_VISIBLE: { 숨겨짐: detail({ bypass_actors: undefined }), null값: detail({ bypass_actors: null }) },
  BYPASS_PRESENT: { 있음: detail({ bypass_actors: [{ actor_id: 5 }] }), 재조회: later(SET, set, { ...set, bypass_actors: [{}] }) },
  RULESET_NOT_ACTIVE: { 평가_모드: detail({ enforcement: 'evaluate' }) },
  RULESET_MISMATCH: { 다른_ID: detail({ id: 8 }) },
  RULESET_HTTP_403: { 상세: { [SET]: status(403) } },
  PR_NOT_REQUIRED: { 없음: rules(checks(verify)) },
  CI_NOT_REQUIRED: { 없음: rules(pr), 다른_이름: rules(pr, checks({ ...verify, context: 'lint' })), 앱_미지정: rules(pr, checks({ context: 'verify' })),
    재조회: later(RULES, good, [pr]) },
  RULESET_SOURCE_UNVERIFIED: { 조직_PR: rules({ ...pr, ruleset_source_type: 'Organization' }, checks(verify)),
    조직_기타: rules(...good, { ...from, type: 'deletion', ruleset_source_type: 'Organization' }) },
  RULES_MALFORMED: { 목록_아님: { [RULES]: {} } },
  RULES_UNREADABLE: { JSON_아님: { [RULES]: new Response('<html>') } },
  RULES_INCOMPLETE: { 가득_참: rules(...Array(100).fill(pr)), 다음_쪽: { [RULES]: Response.json(good, { headers: { link: '<x>; rel="next"' } }) } },
  RULESET_RULES_MISMATCH: { verify_없음: detail({ rules: [pr] }), PR_없음: detail({ rules: [checks(verify)] }), 규칙_없음: detail({ rules: undefined }),
    잘못된_항목: detail({ rules: [...good, null] }) },
  RULESET_TARGET_UNVERIFIED: { 다른_브랜치: refs(['refs/heads/dev']), main_제외: refs(['~ALL'], ['refs/heads/main']),
    조건_없음: detail({ conditions: undefined }) },
  DEFAULT_BRANCH_UNVERIFIED: { 다름: repo({ default_branch: 'dev' }), 값_없음: repo({ default_branch: undefined }),
    다른_저장소: repo({ full_name: 'example/other' }), 재조회: later(INFO, info, { ...info, default_branch: 'dev' }) },
  REPO_HTTP_403: { 저장소: { [INFO]: status(403) } },
  RULES_CHANGED: { 목록: later(RULES, good, [...good, { ...from, type: 'deletion' }]), 상세만: later(SET, set, { ...set, updated_at: 'x' }) },
  RULES_HTTP_503: { 재조회: later(RULES, good, status(503)) },
};
for (const [reason, c] of Object.entries(cases)) it.each(Object.entries(c))(`${reason}: %s`, async (_n, over) => {
  expect(await read(over)).toEqual(denied(reason));
});

it('연결 실패·시간 초과는 원문 없이 거부', async () => {
  const down: GitHubRead = { token: 'mock', fetchFn: () => Promise.reject(new Error('mock-secret')) };
  const hang: GitHubRead = { token: 'mock', timeoutMs: 5, fetchFn: (_u, init) => new Promise((_r, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  }) };
  for (const api of [down, hang]) expect(await readBranchProtection(api, REPO, 'main')).toEqual(denied('RULES_UNREADABLE'));
});
it.each([['example', 'main'], ['../repo', 'main'], [REPO, ''], [REPO, 'a/../b'], [REPO, 'main?x=1']])('잘못된 대상(%s, %s)은 요청 없이 거부', async (r, b) => {
  const g = github();
  expect(await readBranchProtection(g.api, r, b)).toEqual(denied('INVALID_REF'));
  expect(g.calls).toEqual([]);
});
it('미연결이며 환경변수·쓰기 메서드를 쓰지 않는다', () => {
  const files = (readdirSync('netlify', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('branchProtection.ts'));
  expect(files.length).toBeGreaterThan(10);
  expect(files.filter((f) => readFileSync(`netlify/${f}`, 'utf8').includes('branchProtection'))).toEqual([]);
  expect(readFileSync('netlify/lib/devloop/branchProtection.ts', 'utf8')).not.toMatch(/process\.env|Netlify\.env|method: '(?!GET')/);
});
