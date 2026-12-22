#!/usr/bin/env node
/**
 * 선택형 claim 래퍼: 기존 `scripts/devloop.sh claim` 을 정확히 한 번 실행하고 최소 식별자만 출력한다.
 *   사용: node scripts/devloop-claim-summary.mjs '{"task_id":"…","dispatch_id":"…","session":"…"}'
 *   종료 코드: 0 점유 성공 · 1 서버가 거부(점유 안 됨) · 2 인자 오류(호출 안 함) · 3 결과 불명(점유됐을 수 있음)
 * 응답 원문은 이 프로세스 메모리에만 둔다. 재시도·ID 추정·이전 값 재사용 없음.
 * 작업 지시·검수 의견은 점유 뒤 get_task 로 전부 확인한다.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// 점유 전 거부가 서버 계약으로 보장된 응답만 고정한다. 그 밖은 모두 결과 불명(원문 미출력).
// 브리지·토큰 단계(message 없음). UPSTREAM_ERROR 는 DB 처리 뒤 응답만 끊긴 것일 수 있어 제외
const BRIDGE = new Set(['INVALID_TOKEN', 'AGENT_MISMATCH', 'RATE_LIMITED', 'NOT_CONFIGURED', 'PAYLOAD_TOO_LARGE', 'INVALID_JSON', 'INVALID_ARGS']);
// svc_devloop_call 이 agent_claim_task 호출 전에 내는 'SQLSTATE 사유'(20261212000100_dev_loop.sql)
const DB = new Set(['42501 NO_FIRED_DISPATCH', '42501 TASK_NOT_CLAIMABLE', '42501 TASK_DISPATCH_MISMATCH', '42501 NOT_DEVLOOP_TASK',
  '42501 SENSITIVE_PAYLOAD_BLOCKED', '55000 STALE_DISPATCH', '55000 DEVLOOP_DISABLED', '55000 DEVLOOP_EMERGENCY_STOP', '55000 WORKER_EMERGENCY_STOP']);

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
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
});
if (run.error || run.status !== 0) unknown('CLAIM_CALL_FAILED');

const res = parse(run.stdout);
if (!isObject(res)) unknown('INVALID_RESPONSE');

if (res.ok === false) {
  if (res.message === undefined && BRIDGE.has(res.error)) finish(1, { ok: false, claim: 'rejected', error: res.error });
  if (typeof res.error === 'string' && typeof res.message === 'string' && DB.has(`${res.error} ${res.message}`)) {
    finish(1, { ok: false, claim: 'rejected', error: res.message });
  }
  unknown('UNCONFIRMED_ERROR');
}

const r = res.result;
if (res.ok !== true || !isObject(r) || !isId(r.run_id) || r.dispatch_id !== args.dispatch_id
    || !isObject(r.task) || r.task.task_id !== args.task_id || r.branch !== `claude/devloop-${args.task_id.slice(0, 8)}`) {
  unknown('INVALID_RESPONSE');
}
finish(0, { ok: true, task_id: args.task_id, dispatch_id: args.dispatch_id, run_id: r.run_id, branch: r.branch });
