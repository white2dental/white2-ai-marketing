import type { BadgeTone } from '../../components/ui/badgeTone';
import { TEXT_FIELDS, type LayoutDoc, type Stage, type StudioAsset, type TextField } from '../../lib/studio/types';

export function stageTone(s: Stage): BadgeTone {
  if (s === 'approved') return 'good';
  if (s === 'rejected') return 'critical';
  if (s === 'cancelled') return 'offline';
  if (s === 'withdrawn') return 'serious';
  if (s === 'review') return 'info';
  if (s === 'revision') return 'warning';
  return 'neutral';
}

export const FIELD_LABELS: Record<TextField, string> = {
  eyebrow: '머리 문구',
  headline: '제목',
  body: '본문',
  price: '가격',
  conditions: '조건',
  cta: '행동 유도(문의·예약)',
  footnote: '각주(부작용·유의 사항 등)',
};

export interface FieldDiff {
  page: number;
  field: string;
  before: string;
  after: string;
}

/** 두 버전의 텍스트·구성 차이(버전 비교) */
export function diffDocs(a: LayoutDoc, b: LayoutDoc): FieldDiff[] {
  const out: FieldDiff[] = [];
  const n = Math.max(a.pages.length, b.pages.length);
  if (a.format.width !== b.format.width || a.format.height !== b.format.height) {
    out.push({ page: 0, field: '규격', before: `${a.format.width}×${a.format.height}`, after: `${b.format.width}×${b.format.height}` });
  }
  for (let i = 0; i < n; i++) {
    const pa = a.pages[i];
    const pb = b.pages[i];
    if (!pa || !pb) {
      out.push({ page: i + 1, field: '페이지', before: pa ? '있음' : '없음', after: pb ? '있음' : '없음' });
      continue;
    }
    if (pa.template !== pb.template) out.push({ page: i + 1, field: '템플릿', before: pa.template, after: pb.template });
    for (const f of TEXT_FIELDS) {
      const x = pa.texts[f] ?? '';
      const y = pb.texts[f] ?? '';
      if (x !== y) out.push({ page: i + 1, field: FIELD_LABELS[f], before: x, after: y });
    }
    const ia = (pa.items ?? []).join(' / ');
    const ib = (pb.items ?? []).join(' / ');
    if (ia !== ib) out.push({ page: i + 1, field: '항목', before: ia, after: ib });
    if ((pa.background?.asset_id ?? null) !== (pb.background?.asset_id ?? null) || (pa.background?.color ?? '') !== (pb.background?.color ?? '')) {
      out.push({ page: i + 1, field: '배경', before: pa.background?.asset_id ?? pa.background?.color ?? '-', after: pb.background?.asset_id ?? pb.background?.color ?? '-' });
    }
    if ((pa.photo?.asset_id ?? null) !== (pb.photo?.asset_id ?? null)) {
      out.push({ page: i + 1, field: '사진', before: pa.photo?.asset_id ?? '-', after: pb.photo?.asset_id ?? '-' });
    }
  }
  return out;
}

/** 검수 항목 라벨 */
export const CRITERIA_LABELS: Record<string, string> = {
  korean_text: '한글 텍스트 정확도',
  typography_layout: '가독성·타이포그래피·레이아웃',
  brand_consistency: '브랜드 일관성',
  format_spec: '규격',
  anatomy_photo: '사진·치과 해부학 정확성',
  medical_ad_compliance: '의료광고 준수',
  channel_fit: '채널 적합성',
  price_terms_match: '가격·조건 원문 일치',
  final_visual: '최종 시각 검수',
};

const ROLE_LABEL: Record<string, string> = {
  logo: '로고', doctor_photo: '의료진 사진', clinical_photo: '임상 사진', facility_photo: '시설 사진', reference: '레퍼런스',
  final_artwork: '최종 artwork', ai_background: 'AI 배경', other: '기타',
};

export function assetLabel(a: StudioAsset): string {
  return `${a.is_mock ? '[모의] ' : ''}${ROLE_LABEL[a.asset_role ?? 'other'] ?? a.asset_role}${a.original_name ? ` · ${a.original_name}` : ''}${a.locked ? ' (잠금)' : ''}`;
}
