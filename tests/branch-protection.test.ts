import { expect, it } from 'vitest';
import { readBranchProtection, type GitHubRead } from '../netlify/lib/devloop/branchProtection';

const REPO = 'example/repo';
const INFO = `/repos/${REPO}`;
const RULES = `${INFO}/rules/branches/main?per_page=100`;
const SET = `${INFO}/rulesets/7`;
const from = { ruleset_source_type: 'Repository', ruleset_source: REPO, ruleset_id: 7 };
const [COUNT, HOW, STRICT, LIST] = ['required_approving_review_count', 'allowed_merge_methods', 'strict_required_status_checks_policy', 'required_status_checks'];
const flags = { dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: true };
const prWith = (over: object) => ({ type: 'pull_request', parameters: { ...flags, [COUNT]: 0, [HOW]: ['merge', 'squash'], ...over }, ...from });
const pr = prWith({});
const verify = { context: 'verify', integration_id: 15368 };
const lint = { context: 'lint' };
const ciWith = (over: object) => ({ type: LIST, parameters: { [STRICT]: true, [LIST]: [verify], ...over }, ...from });
const checks = (...list: unknown[]) => ciWith({ [LIST]: list });
const ci = checks(verify);
const other = { ...from, type: 'deletion' };
const good = [pr, ci];
const set = { id: 7, source: REPO, source_type: 'Repository', target: 'branch', enforcement: 'active', bypass_actors: [],
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: good.map(({ type, parameters }) => ({ type, parameters })) };
// PR·CI 가 없는 별도 ruleset
const SET8 = `${INFO}/rulesets/8`;
const del = { type: 'deletion' };
const second = (over: object = {}, rule: object = del): Routes => ({ [RULES]: [...good, { ...from, ...rule, ruleset_id: 8 }], [SET8]: { ...set, id: 8, rules: [rule], ...over } });
const info = { full_name: REPO, default_branch: 'main' };
type Routes = Record<string, unknown>;
const status = (code: number) => new Response('{}', { status: code });
const rules = (...list: unknown[]): Routes => ({ [RULES]: list });
const own = (...list: unknown[]) => detail({ rules: list });
const detail = (over: object): Routes => ({ [SET]: { ...set, ...over } });
const refs = (include: unknown[], exclude: string[] = []) => detail({ conditions: { ref_name: { include, exclude } } });
const API = 'https://api.github.com';
const link = (v: string, uri = `${API}/x`): Routes => ({ [RULES]: () => Response.json(good, { headers: { link: `<${uri}>${v}` } }) });
const later = (path: string, first: unknown, next: unknown): Routes => ({ [path]: (n: number) => (n ? next : first) });

function github(over: Routes = {}) {
  const routes: Routes = { [RULES]: good, [SET]: set, [INFO]: info, ...over };
  const calls: string[] = [];
  const api: GitHubRead = { token: 'mock', fetchFn: async (url, init) => {
    const path = url.replace(API, '');
    const n = calls.filter((c) => c === path).length;
    calls.push(path);
    expect([init.method, init.redirect, new Headers(init.headers).get('x-github-api-version')]).toEqual(['GET', 'error', '2026-03-10']);
    const r = routes[path] ?? status(404);
    const v = typeof r === 'function' ? r(n) : r;
    return v instanceof Response ? v : Response.json(v);
  } };
  return { api, calls };
}
const read = (over: Routes) => readBranchProtection(github(over).api, REPO, 'main');
const denied = (reason: string) => ({ ok: false, reason: `GITHUB_${reason}` });

