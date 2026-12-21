/**
 * 개발 검수 승인 위임 순수 판정기 — 설계 단계·미연결(docs/devloop/APPROVAL_DELEGATION.md).
 * 상태 변경·네트워크·승인 호출 없음. 근거는 서버 확인값만, 없거나 null(확인 불가)이면 거부(fail closed).
 */
export const DELEGATION_SCOPE = 'devloop.development_pr_approve';
export const MIN_REVIEW_SCORE = 90;
export const MAX_POLICY_TTL_MS = 7 * 24 * 3600 * 1000;
export const MAX_DIFF_BYTES = 18_000;
/** 운영 DB·설정·키·배포·CI 에 닿는 경로는 위임 대상 아님(관리자 직접 승인) */
export const FORBIDDEN_PATHS: readonly RegExp[] = [
  /^supabase\//, /^\.github\//, /^netlify\.toml$/, /^netlify\/functions\//, /(^|\/)\.env/,
  /^scripts\//, /^package(-lock)?\.json$/, /^docs\/devloop\/ROUTINE_PROMPT\.md$/, /^(AGENTS|CLAUDE)\.md$/,
];
const SHA = /^[0-9a-f]{40}$/;

export interface DelegationPolicy {
  enabled: boolean;
  scope: string;
  grantedByRole: string | null;
  grantedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  actor: string | null;
}
export interface DelegationEvidence {
  task: { taskType: string; status: string; isTest: boolean; devloop: boolean; sideEffectFlags: string[]; pendingApprovals: number; priorDelegatedDecisions: number };
  review: { mode: string; passed: boolean; score: number; reviewedSha: string; isLatest: boolean; reviewerAgent: string };
  github: { prOpen: boolean; prDraft: boolean; prBaseRef: string; prHeadSha: string; branchHead: string; diffBytes: number; changedPaths: string[] };
  ci: { verifiedSha: string | null; workflowBlobMatchesBase: boolean };
  protections: { mainRequiresPr: boolean | null; mainNoBypassActors: boolean | null; netlifyAutoPublishLocked: boolean | null };
}
export interface DelegationDecision {
  allowed: boolean;
  reasons: string[];
  /** 감사 요약(actor·범위·만료·증거·결정). 원문·토큰 없음 */
  audit: { scope: string; actor: string | null; policyExpiresAt: string | null; reviewedSha: string | null; ciSha: string | null; score: number | null; decision: 'eligible' | 'denied'; reasons: string[] };
}

function check(r: string[], ok: boolean, code: string) {
  if (!ok && !r.includes(code)) r.push(code);
}
function verified(r: string[], v: boolean | null, unverifiable: string, failed: string) {
  if (v !== true) r.push(v === null ? unverifiable : failed);
}

export function evaluateApprovalDelegation(p: DelegationPolicy, ev: DelegationEvidence, now: number): DelegationDecision {
  const r: string[] = [];
  const { task, review, github: gh, ci, protections: pr } = ev;
  const sha = review.reviewedSha;

  check(r, p.enabled === true, 'POLICY_DISABLED');
  check(r, p.scope === DELEGATION_SCOPE, 'POLICY_SCOPE_MISMATCH');
  check(r, p.grantedByRole === 'owner', 'POLICY_NOT_GRANTED_BY_OWNER');
  check(r, !p.revokedAt, 'POLICY_REVOKED');
  check(r, p.actor === 'devloop-approver', 'ACTOR_INVALID');
  const g = Date.parse(p.grantedAt ?? ''), e = Date.parse(p.expiresAt ?? '');
  if (!Number.isFinite(g) || !Number.isFinite(e)) r.push('POLICY_TIME_INVALID');
  else {
    check(r, g <= now, 'POLICY_NOT_STARTED');
    check(r, e > now, 'POLICY_EXPIRED');
    check(r, e > g && e - g <= MAX_POLICY_TTL_MS, 'POLICY_TTL_INVALID');
  }

  check(r, task.taskType === 'development' && task.devloop === true, 'NOT_DEVELOPMENT_DEVLOOP');
  check(r, task.isTest === false, 'TEST_TASK');
  check(r, task.status === 'awaiting_approval', 'NOT_AWAITING_APPROVAL');
  check(r, task.pendingApprovals === 1, 'APPROVAL_ROW_INVALID');
  check(r, task.priorDelegatedDecisions === 0, 'DUPLICATE_DECISION');
  check(r, Array.isArray(task.sideEffectFlags) && task.sideEffectFlags.length === 0, 'SIDE_EFFECT_FLAGGED');

  check(r, review.mode === 'live', 'REVIEW_NOT_LIVE');
  check(r, review.passed === true, 'REVIEW_NOT_PASSED');
  check(r, Number.isFinite(review.score) && review.score >= MIN_REVIEW_SCORE, 'REVIEW_SCORE_LOW');
  check(r, review.isLatest === true, 'REVIEW_NOT_LATEST');
  check(r, review.reviewerAgent === 'gpt-main', 'REVIEWER_NOT_INDEPENDENT');

  check(r, SHA.test(sha), 'SHA_INVALID');
  check(r, gh.prOpen === true && gh.prDraft === false, 'PR_NOT_READY');
  check(r, gh.prBaseRef === 'main', 'PR_BASE_INVALID');
  check(r, gh.prHeadSha === sha && gh.branchHead === sha, 'STALE_HEAD');
  check(r, Number.isInteger(gh.diffBytes) && gh.diffBytes > 0 && gh.diffBytes <= MAX_DIFF_BYTES, 'DIFF_SIZE_INVALID');
  const paths = Array.isArray(gh.changedPaths) ? gh.changedPaths : [];
  check(r, paths.length > 0, 'DIFF_EMPTY');
  check(r, paths.every((f) => typeof f === 'string' && !f.includes('..') && !FORBIDDEN_PATHS.some((re) => re.test(f))), 'FORBIDDEN_PATH');

  check(r, ci.verifiedSha === sha, 'CI_NOT_VERIFIED_FOR_SHA');
  check(r, ci.workflowBlobMatchesBase === true, 'CI_WORKFLOW_CHANGED');

  verified(r, pr.mainRequiresPr, 'PROTECTION_UNVERIFIABLE', 'MAIN_NOT_PROTECTED');
  verified(r, pr.mainNoBypassActors, 'BYPASS_UNVERIFIABLE', 'MAIN_BYPASS_EXISTS');
  verified(r, pr.netlifyAutoPublishLocked, 'NETLIFY_LOCK_UNVERIFIABLE', 'NETLIFY_AUTO_PUBLISH_ON');

  const allowed = r.length === 0;
  return {
    allowed,
    reasons: r,
    audit: {
      scope: DELEGATION_SCOPE,
      actor: p.actor,
      policyExpiresAt: p.expiresAt,
      reviewedSha: SHA.test(sha) ? sha : null,
      ciSha: ci.verifiedSha && SHA.test(ci.verifiedSha) ? ci.verifiedSha : null,
      score: Number.isFinite(review.score) ? review.score : null,
      decision: allowed ? 'eligible' : 'denied',
      reasons: r,
    },
  };
}
