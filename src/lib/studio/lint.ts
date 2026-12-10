import { ratioOk, sameFormat } from './formats';
import type { LayoutDoc, LintIssue, LintResult, StudioAsset, StudioBrief } from './types';

/**
 * 화면 미리보기용 즉시 검사. 최종 판정은 서버(private.studio_lint)이며 승인 시 다시 검사한다.
 * 금지 표현 목록은 마이그레이션의 private.studio_blocked_phrases() 와 같아야 한다(tests/studio-lint.test.ts 가 비교).
 * 의료법 제56조·의료광고 심의 기준을 참고한 보수적 목록이며 법률 자문을 대체하지 않는다.
 */
export const STUDIO_BLOCKED_PHRASES = [
  '완치',
  '100%',
  '부작용 없',
  '부작용이 없',
  '무통',
  '통증 없',
  '통증이 없',
  '보장',
  '최고',
  '최상',
  '유일',
  '국내 최초',
  '세계 최초',
  '1위',
  '반드시 낫',
  '영구적',
  '평생 보증',
  '전후 비교',
  '비포 애프터',
] as const;

/** 서버 private.studio_text_of 와 같은 방식: 모든 페이지 texts 값을 줄바꿈으로 연결 */
export function textOf(doc: LayoutDoc): string {
  return doc.pages.flatMap((p) => Object.values(p.texts ?? {}).filter((v): v is string => typeof v === 'string')).join('\n');
}

export function referencedAssetIds(doc: LayoutDoc): string[] {
  const ids = new Set<string>();
  for (const p of doc.pages) {
    if (p.background?.asset_id) ids.add(p.background.asset_id);
    if (p.photo?.asset_id) ids.add(p.photo.asset_id);
  }
  if (doc.brand.logo_asset_id) ids.add(doc.brand.logo_asset_id);
  return [...ids];
}

export function lintDoc(doc: LayoutDoc, brief: Pick<StudioBrief, 'formats' | 'deliverable' | 'page_count' | 'required_copy' | 'price_terms' | 'prohibitions'>, assets: StudioAsset[]): LintResult {
  const issues: LintIssue[] = [];
  const text = textOf(doc);
  if (doc.schema !== 'w2.layout.v1') issues.push({ code: 'BAD_SCHEMA', severity: 'block' });
  if (!brief.formats.some((f) => sameFormat(f, doc.format)) || !ratioOk(doc.format)) {
    issues.push({ code: 'FORMAT_MISMATCH', severity: 'block', detail: doc.format });
  }
  const n = doc.pages.length;
  if (n < 1 || n > 20 || (brief.deliverable === 'ad_image' && n !== 1) || (brief.deliverable === 'card_news' && n !== brief.page_count)) {
    issues.push({ code: 'PAGE_COUNT', severity: 'block', detail: { expected: brief.page_count, actual: n } });
  }
  for (const phrase of brief.required_copy) {
    if (!text.includes(phrase)) issues.push({ code: 'REQUIRED_COPY_MISSING', severity: 'block', detail: phrase });
  }
  for (const phrase of brief.price_terms) {
    if (!text.includes(phrase)) issues.push({ code: 'PRICE_TERM_MISMATCH', severity: 'block', detail: phrase });
  }
  const lower = text.toLowerCase();
  for (const phrase of [...STUDIO_BLOCKED_PHRASES, ...brief.prohibitions]) {
    const p = phrase.trim();
    if (p && lower.includes(p.toLowerCase())) issues.push({ code: 'BLOCKED_PHRASE', severity: 'block', detail: p });
  }
  for (const p of doc.pages) {
    const h = p.texts.headline ?? '';
    if ([...h].length > 40) issues.push({ code: 'HEADLINE_TOO_LONG', severity: 'warn', detail: [...h].slice(0, 20).join('') });
    if ([...(p.texts.body ?? '')].length > 160) issues.push({ code: 'BODY_TOO_LONG', severity: 'warn' });
  }
  const byId = new Map(assets.map((a) => [a.id, a]));
  let hasMock = false;
  for (const id of referencedAssetIds(doc)) {
    const a = byId.get(id);
    if (!a) {
      issues.push({ code: 'UNKNOWN_ASSET', severity: 'block' });
      continue;
    }
    if (a.is_mock) {
      hasMock = true;
      issues.push({ code: 'MOCK_ASSET', severity: 'block', detail: id });
    }
    if (a.sensitivity !== 'none' && !a.consent_ref) issues.push({ code: 'SENSITIVE_NO_CONSENT', severity: 'block', detail: id });
  }
  return { ok: !issues.some((i) => i.severity === 'block'), issues, has_mock: hasMock };
}

export const LINT_LABELS: Record<string, string> = {
  NO_BRIEF: '의뢰서 없음',
  BAD_SCHEMA: '레이아웃 형식 오류',
  FORMAT_MISMATCH: '의뢰서 규격과 다름',
  PAGE_COUNT: '페이지 수가 의뢰서와 다름',
  REQUIRED_COPY_MISSING: '필수 문구 누락(원문 그대로 필요)',
  PRICE_TERM_MISMATCH: '가격·조건 원문 불일치',
  BLOCKED_PHRASE: '금지 표현',
  HEADLINE_TOO_LONG: '제목이 김(40자 초과)',
  BODY_TOO_LONG: '본문이 김(160자 초과)',
  FOREIGN_ASSET: '다른 콘텐츠의 자산',
  MOCK_ASSET: '모의 결과물 포함(승인 불가)',
  SENSITIVE_NO_CONSENT: '민감 자산 동의 근거 없음',
  UNKNOWN_ASSET: '존재하지 않는 자산',
};

