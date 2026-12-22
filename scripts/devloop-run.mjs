// claim 최소 식별자 로컬 보존·복구(scripts/devloop.sh 전용, 네트워크 없음). 실행 권한은 언제나 서버 fence 가 판단한다.
//   drop: 이 세션 기록 폐기 / after <action> <args> < 응답: 저장·갱신·폐기 / recover <args>: 일치·유효할 때만 출력
// 세션마다 파일 1개(세션 ID 해시 이름). 세션 ID 가 없으면 저장도 복구도 하지 않는다. KEYS 외에는 저장·출력하지 않는다.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = ['task_id', 'dispatch_id', 'run_id', 'branch', 'lock_expires_at'];
const DEAD = ['RUN_LEASE_INVALID', 'RUN_NOT_BOUND_TO_DISPATCH', 'SENSITIVE_PAYLOAD_BLOCKED'];
const uuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const pick = (r) => Object.fromEntries(KEYS.map((k) => [k, r[k]]));
const valid = (r) => uuid(r.task_id) && uuid(r.dispatch_id) && uuid(r.run_id)
  && r.branch === `claude/devloop-${r.task_id.slice(0, 8)}` && Number.isFinite(Date.parse(r.lock_expires_at));
const isPrivate = (st) => st.uid === process.getuid() && (st.mode & 0o077) === 0;

function statePath(session) {
  const dir = join(tmpdir(), `w2-devloop-${process.getuid()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const repo = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
  if (!st.isDirectory() || !isPrivate(st) || realpathSync(dir).startsWith(`${repo}/`)) throw new Error('STATE_DIR_UNSAFE');
  return join(dir, `${createHash('sha256').update(session).digest('hex')}.json`);
}
function save(path, r) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(pick(r)), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function load(path) {
  try {
    const st = lstatSync(path);
    const r = JSON.parse(readFileSync(path, 'utf8'));
    return st.isFile() && isPrivate(st) && valid(r) ? r : null;
  } catch {
    return null;
  }
}
function after(path, action, args, res) {
  if (action === 'claim') {
    const r = { ...res.result, task_id: args.task_id };
    if (res.ok === true && r.dispatch_id === args.dispatch_id && valid(r)) save(path, r);
    else rmSync(path, { force: true });
    return;
  }
  const r = load(path);
  if (!r || r.run_id !== args.run_id || r.dispatch_id !== args.dispatch_id) return;
  if (res.ok === true ? ['submit', 'fail'].includes(action) : DEAD.includes(res.error)) rmSync(path, { force: true });
  else if (res.ok === true && action === 'progress') {
    const next = { ...r, lock_expires_at: res.result?.lock_expires_at };
    if (valid(next)) save(path, next);
  }
}
function recover(path, args) {
  const r = load(path);
  if (!r || r.task_id !== args.task_id || r.dispatch_id !== args.dispatch_id) return { ok: false, error: 'LOCAL_RUN_NOT_FOUND' };
  if (Date.parse(r.lock_expires_at) > Date.now()) return { ok: true, result: pick(r) };
  rmSync(path, { force: true });
  return { ok: false, error: 'LOCAL_RUN_EXPIRED' };
}

const [mode, ...rest] = process.argv.slice(2);
const session = process.env.CLAUDE_CODE_REMOTE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || '';
let out = { ok: false, error: 'SESSION_ID_REQUIRED' };
try {
  if (/^[\w-]{16,128}$/.test(session)) {
    const path = statePath(session);
    if (mode === 'recover') out = recover(path, JSON.parse(rest[0]));
    else if (mode === 'drop') rmSync(path, { force: true });
    else {
      let res = {};
      try { res = JSON.parse(readFileSync(0, 'utf8')) ?? {}; } catch { /* 파싱 실패 = 실패 응답 */ }
      after(path, rest[0], JSON.parse(rest[1]), res);
    }
  }
} catch {
  // 원문이 섞일 수 있으므로 예외 내용은 출력하지 않는다
  out = { ok: false, error: 'LOCAL_STATE_ERROR' };
  if (mode !== 'recover') console.error('devloop: 로컬 식별자 갱신 실패(서버 응답은 그대로 유효)');
}
if (mode === 'recover') {
  console.log(JSON.stringify(out));
  process.exitCode = out.ok ? 0 : 1;
}
