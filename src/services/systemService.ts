import { requireSupabase } from '../lib/supabase';

export interface ServerStatus {
  ok: boolean;
  checked_at: string;
  /** 값이 아니라 "설정 여부"만 반환됨 */
  server_env: Record<string, boolean>;
  /** Phase 2-B: 플랫폼·에이전트 단위 연결 여부 (환경변수 이름은 화면 번들에 넣지 않음) */
  connections?: ServerConnections;
}

export interface ServerConnections {
  providers: Record<string, boolean>;
  worker_tokens: Record<string, boolean>;
  service_role: boolean;
  /** 정기 실행 트리거 서명 비밀 설정 여부 (구버전 서버 함수는 없음) */
  scheduler_secret?: boolean;
  /** 개발 협업 자동화 실행기·GitHub 읽기 연결 여부 (구버전 서버 함수는 없음) */
  devloop?: { routine: boolean; github: boolean };
}

/**
 * Netlify Function(/api/system-status) 호출. 로그인 토큰을 전달하며,
 * 함수는 토큰과 관리자 여부를 확인한 뒤 서버 환경변수 "설정 여부"만 반환합니다.
 */
export async function fetchServerStatus(): Promise<ServerStatus> {
  const { data } = await requireSupabase().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch('/api/system-status', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) throw new Error('서버 함수가 배포되지 않았습니다(로컬 vite 개발 서버에서는 netlify dev 필요).');
  if (!res.ok) throw new Error(`서버 상태 확인 실패 (HTTP ${res.status})`);
  return (await res.json()) as ServerStatus;
}
