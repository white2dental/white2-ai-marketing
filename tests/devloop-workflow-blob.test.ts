import { describe, expect, it } from 'vitest';
import { observeWorkflowBlob, WORKFLOW_PATH, WORKFLOW_REPO, type MockGitGet, type WorkflowBlobInput } from '../netlify/lib/devloop/workflowBlobProof.ts';

// 가상 SHA·응답만 사용한다(실제 네트워크 없음).
const sha = (c: string) => c.repeat(40);
const [COMMIT, ROOT, GITHUB, FLOWS, BLOB, OTHER] = ['a', 'b', 'c', 'd', 'e', 'f'].map(sha);
const input: WorkflowBlobInput = { repo: WORKFLOW_REPO, commitSha: COMMIT, approvedBlobSha: BLOB, path: WORKFLOW_PATH };
const base = `/repos/${WORKFLOW_REPO}/git`;
const URLS = [`${base}/commits/${COMMIT}`, `${base}/trees/${ROOT}`, `${base}/trees/${GITHUB}`, `${base}/trees/${FLOWS}`];
const NAMES = ['', '.github', 'workflows', 'devloop-ci.yml'];

type Entry = Record<string, unknown>;
interface Body { sha: unknown; truncated?: unknown; tree: Entry[] }
const entry = (path: string, mode: string, type: string, s: string): Entry => ({ path, mode, type, sha: s });
const tree = (s: string, ...items: Entry[]): Body => ({ sha: s, truncated: false, tree: [entry('README.md', '100644', 'blob', OTHER), ...items] });

function setup() {
  const res: Array<{ status: number; body: unknown }> = [
    { sha: COMMIT, tree: { sha: ROOT } },
    tree(ROOT, entry('.github', '040000', 'tree', GITHUB), entry('link', '120000', 'blob', OTHER)),
    tree(GITHUB, entry('workflows', '040000', 'tree', FLOWS)),
    tree(FLOWS, entry('devloop-ci.yml', '100644', 'blob', BLOB)),
  ].map((body) => ({ status: 200, body }));
  const calls: string[] = [];
  const client: MockGitGet = {
    kind: 'mock',
    get: async (p) => {
      calls.push(p);
      return res[URLS.indexOf(p)] ?? { status: 404, body: null };
    },
  };
  return { res, calls, client, body: (i: number) => res[i].body as Body, target: (i: number) => (res[i].body as Body).tree.find((e) => e.path === NAMES[i])! };
}
type Ctx = ReturnType<typeof setup>;
async function rejected(reason: string, sent: number, mutate: (c: Ctx) => void) {
  const c = setup();
  mutate(c);
  expect(await observeWorkflowBlob(input, c.client)).toEqual({ ok: false, reason });
  expect(c.calls).toEqual(URLS.slice(0, sent));
}

