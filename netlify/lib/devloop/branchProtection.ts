/**
 * GitHub 브랜치 보호 규칙 조회 (GET 전용, 미연결). 불명확한 응답은 모두 거부한다.
 *   - ok 는 조회 시점의 관측일 뿐, 승인·병합의 단독 근거가 아니다.
 *   - GitHub 은 건너뛴(skipped) verify 도 통과로 본다. 성공만으로 실제 검증을 인정하지 말고
 *     같은 head SHA 의 실행을 따로 확인한다(후속).
 * 근거: https://docs.github.com/en/rest/repos/rules?apiVersion=2026-03-10
 */
import type { FetchLike } from '../worker/providers.ts';
import { CI_VERIFY_JOB } from './review.ts';

/** 앱을 묶지 않으면 다른 앱이 verify 성공을 만들 수 있다 */
const ACTIONS_APP_ID = 15368;
const PAGE = 100;
const REF = /^[\w.-]{1,100}\/[\w.-]{1,100} [\w.-]{1,100}$/;

export type Evidence<T> = { ok: true; value: T } | { ok: false; reason: string };
export interface GitHubRead { token: string; fetchFn: FetchLike; timeoutMs?: number }
type Obj = Record<string, unknown>;
const deny = (reason: string) => ({ ok: false as const, reason: `GITHUB_${reason}` });
const obj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** GitHub API 절대 URI + rel 만 해석한다 */
const LINK = /^\s*<https:\/\/api\.github\.com\/(?:[\w.~:/?@!$&'()*+;=-]|%[\da-f]{2})*>\s*;\s*rel\s*=\s*("\s*\w[\w\s-]*"|[\w-]+)\s*$/i;
const linkProblem = (header: string | null) => {
  const links = header === null ? [] : header.split(',').map((x) => LINK.exec(x));
  if (links.includes(null)) return 'LINK_MALFORMED';
  return links.some((m) => /\bnext\b/i.test(m?.[1] ?? '')) ? 'INCOMPLETE' : null;
};

async function getJson(api: GitHubRead, name: string, path: string): Promise<Evidence<unknown>> {
  try {
    const res = await api.fetchFn(`https://api.github.com${path}`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(api.timeoutMs ?? 10_000),
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10',
        authorization: `Bearer ${api.token}`, 'user-agent': 'white2-ai-marketing-devloop' },
    });
    if (res.status !== 200) return deny(`${name}_HTTP_${res.status}`);
    const problem = linkProblem(res.headers.get('link'));
    if (problem) return deny(`${name}_${problem}`);
    return { ok: true, value: await res.json() };
  } catch {
    return deny(`${name}_UNREADABLE`);
  }
}

const isPr = (x: Obj) => x.type === 'pull_request';
const isChecks = (x: Obj) => x.type === 'required_status_checks';
const bool = (v: unknown) => typeof v === 'boolean';
const validPr = (p: Obj) => {
  const { required_approving_review_count: n, allowed_merge_methods: how = ['merge'] } = p;
  return [p.dismiss_stale_reviews_on_push, p.require_code_owner_review, p.require_last_push_approval, p.required_review_thread_resolution].every(bool)
    && Number.isInteger(n) && Number(n) >= 0 && Number(n) <= 10
    && Array.isArray(how) && how.length > 0 && how.every((m) => ['merge', 'squash', 'rebase'].includes(m));
};
const validChecks = ({ strict_required_status_checks_policy: strict, do_not_enforce_on_create: skip = false, required_status_checks: list }: Obj) =>
  bool(strict) && bool(skip) && Array.isArray(list) && list.map(obj).every((c) => c !== null && text(c.context)
    && (c.integration_id === undefined || Number.isSafeInteger(c.integration_id)));
const ruleList = (v: unknown): Obj[] | null => {
  const valid = (x: Obj | null): x is Obj => {
    if (!x || !text(x.type) || (x.parameters !== undefined && !obj(x.parameters))) return false;
    const p = obj(x.parameters) ?? {};
    return isPr(x) ? validPr(p) : !isChecks(x) || validChecks(p);
  };
  const list = Array.isArray(v) ? v.map(obj) : [null];
  return list.every(valid) ? list : null;
};
const isCi = (x: Obj) => isChecks(x)
  && ((x.parameters as Obj).required_status_checks as Obj[]).some((c) => c.context === CI_VERIFY_JOB && c.integration_id === ACTIONS_APP_ID);