it('정상 규칙 통과, 버전 고정 GET 6회', async () => {
  const g = github();
  expect(await readBranchProtection(g.api, REPO, 'main')).toEqual({ ok: true, value: { rulesetIds: [7] } });
  expect(g.calls).toEqual([RULES, SET, INFO, RULES, SET, INFO]);
});
it('이름·~ALL, 끝 쪽 Link, 순서만 다른 설정 인정', async () => {
  for (const over of [...['refs/heads/main', '~ALL'].map((v) => ({ ...refs([v]), [INFO]: status(500) })), link(`; rel="prev", <${API}/y?rel=next&q=%5B>; rel=last`),
    { ...rules(pr, checks(verify, lint)), ...own(checks(lint, verify), prWith({ [HOW]: ['squash', 'merge'] })) }]) expect((await read(over)).ok).toBe(true);
});
it('PR·CI 없는 ruleset 도 조회, 삭제 규칙 일치 인정', async () => {
  const g = github(second());
  expect(await readBranchProtection(g.api, REPO, 'main')).toEqual({ ok: true, value: { rulesetIds: [7, 8] } });
  expect(g.calls).toEqual([RULES, SET, INFO, SET8, INFO, RULES, SET, INFO, SET8, INFO]);
  expect((await read({ ...rules(other, ...good), ...own(...good, del) })).ok).toBe(true);
});
it('미확인 배열은 순서까지 같아야 인정, 규칙 순서는 무관', async () => {
  // 허용 필드와 이름만 같은 다른 종류의 배열·중첩 배열·빈 문자열 키 포함
  const wrap = [(v: unknown) => ({ workflows: v }), (v: unknown) => ({ [HOW]: v, [LIST]: v }), (v: unknown) => ({ x: [{ y: v }] }), (v: unknown) => ({ '': v })];
  const [ab, ba] = [['a', 'b'], ['b', 'a']].map((v) => wrap.map((w) => ({ type: 'workflows', parameters: w(v) })));
  for (const [i, rule] of ab.entries()) {
    expect((await read(second({}, rule))).ok).toBe(true);
    expect(await read(second({ rules: [ba[i]] }, rule))).toEqual(denied('RULESET_RULES_MISMATCH'));
  }
  const [a, b] = [second({}, ab[0]), second({}, ba[0])];
  expect(await read({ ...later(RULES, a[RULES], b[RULES]), ...later(SET8, a[SET8], b[SET8]) })).toEqual(denied('RULES_CHANGED'));
  expect(await read({ ...rules(prWith({ r: [1, 2] }), ci), ...own(prWith({ r: [2, 1] }), ci) })).toEqual(denied('RULESET_RULES_MISMATCH'));
  expect((await read({ ...later(RULES, good, [ci, pr]), ...later(SET, set, { ...set, rules: [...set.rules].reverse() }) })).ok).toBe(true);
});
it('재조회에서 ruleset 간 순서만 바뀌면 인정, 상세가 바뀌면 거부', async () => {
  const two = second();
  const swapped = later(RULES, two[RULES], [...(two[RULES] as unknown[])].reverse());
  expect(await read({ ...two, ...swapped })).toEqual({ ok: true, value: { rulesetIds: [7, 8] } });
  expect(await read({ ...two, ...swapped, ...later(SET8, two[SET8], { ...(two[SET8] as object), updated_at: 'x' }) })).toEqual(denied('RULES_CHANGED'));
});
it('잘못된 목록 항목 → 거부', async () => {
  const bad = [null, 'deletion', [], from, { ...from, type: 1 }, { ...other, parameters: 'x' }, { type: 'deletion' }, ...['7', 0, -7, 1.5, 2 ** 53].map((v) => ({ ...other, ruleset_id: v })),
    checks(verify, null), checks({ ...verify, integration_id: '15368' }), ciWith({ [LIST]: undefined }), ciWith({ [STRICT]: 'true' }),
    ciWith({ do_not_enforce_on_create: 1 }), { ...pr, parameters: undefined }, ...['bad', 1.5, 11].map((v) => prWith({ [COUNT]: v })),
    ...Object.keys(flags).map((k) => prWith({ [k]: 'true' })), prWith({ [HOW]: 'merge' })];
  for (const x of bad) expect(await read(rules(...good, x)), JSON.stringify(x)).toEqual(denied('RULES_MALFORMED'));
});
it('잘못된 include 원소 → 거부', async () => {
  for (const bad of [null, 1, {}, '', '~OTHER', 'main']) for (const ok of ['refs/heads/main', '~ALL', '~DEFAULT_BRANCH'])
    expect(await read(refs([ok, bad])), `${ok} ${bad}`).toEqual(denied('RULESET_TARGET_UNVERIFIED'));
});

