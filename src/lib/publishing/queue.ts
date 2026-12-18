// SNS 발행 관리 표시 규칙. DB 상태는 draft·cancelled 뿐("게시됨" 없음), 실제 게시·API·토큰·자동 예약 없음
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
const PRIORITY: PublishChannel[] = ['instagram_feed', 'instagram_story', 'facebook_page', 'threads'];

type Revocation = { revoked_at: string };
/** 철회는 1:1 임베드(객체 또는 배열). manifest null·revocation 누락 = 확인 불가 */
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
  manifest: { revocation?: Revocation | Revocation[] | null } | null;
}

export type QueueState = 'ready' | 'unverified' | 'withdrawn' | 'cancelled';
export const QUEUE_STATE_LABELS: Record<QueueState, string> = {
  ready: '발행 준비(미게시)',
  unverified: '승인 확인 불가(미게시)',
  withdrawn: '승인 철회(미게시·발행 불가)',
  cancelled: '취소(미게시)',
};
export const QUEUE_STATE_TONES: Record<QueueState, BadgeTone> = {
  ready: 'info', unverified: 'warning', withdrawn: 'serious', cancelled: 'offline',
};
export type QueueItem = PublishPlanRow & { state: QueueState };

/** 철회 > 취소 > 확인 불가(빈 임베드를 미철회로 단정하지 않음) > 준비 */
export function queueState(r: Pick<PublishPlanRow, 'status' | 'manifest'>): QueueState {
  const rev = r.manifest ? r.manifest.revocation : undefined;
  if (Array.isArray(rev) ? rev.length > 0 : rev) return 'withdrawn';
  if (r.status === 'cancelled') return 'cancelled';
  return rev === null || Array.isArray(rev) ? 'ready' : 'unverified';
}
export const toQueueItem = (r: PublishPlanRow): QueueItem => ({ ...r, state: queueState(r) });

export type QueueFilter = { channel: PublishChannel | 'all'; state: QueueState | 'all' };
const pri = (i: QueueItem) => Number(PRIORITY.includes(i.channel));
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** 우선 채널 → 예정 시각(미정은 뒤) → 최신 작성 순 */
export function filterQueue(items: QueueItem[], f: QueueFilter): QueueItem[] {
  return items
    .filter((i) => (f.channel === 'all' || i.channel === f.channel) && (f.state === 'all' || i.state === f.state))
    .sort((a, b) => pri(b) - pri(a)
      || cmp(a.scheduled_at ?? '\uffff', b.scheduled_at ?? '\uffff') || cmp(b.created_at, a.created_at));
}
export function countByState(items: QueueItem[]): Record<QueueState, number> {
  const c = { ready: 0, unverified: 0, withdrawn: 0, cancelled: 0 };
  for (const i of items) c[i.state] += 1;
  return c;
}

export const PAGE_SIZE = 200;
/** 목록·집계·빈 상태의 범위(더 오래된 항목이 있으면 명시) */
export const scopeNote = (loaded: number, hasMore: boolean) =>
  hasMore ? `최근 ${loaded}건 기준 — 더 오래된 항목은 집계·필터에 미포함` : `전체 ${loaded}건`;

// 발행 서버 연결 경계(Phase 5용 타입만, 구현 없음). 현재 모든 채널 미연동
export const CHANNEL_CONNECTED: Record<PublishChannel, false> = Object.fromEntries(CHANNEL_ORDER.map((c) => [c, false])) as never;
export type PublishResult =
  | { ok: true; externalId: string; publishedAt: string }
  | { ok: false; code: 'NOT_CONNECTED' | 'REJECTED' | 'UNKNOWN'; message: string };
export interface PublishAdapter {
  channel: PublishChannel;
  publish(req: { planId: string; snapshotSha256: string }): Promise<PublishResult>;
}
