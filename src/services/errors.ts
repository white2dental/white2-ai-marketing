/** Supabase/PostgREST 오류를 관리자에게 보여줄 한국어 메시지로 변환 */
export type DataErrorKind = 'schema_missing' | 'forbidden' | 'conflict' | 'invalid' | 'network' | 'unknown';

export class DataError extends Error {
  readonly kind: DataErrorKind;
  constructor(kind: DataErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

interface PgLikeError {
  code?: string;
  message?: string;
}

export function toDataError(err: unknown): DataError {
  const e = (err ?? {}) as PgLikeError;
  const code = e.code ?? '';
  const msg = e.message ?? String(err);
  // PGRST202: 함수 없음, 42P01: 테이블 없음, PGRST205: 스키마 캐시에 테이블 없음, 42883: 함수 없음
  if (['PGRST202', 'PGRST205', '42P01', '42883'].includes(code)) {
    return new DataError('schema_missing', '데이터베이스 마이그레이션이 적용되지 않았습니다. docs/SETUP.md 를 참고해 마이그레이션을 실행하십시오.');
  }
  if (code === '42501' || code === 'PGRST301' || code === '401' || code === '403') {
    return new DataError('forbidden', '이 작업을 수행할 권한이 없습니다.');
  }
  if (code === '40001') {
    return new DataError('conflict', '다른 관리자가 먼저 변경했습니다. 새로고침 후 다시 시도하십시오.');
  }
  if (code === '55P03') {
    return new DataError('conflict', '다른 에이전트가 이미 실행 중입니다 (중복 실행 차단).');
  }
  if (code === '55000') {
    return new DataError('invalid', `현재 상태에서는 할 수 없는 작업입니다: ${msg}`);
  }
  if (code === 'P0002') {
    return new DataError('invalid', `대상을 찾을 수 없습니다: ${msg}`);
  }
  if (code === '22023' || code === '22004') {
    return new DataError('invalid', `입력값 오류: ${msg}`);
  }
  if (/fetch|network|Failed to fetch/i.test(msg)) {
    return new DataError('network', 'Supabase 서버에 연결할 수 없습니다. 네트워크 또는 URL 설정을 확인하십시오.');
  }
  return new DataError('unknown', msg);
}
