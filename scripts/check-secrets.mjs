#!/usr/bin/env node
/**
 * 민감 정보 노출 검사
 *  1) git 추적 파일에서 비밀키 패턴 탐지
 *  2) 빌드 산출물(dist)에 서버 전용 키 이름/비밀키 패턴이 포함되지 않았는지 확인
 * 실패 시 exit 1
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const PATTERNS = [
  { name: 'OpenAI API key', re: /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'Anthropic API key', re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'Supabase secret key', re: /sb_secret_[A-Za-z0-9_-]{10,}/ },
  { name: 'JWT (service_role 가능성)', re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'Agent token (w2a_/w2d_)', re: /w2[ad]_[0-9a-f]{64}/ },
  { name: 'GitHub token', re: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/ },
  { name: 'Private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'Postgres URL with password', re: /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]{6,}@/ },
];

const SERVER_ONLY_NAMES = ['SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AGENT_TOKEN_GPT_MAIN', 'AGENT_TOKEN_CLAUDE_MAIN', 'AGENT_TOKEN_GEMINI_MAIN',
  'DEVLOOP_ROUTINE_TOKEN', 'DEVLOOP_GITHUB_TOKEN', 'RUNWAYML_API_SECRET',
  'TIKTOK_SANDBOX_CLIENT_SECRET', 'TIKTOK_TOKEN_ENC_KEY'];

let failed = false;
const report = (msg) => {
  failed = true;
  console.error(`✗ ${msg}`);
};

// 1) tracked + staged files
let files = [];
try {
  files = execSync('git ls-files -co --exclude-standard', { encoding: 'utf8' }).split('\n').filter(Boolean);
} catch {
  console.error('git 저장소가 아닙니다. 파일 검사를 건너뜁니다.');
}
for (const f of files) {
  if (f.startsWith('node_modules/') || f === 'package-lock.json' || f === 'scripts/check-secrets.mjs') continue;
  if (/(^|\/)\.env($|\.)/.test(f) && !f.endsWith('.env.example')) report(`환경변수 파일이 추적 대상입니다: ${f}`);
  let text;
  try {
    if (statSync(f).size > 2_000_000) continue;
    text = readFileSync(f, 'utf8');
  } catch {
    continue;
  }
  for (const p of PATTERNS) if (p.re.test(text)) report(`${p.name} 패턴 발견: ${f}`);
}

// 2) dist bundle
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
if (existsSync('dist')) {
  for (const f of walk('dist')) {
    if (!/\.(js|html|css|map|json)$/.test(f)) continue;
    const text = readFileSync(f, 'utf8');
    for (const n of SERVER_ONLY_NAMES) if (text.includes(n)) report(`빌드 산출물에 서버 전용 변수명 포함: ${n} (${f})`);
    for (const p of PATTERNS) {
      if (p.name.startsWith('JWT')) continue; // 공개 anon 키도 JWT이므로 아래에서 role 로 판별
      if (p.re.test(text)) report(`빌드 산출물에 ${p.name} 패턴: ${f}`);
    }
    for (const m of text.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g)) {
      try {
        const payload = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
        if (payload.role === 'service_role') report(`빌드 산출물에 service_role JWT 포함: ${f}`);
      } catch {
        /* not a JWT */
      }
    }
  }
} else {
  console.log('dist 없음 — 번들 검사는 npm run build 후 실행됩니다.');
}

if (failed) {
  console.error('\n민감 정보 검사 실패');
  process.exit(1);
}
console.log(`✓ 민감 정보 검사 통과 (파일 ${files.length}개${existsSync('dist') ? ' + dist 번들' : ''})`);
