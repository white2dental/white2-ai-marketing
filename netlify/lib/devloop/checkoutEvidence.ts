/**
 * run/attempt 가 승인된 merge·워크플로와 어긋나는지 보는 읽기 전용 helper(미연결). ok: true 는 없다.
 * 문서 보장(검색 발췌만 확인, 원문·앵커 미대조):
 * - https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request : GITHUB_SHA = PR 의 마지막 merge 커밋
 * - https://docs.github.com/en/actions/concepts/workflows-and-actions/workflows#workflow-triggers : 이벤트의 SHA·ref 에 있는 워크플로로 실행
 * - https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs#about-re-running-workflows-and-jobs : 재실행도 최초 SHA·ref
 * 증명 못 함: 응답에 그 SHA·실행된 blob 이 없고(head_sha 는 PR head), 로그의 단계 출처도 몰라 거부에만 쓴다.
 */
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { CI_VERIFY_JOB, CI_WORKFLOW_PATH } from './review.ts';

export const LOG_LIMIT = 65_536;
const SHA = /^[0-9a-f]{40}$/;

/** 필수 주입하는 GET 전용 전송. 인증과, 로그 주소로 이동할 때 인증을 떼는 것은 전송의 몫 */
export type ReadOnlyGet = (path: string, signal: AbortSignal) => Promise<Response>;
type Target = Record<'repo' | 'baseSha' | 'headSha', string> & Record<'pr' | 'runId' | 'attempt', number>;

/** want 의 값이 모두 같은가(배열은 길이까지) */
function matches(got: unknown, want: unknown): boolean {
  if (typeof want !== 'object' || !want) return got === want;
  const all = Object.entries(Array.isArray(want) ? { ...want, length: want.length } : want);
  return all.every(([k, v]) => matches((got as Record<string, unknown>)?.[k], v));
}

/** 남은 바이트만 복사하고 상한에서 바로 취소 */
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
    throw new Error();
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** 다음 단계까지 온전한 checkout 구간의 merge SHA. env: 나 받는 커밋을 바꾸는 입력은 거부 */
function checkoutMergeSha(log: string, repo: string, pr: number) {
  const text = log.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '');
  const [, inputs, body] = /^.*\n##\[group\]Run actions\/checkout@v4\nwith:\n((?: {2}(?!ref:|github-server-url:)[a-z-]+: .*\n)+)##\[endgroup\]\n((?:(?!##\[group\]Run ).*\n)*)##\[group\]Run actions\/setup-node@v4\n/
    .exec(text.slice(text.indexOf(`Complete job name: ${CI_VERIFY_JOB}\n`))) ?? [];
  if (inputs?.match(/^ {2}repository: .*$/gm)?.join() !== `  repository: ${repo}` || body.match(/^\[command\].* fetch /gm)?.length !== 1) return;
  const git = '^\\[command\\]/usr/bin/git ';
  const ref = `refs/remotes/pull/${pr}/merge\\n`;
  return new RegExp(`${git}-c protocol\\.version=2 fetch [^+\\n]*origin \\+([0-9a-f]{40}):${ref}[^]*${git}checkout --progress --force ${ref}[^]*${git}log -1 --format=%H\\n\\1\\n`, 'm').exec(body)?.[1];
}

/** main 전용 pull_request, ref 없는 첫 checkout 만 허용. 중복 키는 예외 */
function isApprovedContract(text: string) {
  const doc = parse(text);
  return isDeepStrictEqual([doc?.on, doc?.true, doc?.jobs?.[CI_VERIFY_JOB]?.steps?.[0]],
    [{ pull_request: { branches: ['main'] } }, undefined, { uses: 'actions/checkout@v4', with: { 'persist-credentials': false } }]);
}

export async function verifyCheckoutEvidence(t: Target, send: ReadOnlyGet, timeoutMs = 15_000) {
  const deny = (code: string) => ({ ok: false as const, code });
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(t.repo) || !SHA.test(t.baseSha) || !SHA.test(t.headSha)) return deny('INVALID_TARGET');

  const get = async (path: string, limit = 262_144) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const stop = new Promise<never>((_, reject) => { signal.onabort = reject; });
    stop.catch(() => undefined);
    const res = await Promise.race([stop, send(`repos/${t.repo}/${path}`, signal)]);
    if (res.status !== 200 || !res.body) throw new Error();
    return new TextDecoder().decode(await readBounded(res.body, limit, stop));
  };
  const json = async (path: string) => JSON.parse(await get(path));
  const passed = { run_attempt: t.attempt, head_sha: t.headSha, status: 'completed', conclusion: 'success' };

  try {
    const attempt = `actions/runs/${t.runId}/attempts/${t.attempt}`;
    if (!matches(await json(attempt), { ...passed, id: t.runId, event: 'pull_request', path: CI_WORKFLOW_PATH,
      pull_requests: [{ number: t.pr, base: { ref: 'main' } }] })) return deny('RUN_MISMATCH');

    const list = await json(`${attempt}/jobs?per_page=100`);
    const [job, other] = list.jobs.filter((j: { name: string }) => j.name === CI_VERIFY_JOB);
    if (list.total_count !== list.jobs.length || other || !matches(job, { ...passed, run_id: t.runId })
        || !matches(job.steps[1], { number: 2, name: 'Run actions/checkout@v4', conclusion: 'success' })) return deny('JOB_MISMATCH');

    const mergeSha = checkoutMergeSha(await get(`actions/jobs/${job.id}/logs`, LOG_LIMIT), t.repo, t.pr);
    if (!mergeSha) return deny('LOG_MISMATCH');

    if (!matches(await json(`git/commits/${mergeSha}`), { sha: mergeSha, parents: [{ sha: t.baseSha }, { sha: t.headSha }] })) return deny('MERGE_MISMATCH');

    const files = await Promise.all([mergeSha, t.baseSha, t.headSha].map((ref) => json(`contents/${CI_WORKFLOW_PATH}?ref=${ref}`)));
    const { sha, content } = files[0];
    if (!SHA.test(sha) || files.some((f) => !matches(f, { type: 'file', sha }))
        || !isApprovedContract(Buffer.from(content, 'base64').toString())) return deny('WORKFLOW_MISMATCH');
    return { ...deny('EXECUTION_UNPROVEN'), missing: ['executed_workflow_sha', 'checkout_step_origin'] };
  } catch {
    return deny('UNREADABLE');
  }
}
