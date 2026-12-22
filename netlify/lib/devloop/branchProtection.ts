/**
 * GitHub 기준 브랜치 보호 규칙 조회 (GET 전용, 미연결)
 *   - 응답이 없거나 형식이 불명확하면 모두 거부한다. 결과에는 사유 코드만 담는다.
 *   - ok 는 조회 시점에 규칙이 "등록"돼 있다는 관측일 뿐이며 여러 조회는 원자적이지 않다. 승인·병합 근거로 단독 사용 금지.
 *   - GitHub 은 건너뛴(skipped) verify 도 통과로 본다. verify 성공 표시만으로 실제 검증을 인정하면 안 되고,
 *     같은 head SHA 에서 실제 실행됐는지 따로 확인해야 한다(PR·diff·CI 결합은 후속).
 * 근거: https://docs.github.com/en/rest/repos/rules?apiVersion=2026-03-10
 *   rules/branches/{branch} = 활성 적용 규칙(per_page 최대 100), rulesets/{id} = 상세(bypass_actors 는 쓰기 권한자에게만 반환)
 */
import { isDeepStrictEqual } from 'node:util';
import type { FetchLike } from '../worker/providers.ts';
import { CI_VERIFY_JOB } from './review.ts';

/** GitHub Actions 앱 ID. 묶이지 않으면 다른 앱이 같은 이름의 성공을 만들 수 있다 */
const GITHUB_ACTIONS_APP_ID = 15368;
const GITHUB_API_VERSION = '2026-03-10';
const BASE = 'https://api.github.com';
const PAGE = 100;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._-]{1,100}$/;

export type Evidence<T> = { ok: true; value: T } | { ok: false; reason: string };
export interface GitHubRead { token: string; fetchFn: FetchLike; timeoutMs?: number }
type Obj = Record<string, unknown>;
const deny = (reason: string) => ({ ok: false as const, reason: `GITHUB_${reason}` });
const obj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null);
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** GET 전용 JSON 조회. 200 이 아니거나 다음 쪽이 있으면 거부 */
async function getJson(api: GitHubRead, name: string, path: string): Promise<Evidence<unknown>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), api.timeoutMs ?? 10_000);
  try {
    const res = await api.fetchFn(`${BASE}${path}`, {
      method: 'GET', redirect: 'error', signal: ctrl.signal,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': GITHUB_API_VERSION,
                 authorization: `Bearer ${api.token}`, 'user-agent': 'white2-ai-marketing-devloop' },
    });
    if (res.status !== 200) return deny(`${name}_HTTP_${res.status}`);
    if (/\brel="?next\b/i.test(res.headers.get('link') ?? '')) return deny(`${name}_INCOMPLETE`);
    return { ok: true, value: await res.json() };
  } catch {
    return deny(`${name}_UNREADABLE`);
  } finally {
    clearTimeout(timer);
  }
}

/** 규칙 배열. 항목이 하나라도 형식이 어긋나면 전체를 null(거부)로 본다 */
const ruleList = (v: unknown): Obj[] | null => {
  if (!Array.isArray(v)) return null;
  const valid = (x: Obj | null): x is Obj => {
    if (!x || !text(x.type) || (x.parameters !== undefined && !obj(x.parameters))) return false;
    if (x.type !== 'required_status_checks') return true;
    const checks = obj(x.parameters)?.required_status_checks;
    return Array.isArray(checks) && checks.map(obj).every((c) => c !== null && text(c.context)
      && (c.integration_id === undefined || Number.isSafeInteger(c.integration_id)));
  };
  const list = v.map(obj);
  return list.every(valid) ? list : null;
};
const hasSource = (x: Obj) => text(x.ruleset_source_type) && text(x.ruleset_source) && Number.isSafeInteger(x.ruleset_id);
const isPrRule = (x: Obj) => x.type === 'pull_request';
const isCiRule = (x: Obj) => x.type === 'required_status_checks'
  && (obj(x.parameters)?.required_status_checks as Obj[]).some((c) => c.context === CI_VERIFY_JOB && c.integration_id === GITHUB_ACTIONS_APP_ID);

