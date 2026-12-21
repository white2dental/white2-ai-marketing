/** 승인 위임 순수 판정기(미연결) */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DELEGATION_SCOPE, evaluateApprovalDelegation as evalD, type DelegationEvidence as Ev, type DelegationPolicy } from '../netlify/lib/devloop/approvalDelegation';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const S = 'a'.repeat(40);
const O = 'b'.repeat(40);
const pol = (o: Partial<DelegationPolicy> = {}): DelegationPolicy => ({
  enabled: true, scope: DELEGATION_SCOPE, grantedByRole: 'owner', grantedAt: '2026-12-21T00:00:00Z',
  expiresAt: '2026-12-22T00:00:00Z', revokedAt: null, actor: 'devloop-approver', ...o,
});
type Over = { [K in keyof Ev]?: Partial<Ev[K]> };
const ev = (o: Over = {}): Ev => ({
  task: { taskType: 'development', status: 'awaiting_approval', isTest: false, devloop: true, sideEffectFlags: [], pendingApprovals: 1, priorDelegatedDecisions: 0, ...o.task },
  review: { mode: 'live', passed: true, score: 92, reviewedSha: S, isLatest: true, reviewerAgent: 'gpt-main', ...o.review },
  github: { prOpen: true, prDraft: false, prBaseRef: 'main', prHeadSha: S, branchHead: S, diffBytes: 4000, changedPaths: ['src/a.ts', 'tests/a.test.ts'], ...o.github },
  ci: { verifiedSha: S, workflowBlobMatchesBase: true, ...o.ci },
  protections: { mainRequiresPr: true, mainNoBypassActors: true, netlifyAutoPublishLocked: true, ...o.protections },
});

