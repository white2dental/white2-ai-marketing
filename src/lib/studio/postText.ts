import type { PublishPlan } from './types';

/** 승인된 발행 준비 → 게시글 본문. 게시용 패키지와 서버 전송이 같은 문구를 쓰도록 한 곳에만 둔다 */
export const postText = (p: Pick<PublishPlan, 'caption' | 'cta' | 'link_url' | 'hashtags'>) =>
  [p.caption, [p.cta, p.link_url].filter(Boolean).join('\n'), (p.hashtags ?? []).map((t) => (t[0] === '#' ? t : `#${t}`)).join(' ')].filter(Boolean).join('\n\n');
