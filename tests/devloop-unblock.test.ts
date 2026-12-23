import { describe, expect, it } from 'vitest';
import type { GitHubReader } from '../netlify/lib/devloop/github';
import { mergeApproved } from '../netlify/lib/devloop/merge';
import { runDevloopReview } from '../netlify/lib/devloop/review';
import { classifyChange, estimateReviewTokens } from '../netlify/lib/devloop/risk';
import type { Rpc } from '../netlify/lib/worker/engine';

const H = 'b'.repeat(40), MB = 'c'.repeat(40), BR = 'claude/devloop-11111111';
const file = (p: string, body: string, head = 'index 1111111..2222222 100644') =>
  `diff --git a/${p} b/${p}\n${head}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n${body}\n`;
const UI = file('src/modules/studio/Card.tsx', '-<p>가</p>\n+<p role="note">나</p>');

describe('변경 위험 등급', () => {
  it('화면·새 시험·인수인계만 바꾸면 low', () => {
    expect(classifyChange(UI + file('tests/studio-card.test.ts', '+it()') + file('docs/HANDOFF.md', '-a\n+승인 기록'))).toMatchObject({ tier: 'low', area: 'product', files: 3 });
  });
  it.each([
    ['서버 함수', file('netlify/lib/x.ts', '+a'), 'PATH_NOT_LOW'],
    ['DB', file('supabase/migrations/1.sql', '+a'), 'PATH_NOT_LOW'],
    ['인증', file('src/auth/AuthGate.tsx', '+a'), 'PATH_NOT_LOW'],
    ['설정 화면', file('src/modules/settings/A.tsx', '+a'), 'PATH_NOT_LOW'],
    ['의존성', file('package.json', '+a'), 'PATH_NOT_LOW'],
    ['상위 경로', file('src/styles/../../netlify.toml', '+a'), 'PATH_NOT_LOW'],
    ['네트워크 추가', file('src/modules/studio/A.tsx', '+await fetch(u)'), 'GUARDED_CODE'],
    ['권한 검사 삭제', file('src/modules/studio/A.tsx', '-if (!canEdit) return null;'), 'GUARDED_CODE'],
    ['시험 약화', file('tests/studio.test.ts', '-expect(a).toBe(1)'), 'TEST_REMOVED_OR_CHANGED'],
    ['파일 삭제', file('src/modules/studio/A.tsx', '-a', 'deleted file mode 100644'), 'UNSUPPORTED_CHANGE'],
    ['심볼릭 링크', file('src/modules/studio/A.tsx', '+a', 'new file mode 120000'), 'UNSUPPORTED_CHANGE'],
    ['이름 변경', 'diff --git a/netlify/a.ts b/src/modules/studio/a.ts\nsimilarity index 100%\n', 'RENAME_OR_UNREADABLE_PATH'],
    ['대량 변경', file('src/modules/studio/A.tsx', '+a\n'.repeat(501)), 'TOO_MANY_LINES'],
    ['형식 불명', '\nBinary files differ', 'UNSUPPORTED_CHANGE'],
  ])('%s → standard', (_n, d, reason) => expect(classifyChange(UI + d)).toMatchObject({ tier: 'standard', reason }));
  it('hunk 안의 머리말 흉내로 등급을 속일 수 없다', () => {
    expect(classifyChange(file('netlify/lib/x.ts', '+diff --git a/src/styles/a.css b/src/styles/a.css')).tier).toBe('standard');
    expect(classifyChange(file('src/modules/studio/A.tsx', '--- a/x\n+++ fetch(u)')).reason).toBe('GUARDED_CODE');
  });
  it.each([
    ['studio 서버', file('netlify/lib/production/runway.ts', '+await fetch(u)'), null],
    ['studio 서비스·화면', UI + file('src/services/studioService.ts', '+a'), null],
    ['새 콘텐츠 마이그레이션', file('supabase/migrations/2.sql', '+create table public.studio_x (id uuid);', 'new file mode 100644\nindex 0000000..2222222'), null],
    ['화면 파일 삭제', file('src/modules/studio/A.tsx', '-a', 'deleted file mode 100644'), null],
    ['승인 장치', file('netlify/lib/devloop/review.ts', '+a'), 'GUARDED_PATH'],
    ['예산 엔진', file('netlify/lib/worker/engine.ts', '+a'), 'GUARDED_PATH'],
    ['로그인', file('src/auth/AuthGate.tsx', '+a'), 'GUARDED_PATH'],
    ['CI', file('.github/workflows/devloop-ci.yml', '+a'), 'GUARDED_PATH'],
    ['배포 설정', file('netlify.toml', '+a'), 'GUARDED_PATH'],
    ['의존성', file('package.json', '+a'), 'GUARDED_PATH'],
    ['규칙 문서', file('AGENTS.md', '+a'), 'GUARDED_PATH'],
    ['기존 마이그레이션 수정', file('supabase/migrations/1.sql', '+select 1;'), 'MIGRATION_EDITED'],
    ['승인 SQL', file('supabase/migrations/2.sql', '+update public.approvals set status = 1;', 'new file mode 100644\nindex 0000000..2222222'), 'GUARDED_SQL'],
    ['데이터 삭제 SQL', file('supabase/migrations/2.sql', '+DELETE  FROM public.x;', 'new file mode 100644\nindex 0000000..2222222'), 'GUARDED_SQL'],
    ['바이너리', UI + 'diff --git a/a.png b/a.png\nBinary files differ\n', 'UNREADABLE_CHANGE'],
    ['빈 diff', '', 'UNREADABLE_CHANGE'],
  ])('사람 확인 사유: %s', (_n, d, human) => expect(classifyChange(d).human).toBe(human));
  it('빈 diff 는 standard', () => expect(classifyChange('')).toMatchObject({ tier: 'standard', reason: 'NO_FILES' }));
  it('자동화 장치만 바꾼 변경은 internal', () => {
    expect(classifyChange(file('netlify/lib/devloop/a.ts', '+a') + file('docs/HANDOFF.md', '+a')).area).toBe('internal');
    expect(classifyChange(file('netlify/lib/devloop/a.ts', '+a') + file('netlify/lib/production/a.ts', '+a')).area).toBe('product');
  });
  it('검수 토큰 추정: 28KB 코드 diff 가 60,000 한도에 들어간다', () => {
    expect(estimateReviewTokens('a'.repeat(28_000), '가'.repeat(12_000))).toBe(35_300);
  });
});

