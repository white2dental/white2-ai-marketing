import { SENDABLE, type PostChannel, type PostDelivery, type PublishPost } from '../../services/publishService';
import { snsCodeLabel } from './snsLogic';

export const CHANNEL_NAME: Record<PostChannel, string> = { instagram: '인스타그램', facebook: '페이스북', threads: '스레드', youtube: '유튜브', tiktok: '틱톡' };
export type Tone = 'good' | 'warning' | 'critical' | 'offline';

const SENT: Record<PostDelivery['status'], { tone: Tone; label: string } | null> = {
  preparing: { tone: 'warning', label: '보낼 준비 중' }, sending: { tone: 'warning', label: '올리는 중' }, published: { tone: 'good', label: '올라감' },
  rejected: { tone: 'critical', label: '매체가 거부함' }, uncertain: { tone: 'critical', label: '결과 확인 필요 · 다시 올리지 마세요' }, not_sent: null,
};

const SEND_CODE: Record<string, string> = {
  STALLED: '도중에 멈췄습니다', NO_ANSWER: '매체의 답을 받지 못했습니다', NO_ID: '매체가 게시물 번호를 주지 않았습니다', PREPARE_FAILED: '준비하지 못했습니다', NOT_RECORDED: '기록하지 못해 멈췄습니다',
  START_FAILED: '시작하지 못했습니다', UNSUPPORTED: '영상 올리기는 미연동입니다', MEDIA_FETCH_FAILED: '매체가 이미지를 가져가지 못했습니다', MEDIA_NOT_READY: '매체의 이미지 처리가 끝나지 않았습니다',
  MEDIA_REJECTED: '매체가 이미지를 받아 주지 않았습니다', PROCESSING_TIMEOUT: '매체의 이미지 처리가 너무 오래 걸립니다',
};
export const sendCode = (code: string) => `${SEND_CODE[code] ?? snsCodeLabel(code)} (${code})`;

/** 15분 넘게 멈춘 기록. 서버(svc_publish_claim)의 정리 기준과 같다 */
const stalled = (d: PostDelivery, now: number) => now - Date.parse(d.started_at) > 15 * 60_000;
const latest = (p: PublishPost, c: PostChannel) => p.deliveries.find((d) => d.channel === c);

/** 지금 올리기를 누를 수 있는 매체인가 */
export function canSend(p: PublishPost, c: PostChannel, now = Date.now()): boolean {
  const d = latest(p, c);
  return p.status === 'confirmed' && p.kind === 'image' && SENDABLE.includes(c) && !p.issues.common.length && !p.issues.channels[c].length
    && (!d || d.status === 'not_sent' || d.status === 'rejected' || (d.status === 'preparing' && stalled(d, now)));
}
/** 사람이 매체를 직접 보고 정리해야 하는 전송 */
export const unclear = (p: PublishPost, now = Date.now()) => p.deliveries.filter((d) => d.status === 'uncertain' || (d.status === 'sending' && stalled(d, now)));
/** 결과를 기다리는 중 */
export const inProgress = (p: PublishPost, now = Date.now()) => p.deliveries.some((d) => (d.status === 'preparing' || d.status === 'sending') && !stalled(d, now));
/** 인스타그램은 첫 장 비율로 나머지를 자른다 */
export const mixedRatio = (p: PublishPost) => new Set(p.media.map((m) => (m.width && m.height ? (m.width / m.height).toFixed(2) : ''))).size > 1;

/** 매체 한 곳의 지금 상태 */
export function channelState(p: PublishPost, c: PostChannel): { tone: Tone; label: string; why: string[]; link: string | null } {
  const last = latest(p, c);
  const sent = last && SENT[last.status];
  if (sent) return { ...sent, why: last.error ? [sendCode(last.error)] : [], link: last.permalink };
  const why = p.issues.channels[c];
  if (why.length) return { tone: 'warning', label: '조건 안 맞음', why, link: null };
  if (p.issues.common.length) return { tone: 'offline', label: '준비 중', why: [], link: null };
  if (p.kind !== 'image' || !SENDABLE.includes(c)) return { tone: 'offline', label: '조건 맞음 · 업로드 미연동', why: [], link: null };
  return { tone: 'offline', label: p.status === 'confirmed' ? '올릴 수 있음' : '확정하면 올릴 수 있음', why: last?.error ? [`지난번에는 올라가지 않았습니다: ${sendCode(last.error)}`] : [], link: null };
}

const FILE_ERROR: Record<string, string> = {
  TYPE: '이름과 실제 형식이 다른 파일입니다', BROKEN: '깨졌거나 잘린 파일입니다', QUICKTIME: '아이폰 MOV 형식입니다. MP4로 바꿔 주세요', NO_VIDEO: '영상이 들어 있지 않습니다', DURATION: '영상 길이를 읽을 수 없습니다', SIZE: '화면 크기를 읽을 수 없습니다',
};
export const fileError = (code: string | null) => FILE_ERROR[code ?? ''] ?? '쓸 수 없는 파일입니다';

/** i 번째를 한 칸 앞으로 */
export const moveUp = (ids: string[], i: number) => (i < 1 ? ids : [...ids.slice(0, i - 1), ids[i], ids[i - 1], ...ids.slice(i + 1)]);
