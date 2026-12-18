// SNS 발행 관리 표시 규칙. DB 상태는 draft·cancelled 뿐("게시됨" 없음). 실제 게시·API·토큰·예약 없음
import type { BadgeTone } from '../../components/ui/badgeTone';

export const CHANNEL_LABELS = {
  instagram_feed: 'Instagram 피드', instagram_story: 'Instagram 스토리', facebook_page: 'Facebook 페이지', threads: 'Threads',
  google_business_profile: 'Google 비즈니스(조건부)', youtube_community: 'YouTube 커뮤니티(조건부)',
};
export type Channel = keyof typeof CHANNEL_LABELS;
export const RECENT_LIMIT = 200; // 목록·필터·빈 상태 범위(더 불러오기·집계 없음)
export interface PlanRow {
  id: string; content_id: string; manifest_id: string; channel: Channel; account_ref: string | null;
  scheduled_at: string | null; status: 'draft' | 'cancelled'; created_at: string;
}
export type State = 'ready' | 'unverified' | 'withdrawn' | 'cancelled';
export const STATE_LABELS: Record<State, string> = {
  ready: '발행 준비(미게시)', unverified: '승인 확인 불가(미게시)', withdrawn: '승인 철회(미게시·발행 불가)', cancelled: '취소(미게시)',
};
export const STATE_TONES: Record<State, BadgeTone> = { ready: 'info', unverified: 'warning', withdrawn: 'serious', cancelled: 'offline' };
export type Item = PlanRow & { title: string | null; state: State };

/** 철회 > 취소 > 확인 불가(매니페스트 안 보임 → 철회 여부 모름) > 준비.
 *  철회는 매니페스트와 같은 읽기 정책·실패 시 전체 오류이므로 보이는 매니페스트에 철회 행이 없으면 미철회 */
export function joinQueue(plans: PlanRow[], contents: { id: string; title: string }[],
  manifests: { id: string }[], revocations: { manifest_id: string }[]): Item[] {
  const title = new Map(contents.map((c) => [c.id, c.title]));
  const seen = new Set(manifests.map((m) => m.id));
  const revoked = new Set(revocations.map((r) => r.manifest_id));
  return plans.map((p) => ({
    ...p, title: title.get(p.content_id) ?? null,
    state: revoked.has(p.manifest_id) ? 'withdrawn' : p.status === 'cancelled' ? 'cancelled' : seen.has(p.manifest_id) ? 'ready' : 'unverified',
  }));
}
export const filterQueue = (items: Item[], ch: string, st: string) =>
  items.filter((i) => (!ch || i.channel === ch) && (!st || i.state === st));
export const scopeNote = (n: number, older: boolean) =>
  `최근 ${RECENT_LIMIT}건 범위 기준(${n}건)` + (older ? ' — 더 오래된 항목은 목록·필터에 미포함' : '');

// 발행 서버 연결 경계(후속용 타입, 등록된 어댑터 없음 = 모든 채널 미연동)
export interface PublishAdapter {
  publish(req: { planId: string; snapshotSha256: string }): Promise<{ ok: boolean; externalId?: string; code?: string }>;
}
export const ADAPTERS: Partial<Record<Channel, PublishAdapter>> = {};