const gh = (diff: string, over: Partial<GitHubReader> = {}): GitHubReader => ({
  branchHead: async () => H,
  pullRequest: async () => ({ state: 'open', headSha: H, headRef: BR, headRepo: 'o/r', baseRef: 'main', baseRepo: 'o/r' }),
  compareInfo: async () => ({ mergeBase: MB, status: 'ahead', aheadBy: 1, behindBy: 0 }),
  compareDiff: async () => ({ diff, bytes: diff.length }),
  ciRuns: async () => [{ id: 1, name: 'devloop-ci', path: '.github/workflows/devloop-ci.yml', event: 'pull_request', status: 'completed', conclusion: 'success', headSha: H, prNumbers: [3] }],
  ciJobs: async () => [{ name: 'verify', status: 'completed', conclusion: 'success', headSha: H }],
  fileBlobSha: async () => 'f'.repeat(40), ...over,
});
const review = async (diff: string, answer: Record<string, unknown>, begin: Record<string, unknown> = {}) => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  let prompt = '';
  const rpc: Rpc = { async call<X>(fn: string, args: Record<string, unknown>) {
    calls.push([fn, args]);
    return ({
      svc_devloop_review_begin: { ok: true, review_id: 'rv', mode: 'live', repo: 'o/r', branch: BR, base_sha: MB, head_sha: H, base_branch: 'main', ci_required: true,
        pr_url: 'https://github.com/o/r/pull/3', pass_score: 90, low_risk_pass_score: 85, ...begin },
      svc_devloop_review_reserve: { ok: true, model: 'm', platform: 'openai' }, svc_devloop_review_dispatch: { ok: true },
      svc_devloop_review_finish: { ok: true, status: args.p_outcome },
    } as Record<string, unknown>)[fn] as X;
  } };
  await runDevloopReview({ rpc, github: gh(diff), providerFor: () => ({ complete: async (r: { prompt: string }) => {
    prompt = r.prompt;
    return { ok: true, text: JSON.stringify({ score: 86, passed: true, comment: '의견', ...answer }), usage: { inputTokens: 1, outputTokens: 1 } };
  } }) as never }, 't', 'r');
  return { prompt, fin: calls.at(-1)![1] as { p_outcome: string; p_comment: string; p_evidence: Record<string, unknown> } };
};

