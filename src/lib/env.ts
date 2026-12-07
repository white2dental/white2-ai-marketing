/**
 * 브라우저 공개 환경변수 검증.
 *
 * 브라우저 번들에는 Supabase "공개(publishable/anon)" 키만 허용합니다.
 * service_role / secret 키가 실수로 VITE_ 변수에 들어오면 앱 전체를 차단합니다.
 */
export interface PublicEnv {
  supabaseUrl: string;
  supabaseAnonKey: string;
}

export type EnvCheck =
  | { ok: true; env: PublicEnv }
  | { ok: false; problems: string[]; fatal: boolean };

function decodeJwtRole(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(atob(padded)) as { role?: unknown };
    return typeof json.role === 'string' ? json.role : null;
  } catch {
    return null;
  }
}

export function validatePublicEnv(raw: Record<string, string | undefined>): EnvCheck {
  const url = (raw.VITE_SUPABASE_URL ?? '').trim();
  const key = (raw.VITE_SUPABASE_ANON_KEY ?? '').trim();
  const problems: string[] = [];
  let fatal = false;

  if (!url) {
    problems.push('VITE_SUPABASE_URL 이 설정되지 않았습니다.');
  } else {
    try {
      const u = new URL(url);
      const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      if (u.protocol !== 'https:' && !isLocal) {
        problems.push('VITE_SUPABASE_URL 은 https 주소여야 합니다.');
      }
    } catch {
      problems.push('VITE_SUPABASE_URL 형식이 올바르지 않습니다.');
    }
  }

  if (!key) {
    problems.push('VITE_SUPABASE_ANON_KEY 가 설정되지 않았습니다.');
  } else if (key.startsWith('sb_secret_') || decodeJwtRole(key) === 'service_role') {
    // 비밀 키가 브라우저에 노출될 수 있는 심각한 설정 오류
    problems.push(
      'VITE_SUPABASE_ANON_KEY 에 서버 전용(service_role / secret) 키가 들어 있습니다. 즉시 키를 교체(rotate)하고 공개용 키로 바꾸십시오.',
    );
    fatal = true;
  }

  if (problems.length > 0) return { ok: false, problems, fatal };
  return { ok: true, env: { supabaseUrl: url, supabaseAnonKey: key } };
}

export const envCheck: EnvCheck = validatePublicEnv(import.meta.env as Record<string, string | undefined>);
