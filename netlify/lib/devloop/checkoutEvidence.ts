/**
 * 지정한 run/attempt 가 승인된 merge 커밋·워크플로와 어긋나는지 보는 GET 전용 helper(미연결). ok: true 는 없다.
 * GitHub 문서(events-that-trigger-workflows, re-run-workflows-and-jobs): pull_request 의 GITHUB_SHA 는 PR merge 브랜치의
 * 마지막 merge 커밋이고, 재실행도 최초 이벤트의 SHA·ref 를 쓴다. 그러나 여기서 읽는 run·job 응답에는 그 값이 없고(head_sha 는 PR head),
 * 로그 구간이 checkout 단계의 출력이라는 판단은 실행된 워크플로를 이미 안다고 가정한다(순환).
 * 그래서 로그 대조는 불일치를 거부하는 데만 쓰고, 모두 맞아도 EXECUTION_UNPROVEN 으로 거부한다.
 */
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import type { FetchLike } from '../worker/providers.ts';
import { CI_VERIFY_JOB, CI_WORKFLOW_PATH } from './review.ts';

export const LOG_LIMIT = 65_536;
const SHA = /^[0-9a-f]{40}$/;

export interface CheckoutTarget { repo: string; pr: number; runId: number; attempt: number; baseSha: string; headSha: string }
type Run = Record<'id' | 'run_id' | 'run_attempt', number> & Record<'name' | 'status' | 'conclusion' | 'head_sha' | 'event' | 'path', string>
  & { pull_requests: Array<{ number: number; base: { ref: string } }>; steps: Array<{ number: number; name: string; conclusion: string }> };