describe('저위험 검수 기준', () => {
  it('저위험은 85점, 그 밖·이전 DB 는 90점으로 묻는다', async () => {
    expect((await review(UI, { blocking: [] })).prompt).toContain('통과 기준 85점');
    expect((await review(file('netlify/a.ts', '+a'), { blocking: [] })).prompt).toContain('통과 기준 90점');
    expect((await review(UI, { blocking: [] }, { low_risk_pass_score: undefined })).prompt).toContain('통과 기준 90점');
  });
  it('차단 결함이 있으면 통과 주장도 불합격, 형식이 없으면 미확인(null)으로 기록', async () => {
    expect((await review(UI, { blocking: ['실제 결함'] })).fin).toMatchObject({ p_outcome: 'failed', p_evidence: { blocking_count: 1 } });
    // 지적 내용이 재작업 실행기가 받는 의견 맨 앞에 그대로 들어간다
    expect((await review(UI, { blocking: ['실제 결함', ' 둘째 '] })).fin.p_comment).toMatch(/^\[차단 결함 — 반드시 수정\]\n1\. 실제 결함\n2\. 둘째\n\n\[의견\] /);
    expect((await review(UI, { blocking: [] })).fin.p_comment).not.toContain('차단 결함');
    expect((await review(UI, { blocking: [] })).fin).toMatchObject({ p_outcome: 'passed', p_evidence: { blocking_count: 0, risk: { tier: 'low' } } });
    for (const blocking of [undefined, '없음', [1], ['']]) expect((await review(UI, { blocking })).fin.p_evidence.blocking_count).toBeNull();
  });
});

describe('자동 병합', () => {
  const begin = { ok: true, repo: 'o/r', pr: 3, branch: BR, base_branch: 'main', head_sha: H };
  const pr = { state: 'open', draft: true, node_id: 'N', head: { sha: H, ref: BR, repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } } };
  const go = async (o: { begin?: unknown; pr?: unknown; ready?: unknown; merge?: () => Response; behind?: number } = {}) => {
    const sent: Array<[string, string, unknown]> = [];
    const fin: Record<string, unknown>[] = [];
    const rpc: Rpc = { async call<X>(fn: string, a: Record<string, unknown>) { if (fn.endsWith('finish')) fin.push(a); return (fn.endsWith('begin') ? o.begin ?? begin : { ok: true }) as X; } };
    const r = await mergeApproved({ rpc, token: 't', github: gh('', { compareInfo: async () => ({ mergeBase: MB, status: o.behind ? 'diverged' : 'ahead', aheadBy: 1, behindBy: o.behind ?? 0 }) }),
      fetchFn: (async (u: string, i: RequestInit) => {
        const path = String(u).replace('https://api.github.com', '');
        sent.push([i.method!, path, i.body ? JSON.parse(String(i.body)) : null]);
        if (path === '/graphql') return Response.json(o.ready ?? { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
        if (i.method === 'GET') return Response.json(o.pr ?? pr);
        return o.merge ? o.merge() : Response.json({ merged: true, sha: 'd'.repeat(40) });
      }) as never }, 'rv');
    return { r, sent, fin, puts: sent.filter((s) => s[0] === 'PUT') };
  };
  it('검수한 커밋을 고정해 한 번 병합하고 기록한다', async () => {
    const x = await go();
    expect(x.puts).toEqual([['PUT', '/repos/o/r/pulls/3/merge', { sha: H, merge_method: 'merge' }]]);
    expect(x.fin).toEqual([{ p_review_id: 'rv', p_status: 'merged', p_merge_sha: 'd'.repeat(40), p_error: null }]);
  });
  it('DB 거부·main 전진·PR 변경·초안 해제 실패면 병합 요청 0회', async () => {
    const off = await go({ begin: { ok: false, error: 'AUTO_MERGE_OFF' } });
    expect([off.sent.length, off.fin.length]).toEqual([0, 0]);
    for (const o of [{ behind: 1 }, { pr: { ...pr, head: { ...pr.head, sha: MB } } }, { pr: { ...pr, state: 'closed' } }, { ready: { errors: [{}] } }]) {
      const x = await go(o);
      expect([x.puts.length, x.r.status, x.fin.length]).toEqual([0, 'failed', 1]);
    }
  });
  it('거부는 failed, 응답 불명은 unknown 이고 재시도하지 않는다', async () => {
    expect((await go({ merge: () => Response.json({}, { status: 409 }) })).r).toEqual({ status: 'failed', reason: 'MERGE_HTTP_409' });
    for (const merge of [() => { throw new Error('x'); }, () => Response.json({}, { status: 502 })]) {
      const x = await go({ merge });
      expect([x.r.status, x.puts.length]).toEqual(['unknown', 1]);
    }
  });
});
