/**
 * GitHub 읽기 전용 클라이언트 (검수 전용). 서버 환경변수 DEVLOOP_GITHUB_TOKEN(대상 저장소 1개, Contents·Metadata 읽기만)을 쓴다.
 * 쓰기·병합·PR 승인 기능은 없다. 토큰 값은 로그·응답에 남기지 않는다.
 */
import type { FetchLike } from '../worker/providers.ts';

export const GITHUB_TOKEN_ENV = 'DEVLOOP_GITHUB_TOKEN';
const API = 'https://api.github.com';
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;

export interface CompareInfo {
  mergeBase: string;
  status: 'ahead' | 'behind' | 'identical' | 'diverged';
  aheadBy: number;
  behindBy: number;
}
export interface PullInfo {
  state: string;
  headSha: string;
  headRef: string;
  headRepo: string | null;
  baseRef: string;
  baseRepo: string | null;
}
export interface CiRun {
  id: number;
  name: string;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  /** 이 실행과 연결된 PR 번호들(같은 SHA 의 다른 PR 실행 구분) */
  prNumbers: number[];
}
export interface CiJob {
  name: string;
  status: string;
  conclusion: string | null;
  headSha: string;
}

export interface GitHubReader {
  /** 브랜치 머리 커밋 SHA. 브랜치 없음 → null */
  branchHead(repo: string, branch: string): Promise<string | null>;
  /** base...head diff(unified) 원문. maxBytes 초과 시 too_large */
  compareDiff(repo: string, base: string, head: string, maxBytes: number): Promise<{ diff: string; bytes: number } | { tooLarge: true; bytes: number }>;
  /** 기준 브랜치(base_branch)와 head 의 merge-base·상태 — 검수 범위는 서버가 정한다 */
  compareInfo(repo: string, baseBranch: string, head: string): Promise<CompareInfo>;
  /** PR 의 head/base/저장소. 없으면 null */
  pullRequest(repo: string, num: number): Promise<PullInfo | null>;
  /** head SHA 에 묶인 GitHub Actions 실행 목록(이름·상태·결론) */
  ciRuns(repo: string, headSha: string): Promise<CiRun[]>;
  /** 파일의 blob SHA(ref 기준). 없으면 null — CI 워크플로가 승인된 기준 브랜치 정의와 같은지 확인 */
  fileBlobSha(repo: string, path: string, ref: string): Promise<string | null>;
  /** 실행의 job 목록(실제 verify job 이 돌았는지 — 조건으로 건너뛴 job 은 성공으로 보지 않음) */
  ciJobs(repo: string, runId: number): Promise<CiJob[]>;
}

export class GitHubError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class GitHubRestReader implements GitHubReader {
  constructor(private readonly token: string, private readonly fetchFn: FetchLike = fetch, private readonly timeoutMs = 15_000) {}

