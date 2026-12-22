/** 가상 값만 사용 */
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { LOG_LIMIT, verifyCheckoutEvidence } from '../netlify/lib/devloop/checkoutEvidence.ts';

const [BASE, HEAD, MERGE, BLOB] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40));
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

function world() {
  const same = { run_attempt: 2, status: 'completed', conclusion: 'success', head_sha: HEAD };
  const file = () => ({ type: 'file', sha: BLOB, text: yaml });
  return {
    run: { ...same, id: 100, event: 'pull_request', path: WF, pull_requests: [{ number: 7, base: { ref: 'main' } }] },
    job: { ...same, id: 55, run_id: 100, name: 'verify', steps: [1, 2].map((number) => ({ ...same, number, name: 'Run actions/checkout@v4' })) },
    log: stamp(LOG) as string | ReadableStream<Uint8Array>,
    parents: [{ sha: BASE }, { sha: HEAD }],
    wf: { [BASE]: file(), [HEAD]: file(), [MERGE]: file() },
  };
}
type Change = (w: ReturnType<typeof world>) => void;
type Case = [string, string, Change];
function check(change: Change = () => undefined) {
  const w = world();
  change(w);
  return verifyCheckoutEvidence(target, async (url) => {
    const path = url.replace('repos/virtual/repo/', '');
    if (path === 'actions/jobs/55/logs') return new Response(w.log);
    const f = w.wf[path.replace(`contents/${WF}?ref=`, '')];
    return Response.json(f ? { ...f, content: Buffer.from(f.text).toString('base64') } : {
      'actions/runs/100/attempts/2': w.run,
      'actions/runs/100/attempts/2/jobs?per_page=100': { total_count: 1, jobs: [w.job] },
      [`git/commits/${MERGE}`]: { sha: MERGE, parents: w.parents },
    }[path]);
  }, 500);
}
const log = (from: string, to: string): Change => (w) => { w.log = stamp(LOG.replaceAll(from, to)); };
const wf = (from: string, to: string): Change => (w) => { for (const f of Object.values(w.wf)) f.text = yaml.replace(from, to); };
const NEXT = '##[group]Run actions/setup-node@v4\n';

it('모두 맞아도 실행 증거가 없어 거부', async () => {
  expect(await check()).toEqual({ ok: false, code: 'EXECUTION_UNPROVEN', missing: ['executed_workflow_sha', 'checkout_step_origin'] });
});

it('전송 누락 시 실제 요청 없음', async () => {
  const real = vi.spyOn(globalThis, 'fetch').mockRejectedValue(0);
  expect((await verifyCheckoutEvidence(target, undefined as never)).code).toBe('UNREADABLE');
  expect(real).not.toHaveBeenCalled();
});

it.each<Case>([
  ['LOG', '다른 PR', log('pull/7', 'pull/8')],
  ['LOG', 'HEAD 불일치', log(`%H\n${MERGE}`, `%H\n${BLOB}`)],
  ['LOG', 'fetch 중복', log('%H\n', '%H\n[command]git fetch x\n')],
  ['LOG', 'ref 입력', log('with:', 'with:\n  ref: x')],
  ['LOG', 'env', log('  clean: true', 'env:\n  X: 1')],
  ['LOG', '앞선 단계', log('verify\n', 'verify\n##[group]Run echo\n')],
  ['LOG', 'run 흉내', log('with:', '\u001b[36;1mwith:\u001b[0m')],
  ['LOG', '종료 없음', log(NEXT, '')],
  ['LOG', '종료 줄 잘림', log(NEXT, NEXT.trim())],
  ['LOG', '상한 뒤 종료', log(NEXT, `${'x'.repeat(LOG_LIMIT)}\n${NEXT}`)],
  ['RUN', '다른 attempt', (w) => { w.run.run_attempt = 1; }],
  ['RUN', '같은 SHA 의 다른 base ref', (w) => { w.run.pull_requests[0].base.ref = 'release'; }],
  ['RUN', '다른 PR', (w) => { w.run.pull_requests[0].number = 8; }],
  ['RUN', 'PR 누락', (w) => { w.run.pull_requests = []; }],
  ['JOB', '다른 attempt', (w) => { w.job.run_attempt = 1; }],
  ['JOB', '단계 번호', (w) => { w.job.steps[1].number = 3; }],
  ['JOB', '단계 누락', (w) => { w.job.steps = []; }],
  ['MERGE', '다른 부모', (w) => { w.parents[0].sha = BLOB; }],
  ...[BASE, HEAD, MERGE].flatMap((k): Case[] => [
    ['WORKFLOW', `다른 blob ${k[0]}`, (w) => { w.wf[k].sha = MERGE; }],
    ['WORKFLOW', `비파일 ${k[0]}`, (w) => { w.wf[k].type = 'symlink'; }],
  ]),
  ['WORKFLOW', 'main 전용 아님', wf('[main]', '[main, release]')],
  ['WORKFLOW', 'push 추가', wf('[main]', '[main]\n  push:')],
  ['WORKFLOW', '문자열 속 트리거', wf('on:\n  pull_request:', 'on: push\nenv:\n  X: |\n   on:\n    pull_request:')],
  ['WORKFLOW', 'checkout ref', wf('persist-credentials: false', 'persist-credentials: false\n          ref: main')],
  ['UNREADABLE', '중복 키', wf('permissions:', 'on: push\npermissions:')],
  ['UNREADABLE', '파일 누락', (w) => { delete w.wf[MERGE]; }],
  ['WORKFLOW', '앞선 단계', wf('steps:', 'steps:\n      - run: echo')],
])('%s: %s', async (code, _n, change) => {
  expect((await check(change)).code).toContain(code);
});

it.each<[string, string, number, (pulls: number) => Uint8Array | null]>([
  ['첫 청크가 상한 초과', 'LOG_MISMATCH', 1, () => new Uint8Array(LOG_LIMIT * 4)],
  ['끝없는 stream', 'EXECUTION_UNPROVEN', 66, (n) => (n > 1 ? new Uint8Array(1_000) : Buffer.from(stamp(LOG)))],
  ['빈 청크 반복', 'UNREADABLE', 4_096, () => new Uint8Array()],
  ['멈춘 stream', 'UNREADABLE', 1, () => null],
])('%s: 끝나고 취소된다', async (_n, code, maxPulls, next) => {
  const cancel = vi.fn();
  const copy = vi.spyOn(Uint8Array.prototype, 'set');
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({ cancel, pull(c) {
    const chunk = next(++pulls);
    return chunk ? c.enqueue(chunk) : new Promise(() => undefined);
  } }, { highWaterMark: 0 });
  expect((await check((w) => { w.log = body; })).code).toBe(code);
  expect(cancel).toHaveBeenCalledOnce();
  expect(pulls).toBeLessThanOrEqual(maxPulls);
  expect(copy.mock.calls.every(([part]) => part.length <= LOG_LIMIT)).toBe(true);
});
