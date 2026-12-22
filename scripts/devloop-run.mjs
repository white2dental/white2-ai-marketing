// claim 식별자 로컬 보존·복구 (scripts/devloop.sh 전용, 네트워크 호출 없음)
//   after <action> '<args>' < 응답   성공한 claim 저장 / progress 임대 갱신 / 종료·무효 시 삭제
//   recover '<args>'                 task_id·dispatch_id·세션이 일치하고 임대가 유효할 때만 출력
// 저장: 아래 KEYS 필드만. 토큰·응답 전체·작업 지시는 저장하지도 출력하지도 않는다.
// 편의 기능일 뿐이며 실행 권한은 언제나 서버 fence 가 판단한다.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = ['task_id', 'dispatch_id', 'run_id', 'branch', 'lock_expires_at'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEAD = new Set(['RUN_LEASE_INVALID', 'RUN_NOT_BOUND_TO_DISPATCH', 'SENSITIVE_PAYLOAD_BLOCKED']);
const uuid = (v) => typeof v === 'string' && UUID.test(v);
const session = createHash('sha256')
  .update(process.env.CLAUDE_CODE_REMOTE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || 'local').digest('hex').slice(0, 16);

function stateDir() {
  const uid = process.getuid();
  const dir = process.env.DEVLOOP_STATE_DIR || join(tmpdir(), `w2-devloop-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) throw new Error('STATE_DIR_UNSAFE');
  const rel = relative(realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..')), realpathSync(dir));
  if (!isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..') throw new Error('STATE_DIR_IN_REPO');
  return dir;
}

function valid(r) {
  return uuid(r.task_id) && uuid(r.dispatch_id) && uuid(r.run_id) && typeof r.branch === 'string'
    && r.branch === `claude/devloop-${r.task_id.slice(0, 8)}`
    && typeof r.lock_expires_at === 'string' && Number.isFinite(Date.parse(r.lock_expires_at));
}

function save(path, record) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const body = { ...Object.fromEntries(KEYS.map((k) => [k, record[k]])), session };
    writeFileSync(tmp, JSON.stringify(body), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 현재 task·dispatch·세션과 모두 일치하는 기록만 돌려준다 */
function load(path, args) {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) return null;
    const r = JSON.parse(readFileSync(path, 'utf8'));
    return valid(r) && r.session === session && r.dispatch_id === args.dispatch_id
      && (args.task_id === undefined || r.task_id === args.task_id) ? r : null;
  } catch {
    return null;
  }
}

function after(action, args, res) {
  if (!uuid(args.dispatch_id)) return;
  const path = join(stateDir(), `${args.dispatch_id}.json`);
  if (action === 'claim') {
    if (res.ok !== true) return;
    const r = res.result ?? {};
    const record = { ...r, task_id: args.task_id, dispatch_id: args.dispatch_id };
    if (r.dispatch_id !== args.dispatch_id || !valid(record)) throw new Error('CLAIM_RESPONSE_INVALID');
    save(path, record);
    return;
  }
  const record = load(path, args);
  if (!record || record.run_id !== args.run_id) return;
  if (res.ok === true ? action === 'submit' || action === 'fail' : DEAD.has(res.error)) rmSync(path, { force: true });
  else if (res.ok === true && action === 'progress') {
    const next = { ...record, lock_expires_at: res.result?.lock_expires_at };
    if (valid(next)) save(path, next);
  }
}

function recover(args) {
  if (!uuid(args.task_id) || !uuid(args.dispatch_id)) return { ok: false, error: 'INVALID_ARGS' };
  const path = join(stateDir(), `${args.dispatch_id}.json`);
  const record = load(path, args);
  if (!record) return { ok: false, error: 'LOCAL_RUN_NOT_FOUND' };
  if (Date.parse(record.lock_expires_at) <= Date.now()) {
    rmSync(path, { force: true });
    return { ok: false, error: 'LOCAL_RUN_EXPIRED' };
  }
  return { ok: true, result: Object.fromEntries(KEYS.map((k) => [k, record[k]])) };
}

const [mode, ...rest] = process.argv.slice(2);
try {
  if (mode === 'recover') {
    const out = recover(JSON.parse(rest[0]));
    console.log(JSON.stringify(out));
    process.exitCode = out.ok ? 0 : 1;
  } else {
    after(rest[0], JSON.parse(rest[1]), JSON.parse(readFileSync(0, 'utf8')));
  }
} catch {
  // 원문이 섞일 수 있으므로 예외 내용은 출력하지 않는다
  if (mode === 'recover') console.log('{"ok":false,"error":"LOCAL_STATE_ERROR"}');
  else console.error('devloop: 로컬 실행 식별자를 갱신하지 못했습니다(서버 응답은 그대로 유효).');
  process.exitCode = 1;
}
