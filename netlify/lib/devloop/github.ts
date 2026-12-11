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

export interface GitHubReader {
  /** 브랜치 머리 커밋 SHA. 브랜치 없음 → null */
  branchHead(repo: string, branch: string): Promise<string | null>;
  /** base...head diff(unified) 원문. maxBytes 초과 시 too_large */
  compareDiff(repo: string, base: string, head: string, maxBytes: number): Promise<{ diff: string; bytes: number } | { tooLarge: true; bytes: number }>;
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
