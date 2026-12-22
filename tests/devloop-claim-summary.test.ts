/** claim-summary 래퍼 회귀 — 127.0.0.1 가상 서버만 사용(실제 API 호출 없음) */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const T = '11111111-2222-4333-8444-555555555555';
const D = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const X = '66666666-7777-4888-8999-bbbbbbbbbbbb';
const R = '99999999-7777-4888-8999-cccccccccccc';
const ids = { task_id: T, dispatch_id: D, session: 'virtual-session' };
const MARK = '가상작업지시';

let server: Server;
let url = '';
let respond: (res: ServerResponse) => void;
let requests: unknown[] = [];
let home = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (d: string) => { body += d; }).on('end', () => { requests.push(JSON.parse(body)); respond(res); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => { server.close(); });
beforeEach(() => { requests = []; home = mkdtempSync(join(tmpdir(), 'claim-summary-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function exec(cmd: string, args: string[]) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', DEVLOOP_API_URL: url,
      DEVLOOP_TEST_TOKEN: 'virtual-token', TMPDIR: home, HOME: home } });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const send = (body: string, status = 200) => { respond = (res) => { res.statusCode = status; res.end(body); }; };
const summary = (args: unknown = ids) => exec('node', ['scripts/devloop-claim-summary.mjs', JSON.stringify(args)]);
const claimBody = (over: object = {}, text = MARK) => JSON.stringify({ ok: true, result: {
  task: { task_id: T, snapshot: { instruction: text }, reviews: [{ comment: text }] },
  dispatch_id: D, branch: 'claude/devloop-11111111', run_id: R, ...over } });

/** 실패 공통: 한 번만 호출, 한 줄 출력, 원문·run_id 미노출, 파일 없음 */
async function expectFailure(code: number, body: object) {
  const r = await summary();
  expect(JSON.parse(r.out)).toEqual({ ok: false, ...body });
  expect([r.code, r.err, requests.length, readdirSync(home)]).toEqual([code, '', 1, []]);
  expect(r.out).not.toContain(R);
  expect(r.out).not.toContain(MARK);
}

describe('devloop claim-summary', () => {
  it('긴 응답: claim 1회, 최소 식별자만 출력하고 원문은 화면·파일에 남기지 않음', async () => {
    send(claimBody({}, MARK.repeat(40_000)));
    const r = await summary();
    expect(r).toEqual({ code: 0, err: '',
      out: `${JSON.stringify({ ok: true, task_id: T, dispatch_id: D, run_id: R, branch: 'claude/devloop-11111111' })}\n` });
    expect(requests).toEqual([{ action: 'claim', args: ids }]);
    expect(readdirSync(home)).toEqual([]);
  });

  it('기존 devloop.sh claim 의 출력 계약은 그대로(응답 원문 + 줄바꿈)', async () => {
    send(claimBody());
    expect(await exec('scripts/devloop.sh', ['claim', JSON.stringify(ids)])).toEqual({ code: 0, out: `${claimBody()}\n`, err: '' });
  });

  it.each([
    ...['NO_FIRED_DISPATCH', 'TASK_NOT_CLAIMABLE', 'TASK_DISPATCH_MISMATCH', 'NOT_DEVLOOP_TASK', 'SENSITIVE_PAYLOAD_BLOCKED'].map((m) => ['42501', m]),
    ...['STALE_DISPATCH', 'DEVLOOP_DISABLED', 'DEVLOOP_EMERGENCY_STOP', 'WORKER_EMERGENCY_STOP'].map((m) => ['55000', m]),
  ])('점유 전 거부로 등록된 조합은 rejected — %s %s', async (error, message) => {
    // 서버 계약 대조: 점유 호출보다 앞에서 그 SQLSTATE 로 발생
    const sql = readFileSync('supabase/migrations/20261212000100_dev_loop.sql', 'utf8').split('public.agent_claim_task(')[0]!;
    expect(sql).toContain(/_(DISABLED|STOP)$/.test(message!) ? `then '${message}'` : `raise exception '${message}' using errcode = '${error}'`);
    send(JSON.stringify({ ok: false, error, message }), 400);
    await expectFailure(1, { claim: 'rejected', error: message });
  });

  it('브리지 거부(message 없음)는 rejected', async () => {
    send('{"ok":false,"error":"RATE_LIMITED","retry_after_seconds":60}', 429);
    await expectFailure(1, { claim: 'rejected', error: 'RATE_LIMITED' });
  });

  it.each([
    ['결과 불명 SQLSTATE + 재시도 사유', '40003', 'NO_FIRED_DISPATCH'],
    ['등록 사유지만 다른 SQLSTATE', '55000', 'NO_FIRED_DISPATCH'],
    ['형식만 맞는 미등록 사유', '42501', 'INTERNAL_VIRTUAL_SECRET'],
    ['등록 사유에 덧붙은 문구', '42501', `NO_FIRED_DISPATCH ${MARK}`],
    ['미등록 코드', 'INTERNAL_VIRTUAL_SECRET', undefined],
  ])('미등록 거부는 unknown, 서버 문구 미출력 — %s', async (_n, error, message) => {
    send(JSON.stringify({ ok: false, error, message }), 400);
    await expectFailure(3, { claim: 'unknown', error: 'UNCONFIRMED_ERROR' });
  });

  it.each([
    ['run_id 형식 오류', { run_id: `${R}0` }],
    ['run_id 없음', { run_id: undefined }],
    ['다른 dispatch', { dispatch_id: X }],
    ['다른 task', { task: { task_id: X } }],
    ['task 없음', { task: null }],
    ['다른 작업 브랜치', { branch: 'claude/devloop-22222222' }],
    ['브랜치에 덧붙은 내용', { branch: 'claude/devloop-11111111\nmain' }],
  ])('성공 응답이라도 식별자가 틀리면 결과 불명 — %s', async (_n, over) => {
    send(claimBody(over));
    await expectFailure(3, { claim: 'unknown', error: 'INVALID_RESPONSE' });
  });

  it.each([
    ['잘린 JSON', claimBody().slice(0, -5), 'INVALID_RESPONSE'],
    ['HTML 오류 화면', `<html>${MARK}</html>`, 'INVALID_RESPONSE'],
    ['빈 응답', '', 'INVALID_RESPONSE'],
    ['ok 가 true 가 아님', claimBody().replace('"ok":true', '"ok":"true"'), 'INVALID_RESPONSE'],
    ['DB 응답 유실(UPSTREAM_ERROR)', '{"ok":false,"error":"UPSTREAM_ERROR"}', 'UNCONFIRMED_ERROR'],
  ])('형식 오류는 결과 불명, 재호출 없음 — %s', async (_n, body, error) => {
    send(body, 502);
    await expectFailure(3, { claim: 'unknown', error });
  });

  it('통신 단절: 받은 부분에 run_id 가 있어도 추정하지 않고 재호출하지 않음', async () => {
    respond = (res) => { res.writeHead(200, { 'content-length': '999999' }); res.write(claimBody(), () => res.destroy()); };
    await expectFailure(3, { claim: 'unknown', error: 'CLAIM_CALL_FAILED' });
  });

  it('성공 뒤 실패해도 이전 run_id 를 다시 쓰지 않음', async () => {
    send(claimBody());
    expect((await summary()).code).toBe(0);
    requests = [];
    send('');
    await expectFailure(3, { claim: 'unknown', error: 'INVALID_RESPONSE' });
  });

  it.each([
    ['잘못된 task_id', { ...ids, task_id: 'x' }], ['dispatch_id 없음', { task_id: T }], ['모르는 인자', { ...ids, run_id: R }], ['객체 아님', null],
  ])('인자 오류면 claim 을 호출하지 않음 — %s', async (_n, args) => {
    const r = await summary(args);
    expect([r.code, JSON.parse(r.out), requests]).toEqual([2, { ok: false, claim: 'not_called', error: 'INVALID_ARGS' }, []]);
  });
});
