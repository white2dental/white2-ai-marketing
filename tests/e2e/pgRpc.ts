/**
 * 로컬 PostgreSQL 용 RPC 어댑터 (E2E 전용). psql 로 service_role 권한을 흉내 내어 svc_* 를 호출한다.
 * 운영 Supabase 에는 연결하지 않는다.
 */
import { execFile, execFileSync } from 'node:child_process';
import type { Rpc } from '../../netlify/lib/worker/engine';

const DB = process.env.W2_E2E_DB ?? '';
const AS_POSTGRES = process.env.W2_E2E_SU === '1';

function lit(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s.includes('$w2$')) throw new Error('unsafe literal');
  return `$w2$${s}$w2$`;
}

function psqlArgs(): [string, string[]] {
  const cmd = `psql -X -q -tA -v ON_ERROR_STOP=1 -d ${DB}`;
  return AS_POSTGRES ? ['su', ['postgres', '-c', cmd]] : ['sh', ['-c', cmd]];
}

export function sql(text: string): string {
  const [bin, args] = psqlArgs();
  return execFileSync(bin, args, { input: text, encoding: 'utf8' }).trim();
}

export function sqlAsync(text: string): Promise<string> {
  const [bin, args] = psqlArgs();
  return new Promise((resolve, reject) => {
    const p = execFile(bin, args, { encoding: 'utf8' }, (err, out) => (err ? reject(err) : resolve(out.trim())));
    p.stdin!.end(text);
  });
}

export function callSql(fn: string, args: Record<string, unknown>): string {
  const named = Object.entries(args).map(([k, v]) => `${k} => ${lit(v)}`).join(', ');
  return `set role service_role; select coalesce(to_jsonb(public.${fn}(${named}))::text, 'null');`;
}

export const pgRpc: Rpc = {
  async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return JSON.parse(await sqlAsync(callSql(fn, args))) as T;
  },
};

export const e2eEnabled = DB.length > 0;
