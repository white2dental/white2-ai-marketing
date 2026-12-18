import { requireSupabase } from '../lib/supabase';
import { PAGE_SIZE, toQueueItem, type PublishPlanRow, type QueueItem } from '../lib/publishing/queue';
import { toDataError } from './errors';

/** SNS 발행 관리 — 조회 전용. 기존 읽기 RLS(viewer 이상)만 사용, 쓰기·RPC 없음.
 *  역할별 결과는 supabase/tests/publishing_read_test.sql 이 같은 조인으로 로컬 DB 에서 검증 */
export const PUBLISH_PLAN_SELECT =
  'id, content_id, channel, account_ref, branch, scheduled_at, status, created_at, '
  + 'content:contents(title), manifest:studio_release_manifests(revocation:studio_release_revocations(revoked_at))';

/** 최신순 limit 건 + 다음 항목 존재 여부(limit+1 조회) */
export async function listPublishQueue(limit = PAGE_SIZE): Promise<{ items: QueueItem[]; hasMore: boolean }> {
  const { data, error } = await requireSupabase()
    .from('studio_publish_plans')
    .select(PUBLISH_PLAN_SELECT)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit + 1);
  if (error) throw toDataError(error);
  const rows = (data ?? []) as unknown as PublishPlanRow[];
  return { items: rows.slice(0, limit).map(toQueueItem), hasMore: rows.length > limit };
}
