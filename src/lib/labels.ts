/** DB 코드 → 한국어 라벨 */
export const CONTENT_TYPE_LABELS: Record<string, string> = {
  column: '전문칼럼',
  card_news: '카드뉴스',
  image: '이미지',
  short_video: '숏폼 영상',
  long_video: '롱폼 영상',
  blog: '블로그',
  sns_post: 'SNS 게시물',
  ad_creative: '광고 소재',
  character: '캐릭터',
  other: '기타',
};

export const CONTENT_STATUS_LABELS: Record<string, string> = {
  draft: '기획/초안',
  in_production: '제작 진행',
  in_review: '검수 중',
  completed: '완료',
  on_hold: '보류',
  failed: '실패',
  archived: '보관',
};

export const RUN_STATUS_LABELS: Record<string, string> = {
  running: '실행 중',
  succeeded: '성공',
  failed: '실패',
  cancelled: '취소',
  timeout: '시간 초과',
};

export const AGENT_STATUS_LABELS: Record<string, string> = {
  idle: '대기',
  busy: '작업 중',
  paused: '일시정지',
  offline: '오프라인',
  error: '오류',
};

export const INTEGRATION_STATUS_LABELS: Record<string, string> = {
  not_connected: '미연동',
  testing: '테스트 중',
  connected: '연동됨',
  disabled: '비활성',
  error: '오류',
};

export const SEVERITY_LABELS: Record<string, string> = {
  info: '정보',
  low: '낮음',
  medium: '보통',
  high: '높음',
  critical: '긴급',
};

export const FINDING_STATUS_LABELS: Record<string, string> = {
  new: '신규',
  reviewing: '검토 중',
  adopted: '적용 결정',
  rejected: '제외',
  archived: '보관',
};

export const FINDING_CATEGORY_LABELS: Record<string, string> = {
  content_format: '콘텐츠 형식',
  creative: '크리에이티브',
  ad_strategy: '광고 전략',
  seo_geo: 'SEO·GEO',
  ai_tool: 'AI 도구',
  video_technique: '영상 기법',
  branding: '브랜딩',
  other: '기타',
};

export const SETTING_CATEGORY_LABELS: Record<string, string> = {
  content: '콘텐츠',
  platform: '플랫폼·모델',
  quality: '품질 검수',
  budget: '예산',
  generation: '생성·재시도',
  monitoring: '시장 모니터링',
  notification: '알림',
  automation: '자동화',
  collaboration: '공동 작업',
  general: '일반',
};

export const ROLE_RANK: Record<string, number> = { viewer: 10, editor: 20, admin: 30, owner: 40 };
export const ROLE_LABELS: Record<string, string> = { viewer: '조회자', editor: '편집자', admin: '관리자', owner: '소유자' };

export const label = (map: Record<string, string>, key: string | null | undefined): string =>
  key == null ? '—' : (map[key] ?? key);
