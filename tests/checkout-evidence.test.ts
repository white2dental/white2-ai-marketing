/** 모의 응답만 사용(가상 값) */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { LOG_LIMIT, verifyCheckoutEvidence } from '../netlify/lib/devloop/checkoutEvidence.ts';

const [BASE, HEAD, MERGE, OTHER] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40));
const target = { repo: 'virtual/repo', pr: 7, runId: 100, attempt: 2, baseSha: BASE, headSha: HEAD };
const WF = '.github/workflows/devloop-ci.yml';
const yaml = readFileSync(WF, 'utf8');

const LOG = `Complete job name: verify
##[group]Run actions/checkout@v4
with:
  repository: virtual/repo
  clean: true
##[endgroup]
[command]/usr/bin/git -c protocol.version=2 fetch origin +${MERGE}:refs/remotes/pull/7/merge
[command]/usr/bin/git checkout --progress --force refs/remotes/pull/7/merge
[command]/usr/bin/git log -1 --format=%H
${MERGE}
##[group]Run actions/setup-node@v4
`;
const stamp = (s: string) => s.replace(/^(?=.)/gm, '2026-01-01T00:00:00.0000000Z ');
const file = (text: string, sha = OTHER) => ({ type: 'file', sha, content: Buffer.from(text).toString('base64') });

function world() {
  const same = { run_attempt: 2, status: 'completed', conclusion: 'success', head_sha: HEAD };
  return {
    run: { ...same, id: 100, event: 'pull_request', path: WF, pull_requests: [{ number: 7, base: { ref: 'main' } }] },
    jobs: { total_count: 1, jobs: [{ ...same, id: 55, run_id: 100, name: 'verify',
      steps: [{ number: 1, name: 'Set up job', conclusion: 'success' }, { number: 2, name: 'Run actions/checkout@v4', conclusion: 'success' }] }] },
    log: stamp(LOG) as string | ReadableStream<Uint8Array>,
    commit: { sha: MERGE, parents: [{ sha: BASE }, { sha: HEAD }] },
    wf: { [BASE]: file(yaml), [HEAD]: file(yaml), [MERGE]: file(yaml) } as Record<string, unknown>,
  };
}
type World = ReturnType<typeof world>;
function check(change: (w: World) => void = () => undefined, timeoutMs = 1_000) {
  const w = world();
  change(w);
  const routes: Record<string, unknown> = {
    'actions/runs/100/attempts/2': w.run, 'actions/runs/100/attempts/2/jobs?per_page=100': w.jobs, [`git/commits/${MERGE}`]: w.commit,
    ...Object.fromEntries(Object.entries(w.wf).map(([sha, f]) => [`contents/${WF}?ref=${sha}`, f])),
  };
  const fetchFn = async (url: string, init: RequestInit) => {
    expect(init.method).toBe('GET');
    const path = url.replace('https://api.github.com/repos/virtual/repo/', '');
    if (path === 'actions/jobs/55/logs') return new Response(w.log);
    return routes[path] ? Response.json(routes[path]) : new Response('{}', { status: 404 });
  };
  return verifyCheckoutEvidence('virtual', target, fetchFn, timeoutMs);
}
const code = async (change: (w: World) => void, ms?: number) => (await check(change, ms)).code;
const edit = (from: string, to: string) => (w: World) => {
  expect(LOG).toContain(from);
  w.log = stamp(LOG.replace(from, to));
};

const trigger = (from: string, to: string) => (w: World) => {
  expect(yaml).toContain(from);
  w.wf = Object.fromEntries([BASE, HEAD, MERGE].map((k) => [k, file(yaml.replace(from, to))]));
};

