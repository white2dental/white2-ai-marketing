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
};

export function gateReasonLabel(r: string): string {
  if (r.startsWith('STAGE_NOT_REVIEW')) return '검수 단계가 아님';
  if (r.startsWith('REVIEWS_REQUIRED')) return `작성자 외 합격 검수 2건 필요 (현재 ${r.split(':')[1] ?? ''})`;
  return GATE_LABELS[r] ?? r;
}
