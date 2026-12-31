import type { Channel, Deliverable, DeliveryFormat, Format, PublishChannel, Ratio, Stage, TemplateId } from './types';

/** 규격 기본값(가로×세로 px). 사용자 지정은 320~4096 px */
export const RATIO_PRESETS: Record<Exclude<Ratio, 'custom'>, Format> = {
  '1:1': { ratio: '1:1', width: 1080, height: 1080 },
  '2:1': { ratio: '2:1', width: 1600, height: 800 },
  '9:16': { ratio: '9:16', width: 1080, height: 1920 },
  '10:7': { ratio: '10:7', width: 1000, height: 700 },
  '4:3': { ratio: '4:3', width: 1200, height: 900 },
  '4:5': { ratio: '4:5', width: 1080, height: 1350 },
  '1.91:1': { ratio: '1.91:1', width: 1200, height: 628 },
};

export const RATIO_LABELS: Record<Ratio, string> = {
  '1:1': '1:1 정사각형',
  '2:1': '2:1 가로 배너',
  '9:16': '9:16 세로(스토리·릴스)',
  '10:7': '10:7 가로',
  '4:3': '4:3 가로',
  '4:5': '4:5 세로(피드)',
  '1.91:1': '1.91:1 가로(링크형)',
  custom: '사용자 지정',
};

export const MIN_PX = 320;
export const MAX_PX = 4096;

/** DB private.studio_ratio_ok 와 같은 규칙 */
export function ratioOk(f: Format): boolean {
  const { width: w, height: h } = f;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < MIN_PX || w > MAX_PX || h < MIN_PX || h > MAX_PX) return false;
  switch (f.ratio) {
    case '1:1':
      return w === h;
    case '2:1':
      return w === 2 * h;
    case '9:16':
      return w * 16 === h * 9;
    case '10:7':
      return w * 7 === h * 10;
    case '4:3':
      return w * 3 === h * 4;
    case '4:5':
      return w * 5 === h * 4;
    case '1.91:1':
      return w * 100 >= h * 190 && w * 100 <= h * 192;
    case 'custom':
      return true;
    default:
      return false;
  }
}

export const fmtFormat = (f: Format) => `${f.ratio === 'custom' ? '사용자 지정' : f.ratio} · ${f.width}×${f.height}`;
export const sameFormat = (a: Format, b: Format) => a.ratio === b.ratio && a.width === b.width && a.height === b.height;

export const DELIVERABLE_LABELS: Record<Deliverable, string> = { ad_image: '광고 이미지', card_news: '카드뉴스' };

export const CHANNEL_LABELS: Record<Channel, string> = {
  instagram_feed: '인스타그램 피드',
  instagram_story: '인스타그램 스토리',
  facebook_page: '페이스북 페이지',
  threads: 'Threads',
  google_business_profile: 'Google 비즈니스 프로필(조건부)',
  youtube_community: 'YouTube 커뮤니티(조건부)',
  other: '기타(발행 연동 없음)',
};

/** 발행 우선순위: priority = 공식 API 자동 게시 우선 대상, conditional = 권한·API 승인 확인 후 검토 */
export const CHANNEL_TIER: Record<PublishChannel, 'priority' | 'conditional'> = {
  instagram_feed: 'priority',
  instagram_story: 'priority',
  facebook_page: 'priority',
  threads: 'priority',
  google_business_profile: 'conditional',
  youtube_community: 'conditional',
};
export const PUBLISH_CHANNELS = Object.keys(CHANNEL_TIER) as PublishChannel[];

/** 채널별 권장 비율 — DB private.studio_channel_ratios 와 같아야 한다(공식 사양 재확인 필요, 경고로만 사용) */
export const CHANNEL_RATIOS: Record<PublishChannel, Exclude<Ratio, 'custom'>[]> = {
  instagram_feed: ['1:1', '4:5', '1.91:1'],
  instagram_story: ['9:16'],
  facebook_page: ['1:1', '4:5', '1.91:1', '9:16'],
  threads: ['1:1', '4:5', '9:16', '1.91:1'],
  google_business_profile: ['1:1', '4:3'],
  youtube_community: ['1:1'],
};

/**
 * 채널별 이미지 장수·문구 길이 참고값(2026-12-23 검색 확인, 게시 연동 전 공식 문서 재확인 필요) — 경고로만 사용.
 * null = 확인된 값 없음. Threads 는 이모지를 UTF-8 바이트 수로 센다.
 */
export const CHANNEL_LIMITS: Record<PublishChannel, { images: number | null; text: number | null; note?: string }> = {
  instagram_feed: { images: 10, text: 2200 },
  instagram_story: { images: 1, text: null, note: '여러 장은 한 장씩 따로 올림 · 게시글 칸 없음' },
  facebook_page: { images: null, text: null },
  threads: { images: 20, text: 500 },
  google_business_profile: { images: null, text: null },
  youtube_community: { images: null, text: null },
};

/** 채널별 권장 규격(의뢰서 기본값 제안용) */
export const CHANNEL_DEFAULT_RATIO: Record<Channel, Exclude<Ratio, 'custom'>> = {
  instagram_feed: '4:5',
  instagram_story: '9:16',
  facebook_page: '1:1',
  threads: '4:5',
  google_business_profile: '4:3',
  youtube_community: '1:1',
  other: '1:1',
};

export const STAGES: Stage[] = ['brief', 'plan', 'copy_concept', 'production', 'review', 'revision', 'approved'];
export const STAGE_LABELS: Record<Stage, string> = {
  brief: '의뢰',
  plan: '기획안',
  copy_concept: '카피·시각 콘셉트',
  production: '제작',
  review: '검수',
  revision: '수정',
  approved: '승인 완료',
  rejected: '반려',
  cancelled: '취소',
  withdrawn: '승인 철회',
};

/** 다음 단계(화면 버튼). DB private.studio_transition_ok 와 같아야 한다(승인·반려는 결정 함수로만) */
export const NEXT_STAGE: Partial<Record<Stage, Stage>> = {
  brief: 'plan',
  plan: 'copy_concept',
  copy_concept: 'production',
  production: 'review',
  revision: 'review',
};
export const PREV_STAGE: Partial<Record<Stage, Stage>> = {
  plan: 'brief',
  copy_concept: 'plan',
  production: 'copy_concept',
  review: 'revision',
  withdrawn: 'revision',
};

export const TEMPLATE_LABELS: Record<TemplateId, string> = {
  cover: '표지(큰 제목)',
  headline: '제목+본문',
  offer: '가격·조건 강조',
  list: '항목 나열',
  closing: '마무리(브랜드·문의)',
  postcard: '엽서(가운데 정렬·테두리)',
};

export const DELIVERY_LABELS: Record<DeliveryFormat, string> = {
  png: 'PNG',
  jpg: 'JPG',
  svg: 'SVG(편집용)',
  pdf: 'PDF (미구현)',
  json: '레이아웃 JSON',
};