  private async get(path: string, accept: string): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(`${API}${path}`, {
        method: 'GET',
        headers: {
          accept,
          authorization: `Bearer ${this.token}`,
          'x-github-api-version': '2022-11-28',
          'user-agent': 'white2-ai-marketing-devloop',
        },
        signal: ctrl.signal,
        redirect: 'error',
      });
    } catch {
      throw new GitHubError(ctrl.signal.aborted ? 'GITHUB_TIMEOUT' : 'GITHUB_UNREACHABLE', 0);
    } finally {
      clearTimeout(timer);
    }
  }

  async branchHead(repo: string, branch: string): Promise<string | null> {
    if (!REPO.test(repo) || !BRANCH.test(branch) || branch.includes('..')) throw new GitHubError('INVALID_REF', 0);
    const res = await this.get(`/repos/${repo}/branches/${encodeURIComponent(branch)}`, 'application/vnd.github+json');
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(`GITHUB_HTTP_${res.status}`, res.status);
    const b = (await res.json().catch(() => null)) as { commit?: { sha?: unknown } } | null;
    const sha = b?.commit?.sha;
    if (typeof sha !== 'string' || !SHA.test(sha)) throw new GitHubError('GITHUB_MALFORMED', res.status);
    return sha;
  }

  private async getJson<X>(path: string): Promise<X | null> {
    const res = await this.get(path, 'application/vnd.github+json');
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(`GITHUB_HTTP_${res.status}`, res.status);
    const j = (await res.json().catch(() => undefined)) as X | undefined;
    if (j === undefined) throw new GitHubError('GITHUB_MALFORMED', res.status);
    return j;
  }

  async compareInfo(repo: string, baseBranch: string, head: string): Promise<CompareInfo> {
    if (!REPO.test(repo) || !BRANCH.test(baseBranch) || baseBranch.includes('..') || !SHA.test(head)) throw new GitHubError('INVALID_REF', 0);
    const j = await this.getJson<{ merge_base_commit?: { sha?: unknown }; status?: unknown; ahead_by?: unknown; behind_by?: unknown }>(
      `/repos/${repo}/compare/${encodeURIComponent(baseBranch)}...${head}?per_page=1`);
    const mb = j?.merge_base_commit?.sha;
    if (!j || typeof mb !== 'string' || !SHA.test(mb) || typeof j.status !== 'string'
        || !['ahead', 'behind', 'identical', 'diverged'].includes(j.status)) {
      throw new GitHubError('GITHUB_MALFORMED', 200);
    }
    return { mergeBase: mb, status: j.status as CompareInfo['status'], aheadBy: Number(j.ahead_by ?? 0), behindBy: Number(j.behind_by ?? 0) };
  }

  async pullRequest(repo: string, num: number): Promise<PullInfo | null> {
    if (!REPO.test(repo) || !Number.isInteger(num) || num <= 0) throw new GitHubError('INVALID_REF', 0);
    const j = await this.getJson<{ state?: string; head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
                                   base?: { ref?: string; repo?: { full_name?: string } | null } }>(`/repos/${repo}/pulls/${num}`);
    if (!j) return null;
    if (typeof j.head?.sha !== 'string' || typeof j.head?.ref !== 'string' || typeof j.base?.ref !== 'string') {
      throw new GitHubError('GITHUB_MALFORMED', 200);
    }
    return { state: String(j.state), headSha: j.head.sha, headRef: j.head.ref, headRepo: j.head.repo?.full_name ?? null,
             baseRef: j.base.ref, baseRepo: j.base.repo?.full_name ?? null };
  }

  async ciRuns(repo: string, headSha: string): Promise<CiRun[]> {
    if (!REPO.test(repo) || !SHA.test(headSha)) throw new GitHubError('INVALID_REF', 0);
    const j = await this.getJson<{ workflow_runs?: Array<{ id?: number; name?: string; path?: string; event?: string; status?: string;
                                                           conclusion?: string | null; head_sha?: string;
                                                           pull_requests?: Array<{ number?: number }> }> }>(
      `/repos/${repo}/actions/runs?head_sha=${headSha}&per_page=20`);
    return (j?.workflow_runs ?? []).map((r) => ({ id: Number(r.id ?? 0), name: String(r.name ?? ''), path: String(r.path ?? ''),
                                                   event: String(r.event ?? ''), status: String(r.status ?? ''),
                                                   conclusion: r.conclusion ?? null, headSha: String(r.head_sha ?? ''),
                                                   prNumbers: (r.pull_requests ?? []).map((p) => Number(p.number)).filter((n) => n > 0) }));
  }

  async ciJobs(repo: string, runId: number): Promise<CiJob[]> {
    if (!REPO.test(repo) || !Number.isInteger(runId) || runId <= 0) throw new GitHubError('INVALID_REF', 0);
    const j = await this.getJson<{ jobs?: Array<{ name?: string; status?: string; conclusion?: string | null; head_sha?: string }> }>(
      `/repos/${repo}/actions/runs/${runId}/jobs?per_page=50`);
    return (j?.jobs ?? []).map((x) => ({ name: String(x.name ?? ''), status: String(x.status ?? ''), conclusion: x.conclusion ?? null,
                                          headSha: String(x.head_sha ?? '') }));
  }

  async fileBlobSha(repo: string, path: string, ref: string): Promise<string | null> {
    if (!REPO.test(repo) || !/^[A-Za-z0-9._/-]{1,200}$/.test(path) || path.includes('..') || !BRANCH.test(ref) || ref.includes('..')) {
      throw new GitHubError('INVALID_REF', 0);
    }
    const j = await this.getJson<{ sha?: unknown; type?: unknown }>(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`);
    if (!j) return null;
    if (j.type !== 'file' || typeof j.sha !== 'string' || !/^[0-9a-f]{40}$/.test(j.sha)) throw new GitHubError('GITHUB_MALFORMED', 200);
    return j.sha;
  }

  async compareDiff(repo: string, base: string, head: string, maxBytes: number) {
    if (!REPO.test(repo) || !SHA.test(base) || !SHA.test(head)) throw new GitHubError('INVALID_REF', 0);
    const res = await this.get(`/repos/${repo}/compare/${base}...${head}`, 'application/vnd.github.diff');
    if (!res.ok) throw new GitHubError(`GITHUB_HTTP_${res.status}`, res.status);
    const len = Number(res.headers.get('content-length') ?? '0');
    if (len > maxBytes) return { tooLarge: true as const, bytes: len };
    const diff = await res.text();
    const bytes = Buffer.byteLength(diff, 'utf8');
    if (bytes > maxBytes) return { tooLarge: true as const, bytes };
    return { diff, bytes };
  }
}
