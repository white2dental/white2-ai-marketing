/** claim 식별자 로컬 보존·복구 회귀 — 127.0.0.1 가상 서버만 사용(실제 API 호출 없음) */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const T = '11111111-2222-4333-8444-555555555555';
const D = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const X = '66666666-7777-4888-8999-bbbbbbbbbbbb';
const R = '99999999-7777-4888-8999-cccccccccccc';
const ids = { task_id: T, dispatch_id: D };
const run = { run_id: R, dispatch_id: D };
const MARK = '가상작업지시';
const later = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const bad = (error: string) => JSON.stringify({ ok: false, error });
const NONE = { ok: false, error: 'LOCAL_RUN_NOT_FOUND' };

let server: Server;
let url = '';
let reply = '';
let hits = 0;
let held: Array<(body: string) => void> | null = null; // 배열이면 응답을 보류한다
let root = '';
beforeAll(async () => {
  server = createServer((req, res) => { hits += 1; req.resume().on('end', () => { if (held) held.push((b) => res.end(b)); else res.end(reply); }); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => { server.close(); });
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'devloop-run-')); hits = 0; held = null; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function sh(action: string, args: object, env: Record<string, string> = {}, pipe = '') {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn('bash', ['-c', `scripts/devloop.sh "$1" "$2"${pipe}`, 'x', action, JSON.stringify(args)], {
      env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', DEVLOOP_API_URL: url, TMPDIR: root,
        DEVLOOP_TEST_TOKEN: 'virtual-token', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CODE_REMOTE_SESSION_ID: 'virtual-session-a', ...env },
    });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const claimBody = (over: object = {}, text = MARK) => JSON.stringify({ ok: true, result: { task: { snapshot: { instruction: text } },
  dispatch_id: D, branch: 'claude/devloop-11111111', run_id: R, lock_expires_at: later(60), ...over } });
const claim = (body = claimBody(), env = {}, pipe = '') => { reply = body; return sh('claim', ids, env, pipe); };
const recover = async (args: object = ids, env = {}) => JSON.parse((await sh('recover', args, env)).out);
const dir = () => join(root, `w2-devloop-${process.getuid!()}`);
const files = () => (existsSync(dir()) ? readdirSync(dir()) : []);

describe('devloop claim 식별자 보존·복구', () => {
  it('긴 snapshot: 출력 그대로, 최소 필드만 0700/0600 저장, 출력이 끊겨도 서버 호출 없이 복구', async () => {
    const body = claimBody({}, MARK.repeat(40_000));
    const r = await claim(body);
    expect(r.out === `${body}\n` && r.code === 0 && r.err === '').toBe(true);
    const path = join(dir(), files()[0]);
    expect([files().length, statSync(dir()).mode & 0o777, statSync(path).mode & 0o777]).toEqual([1, 0o700, 0o600]);
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')))).toEqual(['task_id', 'dispatch_id', 'run_id', 'branch', 'lock_expires_at', 'gen']);
    expect((await claim(body, {}, ' | head -c 40')).out).not.toContain(R);
    expect(await recover()).toMatchObject({ ok: true, result: { ...ids, run_id: R, branch: 'claude/devloop-11111111' } });
    expect(hits).toBe(2);
    chmodSync(path, 0o644);
    expect(await recover()).toEqual(NONE);
  });

  it('성공 후 claim 실패(서버 거부·파싱 실패·필드 불일치·통신 실패) → 복구 거부, 출력·종료 코드 유지', async () => {
    for (const body of [bad('NO_FIRED_DISPATCH'), '<html>502</html>', 'null', claimBody({ run_id: 'x' }), claimBody({ dispatch_id: X })]) {
      await claim();
      expect((await recover()).ok).toBe(true);
      expect(await claim(body)).toEqual({ code: 0, out: `${body}\n`, err: '' });
      expect(await recover(), body).toEqual(NONE);
    }
    await claim();
    expect(await sh('claim', ids, { DEVLOOP_API_URL: 'http://127.0.0.1:1/' })).toMatchObject({ code: 7, out: '' });
    expect(await recover()).toEqual(NONE);
  }, 30_000);

  it('같은 세션 동시 claim: 먼저 시작한 claim 의 늦은 성공은 기록을 되살리거나 덮어쓰지 못함', async () => {
    const R2 = R.replace('9999', '8888');
    for (const [second, want] of [[bad('NO_FIRED_DISPATCH'), null], ['<html>', null], [claimBody({ run_id: R2 }), R2]] as const) {
      held = [];
      const a = claim();
      await vi.waitFor(() => expect(held).toHaveLength(1), 10_000);
      const b = claim();
      await vi.waitFor(() => expect(held).toHaveLength(2), 10_000);
      held[1](second);
      expect((await b).out).toBe(`${second}\n`);
      const late = claimBody();
      held[0](late);
      expect(await a).toEqual({ code: 0, out: `${late}\n`, err: '' });
      held = null;
      const r = await recover();
      if (want) expect(r.result.run_id).toBe(want);
      else expect(r).toEqual(NONE);
    }
  }, 30_000);

  it('폴더 쓰기 불가로 폐기가 막혀도 복구 거부, 권한이 돌아와도 이전 값은 복구 안 됨, claim 출력 유지', async () => {
    for (const [fileMode, body] of [[0o600, bad('NO_FIRED_DISPATCH')], [0o400, claimBody()]] as const) {
      await claim();
      chmodSync(join(dir(), files()[0]), fileMode);
      chmodSync(dir(), 0o500);
      expect(await recover()).toEqual({ ok: false, error: 'LOCAL_STATE_ERROR' });
      const r = await claim(body);
      expect([r.code, r.out]).toEqual([0, `${body}\n`]);
      expect(r.err).toContain('로컬 식별자 갱신 실패');
      expect(await recover()).toEqual({ ok: false, error: 'LOCAL_STATE_ERROR' });
      chmodSync(dir(), 0o700);
      expect(await recover()).toEqual(NONE);
    }
  }, 30_000);

  it('잠금을 얻을 수 없으면(flock 실패) 이전 기록을 폐기하고 저장·복구 거부', async () => {
    await claim();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'flock'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}` };
    expect(await recover(ids, env)).toEqual({ ok: false, error: 'LOCAL_STATE_ERROR' });
    const body = claimBody();
    expect((await claim(body, env)).out).toBe(`${body}\n`);
    expect(await recover()).toEqual(NONE);
  });

  it('세션 ID 없음 → 저장·복구 거부, claim 출력은 유지', async () => {
    const env = { CLAUDE_CODE_REMOTE_SESSION_ID: '' };
    const body = claimBody();
    expect(await claim(body, env)).toEqual({ code: 0, out: `${body}\n`, err: '' });
    expect(files()).toEqual([]);
    await claim();
    expect(await recover(ids, env)).toEqual({ ok: false, error: 'SESSION_ID_REQUIRED' });
  });

  it('세션별 파일 분리, 다른 세션·dispatch·task 는 복구 거부', async () => {
    const b = { CLAUDE_CODE_REMOTE_SESSION_ID: 'virtual-session-b' };
    await claim();
    expect(await recover(ids, b)).toEqual(NONE);
    await claim(claimBody(), b);
    expect(files()).toHaveLength(2);
    await claim(bad('STALE_DISPATCH'), b);
    expect(await recover({ ...ids, dispatch_id: X })).toEqual(NONE);
    expect(await recover({ ...ids, task_id: X })).toEqual(NONE);
    expect((await recover()).ok).toBe(true);
  });

  it('만료는 거부·삭제, progress 는 임대 갱신, 종료·무효는 삭제, 제출 거부는 유지', async () => {
    await claim(claimBody({ lock_expires_at: later(-1) }));
    expect(await recover()).toEqual({ ok: false, error: 'LOCAL_RUN_EXPIRED' });
    expect(files()).toEqual([]);
    const next = later(120);
    const ok = JSON.stringify({ ok: true, result: { lock_expires_at: next } });
    for (const [action, args, body, kept] of [
      ['progress', run, ok, true], ['submit', run, bad('PR_REQUIRED'), true], ['fail', { ...run, run_id: X }, ok, true],
      ['submit', run, ok, false], ['fail', run, ok, false], ['get_task', run, bad('RUN_LEASE_INVALID'), false],
    ] as Array<[string, object, string, boolean]>) {
      await claim();
      reply = body;
      expect((await sh(action, args)).out).toBe(`${body}\n`);
      const r = await recover();
      expect(r.ok, `${action} ${body}`).toBe(kept);
      if (action === 'progress') expect(r.result.lock_expires_at).toBe(next);
    }
  }, 30_000);
});
