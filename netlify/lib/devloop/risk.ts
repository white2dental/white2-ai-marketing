/**
 * 변경 위험 등급·영역 판정 (서버가 GitHub 에서 직접 받은 diff 만 사용. 실행기·GPT 의 주장은 쓰지 않는다)
 *
 * low: 아래 허용 경로만 바꾸고, 네트워크·저장소·권한·승인 관련 코드가 추가·삭제된 줄에 없을 때만.
 * 하나라도 확인되지 않으면 standard(기존 기준 그대로). DB·서버 함수·인증·설정·CI·의존성은 항상 standard.
 */
export type RiskTier = 'low' | 'standard';
export interface ChangeRisk {
  tier: RiskTier;
  /** internal: 개발 자동화·협업 장치만 바꾼 변경 / product: 그 밖(마케팅 기능 포함) */
  area: 'internal' | 'product';
  reason: string;
  files: number;
  /** 사람이 봐야 하는 사유. null 이면 두 AI 승인 대상(auto_approve_scope=reviewed). 저위험이면 항상 null */
  human: string | null;
}

const LOW_SOURCE = [
  /^src\/modules\/(?:overview|studio|placeholder)\/[A-Za-z0-9_-]+\.tsx?$/,
  /^src\/components\/(?:ui|charts|layout)\/[A-Za-z0-9_-]+\.tsx?$/,
  /^src\/styles\/[A-Za-z0-9_-]+\.css$/,
];
const LOW_DOC = /^docs\/(?:HANDOFF|ROADMAP|CONTENT_STUDIO)\.md$/;
const LOW_TEST = /^tests\/(?!devloop|worker|collab)[A-Za-z0-9_.-]+\.test\.tsx?$/;
/** 추가·삭제된 소스 줄에 있으면 low 가 아니다 */
const GUARDED = new RegExp([
  'fetch', 'XMLHttpRequest', 'WebSocket', 'sendBeacon', 'eval', 'new Function', 'import\\s*\\(', 'import\\.meta', 'process\\.env',
  'innerHTML', 'document\\.(?:cookie|write)', 'localStorage', 'sessionStorage', 'indexedDB', 'supabase', 'rpc', '(?:https?:)?//[a-z0-9]', 'url\\(',
  'services/', 'auth', 'token', 'session', 'role(?!=")', 'permission', 'canEdit', 'isOwner', 'isAdmin', 'approv', 'publish', 'revok', '승인', '권한', '발행',
].join('|'), 'i');
/** 두 AI 가 스스로 바꾸면 안 되는 것: 승인·검수 장치, 로그인·권한, CI, 배포 설정, 의존성, 예산, 규칙 문서 */
const HUMAN_PATH = new RegExp([
  '^netlify/(?:lib|functions)/(?:devloop|worker|collab|agent)', '^netlify\\.toml$', '^\\.', '^scripts/', '^src/auth/', '^src/lib/env', '^src/modules/settings/',
  '^(?:package(?:-lock)?\\.json|[^/]*\\.config\\.[a-z]+|tsconfig[^/]*|AGENTS\\.md|CLAUDE\\.md)$', '^docs/(?:devloop/|SECURITY|DEV_AUTOMATION)',
].join('|'));
/** 마이그레이션(추가 줄): 승인·권한·예산을 다루거나 기존 데이터를 지우면 사람 확인 */
const HUMAN_SQL = /devloop|approval|agent_|collab_|auto_|budget|cost_guard|price_book|admin_|admin_profiles|system_settings|auth\.|disable\s+row|\b(?:drop|truncate|delete\s+from)\b|to\s+(?:anon|public)\b/i;
const INTERNAL = /^(?:netlify\/(?:lib|functions)\/devloop|scripts\/|\.github\/|docs\/(?:devloop\/|DEV_AUTOMATION|COLLABORATION|AUTOMATION)|src\/modules\/collaboration\/|supabase\/(?:migrations|tests)\/[^/]*(?:devloop|dev_|devintent|collab)|tests\/(?:devloop|worker|collab)|AGENTS\.md$|CLAUDE\.md$)/;
export const LOW_MAX_CHANGED_LINES = 500;

