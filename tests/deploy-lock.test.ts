/** Netlify 게시본 잠금 조회 — 모의 응답만 사용(네트워크·토큰 없음) */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readDeployLock, type NetlifyRead } from '../netlify/lib/devloop/deployLock';

const BASE = 'https://api.netlify.com/api/v1';
const SITE = '00000000-1111-4222-8333-444444444444';
const DEP = 'a'.repeat(24);
const NEXT = 'c'.repeat(24);
const S = `/sites/${SITE}`;
const L = `${S}/deploys?production=true&latest-published=true`;
const D = `/deploys/${DEP}`;
const site = { id: SITE, published_deploy: { id: DEP } };
const moved = { ...site, published_deploy: { id: NEXT } };
const dep = { id: DEP, site_id: SITE, state: 'ready', locked: true };
type Route = unknown | ((n: number) => unknown);

/** 경로별 모의 응답. Response 면 그대로, 함수면 호출 횟수(0부터)를 받는다. 없는 경로는 404 */
function netlify(over: Record<string, Route> = {}) {
  const routes: Record<string, Route> = { [S]: site, [L]: [dep], [D]: dep, ...over };
  const calls: Array<{ method?: string; url: string; redirect?: string }> = [];
  const api: NetlifyRead = {
    token: 'mock',
    fetchFn: async (url, init) => {
      const n = calls.filter((c) => c.url === url).length;
      calls.push({ method: init.method, url, redirect: init.redirect });
      const path = url.slice(BASE.length);
      if (!(path in routes)) return new Response('{}', { status: 404 });
      const r = routes[path];
      const v = typeof r === 'function' ? (r as (n: number) => unknown)(n) : r;
      return v instanceof Response ? v : Response.json(v);
    },
  };
  return { api, calls };
}
const status = (code: number) => new Response('{}', { status: code });

