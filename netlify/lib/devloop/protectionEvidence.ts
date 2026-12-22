/**
 * 보호 규칙·배포 잠금 증거 조회 코어 (읽기 전용, 미연결 — 어떤 함수·예약 작업에서도 부르지 않는다)
 *   - GET 만 보낸다. 잠금·해제·배포·병합·승인 기능이 없다. 토큰은 호출자가 주입하며 여기서 환경변수를 읽지 않는다.
 *   - 여러 조회는 원자적이지 않다. ok 는 조회 시점의 관측 증거일 뿐 이후 상태를 보장하지 않는다.
 *   - 응답이 없거나 형식이 불명확하면 모두 거부한다(fail-closed). 결과에는 사유 코드만 담고 원문·토큰은 담지 않는다.
 * 근거: Netlify OpenAPI(listSiteDeploys·getSite·lockDeploy), GitHub REST 2026-03-10(rules/branches, rulesets, repos — bypass_actors 는 쓰기 권한자에게만 반환)
 */
import { isDeepStrictEqual } from 'node:util';
import type { FetchLike } from '../worker/providers.ts';
import { CI_VERIFY_JOB } from './review.ts';

/** github.com 의 GitHub Actions 앱 ID. 필수 검사가 이 앱에 묶이지 않으면 다른 주체가 같은 이름의 성공을 만들 수 있다 */
export const GITHUB_ACTIONS_APP_ID = 15368;
/** 계약을 확인한 GitHub REST 버전. 생략하면 서버 기본 버전이 바뀔 수 있어 모든 GitHub 요청에 고정한다 */
export const GITHUB_API_VERSION = '2026-03-10';
const PAGE = 100;
const ID = /^[A-Za-z0-9-]{8,64}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._-]{1,100}$/;

export type Evidence<T> = { ok: true; value: T } | { ok: false; reason: string };
type Obj = Record<string, unknown>;
const deny = (reason: string) => ({ ok: false as const, reason });
const obj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null);

/** GET 전용 JSON 조회. 200 이 아니면(202·404 포함) 거부 */
export class ReadOnlyJson {
  constructor(private readonly base: 'https://api.netlify.com/api/v1' | 'https://api.github.com', private readonly token: string,
              private readonly fetchFn: FetchLike, private readonly timeoutMs = 10_000) {}