/** 남은 바이트만 복사하고 상한에서 바로 멈춘다. 취소 응답은 기다리지 않는다 */
async function readBounded(body: ReadableStream<Uint8Array>, limit: number, stop: Promise<never>) {
  const reader = body.getReader();
  const buf = new Uint8Array(limit);
  let used = 0;
  try {
    for (let i = 0; i < 4_096; i++) {
      const { done, value } = await Promise.race([reader.read(), stop]);
      if (done) return buf.subarray(0, used);
      const part = value.subarray(0, limit - used);
      buf.set(part, used);
      used += part.length;
      if (used === limit) return buf;
    }
    throw new Error('TOO_MANY_CHUNKS');
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** checkout 구간이 다음 단계 시작까지 온전할 때만 로그에 적힌 merge SHA(출처 증명은 아님) */
function checkoutMergeSha(log: string, repo: string, pr: number): string | null {
  const text = log.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '');
  // 러너가 쓴 첫 줄 기준. env: 나 받는 커밋을 바꾸는 입력이 있으면 거부
  const [, inputs, body, next] = /^.*\n##\[group\]Run actions\/checkout@v4\nwith:\n((?: {2}(?!ref:|github-server-url:)[a-z-]+: .*\n)+)##\[endgroup\]\n([^]*?\n)##\[group\]Run (.*)\n/
    .exec(text.slice(text.indexOf(`Complete job name: ${CI_VERIFY_JOB}\n`))) ?? [];
  if (next !== 'actions/setup-node@v4' || inputs.match(/^ {2}repository: .*$/gm)?.join() !== `  repository: ${repo}`
      || body.match(/^\[command\].* fetch /gm)?.length !== 1) return null;
  const git = '\\[command\\]/usr/bin/git ';
  const ref = `refs/remotes/pull/${pr}/merge\\n`;
  return new RegExp(`^${git}-c protocol\\.version=2 fetch [^+\\n]*origin \\+([0-9a-f]{40}):${ref}[^]*^${git}checkout --progress --force ${ref}[^]*^${git}log -1 --format=%H\\n\\1\\n`, 'm')
    .exec(body)?.[1] ?? null;
}

/** YAML 전체를 해석해 main 전용 pull_request 와 ref 없는 첫 checkout 만 허용. 해석 오류·중복 키는 예외 */
function isApprovedContract(text: string): boolean {
  const doc = parse(text) as { on?: unknown; true?: unknown; jobs?: Record<string, { steps?: unknown[] }> } | null;
  return isDeepStrictEqual(doc?.on, { pull_request: { branches: ['main'] } }) && doc?.true === undefined
    && isDeepStrictEqual(doc?.jobs?.[CI_VERIFY_JOB]?.steps?.[0], { uses: 'actions/checkout@v4', with: { 'persist-credentials': false } });
}

export async function verifyCheckoutEvidence(token: string, target: CheckoutTarget, fetchFn: FetchLike = fetch, timeoutMs = 15_000) {
  const t = { ...target };
  const deny = <C extends string>(code: C) => ({ ok: false as const, code });
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(t.repo) || ![t.pr, t.runId, t.attempt].every((n) => Number.isSafeInteger(n) && n > 0)
      || !SHA.test(t.baseSha) || !SHA.test(t.headSha) || t.baseSha === t.headSha) return deny('INVALID_TARGET');

  // 시한은 본문을 다 읽을 때까지 적용된다
  const get = async (path: string, limit: number, redirect: RequestInit['redirect']) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const stop = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('TIMEOUT'))));
    stop.catch(() => undefined);
    const res = await Promise.race([stop, fetchFn(`https://api.github.com/repos/${t.repo}/${path}`, { method: 'GET', redirect, signal,
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'white2-ai-marketing-devloop' } })]);
    if (res.status !== 200 || !res.body) throw new Error('HTTP');
    return new TextDecoder().decode(await readBounded(res.body, limit, stop));
  };
  // 상한에서 잘린 JSON 은 해석에 실패해 거부된다
  const json = async <X>(path: string) => JSON.parse(await get(path, 262_144, 'error')) as X;
  const passed = (r: Run) => r.run_attempt === t.attempt && r.head_sha === t.headSha && r.status === 'completed' && r.conclusion === 'success';
  const workflowAt = (ref: string) => json<{ type: string; sha: string; content: string }>(`contents/${CI_WORKFLOW_PATH}?ref=${ref}`);

  try {
    const attempt = `actions/runs/${t.runId}/attempts/${t.attempt}`;
    const run = await json<Run>(attempt);
    const [pr, otherPr] = run.pull_requests;
    if (run.id !== t.runId || !passed(run) || run.event !== 'pull_request' || run.path !== CI_WORKFLOW_PATH
        || otherPr || pr?.number !== t.pr || pr.base.ref !== 'main') return deny('RUN_MISMATCH');

    const list = await json<{ total_count: number; jobs: Run[] }>(`${attempt}/jobs?per_page=100`);
    const [job, otherJob] = list.jobs.filter((j) => j.name === CI_VERIFY_JOB);
    if (list.total_count !== list.jobs.length || !job || otherJob || !Number.isSafeInteger(job.id) || job.run_id !== t.runId || !passed(job)
        || job.steps[1]?.number !== 2 || job.steps[1].name !== 'Run actions/checkout@v4' || job.steps[1].conclusion !== 'success') return deny('JOB_MISMATCH');

    // 로그는 저장소 밖 임시 주소로 이동한다. fetch 는 다른 출처로 이동할 때 authorization 을 뗀다
    const mergeSha = checkoutMergeSha(await get(`actions/jobs/${job.id}/logs`, LOG_LIMIT, 'follow'), t.repo, t.pr);
    if (!mergeSha) return deny('CHECKOUT_LOG_INVALID');

    const commit = await json<{ sha: string; parents: Array<{ sha: string }> }>(`git/commits/${mergeSha}`);
    if (commit.sha !== mergeSha || commit.parents.map((p) => p.sha).join() !== `${t.baseSha},${t.headSha}`) return deny('MERGE_MISMATCH');

    const [ran, base, head] = await Promise.all([mergeSha, t.baseSha, t.headSha].map(workflowAt));
    if (ran.type !== 'file' || !SHA.test(ran.sha) || ran.sha !== base.sha || ran.sha !== head.sha
        || !isApprovedContract(Buffer.from(ran.content, 'base64').toString())) return deny('WORKFLOW_MISMATCH');
    // 세 파일이 같아도 이 attempt 가 그 파일로 실행됐다는 증거는 아니다
    return { ...deny('EXECUTION_UNPROVEN'), missing: ['executed_workflow_sha', 'checkout_step_origin'] as const,
      observed: { ...t, jobId: job.id, loggedMergeSha: mergeSha, workflowBlob: ran.sha } };
  } catch {
    return deny('UNREADABLE');
  }
}
