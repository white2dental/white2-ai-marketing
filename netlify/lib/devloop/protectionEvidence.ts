/**
 * 보호 규칙·배포 잠금·PR 증거 조회 코어 (읽기 전용, 미연결 — 어떤 함수·예약 작업에서도 부르지 않는다)
 *   - GET 만 보낸다. 잠금·해제·배포·병합·승인 기능이 없다. 토큰은 호출자가 주입하며 여기서 환경변수를 읽지 않는다.
 *   - 여러 조회는 원자적이지 않다. ok 는 조회 시점의 관측 증거일 뿐 이후 상태를 보장하지 않는다.
 *   - 응답이 없거나 형식이 불명확하면 모두 거부한다(fail-closed). 결과에는 사유 코드만 담고 원문·토큰은 담지 않는다.
 * 근거: Netlify OpenAPI(listSiteDeploys·getSite·lockDeploy), GitHub REST(rules/branches, rulesets — bypass_actors 는 쓰기 권한자에게만 반환)
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FetchLike } from '../worker/providers.ts';
import type { CompareInfo, GitHubReader } from './github.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_NAME, CI_WORKFLOW_PATH } from './review.ts';

/** github.com 의 GitHub Actions 앱 ID. 필수 검사가 이 앱에 묶이지 않으면 다른 주체가 같은 이름의 성공을 만들 수 있다 */
export const GITHUB_ACTIONS_APP_ID = 15368;
const PAGE = 100;
const ID = /^[A-Za-z0-9-]{8,64}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;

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
    try {
      const res = await this.fetchFn(`${this.base}${path}`, {
        method: 'GET', redirect: 'error', signal: ctrl.signal,
        headers: { accept: 'application/json', authorization: `Bearer ${this.token}`, 'user-agent': 'white2-ai-marketing-devloop' },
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

const isPrRule = (x: Obj | null) => x?.type === 'pull_request';
const isCiRule = (x: Obj | null) => {
  const checks = x?.type === 'required_status_checks' ? obj(x.parameters)?.required_status_checks : null;
  return Array.isArray(checks) && checks.some((c) => obj(c)?.context === CI_VERIFY_JOB && obj(c)?.integration_id === GITHUB_ACTIONS_APP_ID);
};
/** ruleset 상세의 적용 조건이 기준 브랜치를 포함하는가. 제외 목록·패턴은 해석하지 않고 거부한다 */
const targets = (conditions: unknown, branch: string) => {
  const ref = obj(obj(conditions)?.ref_name);
  return Array.isArray(ref?.include) && Array.isArray(ref.exclude) && ref.exclude.length === 0
    && ref.include.some((v) => v === `refs/heads/${branch}` || v === '~DEFAULT_BRANCH' || v === '~ALL');
};

/** 기준 브랜치에 PR 필수 + CI 필수 규칙이 실제 적용되고, 그 규칙을 담은 ruleset 에 우회 주체가 없음이 보이는가 */
export async function readBranchProtection(api: ReadOnlyJson, repo: string, branch: string): Promise<Evidence<{ rulesetIds: number[] }>> {
  if (!REPO.test(repo) || repo.includes('..') || !BRANCH.test(branch) || branch.includes('..')) return deny('GITHUB_INVALID_REF');
  const applied = async (): Promise<Evidence<Array<Obj | null>>> => {
    const r = await api.get(`/repos/${repo}/rules/branches/${branch}?per_page=${PAGE}`);
    if (!r.ok) return deny(`GITHUB_RULES_${r.reason}`);
    if (!Array.isArray(r.value)) return deny('GITHUB_RULES_MALFORMED');
    return r.value.length >= PAGE ? deny('GITHUB_RULES_INCOMPLETE') : { ok: true, value: r.value.map(obj) };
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
    if (x?.ruleset_source_type !== 'Repository' || x.ruleset_source !== repo || !Number.isSafeInteger(x.ruleset_id)) {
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
    if (!targets(set.conditions, branch)) return deny('GITHUB_RULESET_TARGET_UNVERIFIED');
    const own = Array.isArray(set.rules) ? set.rules.map(obj) : [];
    if ((pr.some((x) => x?.ruleset_id === id) && !own.some(isPrRule)) || (ci.some((x) => x?.ruleset_id === id) && !own.some(isCiRule))) {
      return deny('GITHUB_RULESET_RULES_MISMATCH');
    }
  }
  const again = await applied();
  if (!again.ok) return again;
  if (!isDeepStrictEqual(again.value, rules.value)) return deny('GITHUB_RULES_CHANGED');
  return { ok: true, value: { rulesetIds: [...ids] } };
}

export interface ChangeTarget { repo: string; pr: number; headSha: string; baseBranch: string; maxDiffBytes: number }
export interface ChangeEvidence { repo: string; pr: number; headSha: string; mergeBase: string; diffSha256: string; ciRunId: number }

const upToDate = (c: CompareInfo) => c.status === 'ahead' && c.aheadBy > 0 && c.behindBy === 0;

/** 같은 repo·PR·head SHA 에 전체 diff 와 CI 를 묶는다. 조회기와 신뢰 조건은 개발 검수(review.ts)와 같다 */
export async function readChange(gh: GitHubReader, t: ChangeTarget): Promise<Evidence<ChangeEvidence>> {
  if (!SHA.test(t.headSha)) return deny('CHANGE_INVALID_SHA');
  try {
    const current = async () => {
      const p = await gh.pullRequest(t.repo, t.pr);
      return p?.state === 'open' && p.headSha === t.headSha && p.headRepo === t.repo && p.baseRepo === t.repo && p.baseRef === t.baseBranch;
    };
    if (!(await current())) return deny('CHANGE_PR_MISMATCH');
    const cmp = await gh.compareInfo(t.repo, t.baseBranch, t.headSha);
    if (!upToDate(cmp)) return deny('CHANGE_NOT_UP_TO_DATE');
    const d = await gh.compareDiff(t.repo, cmp.mergeBase, t.headSha, t.maxDiffBytes);
    if ('tooLarge' in d) return deny('CHANGE_DIFF_TOO_LARGE');
    if (!d.diff.trim()) return deny('CHANGE_DIFF_EMPTY');

    const wfHead = await gh.fileBlobSha(t.repo, CI_WORKFLOW_PATH, t.headSha);
    if (!wfHead || wfHead !== (await gh.fileBlobSha(t.repo, CI_WORKFLOW_PATH, t.baseBranch))) return deny('CHANGE_CI_WORKFLOW_UNTRUSTED');
    const run = (await gh.ciRuns(t.repo, t.headSha))
      .filter((x) => x.name === CI_WORKFLOW_NAME && x.path === CI_WORKFLOW_PATH && x.event === 'pull_request' && x.headSha === t.headSha
                     && x.prNumbers.includes(t.pr))
      .sort((a, b) => b.id - a.id)[0];
    if (!run || run.status !== 'completed' || run.conclusion !== 'success') return deny('CHANGE_CI_NOT_PASSED');
    const job = (await gh.ciJobs(t.repo, run.id)).find((j) => j.name === CI_VERIFY_JOB && j.headSha === t.headSha);
    if (job?.status !== 'completed' || job.conclusion !== 'success') return deny('CHANGE_CI_NOT_PASSED');

    // main 이 전진해도 merge-base 는 그대로이므로 최신 반영 여부까지 다시 본다
    const again = await gh.compareInfo(t.repo, t.baseBranch, t.headSha);
    if (!(await current()) || !upToDate(again) || again.mergeBase !== cmp.mergeBase) return deny('CHANGE_MOVED');
    return { ok: true, value: { repo: t.repo, pr: t.pr, headSha: t.headSha, mergeBase: cmp.mergeBase, ciRunId: run.id,
                                diffSha256: createHash('sha256').update(d.diff, 'utf8').digest('hex') } };
  } catch {
    return deny('CHANGE_UNREADABLE');
  }
}

export interface EvidenceReport {
  /** 승인 주체의 자격. 이 코어에는 인증된 주체·검수자 신원을 확인할 수단이 없어 항상 불가(호출자의 주장도 받지 않는다) */
  approval: { possible: false; reasons: string[] };
  /** 병합에 필요한 외부 조건이 조회 시점에 모두 관측됐는가. 승인 가능성을 뜻하지 않으며 병합을 실행하지도 않는다 */
  merge: { evidenceComplete: boolean; reasons: string[] };
  protection: Evidence<{ rulesetIds: number[] }>;
  deployLock: Evidence<{ siteId: string; deployId: string }>;
  change: Evidence<ChangeEvidence>;
}

/** 호출할 때마다 새로 조회한다(저장·재사용 없음) */
export async function collectEvidence(src: { github: ReadOnlyJson; netlify: ReadOnlyJson; reader: GitHubReader },
                                      t: ChangeTarget & { siteId: string }): Promise<EvidenceReport> {
  const change = await readChange(src.reader, t);
  const protection = await readBranchProtection(src.github, t.repo, t.baseBranch);
  const deployLock = await readDeployLock(src.netlify, t.siteId);
  const reasons = [change, protection, deployLock].flatMap((e) => (e.ok ? [] : [e.reason]));
  return {
    approval: { possible: false, reasons: ['ACTOR_NOT_AUTHENTICATED', 'REVIEWER_IDENTITY_UNVERIFIED'] },
    merge: { evidenceComplete: reasons.length === 0, reasons },
    protection, deployLock, change,
  };
}
