/**
 * 차트 색상 (dataviz 기본 팔레트, 라이트 모드 검증값).
 * 범주형은 고정 순서로 엔티티에 할당하며 순위에 따라 재배정하지 않습니다.
 */
export const SERIES = {
  blue: '#257de0',
  orange: '#f47230',
  aqua: '#00b894',
  yellow: '#f2a600',
  magenta: '#ee7fac',
  green: '#008a17',
  violet: '#6a4ce2',
  red: '#ec4647',
} as const;

export const CATEGORICAL = [
  SERIES.blue,
  SERIES.orange,
  SERIES.aqua,
  SERIES.yellow,
  SERIES.magenta,
  SERIES.green,
  SERIES.violet,
  SERIES.red,
];

export const INK = {
  primary: '#191919',
  secondary: '#666666',
  grid: '#e7e7e7',
  surface: '#ffffff',
};

/** 콘텐츠 유형별 고정 색상 (필터로 개수가 바뀌어도 색이 바뀌지 않음) */
export const CONTENT_TYPE_COLOR: Record<string, string> = {
  column: SERIES.blue,
  card_news: SERIES.orange,
  image: SERIES.aqua,
  short_video: SERIES.yellow,
  long_video: SERIES.magenta,
  blog: SERIES.green,
  sns_post: SERIES.violet,
  ad_creative: SERIES.red,
  character: '#8a8a8a',
  other: '#b0b0b0',
};