describe('고정 워크플로 Git tree 증거(모의)', () => {
  it('커밋 → tree 3단계를 비재귀로 조회해 승인 blob 과 일치할 때만 workflow_blob_only', async () => {
    const c = setup();
    expect(await observeWorkflowBlob(input, c.client)).toEqual({
      ok: true, evidence: 'workflow_blob_only', source: 'mock', repo: WORKFLOW_REPO, commitSha: COMMIT, path: WORKFLOW_PATH, blobSha: BLOB,
    });
    expect(c.calls).toEqual(URLS);
  });

  it.each<[string, unknown]>([
    ['다른 저장소', { ...input, repo: 'white2dental/other' }],
    ['다른 경로', { ...input, path: '.github/workflows/other.yml' }],
    ['브랜치 이름', { ...input, commitSha: 'main' }],
    ['짧은 SHA', { ...input, commitSha: COMMIT.slice(1) }],
    ['대문자 SHA', { ...input, approvedBlobSha: BLOB.toUpperCase() }],
    ['줄바꿈 SHA', { ...input, commitSha: `${COMMIT}\n` }],
    ['배열 SHA', { ...input, approvedBlobSha: [BLOB] }],
    ['승인 SHA 누락', { ...input, approvedBlobSha: undefined }],
    ['null', null],
  ])('입력 형식 불일치(%s)는 전송 0회', async (_n, bad) => {
    const c = setup();
    expect(await observeWorkflowBlob(bad as WorkflowBlobInput, c.client)).toEqual({ ok: false, reason: 'INVALID_INPUT' });
    expect(c.calls).toEqual([]);
  });

  it('mock 표식이 없는 클라이언트는 전송 0회', async () => {
    const c = setup();
    expect(await observeWorkflowBlob(input, { get: c.client.get } as MockGitGet)).toEqual({ ok: false, reason: 'INVALID_INPUT' });
    expect(c.calls).toEqual([]);
  });

  it('조회 중 입력이 바뀌어도 처음 승인 SHA 로 판정한다', async () => {
    const c = setup();
    c.target(3).sha = OTHER;
    const mine = { ...input };
    const get = c.client.get;
    c.client.get = (p) => { mine.approvedBlobSha = OTHER; return get(p); };
    expect(await observeWorkflowBlob(mine, c.client)).toEqual({ ok: false, reason: 'BLOB_NOT_APPROVED' });
  });

  it('커밋 응답 SHA 불일치·tree 누락 거부', async () => {
    await rejected('COMMIT_SHA_MISMATCH', 1, (c) => { c.body(0).sha = OTHER; });
    await rejected('COMMIT_MALFORMED', 1, (c) => { c.res[0].body = { sha: COMMIT }; });
  });

  it.each([0, 1, 2, 3])('%i번째 조회의 HTTP 오류·예외·빈 본문 거부', async (i) => {
    for (const status of [206, 301, 404, 500]) await rejected('REQUEST_FAILED', i + 1, (c) => { c.res[i].status = status; });
    await rejected('REQUEST_FAILED', i + 1, (c) => { Object.defineProperty(c.res, i, { get() { throw new Error('network'); } }); });
    await rejected(i ? 'TREE_MALFORMED' : 'COMMIT_MALFORMED', i + 1, (c) => { c.res[i].body = null; });
  });

  it.each([1, 2, 3])('tree %i단계: SHA·truncated·중복·누락·형식·mode 거부', async (i) => {
    const no = (reason: string, m: (c: Ctx) => void) => rejected(reason, i + 1, m);
    await no('TREE_SHA_MISMATCH', (c) => { c.body(i).sha = OTHER; });
    for (const t of [true, undefined, 'false']) await no('TREE_TRUNCATED', (c) => { c.body(i).truncated = t; });
    await no('DUPLICATE_ENTRY', (c) => { c.body(i).tree.push({ ...c.target(i) }); });
    await no('DUPLICATE_ENTRY', (c) => { c.body(i).tree.push(entry('README.md', '100644', 'blob', BLOB)); });
    await no('ENTRY_MISSING', (c) => { c.target(i).path = NAMES[i].toUpperCase(); });
    // 재귀 응답(경로에 /), Contents API 형태(type=file), mode·type 불일치, 깨진 SHA
    for (const bad of [{ path: WORKFLOW_PATH }, { type: 'file' }, { mode: '120000', type: 'tree' }, { mode: undefined }, { sha: 'x' }]) {
      await no('TREE_MALFORMED', (c) => { Object.assign(c.target(i), bad); });
    }
    // symlink·submodule·실행 파일·파일/디렉터리 뒤바뀜: SHA 가 같아도 거부
    const swapped = i === 3 ? ['040000', 'tree'] : ['100644', 'blob'];
    for (const [mode, type] of [['120000', 'blob'], ['160000', 'commit'], ['100755', 'blob'], swapped]) {
      await no('ENTRY_MODE_NOT_ALLOWED', (c) => { Object.assign(c.target(i), { mode, type }); });
    }
  });

  it('일반 파일이어도 승인된 blob SHA 와 다르면 거부', async () => {
    await rejected('BLOB_NOT_APPROVED', 4, (c) => { c.target(3).sha = OTHER; });
  });
});
