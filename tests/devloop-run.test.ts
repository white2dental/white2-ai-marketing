/** claim 식별자 로컬 보존·복구 회귀 시험 — 127.0.0.1 가상 서버만 사용(실제 API 호출 없음) */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const T = '11111111-2222-4333-8444-555555555555';
const D = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const D2 = '66666666-7777-4888-8999-bbbbbbbbbbbb';
const R = '99999999-7777-4888-8999-cccccccccccc';
const BRANCH = 'claude/devloop-11111111';
const later = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const MARK = '가상작업지시';

let server: Server;
let url = '';
let reply = '';
let hits = 0;
let root = '';
let dir = '';

beforeAll(async () => {
  server = createServer((req, res) => { hits += 1; req.resume().on('end', () => res.end(reply)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/devloop`;
});
afterAll(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), 'devloop-run-'));
  dir = join(root, 'state');
  hits = 0;
});

function sh(action: string, args: object, opt: { env?: Record<string, string>; pipe?: string } = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn('bash', ['-c', `scripts/devloop.sh "$1" "$2"${opt.pipe ?? ''}`, 'x', action, JSON.stringify(args)], {
      env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', DEVLOOP_API_URL: url, DEVLOOP_STATE_DIR: dir,
        DEVLOOP_TEST_TOKEN: 'virtual-token', CLAUDE_CODE_REMOTE_SESSION_ID: 'session-a', ...opt.env },
    });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const claimBody = (over: object = {}, body = MARK) => JSON.stringify({ ok: true, result: {
  task: { snapshot: { instruction: body } }, dispatch_id: D, branch: BRANCH, run_id: R, lock_expires_at: later(60), ...over } });
const ids = { task_id: T, dispatch_id: D };
const run = { run_id: R, dispatch_id: D };
const claim = (body = claimBody()) => { reply = body; return sh('claim', ids); };
const recover = async (args: object = ids, env = {}) => JSON.parse((await sh('recover', args, { env })).out);
const files = () => (existsSync(dir) ? readdirSync(dir) : []);

describe('devloop claim 식별자 보존·복구', () => {
  it('긴 snapshot 도 출력은 그대로, 최소 필드만 0700/0600 으로 저장하고 서버 호출 없이 복구', async () => {
    const body = claimBody({}, MARK.repeat(40_000));
    const r = await claim(body);
    expect(r.code).toBe(0);
    expect(r.out === `${body}\n`).toBe(true);
    expect(r.err).toBe('');
    expect(files()).toEqual([`${D}.json`]);
    const path = join(dir, `${D}.json`);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const raw = readFileSync(path, 'utf8');
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['branch', 'dispatch_id', 'lock_expires_at', 'run_id', 'session', 'task_id']);
    expect(raw).not.toMatch(/가상작업지시|virtual-token|session-a/);
    expect(await recover()).toMatchObject({ ok: true, result: { ...ids, run_id: R, branch: BRANCH } });
    expect(hits).toBe(1);
  });

  it('출력이 잘리고 파이프가 끊겨도 복구', async () => {
    reply = claimBody({}, MARK.repeat(40_000));
    const r = await sh('claim', ids, { pipe: ' | head -c 40' });
    expect(r.out).not.toContain(R);
    expect((await recover()).result.run_id).toBe(R);
  });

  it('claim 오류·비정상 응답은 저장하지 않고 응답은 그대로 출력', async () => {
    for (const body of ['{"ok":false,"error":"STALE_DISPATCH"}', '<html>502</html>', claimBody({ run_id: 'x' }),
      claimBody({ dispatch_id: D2 }), claimBody({ branch: 'main' })]) {
      const r = await claim(body);
      expect(r).toMatchObject({ code: 0, out: `${body}\n` });
      expect(r.err).not.toContain(MARK);
      expect(files()).toEqual([]);
    }
    expect(await recover()).toEqual({ ok: false, error: 'LOCAL_RUN_NOT_FOUND' });
  });

  it('통신 실패는 기존처럼 curl 종료 코드, 저장 없음', async () => {
    const r = await sh('claim', ids, { env: { DEVLOOP_API_URL: 'http://127.0.0.1:1/' } });
    expect(r).toMatchObject({ code: 7, out: '' });
    expect(files()).toEqual([]);
  });

  it('다른 dispatch·task·세션과 넓은 권한 파일은 복구 거부', async () => {
    await claim();
    const none = { ok: false, error: 'LOCAL_RUN_NOT_FOUND' };
    expect(await recover({ ...ids, dispatch_id: D2 })).toEqual(none);
    expect(await recover({ ...ids, task_id: D2 })).toEqual(none);
    expect(await recover(ids, { CLAUDE_CODE_REMOTE_SESSION_ID: 'session-b' })).toEqual(none);
    expect(await recover({ dispatch_id: '../x', task_id: T })).toEqual({ ok: false, error: 'INVALID_ARGS' });
    expect((await recover()).ok).toBe(true);
    chmodSync(join(dir, `${D}.json`), 0o644);
    expect(await recover()).toEqual(none);
  });

  it('임대 만료는 거부·삭제, progress 성공은 임대를 갱신', async () => {
    await claim(claimBody({ lock_expires_at: later(-1) }));
    expect(await recover()).toEqual({ ok: false, error: 'LOCAL_RUN_EXPIRED' });
    expect(files()).toEqual([]);
    await claim();
    const next = later(120);
    reply = JSON.stringify({ ok: true, result: { progress: 10, lock_expires_at: next } });
    await sh('progress', { ...run, progress: 10 });
    expect((await recover()).result.lock_expires_at).toBe(next);
  });

  it('제출·실패 성공과 무효 판정은 삭제, 제출 거부·다른 run 의 오류는 유지', async () => {
    const ok = '{"ok":true,"result":{"task_status":"review"}}';
    const bad = (error: string) => JSON.stringify({ ok: false, error });
    const cases: Array<[string, object, string, boolean]> = [
      ['submit', run, ok, false], ['fail', run, ok, false],
      ['progress', run, bad('RUN_LEASE_INVALID'), false], ['get_task', run, bad('SENSITIVE_PAYLOAD_BLOCKED'), false],
      ['submit', run, bad('PR_REQUIRED'), true], ['message', run, ok, true],
      ['progress', { ...run, run_id: D2 }, bad('RUN_NOT_BOUND_TO_DISPATCH'), true], ['claim', ids, bad('NO_FIRED_DISPATCH'), true],
    ];
    for (const [action, args, body, kept] of cases) {
      await claim();
      reply = body;
      expect((await sh(action, args)).out).toBe(`${body}\n`);
      expect((await recover()).ok, `${action} ${body}`).toBe(kept);
    }
  }, 30_000);

  it('저장소 안 경로에는 저장하지 않고 claim 출력은 유지', async () => {
    const inRepo = join(process.cwd(), 'node_modules', '.tmp-devloop-state');
    try {
      reply = claimBody();
      const r = await sh('claim', ids, { env: { DEVLOOP_STATE_DIR: inRepo } });
      expect(r).toMatchObject({ code: 0, out: `${reply}\n` });
      expect(readdirSync(inRepo)).toEqual([]);
    } finally {
      rmSync(inRepo, { recursive: true, force: true });
    }
  });
});
