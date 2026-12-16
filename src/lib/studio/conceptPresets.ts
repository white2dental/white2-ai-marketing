/**
 * A/B 콘텐츠 콘셉트 프리셋(관리자 확정 2026-12-16) — 카드뉴스(피드 4:5)·숏폼(9:16) 수동 제작 지시문.
 * 새 스키마·제작 엔진 없이 기존 studio_briefs.concept JSON 의 `preset` 키에만 저장한다(사용자 작성 copy·visual 은 건드리지 않음).
 * 기준 시안은 관리자 개인 Library 링크이며 실물 접근·첨부 연동은 확인하지 않았다(링크만 표시, 썸네일 없음).
 * 유료 생성·자동 게시 없음: 생성된 지시문은 사람이 복사해 외부 도구에 수동으로 사용한다.
 */
export type ConceptId = 'A' | 'B';
export type OutputKind = 'feed' | 'shorts';

export interface ConceptPreset {
  id: ConceptId;
  name: string;
  summary: string;
  rules: string[];
  avoid: string[];
  /** 승인 방향 기준 이미지(개인 Library 링크 — 접근 가능 여부 미확인) */
  referenceUrl: string;
}

export const CONCEPT_PRESETS: Record<ConceptId, ConceptPreset> = {
  A: {
    id: 'A',
    name: 'A 오브젝트형',
    summary: '주제와 관련된 오브젝트 1개를 프리미엄 제품 사진처럼 보여 주는 방식',
    rules: [
      '주제와 직접 관련된 오브젝트 1개만 화면 중심에 둔다',
      '프리미엄 제품 사진처럼 핀 조명·명암 대비·재질감을 살린다',
      '배색·구도는 주제에 맞게 자유롭게 정한다(고정 브랜드색 강제 없음)',
      '여백에 간결한 전문 고딕체 제목과 짧은 설명만 둔다',
    ],
    avoid: ['인물 실사', '불필요한 로고·치과명', '오브젝트 여러 개 나열', '과한 장식 효과'],
    referenceUrl:
      'https://chatgpt.com/library?file_id=libfile_fde3_f-4293766cfe8881918e03bea110ddf508_d2a290191d5881918bcda5bf69fbd3ce&account_id=personal',
  },
  B: {
    id: 'B',
    name: 'B 캐릭터형',
    summary: '밝고 편안한 비실사 입체 캐릭터·배경·소품으로 일상 상황을 보여 주는 방식',
    rules: [
      '밝고 편안한 비실사 입체(3D) 캐릭터·배경·소품을 쓴다',
      '다양한 연령대와 일상 상황을 자연스러운 형태로 표현한다',
      '정돈된 고딕 서체(후보: Pretendard, Noto Sans KR)로 제목→설명→필요 정보 위계를 선명하게 한다',
      '캠페인형(큰 제목+장면) 또는 좌우 분할 정보 전달형(장면|정보) 중 하나로 변주한다',
    ],
    avoid: ['실사 느낌', '과장된 디즈니풍 표현', '유아용 둥근 글꼴', '실제 인물을 닮게 만든 캐릭터'],
    referenceUrl:
      'https://chatgpt.com/library?file_id=libfile_fde3_f-b97c0ae4ab188191b890137b87d198f9_d2a290191d5881918bcda5bf69fbd3ce&account_id=personal',
  },
};

export const OUTPUT_LABELS: Record<OutputKind, string> = { feed: '카드뉴스·피드(4:5)', shorts: '숏폼 영상(9:16)' };

/** 모든 지시문에 들어가는 공통 원칙(의료 광고·개인정보 경계) */
export const COMMON_RULES = [
  '의학적 사실은 근거 기반으로만 쓰고 과장·치료 효과 단정 표현을 쓰지 않는다',
  '환자·실제 의료진의 얼굴·이름 등 개인정보와 실제 사진을 쓰지 않는다',
  '한글 제목·자막은 이미지에 그려 넣지 말고 후편집으로 정확한 서체를 적용한다',
];

export interface DirectiveInput {
  concept: ConceptId;
  output: OutputKind;
  topic: string;
  purpose: string;
  keyMessage?: string;
  audience?: string | null;
  /** 카드 장수(피드). 1이면 단장 */
  pageCount: number;
  /** 숏폼 길이(초). 주제에 따라 조절, 기본 15~20초 범위로 보정 */
  seconds?: number;
}

export const clampSeconds = (s: number | undefined) => Math.min(60, Math.max(10, Math.round(Number.isFinite(s) ? (s as number) : 18)));