export const GATE_LABELS: Record<string, string> = {
  VERSION_NOT_FOUND: '버전 없음',
  NOT_STUDIO_CONTENT: 'Content Studio 콘텐츠가 아님',
  NOT_CURRENT_VERSION: '현재 버전이 아님',
  ALREADY_LOCKED: '이미 승인·잠금됨',
  LINT_BLOCKED: '서버 검사 차단 항목 있음',
  MOCK_OUTPUT: '모의 결과물 포함',
  FAILED_REVIEW_EXISTS: '불합격 검수 있음',
  AGENT_CROSS_REVIEW_REQUIRED: 'AI 교차 검수 합격 필요(작성자 외 에이전트)',
  HUMAN_VISUAL_REVIEW_REQUIRED: '사람 검수자의 실제 화면 시각 검수 합격 필요',
  // 발행 판정(studio_publish_check)
  NO_CURRENT_VERSION: '현재 버전 없음',
  VERSION_NOT_LOCKED: '버전이 잠기지 않음',
  NO_APPROVAL: '승인 기록 없음',
  NO_MANIFEST: '승인 매니페스트 없음',
  MANIFEST_REVOKED: '승인 철회됨',
  MANIFEST_HASH_MISMATCH: '매니페스트 해시 불일치',
  BODY_HASH_MISMATCH: '본문이 승인 당시와 다름',
  CHECK_ERROR: '판정 중 오류(안전을 위해 불가 처리)',
  // 검수 점수 정책
  CRITERIA_INVALID: '9개 항목 점수 필요',
  FATAL_ISSUE: '치명 결함 지적',
};

/** 자산 무결성 코드 */
export const ASSET_INTEGRITY_LABELS: Record<string, string> = {
  ASSET_UNKNOWN: '등록되지 않은 자산',
  ASSET_MOCK: '모의 자산',
  ASSET_NO_FINGERPRINT: '저장소 지문 없음',
  ASSET_MISSING: '저장 파일 없음(삭제됨)',
  ASSET_CHANGED: '저장 파일이 등록 당시와 다름(교체·재생성)',
  ASSET_HASH_MISMATCH: '서버 SHA-256·형식이 신고값과 다름',
  ASSET_NOT_VERIFIED: '서버 SHA-256 검증 전',
  ASSET_CHECK_ERROR: '확인 오류(불가 처리)',
};

const CRITERION_KO: Record<string, string> = {
  korean_text: '한글 텍스트',
  medical_ad_compliance: '의료광고 준수',
  price_terms_match: '가격·조건 원문 일치',
};

export function gateReasonLabel(r: string): string {
  if (r.startsWith('STAGE_NOT_REVIEW')) return '검수 단계가 아님';
  if (r.startsWith('STAGE_NOT_APPROVED')) return '승인 단계가 아님';
  if (r.startsWith('REVIEWS_REQUIRED')) return `작성자 외 합격 검수 2건 필요 (현재 ${r.split(':')[1] ?? ''})`;
  if (r.startsWith('ASSET_INTEGRITY:')) {
    const code = r.split(':')[1] ?? '';
    return `자산 무결성: ${ASSET_INTEGRITY_LABELS[code] ?? code}`;
  }
  if (r.startsWith('TOTAL_BELOW_PASS:')) return `평균 점수 기준 미달(${r.split(':')[1]}점)`;
  if (r.startsWith('CRITICAL_BELOW_MIN:')) return `핵심 항목 최소 점수 미달: ${CRITERION_KO[r.split(':')[1]] ?? r.split(':')[1]}`;
  if (r.startsWith('CRITERION_BELOW_MIN:')) return `항목 최소 점수 미달: ${r.split(':')[1]}`;
  return GATE_LABELS[r] ?? r;
}

/** 기본 검수 정책 — DB private.studio_review_policy 와 같은 기본값(운영 설정 quality.criteria 가 우선, 서버가 최종 판정) */
export const DEFAULT_REVIEW_POLICY = {
  pass_score: 85,
  critical_min: 90,
  criterion_min: 60,
  critical_keys: ['korean_text', 'medical_ad_compliance', 'price_terms_match'],
} as const;

/** 서버 private.studio_review_total 과 같은 계산(소수 1자리 평균) */
export function reviewTotal(scores: Record<string, number>, keys: readonly string[]): number | null {
  let sum = 0;
  for (const k of keys) {
    const v = scores[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) return null;
    sum += v;
  }
  return Math.round((sum / keys.length) * 10) / 10;
}

/** 서버 private.studio_review_shortfalls 와 같은 판정(빈 배열 = 합격 가능) */
export function reviewShortfalls(
  scores: Record<string, number>,
  keys: readonly string[],
  fatalCount: number,
  policy: { pass_score: number; critical_min: number; criterion_min: number; critical_keys: readonly string[] } = DEFAULT_REVIEW_POLICY,
): string[] {
  const total = reviewTotal(scores, keys);
  if (total === null) return ['CRITERIA_INVALID'];
  const out: string[] = [];
  if (total < policy.pass_score) out.push(`TOTAL_BELOW_PASS:${total}`);
  for (const k of keys) {
    if (policy.critical_keys.includes(k)) {
      if (scores[k] < policy.critical_min) out.push(`CRITICAL_BELOW_MIN:${k}`);
    } else if (scores[k] < policy.criterion_min) out.push(`CRITERION_BELOW_MIN:${k}`);
  }
  if (fatalCount > 0) out.push('FATAL_ISSUE');
  return out;
}
