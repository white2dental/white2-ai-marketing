// claim 최소 식별자 로컬 보존·복구(scripts/devloop.sh 전용, 네트워크 없음). 실행 권한은 언제나 서버 fence 가 판단한다.
//   begin: 이전 기록 폐기 후 새 claim 세대 출력 / after <action> <args> <세대> < 응답: 저장·갱신·폐기 / recover <args>: 일치·유효할 때만 출력
// 세션 상태는 잠금(flock) 안에서만 바꾸고, claim 응답은 자기 세대가 최신일 때만 저장한다(늦은 응답이 기록을 되살리지 못함).
// 세션마다 파일 1개(세션 ID 해시 이름). 세션 ID 가 없으면 저장도 복구도 하지 않는다. KEYS 외에는 저장·출력하지 않는다.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = ['task_id', 'dispatch_id', 'run_id', 'branch', 'lock_expires_at'];
const DEAD = ['RUN_LEASE_INVALID', 'RUN_NOT_BOUND_TO_DISPATCH', 'SENSITIVE_PAYLOAD_BLOCKED'];
const uuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const pick = (r) => Object.fromEntries(KEYS.map((k) => [k, r[k]]));
const valid = (r) => uuid(r.task_id) && uuid(r.dispatch_id) && uuid(r.run_id)
  && r.branch === `claude/devloop-${r.task_id.slice(0, 8)}` && Number.isFinite(Date.parse(r.lock_expires_at));
const mine = (st, mode) => st.uid === process.getuid() && (st.mode & 0o777) === mode;
const dir = join(tmpdir(), `w2-devloop-${process.getuid()}`);

/** 상태 폴더를 확인하고 잠근다. 잠금은 이 프로세스가 끝날 때 풀린다. 확인·잠금에 실패하면 예외 */
function lock() {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const repo = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
  if (!st.isDirectory() || !mine(st, 0o700) || realpathSync(dir).startsWith(`${repo}/`)) throw new Error('STATE_DIR_UNSAFE');
  const fd = openSync(dir, 'r');
  if (spawnSync('flock', ['-w', '10', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status !== 0) throw new Error('LOCK_FAILED');
}
/** 삭제하되, 폴더 권한 때문에 안 되면 파일 내용을 비운다 */
function drop(path) {
  try {
    rmSync(path, { force: true });
  } catch (e) {
    const st = lstatSync(path);
    if (!st.isFile() || st.uid !== process.getuid()) throw e;
    chmodSync(path, 0o600);
    truncateSync(path);
  }
}
function save(path, r) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(r), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function read(path) {
  try {
    const st = lstatSync(path);
    return st.isFile() && mine(st, 0o600) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  } catch {
    return null;
  }
}
function load(path) {
  const r = read(path);
  return r && valid(r) ? r : null;
}
function after(path, action, args, gen, res) {
  if (action === 'claim') {
    const r = { ...res.result, task_id: args.task_id };
    if (!uuid(gen) || read(path)?.gen !== gen) return; // 더 늦게 시작한 claim 이 있거나 시작 기록에 실패함
    if (res.ok === true && r.dispatch_id === args.dispatch_id && valid(r)) save(path, { ...pick(r), gen });
    return;
  }
  const r = load(path);
  if (!r || r.run_id !== args.run_id || r.dispatch_id !== args.dispatch_id) return;
  if (res.ok === true ? ['submit', 'fail'].includes(action) : DEAD.includes(res.error)) drop(path);
  else if (res.ok === true && action === 'progress') {
    const next = { ...r, lock_expires_at: res.result?.lock_expires_at };
    if (valid(next)) save(path, next);
  }
}
function recover(path, args) {
  const r = load(path);
  if (!r || r.task_id !== args.task_id || r.dispatch_id !== args.dispatch_id) return { ok: false, error: 'LOCAL_RUN_NOT_FOUND' };
  if (Date.parse(r.lock_expires_at) > Date.now()) {
    save(path, r); // 지금 쓸 수 없는 상태면 폐기도 실패했을 수 있으므로 복구하지 않는다(예외 → 거부)
    return { ok: true, result: pick(r) };
  }
  drop(path);
  return { ok: false, error: 'LOCAL_RUN_EXPIRED' };
}

const [mode, ...rest] = process.argv.slice(2);
const session = process.env.CLAUDE_CODE_REMOTE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || '';
let out = { ok: false, error: 'SESSION_ID_REQUIRED' };
try {
  if (/^[\w-]{16,128}$/.test(session)) {
    const path = join(dir, `${createHash('sha256').update(session).digest('hex')}.json`);
    let res = {};
    if (mode === 'after') try { res = JSON.parse(readFileSync(0, 'utf8')) ?? {}; } catch { /* 파싱 실패 = 실패 응답 */ }
    try {
      lock();
    } finally {
      if (mode === 'begin') drop(path); // 잠금에 실패해도 이전 기록은 폐기한다
    }
    if (mode === 'recover') out = recover(path, JSON.parse(rest[0]));
    else if (mode === 'after') after(path, rest[0], JSON.parse(rest[1]), rest[2], res);
    else {
      const gen = randomUUID();
      save(path, { gen });
      console.log(gen);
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
