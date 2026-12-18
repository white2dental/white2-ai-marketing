/** A/B 콘셉트 프리셋(관리자 확정 2026-12-16): 피드 4:5·숏폼 9:16 수동 제작 지시문. 기준 시안은 개인 Library 링크만(실물 미확인) */
export type ConceptId = 'A' | 'B';
export type OutputKind = 'feed' | 'shorts';

const LIB = 'https://chatgpt.com/library?file_id=libfile_fde3_f-';
const LIB_Q = '_d2a290191d5881918bcda5bf69fbd3ce&account_id=personal';

export const CONCEPT_PRESETS: Record<ConceptId, { name: string; rules: string[]; avoid: string[]; referenceUrl: string }> = {
  A: {
    name: 'A 오브젝트형',
    rules: [
      '주제와 직접 관련된 오브젝트 1개만 화면 중심에 둔다',
      '프리미엄 제품 사진처럼 핀 조명·명암 대비·재질감을 살린다',
      '배색·구도는 주제에 맞게 자유롭게 정한다',
      '여백에 간결한 전문 고딕체 제목과 짧은 설명만 둔다',
    ],
    avoid: ['인물 실사', '불필요한 로고·치과명'],
    referenceUrl: `${LIB}4293766cfe8881918e03bea110ddf508${LIB_Q}`,
  },
  B: {
    name: 'B 캐릭터형',
    rules: [
      '밝고 편안한 비실사 입체 캐릭터·배경·소품을 쓴다',
      '다양한 연령대와 일상 상황을 자연스러운 형태로 표현한다',
      '정돈된 고딕 서체(Pretendard, Noto Sans KR)로 제목→설명→필요 정보 위계를 선명하게 한다',
      '캠페인형 또는 좌우 분할 정보 전달형으로 변주한다',
    ],
    avoid: ['실사 느낌', '과장된 디즈니풍', '유아용 둥근 글꼴'],
    referenceUrl: `${LIB}b97c0ae4ab188191b890137b87d198f9${LIB_Q}`,
  },
};

export const OUTPUT_LABELS: Record<OutputKind, string> = { feed: '카드뉴스·피드(4:5)', shorts: '숏폼 영상(9:16)' };

const COMMON_RULES = [
  '의학적 사실은 근거 기반으로만 쓰고 과장·치료 효과 단정 표현을 쓰지 않는다',
  '환자·실제 의료진의 얼굴·이름 등 개인정보와 실제 사진을 쓰지 않는다',
  '한글 제목·자막은 후편집으로 정확한 서체를 적용한다',
];

export const clampSeconds = (s?: number) => Math.min(20, Math.max(15, Math.round(Number.isFinite(s) ? (s as number) : 18)));

/** 카드: 질문 → 핵심 정보 → 관리법(단장이면 한 장에) */
export function cardFlow(pageCount: number): string[] {
  const n = Math.min(20, Math.max(1, Math.floor(pageCount) || 1));
  if (n === 1) return ['1장: 질문형 제목 + 핵심 정보 + 관리법'];
  const mid = Array.from({ length: Math.max(0, n - 2) }, (_, i) => `${i + 2}장: 핵심 정보 ${i + 1}`);
  return ['1장: 질문(Hook)', ...mid, `${n}장: ${n === 2 ? '핵심 정보 + ' : ''}관리법·정리`];
}

/** 숏폼 15~20초: Hook → 의미/원인 → 실천 정보 → 정리 */
export function shortsFlow(seconds: number): string[] {
  const t = clampSeconds(seconds);
  const ends = [0.15, 0.45, 0.8].map((r) => Math.round(r * t)).concat(t);
  return ['Hook', '의미·원인', '실천 정보', '정리'].map((l, i) => `${i ? ends[i - 1] : 0}~${ends[i]}초: ${l}`);
}

export interface DirectiveInput {
  concept: ConceptId; output: OutputKind; topic: string; purpose: string; keyMessage?: string; audience?: string | null; pageCount: number; seconds?: number;
}

const clean = (s?: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();

/** 구조화된 이미지/영상 제작 지시문(사람이 복사해 수동 사용) */
export function buildDirective(i: DirectiveInput): string {
  const p = CONCEPT_PRESETS[i.concept];
  const feed = i.output === 'feed';
  const t = clampSeconds(i.seconds);
  return [
    `[콘셉트] ${p.name} · ${OUTPUT_LABELS[i.output]} · ${feed ? '1080×1350' : '1080×1920'}`,
    `[주제] ${clean(i.topic) || '(주제 미입력)'}`,
    `[목적] ${clean(i.purpose) || '-'}`,
    ...(clean(i.keyMessage) ? [`[핵심 메시지] ${clean(i.keyMessage)}`] : []),
    ...(clean(i.audience) ? [`[대상] ${clean(i.audience)}`] : []),
    '[시각 규칙]', ...p.rules.map((r) => `- ${r}`),
    `[제외] ${p.avoid.join(', ')}`,
    feed ? `[구성] ${i.pageCount > 1 ? `다장 ${i.pageCount}장` : '단장'}` : `[구성] 약 ${t}초(주제에 따라 조절)`,
    ...(feed ? cardFlow(i.pageCount) : shortsFlow(t)).map((r) => `- ${r}`),
    '[공통 원칙]', ...COMMON_RULES.map((r) => `- ${r}`),
    `[기준 시안 링크] ${p.referenceUrl} (개인 Library — 접근·실물 연동 미확인, 방향 참고용)`,
  ].join('\n');
}

export type ConceptChoice = { concept: ConceptId; output: OutputKind; seconds: number };
const sessionChoices = new Map<string, ConceptChoice>();

/** 세션 내 선택(메모리만, 새로고침·로그아웃 시 소실). 계정·콘텐츠별 키로 분리하고 지시문 전문은 보관하지 않는다 */
export const sessionChoice = {
  get: (userId: string | null, contentId: string) => (userId ? sessionChoices.get(`${userId}:${contentId}`) ?? null : null),
  set: (userId: string | null, contentId: string, c: ConceptChoice) => {
    if (userId) sessionChoices.set(`${userId}:${contentId}`, { concept: c.concept, output: c.output, seconds: clampSeconds(c.seconds) });
  },
  clear: () => sessionChoices.clear(),
};