/** 적용 조건이 기준 브랜치를 포함하는가. default = 실제 기본 브랜치 확인 필요. */
const targets = (conditions: unknown, branch: string): 'yes' | 'default' | 'no' => {
  const ref = obj(obj(conditions)?.ref_name);
  const include = ref?.include;
  if (!Array.isArray(include) || !Array.isArray(ref?.exclude) || ref.exclude.length > 0) return 'no';
  if (!include.every((v) => v === '~ALL' || v === '~DEFAULT_BRANCH' || (typeof v === 'string' && /^refs\/heads\/\S+$/.test(v)))) return 'no';
  if (include.includes('~ALL') || include.includes(`refs/heads/${branch}`)) return 'yes';
  return include.includes('~DEFAULT_BRANCH') ? 'default' : 'no';
};

/** 목록·상세 1회 조회. seen = 비교용 원본 */
async function readOnce(api: GitHubRead, repo: string, branch: string): Promise<Evidence<{ ids: number[]; seen: unknown[] }>> {
  const r = await getJson(api, 'RULES', `/repos/${repo}/rules/branches/${branch}?per_page=${PAGE}`);
  if (!r.ok) return r;
  const rules = ruleList(r.value);
  if (!rules?.every(hasSource)) return deny('RULES_MALFORMED');
  if (rules.length >= PAGE) return deny('RULES_INCOMPLETE');
  // 상위(조직 등) ruleset 은 우회 목록을 입증하지 못하므로 섞이면 거부
  if (rules.some((x) => x.ruleset_source_type !== 'Repository' || x.ruleset_source !== repo)) return deny('RULESET_SOURCE_UNVERIFIED');
  const pr = rules.filter(isPrRule);
  const ci = rules.filter(isCiRule);
  if (!pr.length) return deny('PR_NOT_REQUIRED');
  if (!ci.length) return deny('CI_NOT_REQUIRED');

  const ids = [...new Set([...pr, ...ci].map((x) => x.ruleset_id as number))];
  const seen: unknown[] = [rules];
  for (const id of ids) {
    const s = await getJson(api, 'RULESET', `/repos/${repo}/rulesets/${id}`);
    if (!s.ok) return s;
    const set = obj(s.value);
    if (!set || set.id !== id || set.source !== repo || set.source_type !== 'Repository' || set.target !== 'branch') return deny('RULESET_MISMATCH');
    if (set.enforcement !== 'active') return deny('RULESET_NOT_ACTIVE');
    // 필드 없음 = 쓰기 권한이 없어 숨겨짐. 빈 배열로 해석하지 않는다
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
    const lost = (is: typeof isPrRule) => rules.some((x) => x.ruleset_id === id && is(x)) && !own?.some(is);
    if (!own || lost(isPrRule) || lost(isCiRule)) return deny('RULESET_RULES_MISMATCH');
    seen.push(set);
  }
  return { ok: true, value: { ids, seen } };
}

/** PR 필수 + CI(verify) 필수가 적용되고 우회 주체가 없음이 보이며, 전체 재조회에서도 그대로일 때만 ok */
export async function readBranchProtection(api: GitHubRead, repo: string, branch: string): Promise<Evidence<{ rulesetIds: number[] }>> {
  if (!REPO.test(repo) || repo.includes('..') || !BRANCH.test(branch) || branch.includes('..')) return deny('INVALID_REF');
  const before = await readOnce(api, repo, branch);
  if (!before.ok) return before;
  // 목록이 같아도 우회 목록·적용 조건만 바뀔 수 있어 상세까지 다시 읽는다
  const after = await readOnce(api, repo, branch);
  if (!after.ok) return after;
  if (!isDeepStrictEqual(after.value.seen, before.value.seen)) return deny('RULES_CHANGED');
  return { ok: true, value: { rulesetIds: before.value.ids } };
}