describe('승인 위임 판정기', () => {
  it('모든 근거 확인 시에만 eligible, 감사에 actor·범위·만료·증거', () => {
    const d = evalD(pol(), ev(), NOW);
    expect(d.allowed).toBe(true);
    expect(d.audit).toEqual({ scope: DELEGATION_SCOPE, actor: 'devloop-approver', policyExpiresAt: '2026-12-22T00:00:00Z', reviewedSha: S, ciSha: S, score: 92, decision: 'eligible', reasons: [] });
  });

  it('현재 상태(보호 규칙 우회·Netlify 잠금 확인 수단 없음) → 거부', () => {
    const d = evalD(pol(), ev({ protections: { mainRequiresPr: null, mainNoBypassActors: null, netlifyAutoPublishLocked: null } }), NOW);
    expect(d.reasons).toEqual(['PROTECTION_UNVERIFIABLE', 'BYPASS_UNVERIFIABLE', 'NETLIFY_LOCK_UNVERIFIABLE']);
    expect(d.audit.decision).toBe('denied');
  });

  it.each<[string, Partial<DelegationPolicy>, string]>([
    ['기본 OFF', { enabled: false }, 'POLICY_DISABLED'],
    ['owner 아님', { grantedByRole: 'admin' }, 'POLICY_NOT_GRANTED_BY_OWNER'],
    ['철회', { revokedAt: '2026-12-21T06:00:00Z' }, 'POLICY_REVOKED'],
    ['만료', { expiresAt: '2026-12-21T11:59:59Z' }, 'POLICY_EXPIRED'],
    ['시작 전', { grantedAt: '2026-12-21T13:00:00Z' }, 'POLICY_NOT_STARTED'],
    ['7일 초과', { grantedAt: '2026-12-14T00:00:00Z' }, 'POLICY_TTL_INVALID'],
    ['시간 형식', { expiresAt: 'tomorrow' }, 'POLICY_TIME_INVALID'],
    ['관리자 사칭', { actor: '00000000-0000-4000-8000-000000000000' }, 'ACTOR_INVALID'],
    ['광범위 범위', { scope: 'admin.*' }, 'POLICY_SCOPE_MISMATCH'],
  ])('정책 %s → 거부', (_n, o, code) => {
    const d = evalD(pol(o), ev(), NOW);
    expect([d.allowed, d.reasons.includes(code)]).toEqual([false, true]);
  });

  it.each<[string, Over, string]>([
    ['비개발', { task: { taskType: 'content' } }, 'NOT_DEVELOPMENT_DEVLOOP'],
    ['시험 작업', { task: { isTest: true } }, 'TEST_TASK'],
    ['승인 대기 아님', { task: { status: 'done' } }, 'NOT_AWAITING_APPROVAL'],
    ['중복 결정', { task: { priorDelegatedDecisions: 1 } }, 'DUPLICATE_DECISION'],
    ['승인 행 없음', { task: { pendingApprovals: 0 } }, 'APPROVAL_ROW_INVALID'],
    ['유료·배포 표시', { task: { sideEffectFlags: ['paid_api'] } }, 'SIDE_EFFECT_FLAGGED'],
    ['모의 검수', { review: { mode: 'mock' } }, 'REVIEW_NOT_LIVE'],
    ['89점', { review: { score: 89 } }, 'REVIEW_SCORE_LOW'],
    ['NaN', { review: { score: Number.NaN } }, 'REVIEW_SCORE_LOW'],
    ['불합격', { review: { passed: false } }, 'REVIEW_NOT_PASSED'],
    ['최신 아님', { review: { isLatest: false } }, 'REVIEW_NOT_LATEST'],
    ['자기 검수', { review: { reviewerAgent: 'claude-main' } }, 'REVIEWER_NOT_INDEPENDENT'],
    ['오래된 브랜치 head', { github: { branchHead: O } }, 'STALE_HEAD'],
    ['오래된 PR head', { github: { prHeadSha: O } }, 'STALE_HEAD'],
    ['draft', { github: { prDraft: true } }, 'PR_NOT_READY'],
    ['base dev', { github: { prBaseRef: 'dev' } }, 'PR_BASE_INVALID'],
    ['diff 초과', { github: { diffBytes: 18_001 } }, 'DIFF_SIZE_INVALID'],
    ['빈 diff', { github: { changedPaths: [] } }, 'DIFF_EMPTY'],
    ['마이그레이션', { github: { changedPaths: ['supabase/migrations/x.sql'] } }, 'FORBIDDEN_PATH'],
    ['CI 워크플로', { github: { changedPaths: ['.github/workflows/devloop-ci.yml'] } }, 'FORBIDDEN_PATH'],
    ['배포 설정', { github: { changedPaths: ['netlify.toml'] } }, 'FORBIDDEN_PATH'],
    ['서버 함수', { github: { changedPaths: ['netlify/functions/agent-api.ts'] } }, 'FORBIDDEN_PATH'],
    ['env', { github: { changedPaths: ['src/.env.local'] } }, 'FORBIDDEN_PATH'],
    ['상위 경로', { github: { changedPaths: ['src/../supabase/x.sql'] } }, 'FORBIDDEN_PATH'],
    ['CI 다른 SHA', { ci: { verifiedSha: O } }, 'CI_NOT_VERIFIED_FOR_SHA'],
    ['CI 미확인', { ci: { verifiedSha: null } }, 'CI_NOT_VERIFIED_FOR_SHA'],
    ['CI 워크플로 변경', { ci: { workflowBlobMatchesBase: false } }, 'CI_WORKFLOW_CHANGED'],
    ['main 보호 없음', { protections: { mainRequiresPr: false } }, 'MAIN_NOT_PROTECTED'],
    ['우회 존재', { protections: { mainNoBypassActors: false } }, 'MAIN_BYPASS_EXISTS'],
    ['자동 게시 켜짐', { protections: { netlifyAutoPublishLocked: false } }, 'NETLIFY_AUTO_PUBLISH_ON'],
  ])('근거 %s → 거부', (_n, o, code) => {
    const d = evalD(pol(), ev(o), NOW);
    expect([d.allowed, d.reasons.includes(code), d.audit.decision]).toEqual([false, true, 'denied']);
  });

  it('미연결: 서버 함수·lib·서비스 어디서도 import 하지 않음', () => {
    for (const dir of ['netlify/functions', 'netlify/lib/devloop', 'netlify/lib/worker', 'src/services'])
      for (const f of readdirSync(dir).filter((x) => /\.tsx?$/.test(x) && x !== 'approvalDelegation.ts'))
        expect(readFileSync(`${dir}/${f}`, 'utf8'), f).not.toMatch(/approvalDelegation/);
  });
});
