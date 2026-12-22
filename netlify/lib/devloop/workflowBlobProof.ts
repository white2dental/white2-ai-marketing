/**
 * 고정 워크플로 파일의 Git tree 증거 (읽기 전용·모의 주입 전용, 운영 미연결).
 * 지정 커밋의 실제 tree 에서 .github → workflows → devloop-ci.yml 을 비재귀 조회로 한 단계씩 따라가,
 * 마지막 항목이 일반 파일(100644 blob)이고 승인된 blob SHA 와 같은지만 확인한다.
 * Contents API 는 symlink 를 일반 파일처럼 돌려줄 수 있어 쓰지 않는다.
 * 결과(workflow_blob_only)는 CI 실행·성공이나 승인을 증명하지 않는다.
 * 근거: https://docs.github.com/en/rest/git/trees#get-a-tree
 */
export const WORKFLOW_REPO = 'white2dental/white2-ai-marketing';
export const WORKFLOW_PATH = '.github/workflows/devloop-ci.yml';
const SHA = /^[0-9a-f]{40}$/;
/** Git tree 에 있을 수 있는 mode 와 그 type */
const MODE_TYPE = new Map([['040000', 'tree'], ['100644', 'blob'], ['100755', 'blob'], ['120000', 'blob'], ['160000', 'commit']]);

/** 모두 서버가 독립 근거로 고정한 값이어야 한다(PR·실행기 보고값을 넣지 않는다). */
export interface WorkflowBlobInput {
  repo: string;
  commitSha: string;
  approvedBlobSha: string;
  path: string;
}
/** 시험용 GET 주입. 실제 네트워크 구현은 두지 않는다(운영 연결은 별도 승인). */
export interface MockGitGet {
  kind: 'mock';
  get(path: string): Promise<{ status: number; body: unknown }>;
}
export type WorkflowBlobFailure =
  | 'INVALID_INPUT' | 'REQUEST_FAILED' | 'COMMIT_MALFORMED' | 'COMMIT_SHA_MISMATCH' | 'TREE_MALFORMED' | 'TREE_SHA_MISMATCH'
  | 'TREE_TRUNCATED' | 'DUPLICATE_ENTRY' | 'ENTRY_MISSING' | 'ENTRY_MODE_NOT_ALLOWED' | 'BLOB_NOT_APPROVED';
export type WorkflowBlobResult =
  | { ok: true; evidence: 'workflow_blob_only'; source: 'mock'; repo: string; commitSha: string; path: string; blobSha: string }
  | { ok: false; reason: WorkflowBlobFailure };

class Reject extends Error {
  constructor(readonly reason: WorkflowBlobFailure) {
    super(reason);
  }
}

const isSha = (v: unknown): v is string => typeof v === 'string' && SHA.test(v);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function getBody(client: MockGitGet, path: string, malformed: WorkflowBlobFailure): Promise<Record<string, unknown>> {
  let res: unknown;
  try {
    res = await client.get(path);
  } catch {
    throw new Reject('REQUEST_FAILED');
  }
  if (!isRecord(res) || res.status !== 200) throw new Reject('REQUEST_FAILED');
  if (!isRecord(res.body)) throw new Reject(malformed);
  return res.body;
}

/** tree 1개를 비재귀로 읽어 name 항목의 SHA 를 돌려준다. 무관한 항목이라도 형식이 깨졌으면 응답 전체를 거부한다. */
async function step(client: MockGitGet, repo: string, treeSha: string, name: string, mode: '040000' | '100644'): Promise<string> {
  const body = await getBody(client, `/repos/${repo}/git/trees/${treeSha}`, 'TREE_MALFORMED');
  if (body.sha !== treeSha) throw new Reject('TREE_SHA_MISMATCH');
  if (body.truncated !== false) throw new Reject('TREE_TRUNCATED');
  if (!Array.isArray(body.tree)) throw new Reject('TREE_MALFORMED');
  const seen = new Set<string>();
  let found: { mode: string; sha: string } | null = null;
  for (const e of body.tree as unknown[]) {
    if (!isRecord(e) || typeof e.path !== 'string' || e.path === '' || e.path.includes('/') || typeof e.mode !== 'string'
        || !MODE_TYPE.has(e.mode) || e.type !== MODE_TYPE.get(e.mode) || !isSha(e.sha)) {
      throw new Reject('TREE_MALFORMED');
    }
    if (seen.has(e.path)) throw new Reject('DUPLICATE_ENTRY');
    seen.add(e.path);
    if (e.path === name) found = { mode: e.mode, sha: e.sha };
  }
  if (!found) throw new Reject('ENTRY_MISSING');
  if (found.mode !== mode) throw new Reject('ENTRY_MODE_NOT_ALLOWED');
  return found.sha;
}

export async function observeWorkflowBlob(input: WorkflowBlobInput, client: MockGitGet): Promise<WorkflowBlobResult> {
  // 조회 도중 호출자가 입력을 바꿔도 영향이 없도록 먼저 복사한다.
  const { repo, commitSha, approvedBlobSha, path } = isRecord(input) ? input : ({} as Partial<WorkflowBlobInput>);
  if (repo !== WORKFLOW_REPO || path !== WORKFLOW_PATH || !isSha(commitSha) || !isSha(approvedBlobSha)
      || !isRecord(client) || client.kind !== 'mock') {
    return { ok: false, reason: 'INVALID_INPUT' };
  }
  try {
    const commit = await getBody(client, `/repos/${repo}/git/commits/${commitSha}`, 'COMMIT_MALFORMED');
    if (commit.sha !== commitSha) throw new Reject('COMMIT_SHA_MISMATCH');
    if (!isRecord(commit.tree) || !isSha(commit.tree.sha)) throw new Reject('COMMIT_MALFORMED');
    const root = commit.tree.sha;
    const github = await step(client, repo, root, '.github', '040000');
    const workflows = await step(client, repo, github, 'workflows', '040000');
    const blobSha = await step(client, repo, workflows, 'devloop-ci.yml', '100644');
    if (blobSha !== approvedBlobSha) throw new Reject('BLOB_NOT_APPROVED');
    return { ok: true, evidence: 'workflow_blob_only', source: 'mock', repo, commitSha, path, blobSha };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, reason: e.reason };
    throw e;
  }
}
