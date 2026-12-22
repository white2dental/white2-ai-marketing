#!/usr/bin/env node
/**
 * 선택형 claim 래퍼: 기존 `scripts/devloop.sh claim` 을 정확히 한 번 실행하고 최소 식별자만 출력한다.
 *   사용: node scripts/devloop-claim-summary.mjs '{"task_id":"…","dispatch_id":"…","session":"…"}'
 *   종료 코드: 0 점유 성공 · 1 서버가 거부(점유 안 됨) · 2 인자 오류(호출 안 함) · 3 결과 불명(점유됐을 수 있음)
 * 응답 원문은 이 프로세스 메모리에만 둔다(파일·로그·stderr 에 남기지 않음). 재시도·ID 추정·이전 값 재사용 없음.
 * 작업 지시와 검수 의견은 출력하지 않으므로 점유 뒤 get_task 로 반드시 전부 확인한다.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[A-Z][A-Z_]{2,39}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
// 브리지·DB 가 점유 전에 돌려주는 거부. UPSTREAM_ERROR 는 DB 처리 뒤 응답만 끊긴 것일 수 있어 제외한다.
const REJECTED = new Set(['INVALID_TOKEN', 'AGENT_MISMATCH', 'RATE_LIMITED', 'NOT_CONFIGURED', 'PAYLOAD_TOO_LARGE',
  'INVALID_JSON', 'INVALID_ARGS', 'ACTION_NOT_ALLOWED']);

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
  if (REJECTED.has(res.error)) finish(1, { ok: false, claim: 'rejected', error: res.error });
  // DB 거부는 { error: SQLSTATE, message: 사유 코드 }. 코드 형식이 아닌 문구는 옮기지 않는다.
  if (typeof res.error === 'string' && SQLSTATE.test(res.error) && typeof res.message === 'string') {
    finish(1, { ok: false, claim: 'rejected', error: CODE.test(res.message) ? res.message : 'CLAIM_REJECTED' });
  }
  unknown('UNCONFIRMED_ERROR');
}

const r = res.result;
if (res.ok !== true || !isObject(r) || !isId(r.run_id) || r.dispatch_id !== args.dispatch_id
    || !isObject(r.task) || r.task.task_id !== args.task_id || r.branch !== `claude/devloop-${args.task_id.slice(0, 8)}`) {
  unknown('INVALID_RESPONSE');
}
finish(0, { ok: true, task_id: args.task_id, dispatch_id: args.dispatch_id, run_id: r.run_id, branch: r.branch });
