import type { IconName } from './icons';

/** 자주 쓰는 메뉴. 나머지 화면은 사이드바의 "더 보기"에 모은다 */
export const MAIN_NAV: { to: string; label: string; short: string; icon: IconName }[] = [
  { to: '/', label: '홈', short: '홈', icon: 'home' },
  { to: '/collaboration/room', label: 'AI 단톡방', short: '단톡방', icon: 'chat' },
  { to: '/content-studio', label: '콘텐츠 제작', short: '제작', icon: 'image' },
  { to: '/publishing', label: '발행', short: '발행', icon: 'publish' },
  { to: '/performance', label: '성과', short: '성과', icon: 'chart' },
];
