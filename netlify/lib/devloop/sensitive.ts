/**
 * 비밀키·토큰·개인정보 형식 탐지 — DB private.devloop_sensitive 와 같은 목록·순서 (tests/devloop.test.ts 가 SQL 원문과 대조)
 * 검수용 diff 를 외부(GPT)로 보내기 전, 실행기 결과·메시지를 기록하기 전에 사용한다.
 *
 * 한계: 형식 기반 탐지다. 환자 이름+진료 내용처럼 형식이 없는 개인정보는 잡지 못한다 → 작업 입력·저장소에 환자 데이터 자체를
 * 넣지 않는 운영 경계(AGENTS.md 2절, docs/DEV_AUTOMATION.md 4절)가 1차 방어이고, 이 탐지는 보조 수단이다.
 */
export const SENSITIVE_PATTERNS: ReadonlyArray<{ code: string; re: RegExp }> = [
  { code: 'ANTHROPIC_KEY', re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { code: 'OPENAI_KEY', re: /sk-(proj-)?[A-Za-z0-9_-]{20,}/ },
  { code: 'SUPABASE_SECRET', re: /sb_secret_[A-Za-z0-9_-]{10,}/ },
  { code: 'JWT', re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { code: 'AGENT_TOKEN', re: /w2[ad]_[0-9a-f]{64}/ },
  { code: 'GITHUB_TOKEN', re: /(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/ },
  { code: 'PRIVATE_KEY', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { code: 'DB_URL_PASSWORD', re: /postgres(ql)?:\/\/[^:\s]+:[^@\s]{6,}@/ },
  { code: 'RRN', re: /(^|[^0-9])[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])[- ]?[1-4][0-9]{6}([^0-9]|$)/ },
  { code: 'PHONE', re: /(^|[^0-9])01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}([^0-9]|$)/ },
];

/** 첫 번째로 걸린 유형 코드, 없으면 null */
export function detectSensitive(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const p of SENSITIVE_PATTERNS) if (p.re.test(text)) return p.code;
  return null;
}

/** diff 에서 "추가된 줄"만 검사(삭제되는 비밀은 제거 작업이므로 통과) + 파일 경로 */
export function detectSensitiveInDiff(diff: string): { code: string; file: string | null } | null {
  let file: string | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const code = detectSensitive(line.slice(1));
      if (code) return { code, file };
    }
  }
  return null;
}