const org = { ruleset_source_type: 'Organization' };
it.each(Object.entries<Routes[]>({
  BYPASS_NOT_VISIBLE: [detail({ bypass_actors: undefined }), detail({ bypass_actors: null }), second({ bypass_actors: undefined })],
  BYPASS_PRESENT: [detail({ bypass_actors: [{ actor_id: 5 }] }), later(SET, set, { ...set, bypass_actors: [{}] }), second({ bypass_actors: [{}] })],
  RULESET_NOT_ACTIVE: [detail({ enforcement: 'evaluate' }), second({ enforcement: 'disabled' })],
  RULESET_MISMATCH: [detail({ id: 8 }), ...[{ source: 'x/y' }, { source_type: 'Organization' }, { target: 'tag' }].map((v) => second(v))],
  RULESET_HTTP_403: [{ [SET]: status(403) }, { ...second(), [SET8]: status(403) }],
  PR_NOT_REQUIRED: [rules(ci)],
  CI_NOT_REQUIRED: [rules(pr), rules(pr, checks({ ...verify, ...lint })), rules(pr, checks({ context: 'verify' })), later(RULES, good, [pr])],
  RULESET_SOURCE_UNVERIFIED: [rules({ ...pr, ...org }, ci), rules(...good, { ...other, ...org })],
  RULES_MALFORMED: [{ [RULES]: {} }, ...[[], ['x']].map((v) => prWith({ [HOW]: v })).map((p) => ({ ...rules(p, ci), ...own(p, ci) }))],
  RULES_UNREADABLE: [{ [RULES]: new Response('<html>') }],
  RULES_INCOMPLETE: [rules(...Array(100).fill(pr)), ...['; rel="next"', '; rel = "next"', '; rel="prev next"', `; rel=last, <${API}/y>;REL=Next`].map((v) => link(v))],
  RULES_LINK_MALFORMED: [...['', '; rel=""', '; rel="next', '; title="next"', '; rel=prev; rel=next', '; rel=prev,'].map((v) => link(v)),
    ...['', 'https://[', `${API}:x/`, `${API}/%zz`, `${API}/[`].map((u) => link('; rel=last', u))],
  RULESET_RULES_MISMATCH: [rules(...good, other), own(...good, del), { ...rules(...good, other, other), ...own(...good, del) },
    ...[[], [{ type: 'update' }], [{ ...del, parameters: { x: 1 } }]].map((v) => second({ rules: v })),
    detail({ rules: undefined }), own(pr), own(ci), own(...good, null), ...[{ [COUNT]: 'bad' }, { [COUNT]: 1 }, { [HOW]: ['merge'] }].map((v) => own(prWith(v), ci)),
    ...[{ [STRICT]: false }, { do_not_enforce_on_create: false }, { [LIST]: [verify, lint] }].map((v) => own(pr, ciWith(v)))],
  RULESET_TARGET_UNVERIFIED: [refs(['refs/heads/dev']), refs(['~ALL'], ['refs/heads/main']), detail({ conditions: undefined }), second({ conditions: undefined })],
  DEFAULT_BRANCH_UNVERIFIED: [...['dev', undefined].map((v) => ({ [INFO]: { ...info, default_branch: v } })), { [INFO]: { ...info, full_name: 'x/y' } },
    later(INFO, info, { ...info, default_branch: 'dev' })],
  REPO_HTTP_403: [{ [INFO]: status(403) }],
  RULES_CHANGED: [{ ...later(RULES, good, [...good, other]), ...later(SET, set, { ...set, rules: [...set.rules, del] }) }, later(SET, set, { ...set, updated_at: 'x' })],
  RULES_HTTP_503: [later(RULES, good, status(503))],
}))('%s', async (reason, list) => {
  for (const [i, over] of list.entries()) expect(await read(over), `#${i}`).toEqual(denied(reason));
});

it('연결 실패·시간 초과는 원문 없이 거부', async () => {
  const fails: GitHubRead['fetchFn'][] = [() => Promise.reject(new Error('mock-secret')),
    (_u, init) => new Promise((_r, reject) => { init.signal?.addEventListener('abort', reject); })];
  for (const fetchFn of fails) expect(await readBranchProtection({ token: 'mock', timeoutMs: 5, fetchFn }, REPO, 'main')).toEqual(denied('RULES_UNREADABLE'));
});
it('잘못된 대상은 요청 없이 거부', async () => {
  const g = github();
  for (const [r, b] of [['example', 'main'], ['../repo', 'main'], [REPO, ''], [REPO, 'a/../b'], [REPO, 'main?x=1']] as const)
    expect(await readBranchProtection(g.api, r, b)).toEqual(denied('INVALID_REF'));
  expect(g.calls).toEqual([]);
});
