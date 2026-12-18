/**
 * SNS 발행 관리 — 발행 준비 목록(studio_publish_plans) 표시 규칙 + 발행 서버 연결 경계(타입만).
 * DB 상태는 draft·cancelled 뿐이며 "게시됨"은 없다. 실제 게시·API·토큰·자동 예약 없음(Phase 5 별도 승인).
 */
import type { BadgeTone } from '../../components/ui/badgeTone';

export const PUBLISH_CHANNEL_LABELS = {
  instagram_feed: 'Instagram 피드',
  instagram_story: 'Instagram 스토리',
  facebook_page: 'Facebook 페이지',
  threads: 'Threads',
  google_business_profile: 'Google 비즈니스 프로필(조건부)',
  youtube_community: 'YouTube 커뮤니티(조건부)',
} as const;
export type PublishChannel = keyof typeof PUBLISH_CHANNEL_LABELS;
export const CHANNEL_ORDER = Object.keys(PUBLISH_CHANNEL_LABELS) as PublishChannel[];
export const PRIORITY_CHANNELS: PublishChannel[] = ['instagram_feed', 'instagram_story', 'facebook_page', 'threads'];

type Revocation = { revoked_at: string };
/** 철회 기록은 1:1 임베드(객체 또는 배열) */
export interface PublishPlanRow {
  id: string;
  content_id: string;
  channel: PublishChannel;
  account_ref: string | null;
  branch: string | null;
  scheduled_at: string | null;
  status: 'draft' | 'cancelled';
  created_at: string;
  content: { title: string } | null;
  manifest: { revocation: Revocation | Revocation[] | null } | null;
}

export type QueueState = 'ready' | 'withdrawn' | 'cancelled';
export const QUEUE_STATE_LABELS: Record<QueueState, string> = {
  ready: '발행 준비(미게시)',
  withdrawn: '승인 철회(발행 불가)',
  cancelled: '취소(미게시)',
};
export const QUEUE_STATE_TONES: Record<QueueState, BadgeTone> = { ready: 'info', withdrawn: 'serious', cancelled: 'offline' };

export interface QueueItem {
  id: string;
  contentId: string;
  contentTitle: string;
  channel: PublishChannel;
  account: string;
  branch: string | null;
  scheduledAt: string | null;
  state: QueueState;
  createdAt: string;
}

export function queueState(r: Pick<PublishPlanRow, 'status' | 'manifest'>): QueueState {
  if (r.status === 'cancelled') return 'cancelled';
  const rev = r.manifest?.revocation;
  return (Array.isArray(rev) ? rev.length > 0 : rev) ? 'withdrawn' : 'ready';
}

export function toQueueItem(r: PublishPlanRow): QueueItem {
  return {
    id: r.id,
    contentId: r.content_id,
    contentTitle: r.content?.title ?? '(제목 확인 실패)',
    channel: r.channel,
    account: r.account_ref?.trim() || '계정 미지정',
    branch: r.branch,
    scheduledAt: r.scheduled_at,
    state: queueState(r),
    createdAt: r.created_at,
  };
}

export interface QueueFilter {
  channel: PublishChannel | 'all';
  state: QueueState | 'all';
}

const pri = (i: QueueItem) => Number(PRIORITY_CHANNELS.includes(i.channel));
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** 우선 채널 → 예정 시각(미정은 뒤) → 최신 작성 순 */
export function filterQueue(items: QueueItem[], f: QueueFilter): QueueItem[] {
  return items
    .filter((i) => (f.channel === 'all' || i.channel === f.channel) && (f.state === 'all' || i.state === f.state))
    .sort((a, b) => pri(b) - pri(a)
      || cmp(a.scheduledAt ?? '\uffff', b.scheduledAt ?? '\uffff') || cmp(b.createdAt, a.createdAt));
}

export function countByState(items: QueueItem[]): Record<QueueState, number> {
  const c = { ready: 0, withdrawn: 0, cancelled: 0 };
  for (const i of items) c[i.state] += 1;
  return c;
}

// 발행 서버 연결 경계(Phase 5용 타입만, 구현 없음)
export type ChannelConnection = 'not_connected';
export type PublishResult =
  | { ok: true; externalId: string; publishedAt: string }
  | { ok: false; code: 'NOT_CONNECTED' | 'REJECTED' | 'UNKNOWN'; message: string };
export interface PublishAdapter {
  channel: PublishChannel;
  connection(): ChannelConnection;
  publish(req: { planId: string; snapshotSha256: string }): Promise<PublishResult>;
}
export const CHANNEL_CONNECTIONS = Object.fromEntries(CHANNEL_ORDER.map((c) => [c, 'not_connected'])) as Record<
  PublishChannel,
  ChannelConnection
>;
