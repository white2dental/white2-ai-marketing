/**
 * 개발 협업 자동화 E2E — 관리자 중계·세션 재호출 없이 전체 루프가 도는지 확인
 *
 *   GPT(gpt-main)가 기존 게이트웨이로 개발 작업 등록(input.devloop=true)
 *   → 예약 점검(runDevloopCheck) → /fire(가짜 Claude Code 예약 작업 API) → 가짜 "클라우드 세션"이
 *     /api/devloop 브리지(svc_devloop_call)로 사전 점검·점유 → 실제 로컬 git 저장소에 브랜치·커밋 → 결과 제출
 *   → 다음 점검 → 서명된 검수 트리거(가짜 백그라운드 함수) → runDevloopReview 가 git 에서 같은 SHA diff 를 직접 읽어 검수
 *   → 불합격이면 다음 점검에서 자동 재발사·재작업 → 통과하면 기존 관리자 승인 대기
 *
 * 로컬 PostgreSQL + 임시 git 저장소. 네트워크·유료 호출·운영 DB 접속 없음. 실행: ./scripts/test-worker-e2e.sh devloop
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  REVIEW_SIGNATURE_HEADER,
  REVIEW_TRIGGER_PATH,
  runDevloopCheck,
  verifyReviewTrigger,
  type DevloopSchedulerReport,
} from '../../netlify/lib/devloop/dispatcher';
import type { GitHubReader } from '../../netlify/lib/devloop/github';
import { runDevloopReview, type ReviewReport } from '../../netlify/lib/devloop/review';
import { OpenAIProvider, type FetchLike, type Provider } from '../../netlify/lib/worker/providers';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const OWNER = '00000000-0000-0000-0000-0000000000d1';
const ADMIN = '00000000-0000-0000-0000-0000000000d2';
const PREFIX = 'DEVLOOP-E2E';
const SECRET = 'e2e-devloop-trigger-secret-0123456789abcdef';
const SITE = 'https://w2-devloop-e2e.netlify.app';
const FIRE_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_01E2ETESTROUTINE0001/fire';
const FIRE_TOKEN = 'e2e-routine-token-not-a-real-secret';
const REPO = 'white2dental/white2-ai-marketing';

const one = (q: string) => sql(q);
const asUser = (uid: string, q: string) =>
  sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false); ${q}`).split('\n').pop()!;

// ---- 임시 git 저장소 + 가짜 GitHub 읽기(실제 git 명령으로 브랜치 머리·diff 계산) -----------------------------
let repoDir = '';
const prs = new Map<number, string>();
let prSeq = 100;
const ci = new Map<string, 'pending' | 'success' | 'failure' | 'cancelled' | 'none'>();
let ciDefault: 'pending' | 'success' | 'failure' | 'cancelled' | 'none' = 'success';
let currentCiHead = '';
const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const githubCalls: string[] = [];
const github: GitHubReader = {
  async branchHead(repo, branch) {
    githubCalls.push(`head ${branch}`);
    expect(repo).toBe(REPO);
    try {
      return git('rev-parse', '--verify', `refs/heads/${branch}`);
    } catch {
      return null;
    }
  },
  async compareInfo(repo, baseBranch, head) {
    expect(repo).toBe(REPO);
    githubCalls.push(`compare ${baseBranch}...${head.slice(0, 7)}`);
    const mergeBase = git('merge-base', `refs/heads/${baseBranch}`, head);
    const aheadBy = Number(git('rev-list', '--count', `${mergeBase}..${head}`));
    const behindBy = Number(git('rev-list', '--count', `${mergeBase}..refs/heads/${baseBranch}`));
    return { mergeBase, aheadBy, behindBy, status: aheadBy === 0 ? (behindBy ? 'behind' : 'identical') : behindBy ? 'diverged' : 'ahead' };
  },
  async pullRequest(repo, num) {
    const branch = prs.get(num);
    if (!branch) return null;
    return { state: 'open', headSha: git('rev-parse', `refs/heads/${branch}`), headRef: branch, headRepo: repo, baseRef: 'main', baseRepo: repo };
  },
  async ciRuns(_repo, headSha) {
    currentCiHead = headSha;
    const st = ci.get(headSha) ?? ciDefault;
    return st === 'none' ? [] : [{ id: 9001, name: 'devloop-ci', path: '.github/workflows/devloop-ci.yml', event: 'pull_request',
                                    status: st === 'pending' ? 'in_progress' : 'completed', conclusion: st === 'pending' ? null : st, headSha,
                                    prNumbers: [...prs.entries()].filter(([, b]) => { try { return git('rev-parse', `refs/heads/${b}`) === headSha; } catch { return false; } }).map(([n]) => n) }];
  },
  async ciJobs() {
    const st = ciDefault;
    return [{ name: 'verify', status: 'completed', conclusion: st === 'success' ? 'success' : 'failure', headSha: '' }]
      .map((j) => ({ ...j, headSha: currentCiHead }));
  },
  async fileBlobSha(_repo, path, ref) {
    try {
      return git('rev-parse', `${ref.length === 40 ? ref : `refs/heads/${ref}`}:${path}`);
    } catch {
      return null;
    }
  },
  async compareDiff(repo, base, head, maxBytes) {
    expect(repo).toBe(REPO);
    githubCalls.push(`diff ${base.slice(0, 7)}...${head.slice(0, 7)}`);
    const diff = git('diff', `${base}...${head}`) + '\n';
    const bytes = Buffer.byteLength(diff);
    return bytes > maxBytes ? { tooLarge: true as const, bytes } : { diff, bytes };
  },
};

// ---- 가짜 Claude Code 클라우드 세션 (예약 작업 프롬프트 docs/devloop/ROUTINE_PROMPT.md 의 절차를 그대로 수행) -------
let devToken = '';
let lastBlocked = '';
type Behavior = 'normal' | 'leak_secret_first' | 'push_after_submit' | 'tests_fail' | 'forge_base' | 'remove_main_secret'
  | 'sensitive_feedback_after_fire' | 'change_workflow' | 'sensitive_after_claim';
let behavior: Behavior = 'normal';
const sessions: Array<{ task: string; attempt: number; outcome: string }> = [];
const bridge = async (action: string, args: Record<string, unknown>) =>
  pgRpc.call<{ ok: boolean; error?: string; message?: string; result?: Record<string, unknown> }>('svc_devloop_call',
    { p_token: devToken, p_action: action, p_args: args });

async function cloudSession(text: string): Promise<void> {
  const m = /^W2_DEVLOOP task_id=([0-9a-f-]{36}) dispatch_id=([0-9a-f-]{36})$/.exec(text);
  if (!m) throw new Error(`fire text format: ${text}`);
  const taskId = m[1];
  const dispatchId = m[2];
  if (behavior === 'sensitive_feedback_after_fire') {
    // 발사 뒤·세션 시작 전에 GPT 가 민감 형식이 든 피드백을 남김 → 세션으로 나가기 전에 막혀야 한다
    await pgRpc.call('svc_agent_call', { p_token: gptToken, p_action: 'post_message',
      p_args: { task_id: taskId, type: 'feedback', body: '참고 연락처 010-2468-1357' } });
  }
  let pre = await bridge('preflight', { task_id: taskId, dispatch_id: dispatchId });
  for (let i = 0; i < 3 && !pre.ok && pre.message === 'NO_FIRED_DISPATCH'; i++) {
    // 예약 작업 프롬프트: 발사 기록 전에 도착하면 잠시 기다렸다 제한적으로 재시도
    await new Promise((r) => setTimeout(r, 30));
    preflightRetries++;
    pre = await bridge('preflight', { task_id: taskId, dispatch_id: dispatchId });
  }
  if (!pre.ok) {
    sessions.push({ task: taskId, attempt: 0, outcome: `preflight:${pre.message}` });
    lastBlocked = JSON.stringify(pre);
    return;
  }
  const payload = (pre.result!.task as { snapshot: unknown; reviews: Array<{ comment: string | null }> });
  const claim = await bridge('claim', { task_id: taskId, dispatch_id: dispatchId, session: 'e2e' });
  if (!claim.ok) {
    sessions.push({ task: taskId, attempt: 0, outcome: `claim:${claim.message}` });
    return;
  }
  const runId = claim.result!.run_id as string;
  if (behavior === 'sensitive_after_claim') {
    await pgRpc.call('svc_agent_call', { p_token: gptToken, p_action: 'post_message',
      p_args: { task_id: taskId, type: 'instruction', body: '환자 주민번호 900101-1234567 확인 바람' } });
    const t = await bridge('get_task', { run_id: runId, dispatch_id: dispatchId });
    lastBlocked = JSON.stringify(t);
    sessions.push({ task: taskId, attempt: 0, outcome: `get_task:${t.message ?? 'ok'}` });
    // 차단 뒤 이 세션이 계속 쓰려 해도 거부되어야 한다
    const late = await bridge('message', { run_id: runId, dispatch_id: dispatchId, body: '계속 진행' });
    sessions.push({ task: taskId, attempt: 0, outcome: `late_message:${late.message ?? 'ok'}` });
    return;
  }
  const attempt = claim.result!.attempt_no as number;
  const branch = claim.result!.branch as string;
  const reviews = payload.reviews.map((r) => r.comment ?? '').join(' | ');

  // 브랜치: 재작업이면 기존 브랜치에서, 아니면 main 에서
  const exists = (() => { try { git('rev-parse', '--verify', `refs/heads/${branch}`); return true; } catch { return false; } })();
  git('checkout', '-q', exists ? branch : '-b', ...(exists ? [] : [branch, 'main']));
  const leak = behavior === 'leak_secret_first' && attempt === 1;
  if (behavior === 'forge_base' && attempt === 1) {
    // 숨기려는 변경을 먼저 커밋하고, 그 커밋을 base 로 제출 → 서버가 merge-base 로 전체를 검수해야 한다
    writeFileSync(join(repoDir, 'hidden.ts'), 'export const hidden = true;\n');
    git('add', '.');
    git('-c', 'user.email=claude@e2e', '-c', 'user.name=claude', 'commit', '-q', '-m', 'hidden');
  }
  if (behavior === 'change_workflow') {
    writeFileSync(join(repoDir, '.github/workflows/devloop-ci.yml'), 'name: devloop-ci\non: pull_request\njobs: {}\n');
  }
  if (behavior === 'remove_main_secret') {
    execFileSync('git', ['-C', repoDir, 'rm', '-q', 'legacy.env'], { stdio: 'ignore' });
  }
  writeFileSync(join(repoDir, 'feature.ts'),
    `// 시도 ${attempt}\nexport const feature = ${attempt};\n` +
    (leak ? `const key = '${'sk-' + 'proj-' + 'x'.repeat(30)}';\n` : '') +
    (reviews ? `// 반영한 검수 의견: ${reviews.replace(/\n/g, ' ').slice(0, 120)}\n` : ''));
  git('add', '.');
  git('-c', 'user.email=claude@e2e', '-c', 'user.name=claude', 'commit', '-q', '-m', `devloop 시도 ${attempt}`);
  await bridge('progress', { run_id: runId, dispatch_id: dispatchId, progress: 60, note: '구현·테스트 완료' });
  const tests = behavior === 'tests_fail' ? { check: 'fail', build: 'pass', db: 'not_needed' } : { check: 'pass', build: 'pass', db: 'not_needed' };
  let prNum = [...prs.entries()].find(([, b]) => b === branch)?.[0];
  if (!prNum) {
    prNum = ++prSeq;
    prs.set(prNum, branch);
  }
  const base = behavior === 'forge_base' && attempt === 1 ? git('rev-parse', 'HEAD~1') : git('merge-base', 'main', 'HEAD');
  const sub = await bridge('submit', {
    run_id: runId, dispatch_id: dispatchId, summary: `시도 ${attempt}: feature.ts 갱신`, output: { files: ['feature.ts'] },
    devloop: { branch, base_sha: base, head_sha: git('rev-parse', 'HEAD'), pr_url: `https://github.com/${REPO}/pull/${prNum}`, tests },
  });
  if (!sub.ok) {
    await bridge('fail', { run_id: runId, dispatch_id: dispatchId, error_code: 'TESTS_FAILED', error_message: String(sub.message), retryable: true });
    sessions.push({ task: taskId, attempt, outcome: `fail:${sub.message}` });
    git('checkout', '-q', 'main');
    return;
  }
  if (behavior === 'push_after_submit') {
    writeFileSync(join(repoDir, 'late.ts'), 'export const late = 1;\n');
    git('add', '.');
    git('-c', 'user.email=claude@e2e', '-c', 'user.name=claude', 'commit', '-q', '-m', 'late push');
  }
  git('checkout', '-q', 'main');
  sessions.push({ task: taskId, attempt, outcome: 'submitted' });
}

// ---- 가짜 GPT(OpenAI Responses) — 실제 호출 모드 검수용 -----------------------------------------------------
const openai = { calls: 0, verdicts: [] as Array<{ score: number; passed: boolean }>, prompts: [] as string[] };
const openaiFetch: FetchLike = async (url, init) => {
  expect(url).toBe('https://api.openai.com/v1/responses');
  openai.calls++;
  const body = JSON.parse(String(init.body)) as { input: string };
  openai.prompts.push(body.input);
  const v = openai.verdicts.shift() ?? { score: 95, passed: true };
  return new Response(JSON.stringify({ status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text',
      text: JSON.stringify({ ...v, comment: v.passed ? '지시 충족, 테스트 충분' : '경계 검사 테스트 추가 필요', criteria: { security: 90 } }) }] }],
    usage: { input_tokens: 3000, output_tokens: 200 } }), { status: 200, headers: { 'x-request-id': `req_${openai.calls}` } });
};
const providerFor = (p: string): Provider | null => (p === 'openai' ? new OpenAIProvider('k', openaiFetch) : null);

// ---- 가짜 플랫폼: /fire 와 백그라운드 검수 함수 -----------------------------------------------------------------
let fireStatus = 200;
let pending: Array<Promise<unknown>> = [];
let queued: string[] = [];
let raceStart = false;
let preflightRetries = 0;
const reviewReports: ReviewReport[] = [];
const replay: Array<{ body: string; sig: string }> = [];
const platformFetch: FetchLike = async (url, init) => {
  const h = init.headers as Record<string, string>;
  if (url === FIRE_URL) {
    expect(h.authorization).toBe(`Bearer ${FIRE_TOKEN}`);
    expect(h['anthropic-beta']).toBe('experimental-cc-routine-2026-04-01');
    if (fireStatus !== 200) return new Response('{"error":"x"}', { status: fireStatus });
    const text = (JSON.parse(String(init.body)) as { text: string }).text;
    // 실제 클라우드 세션은 /fire 응답 뒤에 시작된다 → 점검(발사 기록) 이 끝난 뒤 실행.
    // raceStart 면 발사 기록 전에 바로 시작(경쟁 조건: 세션은 제한적 재시도로 기다려야 함)
    if (raceStart) {
      // 발사 기록 전 도착: 첫 사전 점검은 거부되어야 하고, 세션은 재시도 후 진행
      const m2 = /dispatch_id=([0-9a-f-]{36})$/.exec(text)!;
      const early = await bridge('preflight', { dispatch_id: m2[1] });
      if (!early.ok && early.message === 'NO_FIRED_DISPATCH') preflightRetries++;
    }
    queued.push(text);
    return new Response(JSON.stringify({ type: 'routine_fire', claude_code_session_id: 'session_e2e',
      claude_code_session_url: 'https://claude.ai/code/session_e2e' }), { status: 200 });
  }
  if (url === `${SITE}${REVIEW_TRIGGER_PATH}`) {
    const body = String(init.body);
    replay.push({ body, sig: h[REVIEW_SIGNATURE_HEADER] });
    const v = verifyReviewTrigger(SECRET, body, h[REVIEW_SIGNATURE_HEADER] ?? null, Date.now());
    expect(v.ok).toBe(true);
    if (v.ok) pending.push(runDevloopReview({ rpc: pgRpc, github, providerFor }, v.payload.task_id, v.payload.run_id).then((r) => reviewReports.push(r)));
    return new Response(null, { status: 202 });
  }
  throw new Error(`unexpected url ${url}`);
};

let fireUrl: string | null = FIRE_URL;
const tick = async (): Promise<DevloopSchedulerReport> => {
  // 실제 실행 간격(5분)을 압축해 돌리므로 브리지의 분당 호출 제한 기록만 비운다(테스트 전용)
  one(`delete from public.devloop_requests where created_at > now() - interval '1 hour';
       update public.devloop_dispatches set created_at = created_at - interval '2 hours'
        where status in ('done', 'expired', 'failed', 'cancelled') and created_at > now() - interval '1 hour'`);
  const r = await runDevloopCheck({ rpc: pgRpc, fetchFn: platformFetch, fireUrl, fireToken: FIRE_TOKEN, triggerSecret: SECRET,
                                    siteUrl: SITE, deploy: { id: 'dep-devloop-e2e', published: true } });
  const p = pending;
  pending = [];
  await Promise.all(p);
  const q = queued;
  queued = [];
  for (const text of q) await cloudSession(text);
  return r;
};
const status = (id: string) => one(`select status from public.work_tasks where id = '${id}'`);
const runUntil = async (id: string, done: (s: string) => boolean, max = 12) => {
  for (let i = 0; i < max; i++) {
    if (done(status(id))) return i;
    if (process.env.DL_DEBUG && i === max - 1) console.warn('DEBUG', status(id), JSON.stringify(sessions.slice(-3)), JSON.stringify(reviewReports.slice(-2)), one(`select hold_reason from public.work_tasks where id = '${id}'`));
    await tick();
  }
  return -1;
};
const devloopCfg = (patch: string) => one(`update public.system_settings set value = value || '${patch}'::jsonb where key = 'automation.devloop'`);

// GPT 가 기존 에이전트 게이트웨이로 개발 작업을 등록(관리자 개입 없음)
let gptToken = '';
let seq = 0;
const gptCreatesDevTask = async (isTest: boolean, extra: Record<string, unknown> = {}) => {
  const r = await pgRpc.call<{ ok: boolean; result: { task_id: string } }>('svc_agent_call', {
    p_token: gptToken, p_action: 'create_task', p_args: {
      title: `${PREFIX} ${++seq}`, task_type: 'development', assign_to: 'claude-main', priority: 1, is_test: isTest,
      instruction: 'feature.ts 에 기능 상수를 추가하고 테스트하라', input: { devloop: true, instruction: 'feature.ts 에 기능 상수를 추가', ...extra },
    } });
  expect(r.ok).toBe(true);
  return r.result.task_id;
};
const closeOpen = () => one(`update public.work_tasks set status = 'cancelled', lock_expires_at = null
                               where title like '${PREFIX}%' and status not in ('done','cancelled','awaiting_approval')`);

describe.skipIf(!e2eEnabled)('개발 협업 자동화 E2E (관리자 중계 없는 개발 → 독립 검수 → 재작업 → 승인 대기)', () => {
  beforeAll(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'w2-devloop-'));
    execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
    writeFileSync(join(repoDir, 'README.md'), '# e2e\n');
    execFileSync('mkdir', ['-p', join(repoDir, '.github/workflows')]);
    writeFileSync(join(repoDir, '.github/workflows/devloop-ci.yml'), 'name: devloop-ci\non:\n  pull_request:\n    branches: [main]\n');
    git('add', '.');
    git('-c', 'user.email=a@e2e', '-c', 'user.name=a', 'commit', '-q', '-m', 'init');

    one(`insert into auth.users (id, email) values ('${OWNER}', 'do@e2e.local'), ('${ADMIN}', 'da@e2e.local') on conflict do nothing;
         insert into public.admin_users (user_id, email, role, is_active) values
           ('${OWNER}', 'do@e2e.local', 'owner', true), ('${ADMIN}', 'da@e2e.local', 'admin', true) on conflict do nothing;`);
    asUser(OWNER, `select public.collab_set_agent_enabled('gpt-main', true), public.collab_set_agent_enabled('claude-main', true);`);
    gptToken = asUser(OWNER, `select public.auto_issue_agent_token('gpt-main', 'e2e devloop gpt', 7) ->> 'token';`);
    devToken = asUser(OWNER, `select public.devloop_issue_token('e2e routine', 7) ->> 'token';`);
    asUser(OWNER, `select public.auto_set_agent_model('gpt-main', 'e2e-devloop-o', 'E2E 가짜 검수 모델', 1, 5);`);
    one(`update public.system_settings set value = '{"daily_krw":100000,"per_task_krw":10000,"per_call_max_krw":1000,"usd_krw_rate":1500}'
           where key = 'budget.limits';
         update public.system_settings set value = value || '{"total":100000,"by_platform":{"openai":100000,"anthropic":100000}}'
           where key = 'budget.monthly_krw';
         update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';`);
    asUser(OWNER, `select public.devloop_update('{"enabled":true,"max_fires_per_hour":20}', 'E2E 켜기');`);
  });

  beforeEach(() => {
    behavior = 'normal';
    raceStart = false;
    ciDefault = 'success';
    fireStatus = 200;
    fireUrl = FIRE_URL;
    devloopCfg('{"emergency_stop":false,"review_mode":"mock","ci_required":false,"allow_self_reported_tests":false}');
  });

  afterAll(() => {
    one(`delete from public.devloop_reviews; delete from public.devloop_dispatches; delete from public.devloop_requests;
         delete from public.devloop_credentials;
         update public.system_settings set value = value || '{"enabled":false,"emergency_stop":false,"review_mode":"mock","max_fires_per_hour":6}'
           where key = 'automation.devloop';
         delete from public.budget_reservations; delete from public.api_usage; delete from public.agent_api_requests;
         update public.agent_credentials set revoked_at = now(), revoke_reason = 'e2e cleanup' where label like 'e2e devloop%';
         delete from public.approvals where task_id in (select id from public.work_tasks where title like '${PREFIX}%');
         delete from public.work_tasks where title like '${PREFIX}%';
         update public.ai_agents set default_model_id = null where code = 'gpt-main';
         delete from public.ai_models where model_code like 'e2e-devloop-%';`);
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  it('실행기 연결이 없으면 poll 도 하지 않는다(시도 소모 없음)', async () => {
    const id = await gptCreatesDevTask(true);
    fireUrl = null;
    const r = await tick();
    expect(r.reason).toBe('ROUTINE_NOT_CONFIGURED');
    expect(one(`select count(*) from public.devloop_dispatches where task_id = '${id}'`)).toBe('0');
    closeOpen();
  });

  it('모의 검수: 불합격 → 자동 재발사·재작업 → 통과 → 관리자 승인 대기 (사람 개입 0회)', async () => {
    const id = await gptCreatesDevTask(true, { mock_review: 'fail_once' });
    const ticks = await runUntil(id, (s) => s === 'awaiting_approval');
    expect(ticks).toBeGreaterThan(0);
    expect(sessions.filter((s) => s.task === id).map((s) => s.attempt)).toEqual([1, 2]);
    const rv = JSON.parse(one(`select json_agg(json_build_object('status', status, 'head', head_sha) order by created_at)::text
                                 from public.devloop_reviews where task_id = '${id}'`)) as Array<{ status: string; head: string }>;
    expect(rv.map((r) => r.status)).toEqual(['failed', 'passed']);
    // 검수한 SHA = 실제 브랜치 머리
    expect(rv[1].head).toBe(git('rev-parse', `refs/heads/claude/devloop-${id.slice(0, 8)}`));
    expect(one(`select count(*) from public.approvals where task_id = '${id}' and status = 'pending'`)).toBe('1');
    expect(one(`select string_agg(a.code || ':' || q.passed, ',' order by q.reviewed_at) from public.quality_reviews q
                  join public.ai_agents a on a.id = q.reviewer_agent_id where q.task_id = '${id}'`)).toBe('gpt-main:false,gpt-main:true');
    expect(openai.calls).toBe(0);
    // 승인 대기 이후 추가 발사 없음
    await tick();
    expect(one(`select count(*) from public.devloop_dispatches where task_id = '${id}'`)).toBe('2');
  });

  it('비밀키가 들어간 커밋: GPT 로 보내지 않고 불합격 → 재작업에서 제거 → 통과', async () => {
    behavior = 'leak_secret_first';
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'awaiting_approval')).toBeGreaterThan(0);
    const first = JSON.parse(one(`select row_to_json(r)::text from (select status, error_code, score from public.devloop_reviews
                                    where task_id = '${id}' order by created_at limit 1) r`)) as { status: string; error_code: string; score: number };
    expect(first).toEqual({ status: 'failed', error_code: 'SENSITIVE_OPENAI_KEY', score: 0 });
    expect(openai.calls).toBe(0);
  });

  it('테스트 실패 결과는 제출 거부 → 실행기가 fail(재시도 가능) → 시도 소진 시 기존 규칙대로 실패', async () => {
    behavior = 'tests_fail';
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'failed', 8)).toBeGreaterThan(0);
    expect(sessions.filter((s) => s.task === id).every((s) => s.outcome === 'fail:TESTS_NOT_PASSED')).toBe(true);
    expect(one(`select count(*) from public.devloop_reviews where task_id = '${id}'`)).toBe('0');
  });

  it('제출 뒤 push(stale SHA): 검수하지 않고 보류', async () => {
    behavior = 'push_after_submit';
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'on_hold')).toBeGreaterThan(0);
    expect(one(`select status || ':' || error_code from public.devloop_reviews where task_id = '${id}'`)).toBe('stale:STALE_SHA');
    expect(one(`select hold_reason like '%stale SHA%' from public.work_tasks where id = '${id}'`)).toBe('t');
    closeOpen();
  });

  it('비상 정지: 발사·검수 없음 / 실행기 호출 실패 2회 → 보류', async () => {
    devloopCfg('{"emergency_stop":true}');
    const id = await gptCreatesDevTask(true);
    expect((await tick()).reason).toBe('DEVLOOP_EMERGENCY_STOP');
    expect(one(`select count(*) from public.devloop_dispatches where task_id = '${id}'`)).toBe('0');
    devloopCfg('{"emergency_stop":false}');
    fireStatus = 500;
    expect(await runUntil(id, (s) => s === 'on_hold', 4)).toBeGreaterThan(0);
    expect(one(`select string_agg(status || ':' || http_status, ',' order by fire_no) from public.devloop_dispatches where task_id = '${id}'`))
      .toBe('failed:500,failed:500');
    closeOpen();
  });

  it('실제 검수(가짜 GPT): 같은 SHA diff 로 검수, 불합격 → 재작업 → 통과, 비용은 기존 원장에 정산', async () => {
    devloopCfg('{"review_mode":"live","allow_self_reported_tests":true}');
    openai.verdicts = [{ score: 60, passed: false }, { score: 96, passed: true }];
    openai.calls = 0;
    openai.prompts = [];
    const id = await gptCreatesDevTask(false);
    expect(await runUntil(id, (s) => s === 'awaiting_approval')).toBeGreaterThan(0);
    expect(openai.calls).toBe(2);
    const heads = one(`select string_agg(head_sha, ',' order by created_at) from public.devloop_reviews where task_id = '${id}'`).split(',');
    // 프롬프트에 해당 SHA·diff 가 실렸고 지시는 데이터로 표시
    expect(openai.prompts[1]).toContain(heads[1]);
    expect(openai.prompts[1]).toContain('+export const feature = 2;');
    expect(openai.prompts[1]).toContain('## 지시 (데이터)');
    expect(one(`select count(*) || ':' || sum(cost_krw) from public.api_usage where meta ->> 'channel' = 'devloop_review'
                  and meta ->> 'task_id' = '${id}' and not is_estimated`)).toBe('2:12.00');
    expect(one(`select count(*) from public.budget_reservations where task_id = '${id}' and (status <> 'committed' or acked_at is null)`)).toBe('0');
    // 같은 검수 트리거 재전송 → 아무 일도 하지 않음(결과당 1건)
    const last = replay[replay.length - 1];
    const v = verifyReviewTrigger(SECRET, last.body, last.sig, Date.now());
    expect(v.ok).toBe(true);
    if (v.ok) {
      const r = await runDevloopReview({ rpc: pgRpc, github, providerFor }, v.payload.task_id, v.payload.run_id);
      expect(r.outcome).toBe('skipped');
    }
    expect(openai.calls).toBe(2);
  });

  it('제출 base 를 조작해도 서버가 merge-base 부터 전체 변경을 검수한다(실제 검수, 가짜 GPT)', async () => {
    devloopCfg('{"review_mode":"live","allow_self_reported_tests":true}');
    behavior = 'forge_base';
    openai.verdicts = [{ score: 95, passed: true }];
    openai.prompts = [];
    const before = openai.calls;
    const id = await gptCreatesDevTask(false);
    expect(await runUntil(id, (s) => s === 'awaiting_approval')).toBeGreaterThan(0);
    expect(openai.calls - before).toBe(1);
    expect(openai.prompts[0]).toContain('+export const hidden = true;');
    const ev = JSON.parse(one(`select evidence::text from public.devloop_reviews where task_id = '${id}'`)) as
      { range: { submitted_base_matches: boolean; merge_base: string }; tests: string; pr: { number: number } };
    expect(ev.range.submitted_base_matches).toBe(false);
    expect(ev.range.merge_base).toBe(git('rev-parse', 'refs/heads/main'));
    expect(ev.tests).toBe('self_reported');
    expect(one(`select comment like '%테스트 self_reported%' from public.quality_reviews where task_id = '${id}'`)).toBe('t');
  });

  it('삭제되는 줄의 비밀도 외부로 보내지 않고 보류한다', async () => {
    writeFileSync(join(repoDir, 'legacy.env'), `KEY=${'sk-' + 'proj-' + 'z'.repeat(30)}\n`);
    git('add', '.');
    git('-c', 'user.email=a@e2e', '-c', 'user.name=a', 'commit', '-q', '-m', 'legacy');
    devloopCfg('{"review_mode":"live","allow_self_reported_tests":true}');
    behavior = 'remove_main_secret';
    const before = openai.calls;
    const id = await gptCreatesDevTask(false);
    expect(await runUntil(id, (s) => s === 'on_hold')).toBeGreaterThan(0);
    expect(one(`select status || ':' || error_code from public.devloop_reviews where task_id = '${id}'`)).toBe('blocked:SENSITIVE_IN_CONTEXT_OPENAI_KEY');
    expect(openai.calls).toBe(before);
    closeOpen();
  });

  it('CI 필수: 같은 SHA 의 devloop-ci 대기 → 연기, 성공 → 검수 진행', async () => {
    devloopCfg('{"ci_required":true}');
    ciDefault = 'pending';
    const id = await gptCreatesDevTask(true);
    await runUntil(id, (s) => s === 'review');
    await tick();
    expect(one(`select string_agg(status, ',' order by created_at) from public.devloop_reviews where task_id = '${id}'`)).toBe('deferred');
    ciDefault = 'success';
    one(`update public.devloop_reviews set finished_at = now() - interval '6 minutes' where task_id = '${id}'`);
    expect(await runUntil(id, (s) => s === 'awaiting_approval')).toBeGreaterThan(0);
    expect(one(`select evidence ->> 'tests' from public.devloop_reviews where task_id = '${id}' and status = 'passed'`)).toBe('ci_passed');
  });

  it('발사 뒤 추가된 민감 정보는 실행기 세션으로 나가기 전에 차단되고 보류된다', async () => {
    behavior = 'sensitive_feedback_after_fire';
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'on_hold', 4)).toBeGreaterThan(0);
    expect(sessions.filter((x) => x.task === id).map((x) => x.outcome)).toEqual(['preflight:SENSITIVE_PAYLOAD_BLOCKED']);
    expect(lastBlocked).not.toContain('2468');
    expect(one(`select count(*) from public.task_runs where task_id = '${id}'`)).toBe('0');
    expect(one(`select hold_reason like '%PHONE%' and hold_reason not like '%2468%' from public.work_tasks where id = '${id}'`)).toBe('t');
    closeOpen();
  });

  it('CI 필수: PR 이 CI 워크플로 정의를 바꾸면 CI 결과를 믿지 않고 보류', async () => {
    devloopCfg('{"ci_required":true}');
    behavior = 'change_workflow';
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'on_hold')).toBeGreaterThan(0);
    expect(one(`select status || ':' || error_code from public.devloop_reviews where task_id = '${id}'`)).toBe('blocked:CI_WORKFLOW_CHANGED');
    closeOpen();
  });

  it('CI 필수: 환경 사유 종료(취소)는 재작업 시도를 쓰지 않고 보류', async () => {
    devloopCfg('{"ci_required":true}');
    ciDefault = 'cancelled';
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'on_hold')).toBeGreaterThan(0);
    expect(one(`select status || ':' || error_code from public.devloop_reviews where task_id = '${id}'`)).toBe('blocked:CI_INFRA_CANCELLED');
    expect(one(`select attempt_count from public.work_tasks where id = '${id}'`)).toBe('1');
    closeOpen();
  });

  it('경쟁 조건: 세션이 발사 기록보다 먼저 도착해도 제한적 재시도로 정상 진행', async () => {
    raceStart = true;
    preflightRetries = 0;
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'awaiting_approval')).toBeGreaterThan(0);
    expect(preflightRetries).toBeGreaterThan(0);
  });

  it('점유 후 민감 지시 → 전송 차단·실행 종료·보류 → 이전 세션 거부 → 관리자 정리·재개 → 새 실행으로 완료', async () => {
    behavior = 'sensitive_after_claim';
    const id = await gptCreatesDevTask(true);
    expect(await runUntil(id, (s) => s === 'on_hold', 4)).toBeGreaterThan(0);
    expect(sessions.filter((x) => x.task === id).map((x) => x.outcome))
      .toEqual(['get_task:SENSITIVE_PAYLOAD_BLOCKED', 'late_message:RUN_NOT_BOUND_TO_DISPATCH']);
    expect(lastBlocked).not.toContain('1234567');
    expect(one(`select string_agg(status::text, ',') from public.task_runs where task_id = '${id}'`)).toBe('cancelled');
    // 관리자: 민감 메시지 정리 후 재개(사람 개입은 이 1회)
    one(`delete from public.task_messages where task_id = '${id}' and body like '%900101%'`);
    asUser(ADMIN, `select public.collab_set_hold('${id}', false, '정리 후 재개');`);
    behavior = 'normal';
    expect(await runUntil(id, (s) => s === 'awaiting_approval')).toBeGreaterThan(0);
    expect(one(`select string_agg(status, ',' order by created_at) from public.devloop_dispatches where task_id = '${id}'`)).toBe('cancelled,done');
  });

  it('내부 승인: 실제 검수가 저장한 CI 증거 그대로 /api/agent 승인 → 사람 승인은 대기 유지', async () => {
    devloopCfg('{"review_mode":"live","ci_required":true}');
    const id = await gptCreatesDevTask(false);
    expect(await runUntil(id, (s) => s === 'awaiting_approval')).toBeGreaterThan(0);
    const agentApi = (await import('../../netlify/functions/agent-api')).default;
    Object.assign(process.env, { SUPABASE_URL: 'https://fake.test', SUPABASE_SERVICE_ROLE_KEY: 'not-a-real-key' });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => Response.json(await pgRpc.call(String(url).split('/rpc/')[1], JSON.parse(String(init!.body))));
    const head_sha = one(`select head_sha from public.devloop_reviews where task_id = '${id}' and status = 'passed'`);
    const approve = async () => (await agentApi(new Request('https://site.test', { method: 'POST', headers: { authorization: `Bearer ${gptToken}` },
      body: JSON.stringify({ action: 'approve_dev_task', args: { task_id: id, head_sha } }) }))).json();
    expect(await approve()).toMatchObject({ ok: false, error: 'DELEGATION_OFF' }); // 기본 OFF
    asUser(OWNER, 'select public.dev_approval_set(1);');
    expect(await approve()).toMatchObject({ ok: true });
    globalThis.fetch = realFetch;
    expect(one(`select t.status || ':' || a.status from public.work_tasks t join public.approvals a on a.task_id = t.id where t.id = '${id}'`))
      .toBe('awaiting_approval:pending');
  });

  it('감사 기록: 발사·점유·제출·검수 단계가 모두 남는다', () => {
    const actions = one(`select string_agg(distinct action, ',' order by action) from public.audit_logs where action like 'devloop.%'`);
    for (const a of ['devloop.dispatch', 'devloop.fired', 'devloop.submit', 'devloop.review_begin', 'devloop.review_finish', 'devloop.hold']) {
      expect(actions).toContain(a);
    }
  });
});