/** 카드 다장 구성: 질문 → 핵심 정보(…) → 관리법. 단장이면 질문+핵심을 한 장에 */
export function cardFlow(pageCount: number): string[] {
  const n = Math.min(20, Math.max(1, Math.floor(pageCount) || 1));
  if (n === 1) return ['1장: 질문형 제목 + 핵심 정보 한 줄 + 관리법 한 줄'];
  if (n === 2) return ['1장: 질문(Hook)', '2장: 핵심 정보 + 관리법'];
  const mid = Array.from({ length: n - 2 }, (_, i) => `${i + 2}장: 핵심 정보 ${i + 1}`);
  return ['1장: 질문(Hook)', ...mid, `${n}장: 관리법·정리`];
}

/** 숏폼 구성: Hook → 의미/원인 → 실천 정보 → 정리 (비율 15/30/35/20) */
export function shortsFlow(seconds: number): string[] {
  const t = clampSeconds(seconds);
  const cuts = [0.15, 0.3, 0.35, 0.2];
  const labels = ['Hook', '의미·원인', '실천 정보', '정리'];
  let at = 0;
  return cuts.map((c, i) => {
    const end = i === cuts.length - 1 ? t : Math.round((at + c * t) * 10) / 10;
    const line = `${at}~${end}초: ${labels[i]}`;
    at = end;
    return line;
  });
}

const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

/** 구조화된 이미지/영상 제작 지시문(사람이 복사해 수동 사용) */
export function buildDirective(input: DirectiveInput): string {
  const p = CONCEPT_PRESETS[input.concept];
  const topic = clean(input.topic) || '(주제 미입력)';
  const lines: string[] = [
    `[콘셉트] ${p.name} — ${p.summary}`,
    `[산출물] ${OUTPUT_LABELS[input.output]} · ${input.output === 'feed' ? '1080×1350' : '1080×1920'}`,
    `[주제] ${topic}`,
    `[목적] ${clean(input.purpose) || '-'}`,
  ];
  if (clean(input.keyMessage)) lines.push(`[핵심 메시지] ${clean(input.keyMessage)}`);
  if (clean(input.audience)) lines.push(`[대상] ${clean(input.audience)}`);
  lines.push('[시각 규칙]', ...p.rules.map((r) => `- ${r}`));
  lines.push('[제외]', ...p.avoid.map((r) => `- ${r}`));
  if (input.output === 'feed') {
    lines.push(`[구성] ${input.pageCount > 1 ? `다장 ${input.pageCount}장` : '단장'}`, ...cardFlow(input.pageCount).map((r) => `- ${r}`));
  } else {
    const t = clampSeconds(input.seconds);
    lines.push(`[구성] 약 ${t}초(주제에 따라 조절)`, ...shortsFlow(t).map((r) => `- ${r}`));
    lines.push('- 장면마다 같은 콘셉트·조명·캐릭터 일관성 유지, 자막 위치(하단 1/3) 비워 두기');
  }
  lines.push('[공통 원칙]', ...COMMON_RULES.map((r) => `- ${r}`));
  lines.push(`[기준 시안 링크] ${p.referenceUrl} (개인 Library — 접근·실물 연동 미확인, 방향 참고용)`);
  return lines.join('\n');
}

export interface SavedPreset {
  concept: ConceptId;
  output: OutputKind;
  seconds?: number;
  directive: string;
  applied_at: string;
}

/** concept JSON 에서 저장된 프리셋을 안전하게 읽는다(형식이 맞지 않으면 null) */
export function readSavedPreset(concept: Record<string, unknown> | null): SavedPreset | null {
  const v = concept?.preset as Partial<SavedPreset> | undefined;
  if (!v || typeof v !== 'object') return null;
  if ((v.concept !== 'A' && v.concept !== 'B') || (v.output !== 'feed' && v.output !== 'shorts')) return null;
  if (typeof v.directive !== 'string' || typeof v.applied_at !== 'string') return null;
  return { concept: v.concept, output: v.output, seconds: typeof v.seconds === 'number' ? v.seconds : undefined, directive: v.directive, applied_at: v.applied_at };
}

/** 기존 concept 의 다른 키(copy·visual 등 사용자 작성분)는 그대로 두고 preset 만 교체한다 */
export const mergePreset = (concept: Record<string, unknown> | null, preset: SavedPreset): Record<string, unknown> => ({ ...(concept ?? {}), preset });
