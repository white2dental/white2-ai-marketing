#!/usr/bin/env node
/**
 * 선택형 claim 래퍼: `devloop.sh claim` 을 한 번만 실행하고 식별자만 출력한다.
 *   사용: node scripts/devloop-claim-summary.mjs '{"task_id":"…","dispatch_id":"…","session":"…"}'
 *   종료 코드: 0 점유 성공 · 1 점유 전 거부 · 2 인자 오류(호출 안 함) · 3 결과 불명(점유됐을 수 있음)
 * 응답 원문은 메모리에만 둔다. 재시도·ID 추정 없음.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// 점유 전 거부가 보장된 'HTTP 상태 + 코드 + 사유' 조합만 고정한다. 그 밖은 결과 불명.
const REJECTED = new Set([
  // 토큰 단계(devloop-api.ts, 사유 없음)
  '401 INVALID_TOKEN', '401 AGENT_MISMATCH', '429 RATE_LIMITED',
  // svc_devloop_call 이 agent_claim_task 호출 전에 내는 SQLSTATE·사유(20261212000100_dev_loop.sql)
  ...['NO_FIRED_DISPATCH', 'TASK_NOT_CLAIMABLE', 'TASK_DISPATCH_MISMATCH', 'NOT_DEVLOOP_TASK', 'SENSITIVE_PAYLOAD_BLOCKED'].map((m) => `403 42501 ${m}`),
  ...['STALE_DISPATCH', 'DEVLOOP_DISABLED', 'DEVLOOP_EMERGENCY_STOP', 'WORKER_EMERGENCY_STOP'].map((m) => `409 55000 ${m}`),
]);

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v) => typeof v === 'string' && UUID.test(v);

function finish(code, body) {
  console.log(JSON.stringify(body));
  process.exit(code);
}
const unknown = (error) => finish(3, { ok: false, claim: 'unknown', error });

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const args = parse(process.argv[2] ?? '');
if (process.argv.length !== 3 || !isObject(args) || !isId(args.task_id) || !isId(args.dispatch_id)
    || (args.session !== undefined && typeof args.session !== 'string')
    || Object.keys(args).some((k) => !['task_id', 'dispatch_id', 'session'].includes(k))) {
  finish(2, { ok: false, claim: 'not_called', error: 'INVALID_ARGS' });
}

const run = spawnSync('bash', [fileURLToPath(new URL('./devloop.sh', import.meta.url)), 'claim', JSON.stringify(args)], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  env: { ...process.env, DEVLOOP_HTTP_STATUS: '1' },
});
const http = /(?:^|\n)HTTP_STATUS=(\d{3})\n$/.exec(run.stderr ?? '')?.[1];
if (run.error || run.status !== 0 || !http) unknown('CLAIM_CALL_FAILED');
if (http >= '500') unknown('HTTP_SERVER_ERROR');

const res = parse(run.stdout);
if (!isObject(res)) unknown('INVALID_RESPONSE');

if (res.ok === false) {
  const parts = res.message === undefined ? [res.error] : [res.error, res.message];
  if (parts.every((v) => typeof v === 'string') && REJECTED.has([http, ...parts].join(' '))) {
    finish(1, { ok: false, claim: 'rejected', error: parts.at(-1) });
  }
  unknown('UNCONFIRMED_ERROR');
}

const r = res.result;
if (http !== '200' || res.ok !== true || !isObject(r) || !isId(r.run_id) || r.dispatch_id !== args.dispatch_id
    || !isObject(r.task) || r.task.task_id !== args.task_id || r.branch !== `claude/devloop-${args.task_id.slice(0, 8)}`) {
  unknown('INVALID_RESPONSE');
}
finish(0, { ok: true, task_id: args.task_id, dispatch_id: args.dispatch_id, run_id: r.run_id, branch: r.branch });