  async get(path: string): Promise<Evidence<unknown>> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const contract: Record<string, string> = this.base === 'https://api.github.com'
      ? { accept: 'application/vnd.github+json', 'x-github-api-version': GITHUB_API_VERSION } : { accept: 'application/json' };
    try {
      const res = await this.fetchFn(`${this.base}${path}`, {
        method: 'GET', redirect: 'error', signal: ctrl.signal,
        headers: { ...contract, authorization: `Bearer ${this.token}`, 'user-agent': 'white2-ai-marketing-devloop' },
      });
      if (res.status !== 200) return deny(`HTTP_${res.status}`);
      return { ok: true, value: await res.json() };
    } catch {
      return deny('UNREADABLE');
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 지금 게시된 배포가 잠겨 있는가: 사이트의 published_deploy.id 와 목록의 배포가 같고 locked === true, 재조회에서도 게시본·잠금이 그대로일 때만 */
export async function readDeployLock(api: ReadOnlyJson, siteId: string): Promise<Evidence<{ siteId: string; deployId: string }>> {
  if (!ID.test(siteId)) return deny('NETLIFY_INVALID_SITE');
  const published = async (): Promise<Evidence<string>> => {
    const r = await api.get(`/sites/${siteId}`);
    if (!r.ok) return deny(`NETLIFY_SITE_${r.reason}`);
    const site = obj(r.value);
    if (site?.id !== siteId) return deny('NETLIFY_SITE_MISMATCH');
    const id = obj(site.published_deploy)?.id;
    return typeof id === 'string' && ID.test(id) ? { ok: true, value: id } : deny('NETLIFY_PUBLISHED_UNKNOWN');
  };
  const locked = async (): Promise<Evidence<string>> => {
    const pub = await published();
    if (!pub.ok) return pub;
    const list = await api.get(`/sites/${siteId}/deploys?production=true&latest-published=true`);
    if (!list.ok) return deny(`NETLIFY_DEPLOYS_${list.reason}`);
    if (!Array.isArray(list.value) || list.value.length !== 1) return deny('NETLIFY_DEPLOYS_AMBIGUOUS');
    const d = obj(list.value[0]);
    if (!d || d.id !== pub.value || d.site_id !== siteId) return deny('NETLIFY_DEPLOY_MISMATCH');
    if (d.state !== 'ready') return deny('NETLIFY_DEPLOY_NOT_READY');
    if (d.locked !== true) return deny(d.locked === false ? 'NETLIFY_UNLOCKED' : 'NETLIFY_LOCK_UNKNOWN');
    return pub;
  };
  const before = await locked();
  if (!before.ok) return before;
  // 게시 ID 가 그대로여도 잠금만 풀릴 수 있으므로 잠금까지 다시 읽는다
  const after = await locked();
  if (!after.ok) return after;
  if (after.value !== before.value) return deny('NETLIFY_PUBLISHED_CHANGED');
  return { ok: true, value: { siteId, deployId: before.value } };
}

const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
/** 규칙 배열. 원소가 하나라도 규칙 객체가 아니거나 상태 검사 항목 형식이 어긋나면 전체를 null(거부)로 본다 */
const ruleList = (v: unknown): Obj[] | null => {
  if (!Array.isArray(v)) return null;
  const list = v.map(obj);
  const valid = (x: Obj | null): x is Obj => {
    if (!x || !text(x.type) || (x.parameters !== undefined && !obj(x.parameters))) return false;
    if (x.type !== 'required_status_checks') return true;
    const checks = obj(x.parameters)?.required_status_checks;
    return Array.isArray(checks) && checks.map(obj).every((c) => c !== null && text(c.context)
      && (c.integration_id === undefined || Number.isSafeInteger(c.integration_id)));
  };
  return list.every(valid) ? list : null;
};
const hasSource = (x: Obj) => text(x.ruleset_source_type) && text(x.ruleset_source) && Number.isSafeInteger(x.ruleset_id);
const isPrRule = (x: Obj) => x.type === 'pull_request';
const isCiRule = (x: Obj) => x.type === 'required_status_checks'
  && (obj(x.parameters)?.required_status_checks as Obj[]).some((c) => c.context === CI_VERIFY_JOB && c.integration_id === GITHUB_ACTIONS_APP_ID);
/** ruleset 적용 조건이 기준 브랜치를 포함하는가. default = 실제 기본 브랜치 확인이 더 필요. 제외 목록·형식이 어긋난 include 는 거부 */
const targets = (conditions: unknown, branch: string): 'yes' | 'default' | 'no' => {
  const ref = obj(obj(conditions)?.ref_name);
  const include = ref?.include;
  if (!Array.isArray(include) || !Array.isArray(ref?.exclude) || ref.exclude.length > 0) return 'no';
  if (!include.every((v) => v === '~ALL' || v === '~DEFAULT_BRANCH' || (typeof v === 'string' && /^refs\/heads\/\S+$/.test(v)))) return 'no';
  if (include.includes('~ALL') || include.includes(`refs/heads/${branch}`)) return 'yes';
  return include.includes('~DEFAULT_BRANCH') ? 'default' : 'no';
};

/**
 * 기준 브랜치에 PR 필수 + CI 필수 규칙이 실제 적용되고, 그 규칙을 담은 ruleset 에 우회 주체가 없음이 보이는가.
 * 규칙의 등록만 본다. GitHub 은 건너뛴 verify 도 통과로 보므로 ok 는 검증이 실제로 실행됐다는 증거가 아니다.
 */
export async function readBranchProtection(api: ReadOnlyJson, repo: string, branch: string): Promise<Evidence<{ rulesetIds: number[] }>> {
  if (!REPO.test(repo) || repo.includes('..') || !BRANCH.test(branch) || branch.includes('..')) return deny('GITHUB_INVALID_REF');
  const applied = async (): Promise<Evidence<Obj[]>> => {
    const r = await api.get(`/repos/${repo}/rules/branches/${branch}?per_page=${PAGE}`);
    if (!r.ok) return deny(`GITHUB_RULES_${r.reason}`);
    const list = ruleList(r.value);
    if (!list?.every(hasSource)) return deny('GITHUB_RULES_MALFORMED');
    return list.length >= PAGE ? deny('GITHUB_RULES_INCOMPLETE') : { ok: true, value: list };
  };
  const rules = await applied();
  if (!rules.ok) return rules;
  const pr = rules.value.filter(isPrRule);
  const ci = rules.value.filter(isCiRule);
  if (!pr.length) return deny('GITHUB_PR_NOT_REQUIRED');
  if (!ci.length) return deny('GITHUB_CI_NOT_REQUIRED');

  const ids = new Set<number>();
  for (const x of [...pr, ...ci]) {
    // 상위(조직) ruleset 은 저장소 자격으로 우회 목록을 입증하지 못하므로 인정하지 않는다
    if (x.ruleset_source_type !== 'Repository' || x.ruleset_source !== repo) {
      return deny('GITHUB_RULESET_SOURCE_UNVERIFIED');
    }
    ids.add(x.ruleset_id as number);
  }
  for (const id of ids) {
    const s = await api.get(`/repos/${repo}/rulesets/${id}`);
    if (!s.ok) return deny(`GITHUB_RULESET_${s.reason}`);
    const set = obj(s.value);
    if (!set || set.id !== id || set.source !== repo || set.source_type !== 'Repository' || set.target !== 'branch') return deny('GITHUB_RULESET_MISMATCH');
    if (set.enforcement !== 'active') return deny('GITHUB_RULESET_NOT_ACTIVE');
    // 필드 없음 = 쓰기 권한이 없어 숨겨짐. 빈 배열로 해석하지 않는다
    if (!Array.isArray(set.bypass_actors)) return deny('GITHUB_BYPASS_NOT_VISIBLE');
    if (set.bypass_actors.length > 0) return deny('GITHUB_BYPASS_PRESENT');
    // 목록을 읽은 뒤 규칙·적용 조건이 바뀌었을 수 있으므로 상세에도 같은 필수 규칙이 있어야 한다
    const target = targets(set.conditions, branch);
    if (target === 'no') return deny('GITHUB_RULESET_TARGET_UNVERIFIED');
    if (target === 'default') {
      const r = await api.get(`/repos/${repo}`);
      if (!r.ok) return deny(`GITHUB_REPO_${r.reason}`);
      const info = obj(r.value);
      if (info?.full_name !== repo || info.default_branch !== branch) return deny('GITHUB_DEFAULT_BRANCH_UNVERIFIED');
    }
    const own = ruleList(set.rules);
    if (!own || (pr.some((x) => x.ruleset_id === id) && !own.some(isPrRule)) || (ci.some((x) => x.ruleset_id === id) && !own.some(isCiRule))) {
      return deny('GITHUB_RULESET_RULES_MISMATCH');
    }
  }
  const again = await applied();
  if (!again.ok) return again;
  if (!isDeepStrictEqual(again.value, rules.value)) return deny('GITHUB_RULES_CHANGED');
  return { ok: true, value: { rulesetIds: [...ids] } };
}

export interface EvidenceReport {
  /** 승인 주체의 자격. 이 코어에는 인증된 주체·검수자 신원을 확인할 수단이 없어 항상 불가(호출자의 주장도 받지 않는다) */
  approval: { possible: false; reasons: string[] };
  /** 병합에 필요한 외부 조건. 같은 PR·head SHA 의 diff·CI 결합이 후속이라 보호·잠금이 확인돼도 항상 불충분 */
  merge: { evidenceComplete: false; reasons: string[] };
  protection: Evidence<{ rulesetIds: number[] }>;
  deployLock: Evidence<{ siteId: string; deployId: string }>;
}

/** 호출할 때마다 새로 조회한다(저장·재사용 없음) */
export async function collectEvidence(src: { github: ReadOnlyJson; netlify: ReadOnlyJson },
                                      t: { repo: string; baseBranch: string; siteId: string }): Promise<EvidenceReport> {
  const protection = await readBranchProtection(src.github, t.repo, t.baseBranch);
  const deployLock = await readDeployLock(src.netlify, t.siteId);
  return {
    approval: { possible: false, reasons: ['ACTOR_NOT_AUTHENTICATED', 'REVIEWER_IDENTITY_UNVERIFIED'] },
    merge: { evidenceComplete: false, reasons: ['CHANGE_NOT_COLLECTED', ...[protection, deployLock].flatMap((e) => (e.ok ? [] : [e.reason]))] },
    protection, deployLock,
  };
}
