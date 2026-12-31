import type { PostChannel, PostDelivery, PublishPost } from '../../services/publishService';

export const CHANNEL_NAME: Record<PostChannel, string> = { instagram: '인스타그램', facebook: '페이스북', threads: '스레드', youtube: '유튜브', tiktok: '틱톡' };
export type Tone = 'good' | 'warning' | 'critical' | 'offline';

const SENT: Record<PostDelivery['status'], { tone: Tone; label: string } | null> = {
  preparing: { tone: 'warning', label: '보낼 준비 중' }, sending: { tone: 'warning', label: '올리는 중' }, published: { tone: 'good', label: '올라감' },
  rejected: { tone: 'critical', label: '매체가 거부함' }, uncertain: { tone: 'critical', label: '결과 확인 필요 · 다시 올리지 마세요' }, not_sent: null,
};

/** 매체 한 곳의 지금 상태. 보내는 기능이 아직 없으므로 조건이 맞아도 "업로드 미연동"이다 */
export function channelState(p: PublishPost, c: PostChannel): { tone: Tone; label: string; why: string[]; link: string | null } {
  const last = p.deliveries.find((d) => d.channel === c);
  const sent = last && SENT[last.status];
  if (sent) return { ...sent, why: last.error ? [last.error] : [], link: last.permalink };
  const why = p.issues.channels[c];
  if (why.length) return { tone: 'warning', label: '조건 안 맞음', why, link: null };
  return p.issues.common.length ? { tone: 'offline', label: '준비 중', why: [], link: null } : { tone: 'offline', label: '조건 맞음 · 업로드 미연동', why: [], link: null };
}

const FILE_ERROR: Record<string, string> = {
  TYPE: '이름과 실제 형식이 다른 파일입니다', BROKEN: '깨졌거나 잘린 파일입니다', QUICKTIME: '아이폰 MOV 형식입니다. MP4로 바꿔 주세요', NO_VIDEO: '영상이 들어 있지 않습니다', DURATION: '영상 길이를 읽을 수 없습니다', SIZE: '화면 크기를 읽을 수 없습니다',
};
export const fileError = (code: string | null) => FILE_ERROR[code ?? ''] ?? '쓸 수 없는 파일입니다';

/** i 번째를 한 칸 앞으로 */
export const moveUp = (ids: string[], i: number) => (i < 1 ? ids : [...ids.slice(0, i - 1), ids[i], ids[i - 1], ...ids.slice(i + 1)]);