describe('checkout 증거', () => {
  it('모두 맞아도 실행 버전·단계 출처 증거가 없으므로 거부', async () => {
    expect(await check()).toEqual({ ok: false, code: 'EXECUTION_UNPROVEN', missing: ['executed_workflow_sha', 'checkout_step_origin'],
      observed: { ...target, jobId: 55, loggedMergeSha: MERGE, workflowBlob: OTHER } });
  });

  it.each<[string, (w: World) => void]>([
    ['다른 PR 의 merge', (w) => { w.log = stamp(LOG.replaceAll('pull/7', 'pull/8')); }],
    ['최종 HEAD 불일치', edit(`%H\n${MERGE}`, `%H\n${OTHER}`)],
    ['fetch 줄 중복', edit('[command]/usr/bin/git checkout', '[command]git fetch x\n[command]/usr/bin/git checkout')],
    ['ref 입력 지정', edit('with:', 'with:\n  ref: x')],
    ['env 지정', edit('  clean: true', 'env:\n  X: 1')],
    ['checkout 앞에 다른 단계', edit('verify\n', 'verify\n##[group]Run echo\n')],
    ['run 단계의 흉내', edit('with:', '\u001b[36;1mwith:\u001b[0m')],
    ['구간 종료 미확인', edit('##[group]Run actions/setup-node@v4\n', '')],
    ['다음 단계 줄이 잘림', (w) => { w.log = stamp(LOG).slice(0, -1); }],
  ])('%s → CHECKOUT_LOG_INVALID', async (_n, change) => {
    expect(await code(change)).toBe('CHECKOUT_LOG_INVALID');
  });

  it.each<[string, string, (w: World) => void]>([
    ['다른 attempt 의 run', 'RUN_MISMATCH', (w) => { w.run.run_attempt = 1; }],
    ['같은 base SHA 의 다른 base ref', 'RUN_MISMATCH', (w) => { w.run.pull_requests[0].base.ref = 'release'; }],
    ['다른 PR 의 run', 'RUN_MISMATCH', (w) => { w.run.pull_requests[0].number = 8; }],
    ['PR 증거 누락', 'RUN_MISMATCH', (w) => { w.run.pull_requests = []; }],
    ['다른 attempt 의 job', 'JOB_MISMATCH', (w) => { w.jobs.jobs[0].run_attempt = 1; }],
    ['checkout 단계 번호 다름', 'JOB_MISMATCH', (w) => { w.jobs.jobs[0].steps[1].number = 3; }],
    ['단계 정보 없음', 'JOB_MISMATCH', (w) => { w.jobs.jobs[0].steps = []; }],
    ['다른 base 부모', 'MERGE_MISMATCH', (w) => { w.commit.parents[0].sha = OTHER; }],
    ['merge 의 워크플로만 다름', 'WORKFLOW_MISMATCH', (w) => { w.wf[MERGE] = file(yaml, MERGE); }],
    ['head 의 워크플로만 다름', 'WORKFLOW_MISMATCH', (w) => { w.wf[HEAD] = file(yaml, MERGE); }],
    ['세 곳이 같아도 main 전용이 아님', 'WORKFLOW_MISMATCH', trigger('[main]', '[main, release]')],
    ['push 추가', 'WORKFLOW_MISMATCH', trigger('[main]', '[main]\n  push:')],
    ['주석·문자열에만 main 전용 트리거', 'WORKFLOW_MISMATCH', trigger('on:\n  pull_request:\n    branches: [main]\n',
      'on: push\nenv:\n  X: |\n    on:\n      pull_request:\n        branches: [main]\n')],
    ['checkout 에 ref 지정', 'WORKFLOW_MISMATCH', trigger('persist-credentials: false', 'persist-credentials: false\n          ref: main')],
    ['checkout 앞에 단계 추가', 'WORKFLOW_MISMATCH', trigger('steps:', 'steps:\n      - run: echo')],
    ['트리거 키 중복', 'UNREADABLE', trigger('permissions:', 'on: push\npermissions:')],
    ['merge 워크플로 없음', 'UNREADABLE', (w) => { delete w.wf[MERGE]; }],
  ])('%s → %s', async (_n, expected, change) => {
    expect(await code(change)).toBe(expected);
  });
});

describe('로그 상한', () => {
  const stream = (pull: (c: ReadableStreamDefaultController<Uint8Array>) => void) => {
    const cancel = vi.fn();
    return { cancel, body: new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }) };
  };

  it('첫 청크가 상한 초과', async () => {
    const big = new Uint8Array(LOG_LIMIT * 4).fill(65);
    const sub = vi.spyOn(big, 'subarray');
    const s = stream((c) => c.enqueue(big));
    expect(await code((w) => { w.log = s.body; })).toBe('CHECKOUT_LOG_INVALID');
    expect(sub.mock.calls).toEqual([[0, LOG_LIMIT]]);
    expect(s.cancel).toHaveBeenCalledOnce();
  });

  it('끝없는 stream 은 상한에서 멈춘다', async () => {
    let pulls = 0;
    const s = stream((c) => c.enqueue(pulls++ ? new Uint8Array(1_000) : new TextEncoder().encode(stamp(LOG))));
    expect(await code((w) => { w.log = s.body; })).toBe('EXECUTION_UNPROVEN');
    expect(pulls).toBeLessThanOrEqual(LOG_LIMIT / 1_000 + 1);
    expect(s.cancel).toHaveBeenCalledOnce();
  });

  it('상한 뒤에 끝나는 구간', async () => {
    expect(await code((w) => { w.log = stamp(LOG.replace(/(?=##.*node)/, `${'x'.repeat(LOG_LIMIT)}\n`)); })).toBe('CHECKOUT_LOG_INVALID');
  });

  it.each([['빈 청크만 반복', (c: ReadableStreamDefaultController<Uint8Array>) => c.enqueue(new Uint8Array(0))],
    ['멈춘 stream', () => new Promise<void>(() => undefined)]])('%s 도 끝나고 취소된다', async (_n, pull) => {
    const s = stream(pull);
    expect(await code((w) => { w.log = s.body; }, 50)).toBe('UNREADABLE');
    expect(s.cancel).toHaveBeenCalledOnce();
  });
});