describe('Netlify 게시본 잠금', () => {
  it('게시본과 같은 배포의 locked === true 만 인정, 정해진 GET 6회만 사용', async () => {
    const n = netlify();
    expect(await readDeployLock(n.api, SITE)).toEqual({ ok: true, value: { siteId: SITE, deployId: DEP } });
    expect(n.calls).toEqual([S, L, D, S, L, D].map((p) => ({ method: 'GET', url: BASE + p, redirect: 'error' })));
  });

  it.each<[string, Record<string, Route>, string]>([
    ['잠금 해제', { [L]: [{ ...dep, locked: false }] }, 'NETLIFY_DEPLOYS_UNLOCKED'],
    ['locked 없음', { [L]: [{ ...dep, locked: undefined }] }, 'NETLIFY_DEPLOYS_LOCK_UNKNOWN'],
    ['locked 문자열', { [L]: [{ ...dep, locked: 'true' }] }, 'NETLIFY_DEPLOYS_LOCK_UNKNOWN'],
    ['다른 배포', { [L]: [{ ...dep, id: NEXT }] }, 'NETLIFY_DEPLOYS_MISMATCH'],
    ['다른 사이트의 배포', { [L]: [{ ...dep, site_id: 'other' }] }, 'NETLIFY_DEPLOYS_MISMATCH'],
    ['site_id 없음', { [L]: [{ ...dep, site_id: undefined }] }, 'NETLIFY_DEPLOYS_MISMATCH'],
    ['목록 원소 null', { [L]: [null] }, 'NETLIFY_DEPLOYS_MISMATCH'],
    ['준비되지 않은 배포', { [L]: [{ ...dep, state: 'processing' }] }, 'NETLIFY_DEPLOYS_NOT_READY'],
    ['빈 목록', { [L]: [] }, 'NETLIFY_DEPLOYS_AMBIGUOUS'],
    ['여러 건', { [L]: [dep, dep] }, 'NETLIFY_DEPLOYS_AMBIGUOUS'],
    ['목록 아님', { [L]: dep }, 'NETLIFY_DEPLOYS_AMBIGUOUS'],
    ['권한 없음', { [L]: status(401) }, 'NETLIFY_DEPLOYS_HTTP_401'],
    ['202 응답', { [L]: () => Response.json([dep], { status: 202 }) }, 'NETLIFY_DEPLOYS_HTTP_202'],
    ['JSON 아님', { [L]: new Response('<html>') }, 'NETLIFY_DEPLOYS_UNREADABLE'],
    ['사이트 없음', { [S]: status(404) }, 'NETLIFY_SITE_HTTP_404'],
    ['사이트 ID 불일치', { [S]: { ...site, id: 'other' } }, 'NETLIFY_SITE_MISMATCH'],
    ['게시본 없음', { [S]: { id: SITE } }, 'NETLIFY_PUBLISHED_UNKNOWN'],
    ['게시본 ID 형식 오류', { [S]: { ...site, published_deploy: { id: 1 } } }, 'NETLIFY_PUBLISHED_UNKNOWN'],
    ['조회 중 게시본 변경', { [S]: (n: number) => (n ? moved : site) }, 'NETLIFY_DEPLOYS_MISMATCH'],
    ['조회 중 새 게시본도 잠김', { [S]: (n: number) => (n ? moved : site), [L]: (n: number) => [n ? { ...dep, id: NEXT } : dep], [`/deploys/${NEXT}`]: { ...dep, id: NEXT } }, 'NETLIFY_PUBLISHED_CHANGED'],
    ['같은 배포에서 잠금만 해제', { [L]: (n: number) => [{ ...dep, locked: n === 0 }] }, 'NETLIFY_DEPLOYS_UNLOCKED'],
    ['사이트 재조회 실패', { [S]: (n: number) => (n ? status(503) : site) }, 'NETLIFY_SITE_HTTP_503'],
    ['잠금 재조회 실패', { [L]: (n: number) => (n ? status(500) : [dep]) }, 'NETLIFY_DEPLOYS_HTTP_500'],
    // 개별 배포(getDeploy): 목록은 정상이어도 어긋나면 거부
    ['개별: 없음', { [D]: status(404) }, 'NETLIFY_DEPLOY_HTTP_404'],
    ['개별: JSON 아님', { [D]: new Response('<html>') }, 'NETLIFY_DEPLOY_UNREADABLE'],
    ['개별: 빈 객체', { [D]: {} }, 'NETLIFY_DEPLOY_MISMATCH'],
    ['개별: 배열', { [D]: [dep] }, 'NETLIFY_DEPLOY_MISMATCH'],
    ['개별: 다른 배포', { [D]: { ...dep, id: NEXT } }, 'NETLIFY_DEPLOY_MISMATCH'],
    ['개별: 다른 사이트', { [D]: { ...dep, site_id: 'other' } }, 'NETLIFY_DEPLOY_MISMATCH'],
    ['개별: 준비되지 않음', { [D]: { ...dep, state: 'processing' } }, 'NETLIFY_DEPLOY_NOT_READY'],
    ['개별: 목록과 달리 잠금 해제', { [D]: { ...dep, locked: false } }, 'NETLIFY_DEPLOY_UNLOCKED'],
    ['개별: locked 없음', { [D]: { ...dep, locked: undefined } }, 'NETLIFY_DEPLOY_LOCK_UNKNOWN'],
    ['개별: 재조회에서 잠금 해제', { [D]: (n: number) => ({ ...dep, locked: n === 0 }) }, 'NETLIFY_DEPLOY_UNLOCKED'],
    ['개별: 재조회 실패', { [D]: (n: number) => (n ? status(500) : dep) }, 'NETLIFY_DEPLOY_HTTP_500'],
  ])('%s → 거부', async (_n, over, reason) => {
    expect(await readDeployLock(netlify(over).api, SITE)).toEqual({ ok: false, reason });
  });

  it('연결 실패·시간 초과는 원문 없이 거부', async () => {
    const down: NetlifyRead = { token: 'mock', fetchFn: () => Promise.reject(new Error('mock-secret')) };
    expect(await readDeployLock(down, SITE)).toEqual({ ok: false, reason: 'NETLIFY_SITE_UNREADABLE' });
    const hang: NetlifyRead = {
      token: 'mock', timeoutMs: 5,
      fetchFn: (_u, init) => new Promise((_r, reject) => { init.signal?.addEventListener('abort', () => reject(new Error('aborted'))); }),
    };
    expect(await readDeployLock(hang, SITE)).toEqual({ ok: false, reason: 'NETLIFY_SITE_UNREADABLE' });
  });

  it.each(['', '../accounts', `${SITE}/deploys`, `${SITE}?x=1`])('잘못된 사이트 ID(%s)는 요청 없이 거부', async (id) => {
    const n = netlify();
    expect(await readDeployLock(n.api, id)).toEqual({ ok: false, reason: 'NETLIFY_INVALID_SITE' });
    expect(n.calls).toEqual([]);
  });

  it('어디에도 연결되지 않았고 환경변수·쓰기 메서드를 쓰지 않는다', () => {
    const files = (readdirSync('netlify', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('deployLock.ts'));
    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((f) => readFileSync(join('netlify', f), 'utf8').includes('deployLock'))).toEqual([]);
    const src = readFileSync('netlify/lib/devloop/deployLock.ts', 'utf8');
    expect(src).not.toMatch(/process\.env|Netlify\.env|method: '(?!GET')/);
  });
});
