import type { Channel, Deliverable, DeliveryFormat, Format, Ratio, Stage, TemplateId } from './types';

/** 규격 기본값(가로×세로 px). 사용자 지정은 320~4096 px */
export const RATIO_PRESETS: Record<Exclude<Ratio, 'custom'>, Format> = {
  '1:1': { ratio: '1:1', width: 1080, height: 1080 },
  '2:1': { ratio: '2:1', width: 1600, height: 800 },
  '9:16': { ratio: '9:16', width: 1080, height: 1920 },
  '10:7': { ratio: '10:7', width: 1000, height: 700 },
  '4:3': { ratio: '4:3', width: 1200, height: 900 },
};

export const RATIO_LABELS: Record<Ratio, string> = {
  '1:1': '1:1 정사각형',
  '2:1': '2:1 가로 배너',
  '9:16': '9:16 세로(스토리·릴스)',
  '10:7': '10:7 가로',
  '4:3': '4:3 가로',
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
  instagram_story: '인스타그램 스토리·릴스',
  kakao_channel: '카카오톡 채널',
  naver_blog: '네이버 블로그',
  web_banner: '웹 배너',
  youtube_thumbnail: '유튜브 썸네일',
  print: '인쇄물',
  other: '기타',
};

/** 채널별 권장 규격(의뢰서 기본값 제안용) */
export const CHANNEL_DEFAULT_RATIO: Record<Channel, Exclude<Ratio, 'custom'>> = {
  instagram_feed: '1:1',
  instagram_story: '9:16',
  kakao_channel: '10:7',
  naver_blog: '4:3',
  web_banner: '2:1',
  youtube_thumbnail: '2:1',
  print: '4:3',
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
};

/** 다음 단계(화면 버튼). DB private.studio_transition_ok 와 같아야 한다(승인·반려는 결정 함수로만) */
export const NEXT_STAGE: Partial<Record<Stage, Stage>> = {
  brief: 'plan',
  plan: 'copy_concept',
  copy_concept: 'production',
  production: 'review',
  revision: 'review',
};
export const PREV_STAGE: Partial<Record<Stage, Stage>> = { plan: 'brief', copy_concept: 'plan', production: 'copy_concept', review: 'revision' };

export const TEMPLATE_LABELS: Record<TemplateId, string> = {
  cover: '표지(큰 제목)',
  headline: '제목+본문',
  offer: '가격·조건 강조',
  list: '항목 나열',
  closing: '마무리(브랜드·문의)',
};

export const DELIVERY_LABELS: Record<DeliveryFormat, string> = {
  png: 'PNG',
  jpg: 'JPG',
  svg: 'SVG(편집용)',
  pdf: 'PDF (미구현)',
  json: '레이아웃 JSON',
};