export function classifyChange(diff: string): ChangeRisk {
  const paths: string[] = [];
  let path: string | null = null;
  let inHunk = false;
  let changed = 0;
  let reason: string | null = null;
  let human: string | null = null;
  const no = (r: string) => { reason ??= r; };

  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
      path = m?.[2] ?? null;
      inHunk = false;
      if (!m || m[1] !== m[2]) {
        no('RENAME_OR_UNREADABLE_PATH');
        human ??= 'UNREADABLE_CHANGE';
      }
      if (path && (HUMAN_PATH.test(path) || path.includes('..'))) human ??= 'GUARDED_PATH';
      if (path) paths.push(path);
      if (path && !LOW_DOC.test(path) && !LOW_TEST.test(path) && !LOW_SOURCE.some((r) => r.test(path!))) no('PATH_NOT_LOW');
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      // 파일 추가·일반 수정 머리말만 허용(삭제·모드 변경·심볼릭 링크·바이너리는 standard)
      if (line && !/^(?:index [0-9a-f]+\.\.[0-9a-f]+(?: 100644)?|new file mode 100644|--- .+|\+\+\+ .+)$/.test(line)) {
        no('UNSUPPORTED_CHANGE');
        // 파일 삭제는 두 AI 판단에 맡기되 기존 마이그레이션 삭제·권한 변경·링크·바이너리는 사람 확인
        if (!/^deleted file mode 100644$/.test(line) || path?.startsWith('supabase/')) human ??= 'UNREADABLE_CHANGE';
      }
      if (path?.startsWith('supabase/migrations/') && /^index (?!0+\.\.)/.test(line)) human ??= 'MIGRATION_EDITED';
      continue;
    }
    if (line[0] !== '+' && line[0] !== '-') {
      if (line && line[0] !== ' ' && line[0] !== '\\') {
        no('UNSUPPORTED_CHANGE');
        human ??= 'UNREADABLE_CHANGE';
      }
      continue;
    }
    changed += 1;
    if (path?.startsWith('supabase/migrations/') && HUMAN_SQL.test(line)) human ??= 'GUARDED_SQL';
    if (!path || LOW_DOC.test(path)) continue;
    if (LOW_TEST.test(path)) {
      if (line[0] === '-') no('TEST_REMOVED_OR_CHANGED');
    } else if (GUARDED.test(line.slice(1))) no('GUARDED_CODE');
  }
  if (paths.length === 0) {
    no('NO_FILES');
    human ??= 'UNREADABLE_CHANGE';
  }
  if (changed > LOW_MAX_CHANGED_LINES) no('TOO_MANY_LINES');
  const significant = paths.filter((p) => p !== 'docs/HANDOFF.md');
  return {
    tier: reason ? 'standard' : 'low',
    area: significant.length > 0 && significant.every((p) => INTERNAL.test(p)) ? 'internal' : 'product',
    reason: reason ?? 'LOW_PATHS_ONLY',
    files: paths.length,
    human,
  };
}

/**
 * 검수 입력 토큰 상한 추정. 공용 estimateInputTokens(문자 × 2)는 코드 diff 를 실제의 약 5.5배로 잡아
 * (실측 140건 중앙값) 정상 크기 변경이 INPUT_TOO_LARGE 로 보류됐다. 여전히 실제보다 크게 잡는다. 정산은 실제 사용량 기준.
 */
export function estimateReviewTokens(...parts: string[]): number {
  let ascii = 0;
  let other = 0;
  for (const p of parts) for (let i = 0; i < p.length; i += 1) if (p.charCodeAt(i) < 128) ascii += 1; else other += 1;
  return Math.ceil(ascii * 0.6 + other * 1.5) + 500;
}