/** 객체 키 순서만 무시, 배열 순서는 보존 */
const canon = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canon)}]`;
  const o = obj(v);
  return o ? `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)}}` : JSON.stringify(v);
};
/** 순서 무관이 확인된 배열(규칙 종류별). 그 밖의 배열은 순서까지 같아야 한다 */
const UNORDERED = new Map<unknown, string>([['pull_request', 'allowed_merge_methods'], ['required_status_checks', 'required_status_checks']]);
/** 규칙 목록 = 순서 없는 다중집합 */
const multiset = (list: Obj[]) => canon(list.map((x) => {
  const p = obj(x.parameters);
  const key = UNORDERED.get(x.type);
  if (key === undefined) return canon(x);
  const v = p?.[key];
  return canon(Array.isArray(v) ? { ...x, parameters: { ...p, [key]: v.map(canon).sort() } } : x);
}).sort());
const settings = (list: Obj[]) => multiset(list.map(({ type, parameters }) => ({ type, parameters })));

/** default = 실제 기본 브랜치 확인 필요 */
const targets = (conditions: unknown, branch: string): 'yes' | 'default' | 'no' => {
  const { include, exclude } = obj(obj(conditions)?.ref_name) ?? {};
  if (!Array.isArray(include) || !Array.isArray(exclude) || exclude.length > 0) return 'no';
  if (!include.every((v) => typeof v === 'string' && /^(~ALL|~DEFAULT_BRANCH|refs\/heads\/\S+)$/.test(v))) return 'no';
  if (include.includes('~ALL') || include.includes(`refs/heads/${branch}`)) return 'yes';
  return include.includes('~DEFAULT_BRANCH') ? 'default' : 'no';
};

async function readOnce(api: GitHubRead, repo: string, branch: string) {
  const r = await getJson(api, 'RULES', `/repos/${repo}/rules/branches/${branch}?per_page=${PAGE}`);
  if (!r.ok) return r;
  const rules = ruleList(r.value);
  if (!rules?.every((x) => text(x.ruleset_source_type) && text(x.ruleset_source) && Number.isSafeInteger(x.ruleset_id) && Number(x.ruleset_id) > 0)) return deny('RULES_MALFORMED');
  if (rules.length >= PAGE) return deny('RULES_INCOMPLETE');
  // 상위(조직 등) ruleset 은 우회 목록을 입증하지 못한다
  if (rules.some((x) => x.ruleset_source_type !== 'Repository' || x.ruleset_source !== repo)) return deny('RULESET_SOURCE_UNVERIFIED');
  if (!rules.some(isPr)) return deny('PR_NOT_REQUIRED');
  if (!rules.some(isCi)) return deny('CI_NOT_REQUIRED');

  // 목록 순서와 무관하게 ID 순으로 조회·비교
  const ids = [...new Set(rules.map((x) => x.ruleset_id as number))].sort((a, b) => a - b);
  const seen: unknown[] = [multiset(rules)];
  for (const id of ids) {
    const s = await getJson(api, 'RULESET', `/repos/${repo}/rulesets/${id}`);
    if (!s.ok) return s;
    const set = obj(s.value);
    if (!set || set.id !== id || set.source !== repo || set.source_type !== 'Repository' || set.target !== 'branch') return deny('RULESET_MISMATCH');
    if (set.enforcement !== 'active') return deny('RULESET_NOT_ACTIVE');
    // 필드 없음 = 쓰기 권한이 없어 숨겨짐
    if (!Array.isArray(set.bypass_actors)) return deny('BYPASS_NOT_VISIBLE');
    if (set.bypass_actors.length > 0) return deny('BYPASS_PRESENT');
    const target = targets(set.conditions, branch);
    if (target === 'no') return deny('RULESET_TARGET_UNVERIFIED');
    if (target === 'default') {
      const i = await getJson(api, 'REPO', `/repos/${repo}`);
      if (!i.ok) return i;
      const info = obj(i.value);
      if (info?.full_name !== repo || info.default_branch !== branch) return deny('DEFAULT_BRANCH_UNVERIFIED');
    }
    const own = ruleList(set.rules);
    if (!own || settings(own) !== settings(rules.filter((x) => x.ruleset_id === id))) return deny('RULESET_RULES_MISMATCH');
    seen.push({ ...set, rules: multiset(own) });
  }
  return { ok: true as const, value: { ids, seen: canon(seen) } };
}

/** PR·CI(verify) 필수, 우회 주체 없음이 재조회에서도 그대로일 때만 ok */
export async function readBranchProtection(api: GitHubRead, repo: string, branch: string): Promise<Evidence<{ rulesetIds: number[] }>> {
  if (!REF.test(`${repo} ${branch}`) || `${repo}${branch}`.includes('..')) return deny('INVALID_REF');
  const before = await readOnce(api, repo, branch);
  if (!before.ok) return before;
  const after = await readOnce(api, repo, branch);
  if (!after.ok) return after;
  if (after.value.seen !== before.value.seen) return deny('RULES_CHANGED');
  return { ok: true, value: { rulesetIds: before.value.ids } };
}
